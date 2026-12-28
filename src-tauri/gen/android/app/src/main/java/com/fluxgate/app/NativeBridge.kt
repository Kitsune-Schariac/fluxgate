package com.fluxgate.app

/**
 * Kotlin → Rust 的 JNI 入口。
 *
 * 自己加载 so：从控制中心连接时没有 Activity，WryActivity 不会替我们加载；重复加载是空操作。
 * 调用方：MainActivity（初始化 / Activity 重建）、FluxVpnService（初始化 / TUN fd / 错误 / 熄屏）、
 * 通知栏动作（切换模式）。对应的 Rust 函数在 `src-tauri/src/android/mod.rs`，
 * 函数名带 `Java_com_fluxgate_app_NativeBridge_` 前缀。
 */
object NativeBridge {
    init {
        System.loadLibrary("fluxgate_lib")
    }

    /** 在核心启动之前把两个目录交给 Rust：核心、内核和 VpnService 共用同一个 filesDir。只认第一次。 */
    @JvmStatic external fun nativeInit(filesDir: String, nativeLibraryDir: String)

    /** 有 Activity 在等窗口时通知 Rust：Tauri 还活着但窗口随旧 Activity 没了，需要重建主窗口。立即返回。 */
    @JvmStatic external fun nativeOnActivityCreated()

    /**
     * 不经界面连接时取连接设置（perApp / ipv6 / mode 的 JSON，失败时是 error），核心没启动会先启动。
     * 会读库、等锁，只能在后台线程调。
     */
    @JvmStatic external fun nativePrepareConnect(): String?

    /** detachFd() 之后 fd 的所有权交给 Rust；这个函数只记状态，不在主线程等内核。 */
    @JvmStatic external fun nativeOnTun(fd: Int)

    /** VPN 断开 / 权限被收回：Rust 停内核并关闭 fd。幂等。 */
    @JvmStatic external fun nativeOnTunClosed()

    /** 服务里的失败原因，经 Rust 推给界面（`vpn-error` 事件）。 */
    @JvmStatic external fun nativeOnVpnError(message: String)

    /** 熄屏 / 亮屏：引擎据此把探测降频（M9）。只改一个布尔，不会阻塞。 */
    @JvmStatic external fun nativeOnScreen(on: Boolean)

    /** 底层网络换了（Wi-Fi ↔ 流量）：组网立即重连。只发一个通知，不会阻塞。 */
    @JvmStatic external fun nativeOnNetwork()

    /** 通知栏「切换模式」：真正的设置变更在 Rust 里做（要重新编译并下发配置）。 */
    @JvmStatic external fun nativeSetMode(mode: String)

    /** 「用 FluxGate 打开」/ 系统分享进来的配置文本，交给 Rust 等待前端来取（design §7）。 */
    @JvmStatic external fun nativeSetPendingImport(text: String)

    /** 读不了或超过 16 MiB：前端直接弹错误，不进入导入确认。 */
    @JvmStatic external fun nativeSetPendingImportError(message: String)
}
