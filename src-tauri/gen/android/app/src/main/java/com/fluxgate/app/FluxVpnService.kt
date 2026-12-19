package com.fluxgate.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.VpnService
import android.os.Build
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * 前台 VpnService：建 TUN、把 fd 交给 Rust，然后由 Rust 拉起并监管 mihomo（父任务 design §2、§4）。
 *
 * 只由界面启动：服务被系统杀掉后返回 START_NOT_STICKY，VPN 随之断开，用户重新打开应用手动连接。
 * 分应用名单和 IPv6 开关由 Rust 经插件命令传进来（R2 分应用固定为关闭）。
 */
class FluxVpnService : VpnService() {
    companion object {
        const val TAG = "FluxGate"
        const val ACTION_START = "com.fluxgate.app.START"
        const val ACTION_STOP = "com.fluxgate.app.STOP"
        const val EXTRA_PER_APP = "per_app"
        const val EXTRA_IPV6 = "ipv6"
        private const val CHANNEL = "vpn"
        private const val NOTIFICATION_ID = 1

        /** 插件 `vpn_state` 读它；服务停止或建接口失败时为 false */
        @Volatile
        var running = false

        /** 最近一次失败原因；成功后清空。插件原样交给 Rust，再经 `vpn-error` 推给界面 */
        @Volatile
        var lastError: String? = null
    }

