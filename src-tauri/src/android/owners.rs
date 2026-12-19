//! 连接归属：内核在 Android 上认不出连接属于哪个应用（V5），这里按连接元数据经 JNI 问 Kotlin。
//!
//! 三级缓存：连接 → 应用名（同一条连接的归属在它存活期间不变）；host → 假 IP（fake-ip 池的分配在
//! 内核存活期间不变）；Kotlin 里再按 UID 缓存应用名。前两级超过 [`CACHE_TTL`] 没被用到就丢：
//! 连接早就关了，键不会再出现，留着只是占内存。
//!
//! fake-ip 连接（design §6）：应用连的是 `198.18.x.x`，内核 `/connections` 里的 `destinationIP`
//! 要么为空（走代理，远端解析），要么是解析后的真实地址（直连），拼不出 `getConnectionOwnerUid`
//! 要的四元组。所以先向内核自己的 `dns.listen` 问一次 host 的 A 记录，拿回应用当时连的假 IP。
//!
//! 调用方在 tokio 的阻塞线程池里执行（`getConnectionOwnerUid` 走 binder，主线程会抛
//! `NetworkOnMainThreadException`）；本模块自己不再往别处投任务。

use std::collections::HashMap;
use std::net::{Ipv4Addr, UdpSocket};
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use jni::objects::{GlobalRef, JObject, JObjectArray, JString, JValue};
use jni::sys::jint;
use jni::{JNIEnv, JavaVM};

use fluxgate_core::ConnOwnerQuery;
use fluxgate_core::dns_query::{build_a_query, parse_a_answer};

/// 缓存条目多久没被再查到就丢
const CACHE_TTL: Duration = Duration::from_secs(600);
/// 问内核 DNS 的超时。本机回环正常是一两毫秒；300ms 没回就当这次查不到
const DNS_TIMEOUT: Duration = Duration::from_millis(300);
/// 一批里最多花多久问 DNS：内核 DNS 没起来时每条都要等满超时，不能让统计采集跟着卡住。
/// 没轮到的下一份快照（一秒后）再问
const DNS_BATCH_BUDGET: Duration = Duration::from_millis(1000);
/// 编译器在 Android 上把 `fake-ip-range` 固定成 `198.18.0.1/16`（`compiler/compile.rs`），
/// 回答不在这个网段说明这个 host 没走 fake-ip，不能拿去查归属
const FAKE_IP_PREFIX: [u8; 2] = [198, 18];
/// 内核的 `metadata.network` 只有这两种；VpnService 里所有连接的本机地址都是 TUN 地址（V5）
const TUN_ADDRESS: &str = "198.18.0.1";
const PROTO_TCP: jint = 6;
const PROTO_UDP: jint = 17;
/// Kotlin `OwnerResolver.resolve(IntArray, Array<String>, IntArray, Array<String>, IntArray)`
const RESOLVE_SIG: &str = "([I[Ljava/lang/String;[I[Ljava/lang/String;[I)[Ljava/lang/String;";

/// 后台线程不能 `FindClass` 应用自己的类：在 `nativeInit`（主线程）里把类引用和 JavaVM 存下来。
static VM: OnceLock<JavaVM> = OnceLock::new();
static RESOLVER: OnceLock<GlobalRef> = OnceLock::new();
/// DNS 查询 ID：只用来确认应答属于这一次查询（上一条超时查询的迟来应答要丢掉）
static QUERY_ID: AtomicU16 = AtomicU16::new(1);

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
struct Cache {
    /// 内核本次实例的 DNS 监听端口。端口变了就说明换了内核（重启核心 / 换 fd）：假 IP 由内核的
    /// fake-ip 池分配，新实例的池子是新的，按 host 记的旧地址全部作废。
    /// 崩溃后自动拉起沿用同一个端口和同一份配置，那种情况靠下面的 TTL 兜底。
    dns_port: Option<u16>,
    /// 连接 → 应用名
    entries: HashMap<ConnOwnerQuery, (Instant, Option<String>)>,
    /// host → 假 IP
    fake_ips: HashMap<String, (Instant, Ipv4Addr)>,
}

impl Cache {
    /// 换内核就清掉假 IP，顺手丢掉过期条目。
    fn sync(&mut self, dns_port: Option<u16>, now: Instant) {
        if self.dns_port != dns_port {
            self.dns_port = dns_port;
            self.fake_ips.clear();
        }
        self.entries
            .retain(|_, (seen, _)| now.duration_since(*seen) < CACHE_TTL);
        self.fake_ips
            .retain(|_, (seen, _)| now.duration_since(*seen) < CACHE_TTL);
    }
}

