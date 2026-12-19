package com.fluxgate.app

import android.content.Context
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.util.Log
import java.net.InetSocketAddress

/**
 * 连接 → 应用（父任务 design §4、V5）。
 *
 * 内核在 Android 上认不出连接属于哪个应用：Linux 实现要 netlink SOCK_DIAG，普通应用没权限，
 * 每条连接的 `process` 都是空的。所以由 Rust 侧经 JNI 调这里，用 VPN 应用才有权的
 * `ConnectivityManager.getConnectionOwnerUid` 反查。
 *
 * 不能在主线程调：这个调用走 binder，StrictMode 会当成网络操作抛 `NetworkOnMainThreadException`（V5）。
 * Rust 在阻塞线程池里调用，并按连接元数据做缓存；这里再按 UID 缓存应用名，省掉重复的包查询。
 */
object OwnerResolver {
    private const val TAG = "FluxGate"
    private const val SYSTEM_UID = 1000
    private const val UNKNOWN = "未知"
    private const val SYSTEM_APP = "Android 系统"

    @Volatile
    private var app: Context? = null

    /** UID → 应用名。同一个 UID 的名字不会变，比按连接缓存省 binder 调用 */
    private val names = HashMap<Int, String>()

    fun init(context: Context) {
        app = context.applicationContext
    }

    /**
     * Rust 的 `Platform::resolve_owners` 入口：一次一批，(proto, 本机 IP / 端口, 远端 IP / 端口) → 应用名。
     *
     * 查不到的返回「未知」；UID 1000 返回「Android 系统」——它是几十个系统包共享的 UID，
     * 列出一个包名只会误导（V5）。
     */
    @JvmStatic
    fun resolve(
        protos: IntArray,
        sourceIps: Array<String>,
        sourcePorts: IntArray,
        destinationIps: Array<String>,
        destinationPorts: IntArray,
    ): Array<String> {
        val context = app
        val manager = context?.getSystemService(ConnectivityManager::class.java)
        if (context == null || manager == null) {
            Log.w(TAG, "连接归属查询没有初始化，全部按未知处理")
            return Array(protos.size) { UNKNOWN }
        }
        val packageManager = context.packageManager
        return Array(protos.size) { index ->
            val uid = try {
                manager.getConnectionOwnerUid(
                    protos[index],
                    InetSocketAddress(sourceIps[index], sourcePorts[index]),
                    InetSocketAddress(destinationIps[index], destinationPorts[index]),
                )
            } catch (e: Exception) {
                // 参数拼不出合法地址（远端已经变成域名之类）只影响这一条
                Log.w(TAG, "getConnectionOwnerUid 失败：$e")
                -1
            }
            nameOf(uid, packageManager)
        }
    }

    private fun nameOf(uid: Int, packageManager: PackageManager): String {
        synchronized(names) {
            names[uid]?.let { return it }
            val name = when (uid) {
                -1 -> UNKNOWN
                SYSTEM_UID -> SYSTEM_APP
                else -> {
                    val packageName = packageManager.getPackagesForUid(uid)?.firstOrNull()
                    packageName?.let {
                        try {
                            packageManager.getApplicationInfo(it, 0).loadLabel(packageManager).toString()
                        } catch (e: PackageManager.NameNotFoundException) {
                            null
                        }
                    } ?: UNKNOWN
                }
            }
            // 查不到的别缓存：同一个 UID 的查询权限可能随系统状态变化，缓存「未知」就把错误固化了
            if (name != UNKNOWN) {
                names[uid] = name
            }
            return name
        }
    }
}
