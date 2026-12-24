//! Android 专属：内核托管方、Kotlin → Rust 的 JNI 入口、VPN 插件注册（fg-android-runtime R2）。
//!
//! 进程模型（父任务 design §2）：核心是进程内单例，Tauri 只是随时可能被回收的视图；
//! VpnService 建好 TUN 后经 JNI 把 fd 交给这里的 `AndroidPlatform`，由它监管 mihomo 子进程。
//! unsafe 只出现在 `kernel.rs` 里（照桌面 `win32.rs` 的先例）。
//!
//! 本文件的 JNI 导出函数顶部的 `#[unsafe(no_mangle)]` 在 Rust 2024 里算 unsafe 属性，
//! `unsafe_code` lint 会连它一起报，所以每个导出函数各自 `#[allow(unsafe_code)]`；本文件没有任何 unsafe 块。

pub mod commands;
mod kernel;
mod owners;
mod platform;

pub use platform::AndroidPlatform;

use std::path::PathBuf;
use std::sync::{Arc, LazyLock, Mutex, OnceLock, PoisonError};
use std::time::Duration;

use fluxgate_core::core::{CoreManager, Mode, SettingsPatch, api};
use fluxgate_core::engine::EngineManager;
use fluxgate_core::error::{AppError, AppResult};
use fluxgate_core::runtime;
use jni::objects::{GlobalRef, JClass, JString, JValue};
use jni::sys::{jboolean, jint, jlong};
use jni::{JNIEnv, JavaVM};
use tauri::plugin::PluginHandle;
use tauri::{AppHandle, Emitter, Manager, Wry};
use tokio::sync::watch;

/// Kotlin `NativeBridge.nativeInit` 在 Tauri 初始化之前交过来的 `Context.filesDir`。
///
/// 必须等于 Kotlin 的 `filesDir`：VpnService、内核和核心共用这一个目录（父任务 design §2）。
/// 选这条取法而不是在 Rust 里经 `ndk_context` 调 JNI，是因为 setup 跑在 `ProcessLifecycleOwner`
/// 的回调里，路径由 Kotlin 主动交过来更直接，也不需要依赖 so 之外的上下文对象。
static FILES_DIR: OnceLock<PathBuf> = OnceLock::new();
/// 内核可执行文件所在目录（`applicationInfo.nativeLibraryDir`）：Android 10 起只有这里的文件能 exec。
static NATIVE_LIB_DIR: OnceLock<PathBuf> = OnceLock::new();
/// Tauri 的 AppHandle。Activity 重建时要用它重建窗口（spike V1）。
static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();
/// 重建主窗口一次只做一个
static REBUILD: Mutex<()> = Mutex::new(());
/// 等旧窗口除名：每 50ms 看一次，最多约 3 秒
const REBUILD_INTERVAL: Duration = Duration::from_millis(50);
const REBUILD_ATTEMPTS: u32 = 60;
/// VpnService 回调没有 Tauri 参数，只能通过这个单例找到托管方。
static PLATFORM: OnceLock<Arc<AndroidPlatform>> = OnceLock::new();
/// Kotlin 的 `FluxVpnService` 类：后台线程找不到应用自己的类，在 `nativeInit`（主线程）里存下来。
static SERVICE_CLASS: OnceLock<(JavaVM, GlobalRef)> = OnceLock::new();
/// 屏幕是否亮着，默认亮屏。引擎自己也记了一份，这份是给 [`watch_rate`] 等变化用的
static SCREEN_ON: LazyLock<watch::Sender<bool>> = LazyLock::new(|| watch::Sender::new(true));
/// 速率订阅断开（内核重启、VPN 断开）后隔多久再连
const RATE_RECONNECT: Duration = Duration::from_secs(1);
/// 「用 FluxGate 打开」收到的配置文本（design §7）：Kotlin 在后台读好文件后交过来，
/// 前端启动 / 回到前台时取走。Err 是读取失败（读不了、超过 16 MiB），前端直接提示。
static PENDING_IMPORT: Mutex<Option<Result<String, String>>> = Mutex::new(None);

pub fn set_pending_import(value: Result<String, String>) {
    let mut slot = PENDING_IMPORT
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    *slot = Some(value);
}

/// 取走待导入：一次只给一份，取完就清，避免每次回到前台都重复弹确认框。
pub fn take_pending_import() -> Option<Result<String, String>> {
    PENDING_IMPORT
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .take()
}

/// Kotlin 插件命令的句柄。插件名 `fluxvpn` 与 `vpn_plugin()` 一致。
pub struct VpnPluginHandle(pub PluginHandle<Wry>);

