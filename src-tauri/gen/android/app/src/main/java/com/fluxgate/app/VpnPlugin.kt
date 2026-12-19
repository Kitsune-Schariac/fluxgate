package com.fluxgate.app

import android.app.Activity
import android.content.Intent
import android.net.VpnService
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

/**
 * Rust → Kotlin 的应用内 Tauri 插件（`register_android_plugin`）。
 *
 * PluginManager 是进程级单例，插件实例跨 Activity 存活，但构造时拿到的是第一个 Activity。
 * 需要 Activity 的场景（VPN 授权弹框）交给 `startActivityForResult`，由它按当前 Activity 启动。
 * 命令名与 Rust 侧 `call_vpn_plugin` 里的字符串一致，用 snake_case。
 */
@TauriPlugin
class VpnPlugin(private val activity: Activity) : Plugin(activity) {
    private val app = activity.applicationContext

    /** 需要授权时弹系统对话框，结果经 `onPrepared` 回传；已经授权过直接 granted。 */
    @Command
    fun vpn_prepare(invoke: Invoke) {
        val intent = VpnService.prepare(app)
        if (intent == null) {
            invoke.resolve(JSObject().put("granted", true))
        } else {
            startActivityForResult(invoke, intent, "onPrepared")
        }
    }

    @ActivityCallback
    fun onPrepared(invoke: Invoke, result: ActivityResult) {
        invoke.resolve(JSObject().put("granted", result.resultCode == Activity.RESULT_OK))
    }

    /**
     * 拉起前台服务。分应用设置和 IPv6 开关随 Intent 传给服务；服务只读这一份，
     * 不自己查数据库（设置的存储和校验在 Rust）。
     */
    @Command
    fun vpn_connect(invoke: Invoke) {
        val args = invoke.getArgs()
        val perApp = args.optJSONObject("perApp")?.toString() ?: "{\"mode\":\"off\"}"
        val ipv6 = args.optBoolean("ipv6", false)
        val intent = Intent(app, FluxVpnService::class.java)
            .setAction(FluxVpnService.ACTION_START)
            .putExtra(FluxVpnService.EXTRA_PER_APP, perApp)
            .putExtra(FluxVpnService.EXTRA_IPV6, ipv6)
        app.startForegroundService(intent)
        invoke.resolve(JSObject().put("started", true))
    }

    /** Rust 已经先停好内核、关掉 fd，这里只让服务自己走停止流程（stopForeground + stopSelf）。 */
    @Command
    fun vpn_disconnect(invoke: Invoke) {
        // 用 ACTION_STOP 而不是 stopService：establish 可能还在进行，服务要能看到「已要求停止」
        app.startService(
            Intent(app, FluxVpnService::class.java).setAction(FluxVpnService.ACTION_STOP),
        )
        invoke.resolve(JSObject().put("stopped", true))
    }

    /** 服务是否在跑 + 最近一次失败原因。内核 pid 走现有的 `get_core_status`。 */
    @Command
    fun vpn_state(invoke: Invoke) {
        val out = JSObject()
        out.put("running", FluxVpnService.running)
        FluxVpnService.lastError?.let { out.put("error", it) }
        invoke.resolve(out)
    }
}
