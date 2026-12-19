package com.fluxgate.app

import android.os.Bundle
import android.util.Log
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    // 数据目录必须是最早一批交给 Rust 的东西：Tauri 的 main 跑在 ProcessLifecycleOwner 回调里，
    // 已经晚于 so 加载、早于 Rust setup；Activity 重建时再调一次，Rust 只认第一次
    NativeBridge.nativeInit(filesDir.absolutePath, applicationInfo.nativeLibraryDir ?: "")
    Log.i("FluxGate", "MainActivity.onCreate id=$id restored=${savedInstanceState != null}")
    // Activity 被回收后 wry 删掉了它的 webview；Rust 发现 Tauri 还在、main 窗口没了就重建
    NativeBridge.nativeOnActivityCreated()
  }
}