pub fn data_dir() -> AppResult<PathBuf> {
    FILES_DIR
        .get()
        .cloned()
        .ok_or_else(|| AppError::Internal("Kotlin 没有在初始化之前传入 filesDir".into()))
}

pub fn native_lib_dir() -> AppResult<PathBuf> {
    NATIVE_LIB_DIR
        .get()
        .cloned()
        .ok_or_else(|| AppError::Internal("Kotlin 没有在初始化之前传入 nativeLibraryDir".into()))
}

/// setup 里调用一次：JNI 回调和命令都靠这两个单例。
pub fn init(app: &AppHandle, platform: Arc<AndroidPlatform>) {
    let _ = APP_HANDLE.set(app.clone());
    let _ = PLATFORM.set(platform);
}

pub fn platform() -> Option<&'static Arc<AndroidPlatform>> {
    PLATFORM.get()
}

/// 内联 Tauri 插件：Kotlin 侧 `com.fluxgate.app.VpnPlugin`。
pub fn vpn_plugin() -> tauri::plugin::TauriPlugin<Wry> {
    tauri::plugin::Builder::new("fluxvpn")
        .setup(|app, api| {
            let handle = api.register_android_plugin("com.fluxgate.app", "VpnPlugin")?;
            app.manage(VpnPluginHandle(handle));
            Ok(())
        })
        .build()
}

/// 调 Kotlin 插件命令。命令名与 `VpnPlugin.kt` 里 `@Command` 的函数名一致（snake_case）。
pub async fn call_vpn_plugin<T: serde::de::DeserializeOwned>(
    app: &AppHandle,
    command: &str,
    payload: serde_json::Value,
) -> Result<T, String> {
    let handle = app.state::<VpnPluginHandle>();
    handle
        .0
        .run_mobile_plugin_async::<T>(command, payload)
        .await
        .map_err(|e| format!("调用 Android VPN 插件失败：{e}"))
}

fn jstring(env: &mut JNIEnv<'_>, value: &JString<'_>) -> Option<String> {
    match env.get_string(value) {
        Ok(s) => Some(String::from(s)),
        Err(e) => {
            tracing::error!(error = %e, "读取 Kotlin 传入的字符串失败");
            None
        }
    }
}

/// `NativeBridge.nativeInit(filesDir, nativeLibraryDir)`：Activity 每次创建都会调，只认第一次。
///
/// 函数名里的 `com_fluxgate_app` 必须和 `tauri.android.conf.json` 的 identifier 一致。
#[allow(unsafe_code)] // 只为 `#[unsafe(no_mangle)]` 这个 unsafe 属性，函数体没有 unsafe
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_fluxgate_app_NativeBridge_nativeInit(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    files_dir: JString<'_>,
    native_lib_dir: JString<'_>,
) {
    let (Some(files), Some(libs)) = (
        jstring(&mut env, &files_dir),
        jstring(&mut env, &native_lib_dir),
    ) else {
        return;
    };
    let files = PathBuf::from(files);
    tracing::info!(dir = %files.display(), "Android 数据目录");
    let _ = FILES_DIR.set(files);
    let _ = NATIVE_LIB_DIR.set(PathBuf::from(libs));
    // 后台线程不能 `FindClass` 应用自己的类：趁现在在主线程把 OwnerResolver 和 JavaVM 存下来（V5）
    if let Err(e) = owners::init(&mut env) {
        tracing::error!(error = %e, "初始化连接归属查询失败");
    }
    if SERVICE_CLASS.get().is_none() {
        let class = env
            .find_class("com/fluxgate/app/FluxVpnService")
            .and_then(|class| env.new_global_ref(class))
            .and_then(|class| Ok((env.get_java_vm()?, class)));
        match class {
            Ok(class) => {
                let _ = SERVICE_CLASS.set(class);
            }
            Err(e) => tracing::error!(error = %e, "初始化通知速率失败"),
        }
    }
}

