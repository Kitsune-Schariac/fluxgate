package com.fluxgate.app

import android.app.PendingIntent
import android.content.Intent
import android.net.VpnService
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import android.util.Log

/**
 * 控制中心快捷开关：点一下连接，再点一下断开，不打开界面。
 *
 * 不用 active tile：那种磁贴的状态由系统存着，进程被杀后会一直停在「已连接」。
 * 普通磁贴每次拉下控制中心都会绑定一次，读到的总是真实状态。
 */
class FluxTileService : TileService() {
    companion object {
        /** 正在显示的磁贴。只在主线程读写 */
        private var listening: FluxTileService? = null
        private val main = Handler(Looper.getMainLooper())

        /** 连接状态变了就调一次。控制中心没拉下来时什么都不做，下次拉下来会重新读 */
        fun refresh() {
            main.post { listening?.render() }
        }
    }

    override fun onStartListening() {
        super.onStartListening()
        listening = this
        render()
    }

    override fun onStopListening() {
        if (listening === this) listening = null
        super.onStopListening()
    }

    override fun onClick() {
        super.onClick()
        val service = Intent(this, FluxVpnService::class.java)
        if (FluxVpnService.running || FluxVpnService.connecting) {
            startService(service.setAction(FluxVpnService.ACTION_STOP))
            return
        }
        // 没授权过，或授权被别的 VPN 应用拿走了：系统的授权框只能从界面弹
        if (VpnService.prepare(this) != null) {
            openApp()
            return
        }
        try {
            startForegroundService(service.setAction(FluxVpnService.ACTION_START))
        } catch (e: IllegalStateException) {
            // 系统不许从后台启动前台服务（省电策略等）：退回到打开界面，让用户在那里连
            Log.w(FluxVpnService.TAG, "快捷开关启动 VPN 服务被系统拒绝", e)
            openApp()
        }
    }

    private fun openApp() {
        val intent = Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startActivityAndCollapse(
                PendingIntent.getActivity(this, 0, intent, PendingIntent.FLAG_IMMUTABLE),
            )
        } else {
            @Suppress("DEPRECATION", "StartActivityAndCollapseDeprecated")
            startActivityAndCollapse(intent)
        }
    }

    private fun render() {
        val tile = qsTile ?: return
        val connecting = FluxVpnService.connecting
        val on = FluxVpnService.running || connecting
        tile.state = if (on) Tile.STATE_ACTIVE else Tile.STATE_INACTIVE
        tile.subtitle = when {
            connecting -> "正在连接"
            on -> "已连接"
            FluxVpnService.lastError != null -> "连接出错"
            else -> "未连接"
        }
        tile.updateTile()
    }
}