#[derive(Default)]
pub struct OwnerCache {
    cache: Mutex<Cache>,
}

impl OwnerCache {
    /// 与 `conns` 一一对应。查不到的是 None，调用方按「未知」显示。
    ///
    /// `dns_port` 是内核本次的 `dns.listen` 端口；内核没在跑时是 None，fake-ip 连接只能按未知处理。
    pub fn resolve(&self, conns: &[ConnOwnerQuery], dns_port: Option<u16>) -> Vec<Option<String>> {
        if conns.is_empty() {
            return Vec::new();
        }
        let now = Instant::now();
        let mut out: Vec<Option<String>> = vec![None; conns.len()];
        // 每条连接实际要用的远端地址：fake-ip 连接是问来的假 IP，其余是内核给的 destinationIP
        let mut targets: Vec<Option<String>> = vec![None; conns.len()];
        // host → 这一批里等它那几条连接的下标
        let mut pending: HashMap<String, Vec<usize>> = HashMap::new();
        {
            let mut cache = self.lock();
            cache.sync(dns_port, now);
            for (index, query) in conns.iter().enumerate() {
                if let Some((seen, name)) = cache.entries.get_mut(query) {
                    *seen = now;
                    out[index] = name.clone();
                    continue;
                }
                if query.fake_ip {
                    // 同一个 host 的假 IP 在同一批里只问一次
                    match cache.fake_ips.get(&query.host) {
                        Some((_, ip)) => targets[index] = Some(ip.to_string()),
                        None if !query.host.is_empty() => {
                            pending.entry(query.host.clone()).or_default().push(index);
                        }
                        // host 为空的 fake-ip 连接查不到：`owner_query` 已经挡掉，这里只是兜底
                        None => {}
                    }
                } else if !query.destination_ip.is_empty() {
                    targets[index] = Some(query.destination_ip.clone());
                }
            }
        }

        // DNS 查询是阻塞 IO，不能持锁：放在锁外，问到的结果再回填缓存
        if let Some(port) = dns_port
            && !pending.is_empty()
        {
            let started = Instant::now();
            let mut resolved: Vec<(String, Ipv4Addr)> = Vec::new();
            for host in pending.keys() {
                if started.elapsed() >= DNS_BATCH_BUDGET {
                    break;
                }
                if let Some(ip) = query_fake_ip(port, host) {
                    resolved.push((host.clone(), ip));
                }
            }
            if !resolved.is_empty() {
                let mut cache = self.lock();
                for (host, ip) in resolved {
                    cache.fake_ips.insert(host.clone(), (now, ip));
                    if let Some(indexes) = pending.get(&host) {
                        for index in indexes {
                            targets[*index] = Some(ip.to_string());
                        }
                    }
                }
            }
        }

        // 同一批里同样的查询键只问一次 Kotlin。fake-ip 的键里带 host，假 IP 变了也还是在同一个键下，
        // 所以缓存键不用再拼远端地址
        let mut missing: HashMap<ConnOwnerQuery, (String, Vec<usize>)> = HashMap::new();
        for (index, query) in conns.iter().enumerate() {
            if out[index].is_some() {
                continue;
            }
            let Some(target) = &targets[index] else {
                continue;
            };
            missing
                .entry(query.clone())
                .or_insert_with(|| (target.clone(), Vec::new()))
                .1
                .push(index);
        }
        if missing.is_empty() {
            return out;
        }
        let batch: Vec<(ConnOwnerQuery, String)> = missing
            .iter()
            .map(|(query, (target, _))| (query.clone(), target.clone()))
            .collect();
        let names = query_kotlin(&batch);
        let mut cache = self.lock();
        for ((query, _), name) in batch.into_iter().zip(names) {
            let Some(name) = name else {
                // 查不到（含 JNI 失败）不入缓存：下一份快照再问一次，别把「未知」钉住 10 分钟
                continue;
            };
            if let Some((_, indexes)) = missing.get(&query) {
                for index in indexes {
                    out[*index] = Some(name.clone());
                }
            }
            cache.entries.insert(query, (now, Some(name)));
        }
        out
    }

    fn lock(&self) -> MutexGuard<'_, Cache> {
        // 锁内只有内存读写，中毒只可能来自某次 panic；继续用里面的数据比让归属一直空着好
        self.cache.lock().unwrap_or_else(|p| p.into_inner())
    }
}

