package com.fluxgate.app

import android.content.Context
import android.util.Log
import java.io.File

/**
 * 把 APK assets 里的 geo 数据复制到内核工作目录。
 *
 * mihomo 用的是官方 linux 资产，启动时从 `-d` 指定的目录读 GeoSite.dat / Country.mmdb；
 * 不复制的话它只能联网下载，首次连接在没网或不开代理时直接起不来。
 * 只在安装 / 升级后复制一次（lastUpdateTime 变了就重来），不每次启动都拷几十 MB。
 */
object GeoAssets {
    private const val TAG = "FluxGate"
    private const val PREFS = "fluxgate_geo"
    private const val KEY_UPDATED = "updatedAt"

    /** assets 里的文件名（fetch-resources 复制进来的原名）→ 内核读取的文件名 */
    private val FILES = listOf("geosite.dat" to "GeoSite.dat", "country.mmdb" to "Country.mmdb")

    fun ensure(context: Context) {
        val app = context.applicationContext
        val dir = File(app.filesDir, "core")
        val updatedAt = try {
            app.packageManager.getPackageInfo(app.packageName, 0).lastUpdateTime
        } catch (e: Exception) {
            Log.w(TAG, "读取安装时间失败，按版本未变处理", e)
            0L
        }
        val prefs = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        if (prefs.getLong(KEY_UPDATED, -1L) == updatedAt && FILES.all { File(dir, it.second).isFile }) {
            return
        }
        if (!dir.isDirectory && !dir.mkdirs()) {
            Log.w(TAG, "创建内核目录失败：$dir")
            return
        }
        for ((asset, name) in FILES) {
            try {
                app.assets.open(asset).use { input ->
                    File(dir, name).outputStream().use { output -> input.copyTo(output) }
                }
            } catch (e: Exception) {
                // 单个文件失败也继续试下一个；内核缺 geo 时会自己尝试联网下载
                Log.w(TAG, "复制内置 geo 数据失败：$asset", e)
                return
            }
        }
        prefs.edit().putLong(KEY_UPDATED, updatedAt).apply()
        Log.i(TAG, "已复制内置 geo 数据到 $dir")
    }
}
