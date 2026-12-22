package com.fluxgate.app

/**
 * Kotlin → Rust 的 JNI 入口。
 *
 * 不自己 System.loadLibrary：Tauri 的 WryActivity.onCreate 里已经加载过 so。
 * 调用方：MainActivity（初始化 / Activity 重建）、FluxVpnService（TUN fd / 错误 / 熄屏）、
 * 通知栏动作（切换模式）。对应的 Rust 函数在 `src-tauri/src/android/mod.rs`，
 * 函数名带 `Java_com_fluxgate_app_NativeBridge_` 前缀。
 */
object NativeBridge {
    /** 在 Tauri 初始化之前把两个目录交给 Rust：核心、内核和 VpnService 共用同一个 filesDir。 */
    @JvmStatic external fun nativeInit(filesDir: String, nativeLibraryDir: String)

    /** 有 Activity 在等窗口时通知 Rust：Tauri 还活着但窗口随旧 Activity 没了，需要重建主窗口。立即返回。 */
    @JvmStatic external fun nativeOnActivityCreated()

    /** detachFd() 之后 fd 的所有权交给 Rust；这个函数只记状态，不在主线程等内核。 */
    @JvmStatic external fun nativeOnTun(fd: Int)

    /** VPN 断开 / 权限被收回：Rust 停内核并关闭 fd。幂等。 */
    @JvmStatic external fun nativeOnTunClosed()

    /** 服务里的失败原因，经 Rust 推给界面（`vpn-error` 事件）。 */
    @JvmStatic external fun nativeOnVpnError(message: String)

    /** 熄屏 / 亮屏：引擎据此把探测降频（M9）。只改一个布尔，不会阻塞。 */
    @JvmStatic external fun nativeOnScreen(on: Boolean)

    /** 通知栏「切换模式」：真正的设置变更在 Rust 里做（要重新编译并下发配置）。 */
    @JvmStatic external fun nativeSetMode(mode: String)

    /** 「用 FluxGate 打开」/ 系统分享进来的配置文本，交给 Rust 等待前端来取（design §7）。 */
    @JvmStatic external fun nativeSetPendingImport(text: String)

    /** 读不了或超过 16 MiB：前端直接弹错误，不进入导入确认。 */
    @JvmStatic external fun nativeSetPendingImportError(message: String)
}