/// 向内核的 `dns.listen` 问 host 的 A 记录，返回假 IP。
///
/// 应用当时连的就是这个假 IP：fake-ip 池由内核分配，同一个 host 在内核存活期间拿到同一个地址，
/// 所以用它拼四元组才对得上。超时、畸形应答、回答不在假 IP 网段（这个 host 没走 fake-ip）
/// 都返回 None，调用方按未知处理。
fn query_fake_ip(port: u16, host: &str) -> Option<Ipv4Addr> {
    let id = QUERY_ID.fetch_add(1, Ordering::Relaxed);
    // host 来自内核元数据，拼不成合法查询（空、超长）就跳过
    let query = build_a_query(id, host)?;
    let socket = UdpSocket::bind("127.0.0.1:0").ok()?;
    socket.set_read_timeout(Some(DNS_TIMEOUT)).ok()?;
    // connect 之后只收这个地址发来的包，别的进程伪造的应答进不来
    socket.connect(("127.0.0.1", port)).ok()?;
    socket.send(&query).ok()?;
    let mut buf = [0u8; 512];
    let len = socket.recv(&mut buf).ok()?;
    let ip = parse_a_answer(id, &buf[..len])?;
    let octets = ip.octets();
    if octets[..2] != FAKE_IP_PREFIX {
        tracing::debug!(host, %ip, "DNS 回答不是假 IP，这条连接不按 fake-ip 查");
        return None;
    }
    Some(ip)
}

/// 一次批量交给 Kotlin。任何一步失败都按「查不到」返回，采集和连接页照常跑。
fn query_kotlin(batch: &[(ConnOwnerQuery, String)]) -> Vec<Option<String>> {
    let none = vec![None; batch.len()];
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
    match call_resolve(&mut env, class, batch) {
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
    batch: &[(ConnOwnerQuery, String)],
) -> Result<Vec<Option<String>>, String> {
    let len = jint::try_from(batch.len()).map_err(|_| "一次查询的连接太多".to_owned())?;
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
    for (index, (key, destination_ip)) in batch.iter().enumerate() {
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
        let destination = env.new_string(destination_ip).map_err(jni_error)?;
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
        return Ok(vec![None; batch.len()]);
    }
    let array = JObjectArray::from(array);
    let len = env.get_array_length(&array).map_err(jni_error)?;
    let mut out = Vec::with_capacity(batch.len());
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
            host: String::new(),
            fake_ip: false,
        }
    }

    #[test]
    fn cache_entries_expire_after_the_ttl() {
        let cache = OwnerCache::default();
        let key = query(1234);
        let old = Instant::now() - CACHE_TTL - Duration::from_secs(1);
        cache
            .lock()
            .entries
            .insert(key.clone(), (old, Some("旧条目".into())));
        // 过期条目在下次查询时清掉；没有 JavaVM 时新查询只会得到 None，也不会写回缓存
        assert_eq!(cache.resolve(std::slice::from_ref(&key), None), [None]);
        assert!(
            !cache.lock().entries.contains_key(&key),
            "查不到的条目不入缓存"
        );
    }

    #[test]
    fn repeated_keys_are_collapsed_and_cached_by_key() {
        let cache = OwnerCache::default();
        let key = query(4321);
        // 预先放一个新鲜条目：同一条连接查两次都直接命中，不会走 JNI
        cache.lock().entries.insert(
            key.clone(),
            (Instant::now(), Some("com.android.chrome".into())),
        );
        let out = cache.resolve(&[key.clone(), key], None);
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
        assert!(cache.resolve(&[], None).is_empty());
    }

    #[test]
    fn fake_ips_are_dropped_when_the_kernel_changes() {
        let cache = OwnerCache::default();
        let key = ConnOwnerQuery {
            fake_ip: true,
            host: "example.com".into(),
            destination_ip: String::new(),
            ..query(5555)
        };
        let now = Instant::now();
        // 先把缓存记成同一个内核实例，再放一个假 IP
        cache.lock().sync(Some(4000), now);
        cache
            .lock()
            .fake_ips
            .insert("example.com".into(), (now, Ipv4Addr::new(198, 18, 0, 7)));
        // 端口没变（同一次内核实例）时保留
        assert!(cache.resolve(std::slice::from_ref(&key), Some(4000))[0].is_none());
        assert_eq!(cache.lock().fake_ips.len(), 1);
        // 换端口 = 换了内核：旧假 IP 全部作废
        assert!(cache.resolve(std::slice::from_ref(&key), Some(4001))[0].is_none());
        assert!(cache.lock().fake_ips.is_empty());
    }
}