/// `MainActivity.onCreate` 在 Tauri 初始化之后（Activity 重建时）通知这里。
///
/// 首次启动时 AppHandle 还是空的，窗口由 Tauri setup 的 `show_main_window` 建。
/// Activity 被回收后 wry 删掉了它的 webview，不重建就是白屏（spike V1）。
///
/// 旧窗口的销毁事件要经过 Tauri 的事件循环，这里可能比它先到：直接看窗口在不在会误以为不用建。
/// 所以放到单独的线程上等它除名再建；一直在就说明窗口本来就好好的（比如转屏重建），什么都不做。
#[allow(unsafe_code)] // 只为 `#[unsafe(no_mangle)]` 这个 unsafe 属性，函数体没有 unsafe
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_fluxgate_app_NativeBridge_nativeOnActivityCreated(
    _env: JNIEnv<'_>,
    _class: JClass<'_>,
) {
    let Some(app) = APP_HANDLE.get() else {
        return;
    };
    tracing::info!("Activity 已创建，检查主窗口");
    std::thread::spawn(move || {
        // 两次通知可能挨得很近：排队，后一个会看到前一个建好的窗口
        let _guard = REBUILD.lock().unwrap_or_else(PoisonError::into_inner);
        for _ in 0..REBUILD_ATTEMPTS {
            if app.get_webview_window(crate::MAIN_WINDOW).is_none() {
                tracing::info!("主窗口不在，重建");
                crate::show_main_window(app);
                return;
            }
            std::thread::sleep(REBUILD_INTERVAL);
        }
    });
}

/// `FluxVpnService` 建好 TUN 后把 fd 交过来。只记状态立即返回，不在 Kotlin 主线程上等内核。
#[allow(unsafe_code)] // 只为 `#[unsafe(no_mangle)]` 这个 unsafe 属性，函数体没有 unsafe
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_fluxgate_app_NativeBridge_nativeOnTun(
    _env: JNIEnv<'_>,
    _class: JClass<'_>,
    fd: jint,
) {
    match platform() {
        Some(platform) => platform.on_tun(fd),
        None => {
            // 核心还没起来：这个 fd 没人接管，按所有权还回来关掉，避免泄漏
            tracing::error!(fd, "收到 TUN fd 但核心尚未初始化，已关闭");
            drop(kernel::adopt_fd(fd));
        }
    }
}

/// VPN 断开 / 权限被收回。投到 tokio 上停内核、关 fd，不阻塞 Kotlin 主线程。
#[allow(unsafe_code)] // 只为 `#[unsafe(no_mangle)]` 这个 unsafe 属性，函数体没有 unsafe
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_fluxgate_app_NativeBridge_nativeOnTunClosed(
    _env: JNIEnv<'_>,
    _class: JClass<'_>,
) {
    if let Some(platform) = platform() {
        platform.on_tun_closed();
    }
}

/// `NativeBridge.nativeOnScreen(on)`：服务的熄屏 / 亮屏广播（M9）。
///
/// 只改两个布尔，只做内存操作，可以在 Kotlin 主线程上直接跑。
#[allow(unsafe_code)] // 只为 `#[unsafe(no_mangle)]` 这个 unsafe 属性，函数体没有 unsafe
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_fluxgate_app_NativeBridge_nativeOnScreen(
    _env: JNIEnv<'_>,
    _class: JClass<'_>,
    on: jboolean,
) {
    SCREEN_ON.send_replace(on != 0);
    if let Some(app) = APP_HANDLE.get() {
        app.state::<Arc<EngineManager>>().set_screen(on != 0);
    }
}

/// `NativeBridge.nativeSetMode(mode)`：通知栏「切换模式」按钮回到 Rust 改设置。
///
/// 设置变更要重新编译、下发配置并热重载内核，所以投到 tokio 上，不在 Kotlin 主线程上等。
#[allow(unsafe_code)] // 只为 `#[unsafe(no_mangle)]` 这个 unsafe 属性，函数体没有 unsafe
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_fluxgate_app_NativeBridge_nativeSetMode(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    mode: JString<'_>,
) {
    let Some(mode) = jstring(&mut env, &mode) else {
        return;
    };
    let Ok(mode) = serde_json::from_value::<Mode>(serde_json::Value::String(mode)) else {
        tracing::warn!("通知栏传来的出站模式不认识");
        return;
    };
    let Some(app) = APP_HANDLE.get() else {
        return;
    };
    let core = app.state::<Arc<CoreManager>>().inner().clone();
    runtime().spawn(async move {
        let patch = SettingsPatch {
            mode: Some(mode),
            ..SettingsPatch::default()
        };
        if let Err(e) = core.update_settings(patch).await {
            tracing::warn!(error = %e, "通知栏切换出站模式失败");
        }
    });
}

