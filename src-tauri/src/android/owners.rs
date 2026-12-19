//! 连接归属：内核在 Android 上认不出连接属于哪个应用（V5），这里按连接元数据经 JNI 问 Kotlin。
//!
//! 两级缓存：这里按查询键缓存（同一条连接的归属在它存活期间不变），Kotlin 里再按 UID 缓存应用名。
//! 缓存条目超过 [`CACHE_TTL`] 没被查到就丢掉：连接早就关了，键不会再出现，留着只是占内存。
//!
//! 调用方在 tokio 的阻塞线程池里执行（`getConnectionOwnerUid` 走 binder，主线程会抛
//! `NetworkOnMainThreadException`）；本模块自己不再往别处投任务。

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use jni::objects::{GlobalRef, JObject, JObjectArray, JString, JValue};
use jni::sys::jint;
use jni::{JNIEnv, JavaVM};

use fluxgate_core::ConnOwnerQuery;

/// 缓存条目多久没被再查到就丢
const CACHE_TTL: Duration = Duration::from_secs(600);
/// 内核的 `metadata.network` 只有这两种；VpnService 里所有连接的本机地址都是 TUN 地址（V5）
const TUN_ADDRESS: &str = "198.18.0.1";
const PROTO_TCP: jint = 6;
const PROTO_UDP: jint = 17;
/// Kotlin `OwnerResolver.resolve(IntArray, Array<String>, IntArray, Array<String>, IntArray)`
const RESOLVE_SIG: &str = "([I[Ljava/lang/String;[I[Ljava/lang/String;[I)[Ljava/lang/String;";

/// 后台线程不能 `FindClass` 应用自己的类：在 `nativeInit`（主线程）里把类引用和 JavaVM 存下来。
static VM: OnceLock<JavaVM> = OnceLock::new();
static RESOLVER: OnceLock<GlobalRef> = OnceLock::new();

/// `NativeBridge.nativeInit` 里调一次。已经初始化过就直接返回（Activity 每次重建都会调）。
pub fn init(env: &mut JNIEnv<'_>) -> Result<(), String> {
    if RESOLVER.get().is_some() {
        return Ok(());
    }
    let vm = env.get_java_vm().map_err(jni_error)?;
    let class = env
        .find_class("com/fluxgate/app/OwnerResolver")
        .map_err(jni_error)?;
    let class = env.new_global_ref(class).map_err(jni_error)?;
    let _ = VM.set(vm);
    let _ = RESOLVER.set(class);
    Ok(())
}

#[derive(Default)]
pub struct OwnerCache {
    entries: Mutex<HashMap<ConnOwnerQuery, (Instant, Option<String>)>>,
}

impl OwnerCache {
    /// 与 `conns` 一一对应。查不到的是 None，调用方按「未知」显示。
    pub fn resolve(&self, conns: &[ConnOwnerQuery]) -> Vec<Option<String>> {
        if conns.is_empty() {
            return Vec::new();
        }
        let now = Instant::now();
        let mut out: Vec<Option<String>> = vec![None; conns.len()];
        // 同一批里同一条连接出现两次只问一次
        let mut missing: HashMap<ConnOwnerQuery, Vec<usize>> = HashMap::new();
        {
            let mut entries = self.lock();
            entries.retain(|_, (seen, _)| now.duration_since(*seen) < CACHE_TTL);
            for (index, query) in conns.iter().enumerate() {
                match entries.get_mut(query) {
                    Some((seen, name)) => {
                        *seen = now;
                        out[index] = name.clone();
                    }
                    None => missing.entry(query.clone()).or_default().push(index),
                }
            }
        }
        if missing.is_empty() {
            return out;
        }
        let keys: Vec<ConnOwnerQuery> = missing.keys().cloned().collect();
        let names = query_kotlin(&keys);
        let mut entries = self.lock();
        for (key, name) in keys.into_iter().zip(names) {
            let Some(name) = name else {
                // 查不到（含 JNI 失败）不入缓存：下一份快照再问一次，别把「未知」钉住 10 分钟
                continue;
            };
            if let Some(indexes) = missing.get(&key) {
                for index in indexes {
                    out[*index] = Some(name.clone());
                }
            }
            entries.insert(key, (now, Some(name)));
        }
        out
    }

    fn lock(
        &self,
    ) -> std::sync::MutexGuard<'_, HashMap<ConnOwnerQuery, (Instant, Option<String>)>> {
        // 锁内只有内存读写，中毒只可能来自某次 panic；继续用里面的数据比让归属一直空着好
        self.entries.lock().unwrap_or_else(|p| p.into_inner())
    }
}

/// 一次批量交给 Kotlin。任何一步失败都按「查不到」返回，采集和连接页照常跑。
fn query_kotlin(keys: &[ConnOwnerQuery]) -> Vec<Option<String>> {
    let none = vec![None; keys.len()];
    let (Some(vm), Some(class)) = (VM.get(), RESOLVER.get()) else {
        tracing::debug!("连接归属查询还没初始化，本次跳过");
        return none;
    };
    let mut env = match vm.attach_current_thread() {
        Ok(env) => env,
        Err(e) => {
            tracing::warn!(error = %e, "附加到 Java 线程失败");
            return none;
        }
    };
    match call_resolve(&mut env, class, keys) {
        Ok(names) => names,
        Err(e) => {
            // jni-rs 只报错不清理：异常挂在当前线程上的话，下一次 JNI 调用会直接失败
            if env.exception_check().unwrap_or(false) {
                let _ = env.exception_clear();
            }
            // 内核已经把连接列表推过来了，这里失败只影响「应用」这一列
            tracing::warn!(error = %e, "查询连接归属失败");
            none
        }
    }
}

