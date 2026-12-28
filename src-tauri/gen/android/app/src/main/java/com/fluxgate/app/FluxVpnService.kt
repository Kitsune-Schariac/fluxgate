package com.fluxgate.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.VpnService
import android.os.Build
import android.os.PowerManager
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale
import java.util.concurrent.Executors

/**
 * 前台 VpnService：建 TUN、把 fd 交给 Rust，然后由 Rust 拉起并监管 mihomo（父任务 design §2、§4）。
 *
 * 由界面或控制中心快捷开关启动：服务被系统杀掉后返回 START_NOT_STICKY，VPN 随之断开，用户手动重连。
 * 分应用名单、IPv6 开关和出站模式的存储与校验都在 Rust：界面启动时随 Intent 传进来，
 * 快捷开关启动时没有界面可传，服务自己向 Rust 要。
 */
class FluxVpnService : VpnService() {
    companion object {
        const val TAG = "FluxGate"
        const val ACTION_START = "com.fluxgate.app.START"
        const val ACTION_STOP = "com.fluxgate.app.STOP"
        const val ACTION_CYCLE_MODE = "com.fluxgate.app.CYCLE_MODE"
        const val ACTION_REESTABLISH = "com.fluxgate.app.REESTABLISH"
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

        /** 当前出站模式（rule / global / direct）。Rust 在设置变化后经 `updateMode` 刷新 */
        @Volatile
        var mode = "rule"

        /** 当前每秒上下行字节，通知标题用 */
        @Volatile
        private var upRate = 0L

        @Volatile
        private var downRate = 0L

        /** 服务实例：刷新通知、快捷开关查连接进度都从这里找 */
        @Volatile
        private var instance: FluxVpnService? = null

        /**
         * 刷新通知和「标记为已停止」互斥：速率从 Rust 的后台线程过来，要是在 stopForeground 之后才
         * notify，会留下一条划不掉、点断开也没反应的通知。
         */
        private val notifyLock = Any()

        /** 已经要求连接、接口还没建好 */
        val connecting: Boolean
            get() = instance?.let { it.establishing && !it.stopped } == true && !running

        /**
         * Rust 的模式变了就经 JNI 调它刷新通知（`src/android/mod.rs` 的 `watch_mode`），改签名要同步改
         * proguard-rules.pro；服务没在跑时只记下模式
         */
        @JvmStatic
        fun updateMode(next: String) {
            mode = next
            refreshNotification()
        }

        /** Rust 每秒经 JNI 调一次（`src/android/mod.rs` 的 `watch_rate`），改签名要同步改 proguard-rules.pro */
        @JvmStatic
        fun updateRate(up: Long, down: Long) {
            // 空闲时一直是 0，没变化就不打扰系统
            if (up == upRate && down == downRate) return
            upRate = up
            downRate = down
            refreshNotification()
        }

        /** 组网允许被其他设备访问：VPN 连着的时候要持唤醒锁 */
        @Volatile
        private var meshAccess = false

        /** Rust 在组网设置变化时经 JNI 调（`src/android/mod.rs` 的 `watch_mesh_access`），改签名要同步改 proguard-rules.pro */
        @JvmStatic
        fun updateMeshAccess(needed: Boolean) {
            meshAccess = needed
            instance?.syncWakeLock()
        }

        private fun refreshNotification() {
            synchronized(notifyLock) {
                val service = instance
                if (running && service != null) {
                    service.getSystemService(NotificationManager::class.java)
                        .notify(NOTIFICATION_ID, service.buildNotification())
                }
            }
        }

        /** 与界面的 `formatBytes` 同一套规则：1024 进制，不到 100 时最多一位小数 */
        private fun formatSpeed(bytesPerSec: Long): String {
            val units = arrayOf("B", "KB", "MB", "GB")
            var value = bytesPerSec.toDouble()
            var unit = 0
            while (value >= 1024 && unit < units.lastIndex) {
                value /= 1024
                unit++
            }
            val number = String.format(Locale.ROOT, if (value >= 100 || unit == 0) "%.0f" else "%.1f", value)
            return "${number.removeSuffix(".0")} ${units[unit]}/s"
        }
    }

    // establish / geo 复制都会碰 IO，不能放在主线程
    private val worker = Executors.newSingleThreadExecutor()
    // 服务已经被要求停止：建接口是异步的，期间用户点断开时不能再把 fd 交出去
    @Volatile
    private var stopped = false
    // 建接口进行中：连着点两次「连接」不能建两条 TUN
    @Volatile
    private var establishing = false
    // 通知的排序时间固定成连接时刻：每秒刷新都用新时间的话，它会不停跳到其他通知前面
    private var connectedAt = 0L