/// 出站模式变化后刷新通知栏（父任务 design §7）：订阅内核状态，`mode` 变了就告诉 Kotlin。
///
/// 界面里改设置、通知栏按钮触发都走这里，Kotlin 不用自己猜当前模式。
pub fn watch_mode(app: &AppHandle, core: &Arc<CoreManager>) {
    let app = app.clone();
    let mut rx = core.subscribe_status();
    runtime().spawn(async move {
        let mut last = None;
        loop {
            let mode = rx.borrow_and_update().clone().settings.mode;
            if last != Some(mode) {
                last = Some(mode);
                if let Err(e) = call_vpn_plugin::<serde_json::Value>(
                    &app,
                    "vpn_notify",
                    serde_json::json!({ "mode": mode }),
                )
                .await
                {
                    // 服务没在跑、插件还没就绪时会失败，不影响别的东西
                    tracing::debug!(error = %e, "刷新 VPN 通知失败");
                }
            }
            if rx.changed().await.is_err() {
                break;
            }
        }
    });
}

/// 通知里的实时速率：亮屏期间订阅内核的 `/traffic`（每秒一条），逐条交给 Kotlin。
///
/// 不复用概览页那份订阅，它只在页面打开时存在，而通知在应用划掉之后还要更新。
/// 熄屏就断开：没人看，每秒唤醒一次白费电。
pub fn watch_rate(core: &Arc<CoreManager>) {
    let core = Arc::clone(core);
    let mut screen = SCREEN_ON.subscribe();
    runtime().spawn(async move {
        loop {
            // 发送端是静态变量，不会关闭；真关了也只是不再更新
            if screen.wait_for(|on| *on).await.is_err() {
                break;
            }
            if let Some(ep) = core.endpoint().await {
                tokio::select! {
                    _ = api::stream_traffic(&ep, |rate| notify_rate(rate.up, rate.down)) => {}
                    _ = screen.wait_for(|on| !*on) => {}
                }
                // 内核断开后不会再有新的一条，不归零就会一直显示断开前的速率
                notify_rate(0, 0);
            }
            tokio::time::sleep(RATE_RECONNECT).await;
        }
    });
}

/// 直接走 JNI 而不是插件命令：插件命令要经过 Activity 的事件循环，应用被划掉后不一定有人处理。
fn notify_rate(up: u64, down: u64) {
    let Some((vm, class)) = SERVICE_CLASS.get() else {
        return;
    };
    let mut env = match vm.attach_current_thread() {
        Ok(env) => env,
        Err(e) => {
            tracing::debug!(error = %e, "附加到 Java 线程失败");
            return;
        }
    };
    let args = [up, down].map(|v| JValue::Long(jlong::try_from(v).unwrap_or(jlong::MAX)));
    if let Err(e) = env.call_static_method(class, "updateRate", "(JJ)V", &args) {
        // jni-rs 只报错不清理：异常挂在当前线程上的话，下一次 JNI 调用会直接失败
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_clear();
        }
        tracing::debug!(error = %e, "刷新通知里的速率失败");
    }
}

/// 服务里的失败（授权被撤销、`establish` 返回 null、被别的 VPN 抢占）走这里告诉界面。
#[allow(unsafe_code)] // 只为 `#[unsafe(no_mangle)]` 这个 unsafe 属性，函数体没有 unsafe
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_fluxgate_app_NativeBridge_nativeOnVpnError(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    message: JString<'_>,
) {
    let Some(message) = jstring(&mut env, &message) else {
        return;
    };
    tracing::warn!(error = %message, "VPN 服务报告错误");
    if let Some(app) = APP_HANDLE.get() {
        let _ = app.emit("vpn-error", message);
    }
}

/// `NativeBridge.nativeSetPendingImport(text)`：分享 / 打开进来的配置读好了，交给 Rust 等前端来取。
///
/// 由 Kotlin 后台线程调用；这里只写一个 Mutex，不做 IO，也不会回调 Kotlin。
#[allow(unsafe_code)] // 只为 `#[unsafe(no_mangle)]` 这个 unsafe 属性，函数体没有 unsafe
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_fluxgate_app_NativeBridge_nativeSetPendingImport(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    text: JString<'_>,
) {
    if let Some(text) = jstring(&mut env, &text) {
        set_pending_import(Ok(text));
    }
}

/// `NativeBridge.nativeSetPendingImportError(message)`：读不了文件或超过 16 MiB，前端直接提示。
#[allow(unsafe_code)] // 只为 `#[unsafe(no_mangle)]` 这个 unsafe 属性，函数体没有 unsafe
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_fluxgate_app_NativeBridge_nativeSetPendingImportError(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    message: JString<'_>,
) {
    if let Some(message) = jstring(&mut env, &message) {
        tracing::warn!(error = %message, "读取分享进来的配置失败");
        set_pending_import(Err(message));
    }
}