fn call_resolve(
    env: &mut JNIEnv<'_>,
    class: &GlobalRef,
    keys: &[ConnOwnerQuery],
) -> Result<Vec<Option<String>>, String> {
    let len = jint::try_from(keys.len()).map_err(|_| "一次查询的连接太多".to_owned())?;
    let protos = env.new_int_array(len).map_err(jni_error)?;
    let source_ports = env.new_int_array(len).map_err(jni_error)?;
    let destination_ports = env.new_int_array(len).map_err(jni_error)?;
    let source_ips = env
        .new_object_array(len, "java/lang/String", JObject::null())
        .map_err(jni_error)?;
    let destination_ips = env
        .new_object_array(len, "java/lang/String", JObject::null())
        .map_err(jni_error)?;
    // 本机地址对所有连接都一样，用同一个字符串填满这一列
    let source_ip = env.new_string(TUN_ADDRESS).map_err(jni_error)?;
    for (index, key) in keys.iter().enumerate() {
        let index = jint::try_from(index).map_err(|_| "一次查询的连接太多".to_owned())?;
        let proto = if key.network == "tcp" {
            PROTO_TCP
        } else {
            PROTO_UDP
        };
        env.set_int_array_region(&protos, index, &[proto])
            .map_err(jni_error)?;
        env.set_int_array_region(&source_ports, index, &[jint::from(key.source_port)])
            .map_err(jni_error)?;
        env.set_int_array_region(
            &destination_ports,
            index,
            &[jint::from(key.destination_port)],
        )
        .map_err(jni_error)?;
        env.set_object_array_element(&source_ips, index, &source_ip)
            .map_err(jni_error)?;
        let destination = env.new_string(&key.destination_ip).map_err(jni_error)?;
        env.set_object_array_element(&destination_ips, index, &destination)
            .map_err(jni_error)?;
        // 每条连接一个本地引用，几百条会撞上本地引用表上限：塞进数组就立刻还掉
        env.delete_local_ref(destination).map_err(jni_error)?;
    }
    env.delete_local_ref(source_ip).map_err(jni_error)?;

    let names = env
        .call_static_method(
            class,
            "resolve",
            RESOLVE_SIG,
            &[
                JValue::Object(&protos),
                JValue::Object(&source_ips),
                JValue::Object(&source_ports),
                JValue::Object(&destination_ips),
                JValue::Object(&destination_ports),
            ],
        )
        .map_err(jni_error)?;
    let array = names.l().map_err(jni_error)?;
    if array.as_raw().is_null() {
        return Ok(vec![None; keys.len()]);
    }
    let array = JObjectArray::from(array);
    let len = env.get_array_length(&array).map_err(jni_error)?;
    let mut out = Vec::with_capacity(keys.len());
    for index in 0..len {
        let item = env
            .get_object_array_element(&array, index)
            .map_err(jni_error)?;
        if item.as_raw().is_null() {
            out.push(None);
            continue;
        }
        let text = JString::from(item);
        let name = match env.get_string(&text) {
            Ok(name) => String::from(name).trim().to_owned(),
            Err(e) => {
                tracing::warn!(error = %e, "读取应用名失败");
                String::new()
            }
        };
        env.delete_local_ref(text).map_err(jni_error)?;
        out.push((!name.is_empty()).then_some(name));
    }
    Ok(out)
}

fn jni_error(e: jni::errors::Error) -> String {
    format!("JNI 调用失败：{e}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn query(port: u16) -> ConnOwnerQuery {
        ConnOwnerQuery {
            network: "tcp".into(),
            source_port: port,
            destination_ip: "1.2.3.4".into(),
            destination_port: 443,
        }
    }

    #[test]
    fn cache_entries_expire_after_the_ttl() {
        let cache = OwnerCache::default();
        let key = query(1234);
        let old = Instant::now() - CACHE_TTL - Duration::from_secs(1);
        cache
            .lock()
            .insert(key.clone(), (old, Some("旧条目".into())));
        // 过期条目在下次查询时清掉；没有 JavaVM 时新查询只会得到 None，也不会写回缓存
        assert_eq!(cache.resolve(std::slice::from_ref(&key)), [None]);
        assert!(cache.lock().get(&key).is_none(), "查不到的条目不入缓存");
    }

    #[test]
    fn repeated_keys_are_collapsed_and_cached_by_key() {
        let cache = OwnerCache::default();
        let key = query(4321);
        // 预先放一个新鲜条目：同一条连接查两次都直接命中，不会走 JNI
        cache.lock().insert(
            key.clone(),
            (Instant::now(), Some("com.android.chrome".into())),
        );
        let out = cache.resolve(&[key.clone(), key]);
        assert_eq!(
            out,
            [
                Some("com.android.chrome".to_owned()),
                Some("com.android.chrome".to_owned())
            ]
        );
    }

    #[test]
    fn empty_input_is_a_noop() {
        let cache = OwnerCache::default();
        assert!(cache.resolve(&[]).is_empty());
    }
}