    // 熄屏 / 亮屏要通知引擎降频（M9）：这两个广播只有动态注册的接收方能收到
    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.action) {
                Intent.ACTION_SCREEN_OFF -> NativeBridge.nativeOnScreen(false)
                Intent.ACTION_SCREEN_ON -> NativeBridge.nativeOnScreen(true)
            }
        }
    }

    // 组网允许被访问时，熄屏后也要能收到别的设备发来的连接。不计数：多次 acquire 一次 release 就放掉
    private val wakeLock by lazy {
        getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "FluxGate:mesh")
            .apply { setReferenceCounted(false) }
    }

    /**
     * 按「VPN 在跑 && 允许被访问」持有或释放。running 变化和开关变化之后都要调。
     * 加锁：开关从 Rust 的后台线程过来，和主线程上的断开可能同时到，不能在断开之后又锁上。
     */
    private fun syncWakeLock() {
        synchronized(notifyLock) {
            val needed = running && meshAccess && !stopped
            if (needed == wakeLock.isHeld) return
            // 没有超时：连着多久就要持多久，断开、关开关、服务销毁都会释放
            if (needed) wakeLock.acquire() else wakeLock.release()
            Log.i(TAG, if (needed) "组网允许被访问，已持唤醒锁" else "已释放唤醒锁")
        }
    }

    // 本应用被排除在 VPN 之外，这里看到的默认网络就是底层的 Wi-Fi 或流量
    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        private var current: Network? = null

        override fun onAvailable(network: Network) {
            // 注册后会立刻回调一次当前网络，那不是换网
            val switched = current != null && current != network
            current = network
            if (switched) NativeBridge.nativeOnNetwork()
        }
    }

    override fun onCreate() {
        super.onCreate()
        instance = this
        // 从控制中心启动时没有 MainActivity 先做这件事；下面的 nativeOnScreen 也要求 so 已加载
        NativeBridge.nativeInit(filesDir.absolutePath, applicationInfo.nativeLibraryDir ?: "")
        // 后台线程（Rust 的 JNI 调用）从这里拿 Context 查连接归属
        OwnerResolver.init(this)
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_SCREEN_ON)
        }
        // 两个都是受保护的系统广播，Android 14 起用两参数重载注册是允许的
        registerReceiver(screenReceiver, filter)
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(networkCallback)
        // 服务总是由用户在亮屏状态下拉起，先把引擎的屏幕状态对齐
        NativeBridge.nativeOnScreen(true)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopped = true
                stopVpn("用户断开")
            }
            ACTION_CYCLE_MODE -> cycleMode()
            ACTION_REESTABLISH -> {
                val perApp = intent.getStringExtra(EXTRA_PER_APP) ?: "{\"mode\":\"off\"}"
                val ipv6 = intent.getBooleanExtra(EXTRA_IPV6, false)
                reestablish(perApp, ipv6)
            }
            else -> {
                if (running || establishing) {
                    Log.i(TAG, "VPN 已在运行或正在建立接口，忽略重复的启动请求")
                    return START_NOT_STICKY
                }
                stopped = false
                establishing = true
                val perApp = intent?.getStringExtra(EXTRA_PER_APP)
                val ipv6 = intent?.getBooleanExtra(EXTRA_IPV6, false) ?: false
                lastError = null
                startForegroundCompat()
                FluxTileService.refresh()
                worker.execute {
                    try {
                        // 快捷开关启动的不带设置
                        if (perApp == null) connectWithoutUi() else establishAndHandOver(perApp, ipv6)
                    } finally {
                        establishing = false
                        FluxTileService.refresh()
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
        synchronized(notifyLock) {
            running = false
            instance = null
        }
        syncWakeLock()
        FluxTileService.refresh()
        try {
            unregisterReceiver(screenReceiver)
        } catch (e: IllegalArgumentException) {
            // 没注册成功过（onCreate 里注册失败）时注销会抛，忽略即可
            Log.w(TAG, "注销屏幕广播失败：$e")
        }
        try {
            getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(networkCallback)
        } catch (e: IllegalArgumentException) {
            Log.w(TAG, "注销网络回调失败：$e")
        }
        // VPN 停了就不用省电了：不收尾的话引擎会一直按熄屏的低频调度，直到下次亮屏广播
        NativeBridge.nativeOnScreen(true)
        worker.shutdown()
        super.onDestroy()
    }

    /** 核心可能还没启动，设置也没人传进来：先让 Rust 准备好，再走和界面连接一样的流程 */
    private fun connectWithoutUi() {
        val args = try {
            JSONObject(NativeBridge.nativePrepareConnect() ?: "{\"error\":\"读取连接设置失败\"}")
        } catch (e: Exception) {
            JSONObject().put("error", "读取连接设置失败：${e.message}")
        }
        // 核心冷启动要一会儿，期间用户可能已经取消，不能再去建接口
        if (stopped) return
        val error = args.optString("error")
        if (error.isNotEmpty()) {
            fail(error)
            return
        }
        mode = args.optString("mode", "rule")
        val perApp = args.optJSONObject("perApp")?.toString() ?: "{\"mode\":\"off\"}"
        establishAndHandOver(perApp, args.optBoolean("ipv6", false))
        // 前台通知在读到模式之前就发出去了，补一次
        refreshNotification()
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
            syncWakeLock()
            // 只记状态，内核由 Rust 处理：首次连接等 CoreManager 下一轮 tick 拉起，
            // 换名单时 Rust 会先停旧内核再用这个 fd 立刻拉起（V12）
            NativeBridge.nativeOnTun(fd)
            Log.i(TAG, "TUN 已建立 fd=$fd mode=${perApp.optString("mode", "off")} skipped=$skipped")
        } catch (e: Exception) {
            Log.e(TAG, "建立 VPN 接口失败", e)
            fail("建立 VPN 接口失败：${e.message ?: e.javaClass.simpleName}")
        }
    }

    /**
     * 运行中改分应用名单：用新名单重新 establish，新 fd 交给 Rust，由它停旧内核并换 fd（V12）。
     * 不能热切换：子进程的 fd 表在 exec 时就固定了，换了 fd 旧内核读的还是被系统重置的接口。
     */
    private fun reestablish(perAppJson: String, ipv6: Boolean) {
        if (!running || establishing) {
            Log.i(TAG, "VPN 没在运行或正在建接口，忽略这次重建请求")
            return
        }
        establishing = true
        worker.execute {
            try {
                establishAndHandOver(perAppJson, ipv6)
            } finally {
                establishing = false
            }
        }
    }

    /**
     * 父任务 design §5 的落地表。`allow` 预检后为空时必须退回 `off` 的调法：
     * 一个都不加等于全部放行，连内核自己也会进 VPN，出站流量回环进 TUN（V13）。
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

    /** 通知栏「切换模式」：规则 → 全局 → 直连 循环。设置变更交给 Rust（要重新编译下发） */
    private fun cycleMode() {
        val next = when (mode) {
            "rule" -> "global"
            "global" -> "direct"
            else -> "rule"
        }
        updateMode(next)
        NativeBridge.nativeSetMode(next)
    }

    private fun startForegroundCompat() {
        connectedAt = System.currentTimeMillis()
        // 上一次连接留下的速率不能带进这一次
        upRate = 0
        downRate = 0
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL, "VPN", NotificationManager.IMPORTANCE_LOW).apply {
                description = "VPN 连接期间常驻的通知，带断开与切换模式两个动作"
                setShowBadge(false)
            },
        )
        val notification = buildNotification()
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

    /** 标题是实时速率（收起时也看得到），正文是连接状态 + 当前出站模式，带「切换模式」「断开」两个动作（父任务 design §7） */
    private fun buildNotification(): Notification {
        val modeLabel = when (mode) {
            "global" -> "全局"
            "direct" -> "直连"
            else -> "规则"
        }
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE,
        )
        fun action(id: Int, action: String) = PendingIntent.getService(
            this,
            id,
            Intent(this, FluxVpnService::class.java).setAction(action),
            PendingIntent.FLAG_IMMUTABLE,
        )
        return Notification.Builder(this, CHANNEL)
            .setContentTitle("↓ ${formatSpeed(downRate)}   ↑ ${formatSpeed(upRate)}")
            .setContentText("已连接 · $modeLabel")
            .setWhen(connectedAt)
            .setOnlyAlertOnce(true)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentIntent(open)
            .setOngoing(true)
            .addAction(
                Notification.Action.Builder(null, "切换模式", action(1, ACTION_CYCLE_MODE)).build(),
            )
            .addAction(
                Notification.Action.Builder(null, "断开", action(2, ACTION_STOP)).build(),
            )
            .build()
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
        synchronized(notifyLock) { running = false }
        syncWakeLock()
        FluxTileService.refresh()
        NativeBridge.nativeOnVpnError(message)
        // onRevoke 时服务可能还没 startForeground 过，stopForeground 是空操作
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun stopVpn(reason: String) {
        Log.i(TAG, "停止 VPN：$reason")
        stopped = true
        synchronized(notifyLock) { running = false }
        syncWakeLock()
        FluxTileService.refresh()
        NativeBridge.nativeOnTunClosed()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }
}
