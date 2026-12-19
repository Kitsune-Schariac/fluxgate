package com.fluxgate.app

import android.os.Bundle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    // Tauri 的 main 跑在 ProcessLifecycleOwner 的回调里（第一次 onStart 之后），这里已经晚于 so 加载、
    // 早于 Rust setup，正好把数据目录交过去（父任务 design §2）。Activity 重建时会再调一次，Rust 只认第一次
    NativeBridge.nativeInit(filesDir.absolutePath)
  }
}
