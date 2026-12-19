//! Android 专属：内核托管方的占位实现和 Kotlin → Rust 的 JNI 入口。
//!
//! R1 只做工程与构建：`AndroidPlatform` 还启动不了内核（所有操作返回错误，`backend()` 是 `Unavailable`），
//! 只保证 APK 能编出来、打开以后核心能起来、界面能显示。VPN 服务、内核子进程、控制口和命令在 R2 补齐。
//! unsafe 只出现在这个模块里（照桌面 `win32.rs` 的先例）。

#![allow(unsafe_code)]

use std::path::PathBuf;
use std::sync::OnceLock;

use fluxgate_core::core::Backend;
use fluxgate_core::core::api::Endpoint;
use fluxgate_core::error::{AppError, AppResult};
use fluxgate_core::{Core, Platform, SysProxyOp};
use futures_util::future::BoxFuture;
use jni::JNIEnv;
use jni::objects::{JClass, JString};
use svc_proto::CoreState;

/// Kotlin `MainActivity.onCreate` 在 Tauri 初始化之前交过来的 `Context.filesDir`。
///
/// 必须等于 Kotlin 的 `filesDir`：VpnService、内核和核心共用这一个目录（父任务 design §2）。
/// 选这条取法而不是在 Rust 里经 `ndk_context` 调 JNI，是因为 setup 跑在 `ProcessLifecycleOwner`
/// 的回调里，路径由 Kotlin 主动交过来更直接，也不需要依赖 so 之外的上下文对象。
static FILES_DIR: OnceLock<PathBuf> = OnceLock::new();

/// R2 之前所有内核操作都返回它，CoreManager 会把内核状态标成故障，界面照常显示。
const NOT_READY: &str = "Android 内核托管尚未实现";

/// 数据目录。setup 里拿不到就是 bug（Kotlin 没在 Tauri 初始化之前调 `nativeInit`），
/// 不回退到 Tauri 的路径 API：那会落在一个系统分配的缓存目录，服务重启后就对不上了。
pub fn data_dir() -> AppResult<PathBuf> {
    FILES_DIR
        .get()
        .cloned()
        .ok_or_else(|| AppError::Internal("Kotlin 没有在初始化之前传入 filesDir".into()))
}

/// R1 的占位：还没有 TUN fd，也没有内核子进程。
#[derive(Default)]
pub struct AndroidPlatform;

impl Platform for AndroidPlatform {
    fn backend(&self) -> Backend {
        Backend::Unavailable
    }

    fn ensure_connected(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Err(NOT_READY.to_owned()) })
    }

    fn ping(&self) -> BoxFuture<'_, Result<CoreState, String>> {
        Box::pin(async { Err(NOT_READY.to_owned()) })
    }

    fn endpoint(&self) -> BoxFuture<'_, Result<Endpoint, String>> {
        Box::pin(async { Err(NOT_READY.to_owned()) })
    }

    fn apply_config(&self, _yaml: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Err(NOT_READY.to_owned()) })
    }

    fn start_core(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Err(NOT_READY.to_owned()) })
    }

    fn restart_core(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Err(NOT_READY.to_owned()) })
    }

    /// Android 没有系统代理，和 design §4 的最终实现一致。
    fn system_proxy(&self, _core: &Core, _op: SysProxyOp) -> AppResult<()> {
        Ok(())
    }

    /// 出站网卡由系统默认路由决定，内核配置里也不写 `interface-name`。
    fn detect_outbound_interface(&self, _tun_device: &str) -> Option<String> {
        None
    }
}

/// Kotlin `NativeBridge.nativeInit(filesDir)`：Activity 每次创建都会调，数据目录只认第一次。
///
/// 函数名里的 `com_fluxgate_app` 必须和 `tauri.android.conf.json` 的 identifier 一致。
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_fluxgate_app_NativeBridge_nativeInit(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    files_dir: JString<'_>,
) {
    let Ok(dir) = env.get_string(&files_dir) else {
        tracing::error!("读取 Kotlin 传入的 filesDir 失败");
        return;
    };
    let dir = PathBuf::from(String::from(dir));
    tracing::info!(dir = %dir.display(), "Android 数据目录");
    let _ = FILES_DIR.set(dir);
}