    // establish / geo 复制都会碰 IO，不能放在主线程
    private val worker = Executors.newSingleThreadExecutor()
    // 服务已经被要求停止：建接口是异步的，期间用户点断开时不能再把 fd 交出去
    @Volatile
    private var stopped = false
    // 建接口进行中：连着点两次「连接」不能建两条 TUN
    @Volatile
    private var establishing = false

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopped = true
                stopVpn("用户断开")
                return START_NOT_STICKY
            }
            else -> {
                if (running || establishing) {
                    Log.i(TAG, "VPN 已在运行或正在建立接口，忽略重复的启动请求")
                    return START_NOT_STICKY
                }
                stopped = false
                establishing = true
                val perApp = intent?.getStringExtra(EXTRA_PER_APP) ?: "{\"mode\":\"off\"}"
                val ipv6 = intent?.getBooleanExtra(EXTRA_IPV6, false) ?: false
                lastError = null
                startForegroundCompat()
                worker.execute {
                    try {
                        establishAndHandOver(perApp, ipv6)
                    } finally {
                        establishing = false
                    }
                }
            }
        }
        // 系统被杀后不要自动拉起：进程没界面时核心不在，VPN 也没有意义（父任务 design §2）
        return START_NOT_STICKY
    }

    override fun onRevoke() {
        // 别的 VPN 抢占，或用户在系统设置里断开
        stopped = true
        fail("VPN 权限已被系统收回或已被其他应用占用")
    }

    override fun onDestroy() {
        stopped = true
        // 用户断开、系统回收都走这里；Rust 侧幂等
        if (running) {
            NativeBridge.nativeOnTunClosed()
        }
        running = false
        worker.shutdown()
        super.onDestroy()
    }

    private fun establishAndHandOver(perAppJson: String, ipv6: Boolean) {
        try {
            // 内核启动前必须能在工作目录看到 geo 数据，否则它可能先联网下载
            GeoAssets.ensure(this)
            val perApp = try {
                JSONObject(perAppJson)
            } catch (e: Exception) {
                Log.w(TAG, "分应用设置不是合法 JSON，按关闭处理", e)
                JSONObject().put("mode", "off")
            }
            val builder = Builder()
                .setSession("FluxGate")
                .setMtu(9000)
                // 地址必须和 mihomo 从 dns.fake-ip-range 推出来的 tun 地址一致（V4）；gvisor 栈靠它做 NAT
                .addAddress("198.18.0.1", 30)
                .addAddress("fdfe:dcba:9876::1", 126)
                .addRoute("0.0.0.0", 0)
                // tun 内地址，由内核的 dns-hijack 接管真正的 DNS 查询
                .addDnsServer("198.18.0.2")
            // ::/0 跟着编译器的 IPv6 开关走：关的时候内核 DNS 不返回 AAAA，两边一致
            if (ipv6) {
                builder.addRoute("::", 0)
            }
            val skipped = JSONArray()
            applyPerApp(builder, perApp, skipped)

            val descriptor = try {
                builder.establish()
            } catch (e: Exception) {
                Log.e(TAG, "establish 失败", e)
                null
            }
            if (descriptor == null) {
                // 授权在弹窗之后被撤销（或在系统设置里关掉了）
                fail("VPN 授权已失效，请重新授权")
                return
            }
            // establish 期间用户已经点断开：接口建出来了也不能再交给内核
            if (stopped) {
                descriptor.close()
                Log.i(TAG, "服务已请求停止，丢弃刚建立的 TUN 接口")
                return
            }
            val fd = descriptor.detachFd()
            running = true
            // 只记状态，内核由 CoreManager 下一轮 tick 拉起；这里不在 Kotlin 主线程上等
            NativeBridge.nativeOnTun(fd)
            Log.i(TAG, "TUN 已建立 fd=$fd mode=${perApp.optString("mode", "off")} skipped=$skipped")
        } catch (e: Exception) {
            Log.e(TAG, "建立 VPN 接口失败", e)
            fail("建立 VPN 接口失败：${e.message ?: e.javaClass.simpleName}")
        }
    }

    /**
     * 父任务 design §5 的落地表。`allow` 预检后为空时必须退回 `off` 的调法：
     * 一个都不加等于全部放行，连内核自己也会进 VPN，出站流量回环进 TUN。
     */
    private fun applyPerApp(builder: Builder, perApp: JSONObject, skipped: JSONArray) {
        val self = packageName
        fun packages(key: String): List<String> {
            val array = perApp.optJSONArray(key) ?: return emptyList()
            return (0 until array.length()).mapNotNull { index ->
                array.optString(index).takeIf { it.isNotEmpty() }
            }
        }

        fun installed(pkg: String): Boolean = try {
            packageManager.getApplicationInfo(pkg, 0)
            true
        } catch (e: PackageManager.NameNotFoundException) {
            false
        }

        when (perApp.optString("mode", "off")) {
            "allow" -> {
                val allowed = packages("allow")
                    .filter { it != self }
                    .filter { pkg ->
                        if (installed(pkg)) {
                            true
                        } else {
                            skipped.put(pkg)
                            false
                        }
                    }
                if (allowed.isEmpty()) {
                    Log.w(TAG, "白名单为空或应用全部未安装，退回「排除自身」")
                    builder.addDisallowedApplication(self)
                } else {
                    allowed.forEach { builder.addAllowedApplication(it) }
                }
            }
            "deny" -> {
                builder.addDisallowedApplication(self)
                packages("deny").filter { it != self }.forEach { pkg ->
                    if (installed(pkg)) builder.addDisallowedApplication(pkg) else skipped.put(pkg)
                }
            }
            else -> builder.addDisallowedApplication(self)
        }
    }

    private fun startForegroundCompat() {
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL, "VPN", NotificationManager.IMPORTANCE_LOW).apply {
                description = "VPN 连接期间常驻的通知"
                setShowBadge(false)
            },
        )
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = Notification.Builder(this, CHANNEL)
            .setContentTitle("FluxGate")
            .setContentText("VPN 已连接")
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentIntent(open)
            .setOngoing(true)
            .build()
        // V8：Android 14+ 必须声明并传入前台服务类型；VPN 用 specialUse，不依赖「已是授权 VPN」的前提
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun fail(message: String) {
        Log.w(TAG, "VPN 服务失败：$message")
        stopped = true
        lastError = message
        // 被收回时 Rust 手里还有 fd 和在跑的内核：先通知它停（幂等），再把 running 置 false，
        // 否则 onDestroy 看到 running 为 false 就不会再通知，内核守着一个失效的 TUN 继续跑
        if (running) {
            NativeBridge.nativeOnTunClosed()
        }
        running = false
        NativeBridge.nativeOnVpnError(message)
        // onRevoke 时服务可能还没 startForeground 过，stopForeground 是空操作
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun stopVpn(reason: String) {
        Log.i(TAG, "停止 VPN：$reason")
        stopped = true
        running = false
        NativeBridge.nativeOnTunClosed()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }
}
