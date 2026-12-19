package com.fluxgate.app

/**
 * Kotlin → Rust 的 JNI 入口。
 *
 * 不自己 System.loadLibrary：Tauri 的 WryActivity.onCreate 里已经经 Rust 对象加载过 so。
 * R2 在这里补 nativeOnActivityCreated / nativeOnTun / nativeOnTunClosed 等回调。
 */
object NativeBridge {
  /** 把 Context.filesDir 交给 Rust：核心、内核、VpnService 共用这一个数据目录（父任务 design §2）。 */
  @JvmStatic external fun nativeInit(filesDir: String)
}
