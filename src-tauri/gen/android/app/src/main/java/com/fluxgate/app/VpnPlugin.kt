package com.fluxgate.app

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.net.Uri
import android.net.VpnService
import android.os.Build
import android.os.PowerManager
import android.provider.OpenableColumns
import android.provider.Settings
import android.util.Base64
import android.util.Log
import androidx.activity.result.ActivityResult
import androidx.core.content.FileProvider
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONArray
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.util.concurrent.Executors

/**
 * Rust → Kotlin 的应用内 Tauri 插件（`register_android_plugin`）。
 *
 * PluginManager 是进程级单例，插件实例跨 Activity 存活，但构造时拿到的是第一个 Activity。
 * 需要 Activity 的场景（VPN 授权弹框、通知权限）交给 `startActivityForResult` / `handle.requestPermissions`，
 * 它们自己按当前 Activity 启动。命令名与 Rust 侧 `call_vpn_plugin` 里的字符串一致，用 snake_case。
 *
 * 凡是查包、查连接归属、读图标的命令都切到后台线程（V5：主线程调 `getConnectionOwnerUid`
 * 会抛 NetworkOnMainThreadException，查几百个包也能卡掉一帧以上）。
 */
@TauriPlugin
class VpnPlugin(private val activity: Activity) : Plugin(activity) {
    private val app = activity.applicationContext
    private val worker = Executors.newSingleThreadExecutor()
    private val packageManager: PackageManager = app.packageManager

    /** 导出文本先存在插件里：「创建文档」的 Intent 走异步回调，文字带不过去 */
    @Volatile
    private var pendingExportText: String? = null

    /** 用户取消后末知文件名时用它回显 */
    @Volatile
    private var pendingExportName: String = "fluxgate-config.json"

    /** 去授权「安装未知应用」期间记住要装的包，回来接着装 */
    @Volatile
    private var pendingApk: File? = null

    private companion object {
        /**
         * ColorOS / MIUI 的「读取应用列表」运行时权限（design §5）。不是 AOSP 权限，所以不写在
         * `Manifest.permission` 里；系统没定义它时插件命令回报 not_required。
         */
        const val APP_LIST_PERMISSION = "com.android.permission.GET_INSTALLED_APPS"

        /** 与 Rust / 桌面导入一致的 16 MiB 上限 */
        const val MAX_IMPORT_BYTES = 16 * 1024 * 1024
    }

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
     * 拉起前台服务。分应用设置、IPv6 开关和出站模式随 Intent 传给服务；服务只读这一份，
     * 不自己查数据库（设置的存储和校验在 Rust）。
     */
    @Command
    fun vpn_connect(invoke: Invoke) {
        val args = invoke.getArgs()
        val perApp = args.optJSONObject("perApp")?.toString() ?: "{\"mode\":\"off\"}"
        val ipv6 = args.optBoolean("ipv6", false)
        FluxVpnService.mode = args.optString("mode", "rule")
        val intent = Intent(app, FluxVpnService::class.java)
            .setAction(FluxVpnService.ACTION_START)
            .putExtra(FluxVpnService.EXTRA_PER_APP, perApp)
            .putExtra(FluxVpnService.EXTRA_IPV6, ipv6)
        app.startForegroundService(intent)
        invoke.resolve(JSObject().put("started", true))
    }

    /** 运行中改分应用名单：服务用新名单重建 TUN，Rust 收到新 fd 后停旧内核并换 fd（V12）。 */
    @Command
    fun vpn_reestablish(invoke: Invoke) {
        val args = invoke.getArgs()
        val perApp = args.optJSONObject("perApp")?.toString() ?: "{\"mode\":\"off\"}"
        val ipv6 = args.optBoolean("ipv6", false)
        // 用 startService 而不是 startForegroundService：服务已经在跑，这里只是让它多收一个动作
        app.startService(
            Intent(app, FluxVpnService::class.java)
                .setAction(FluxVpnService.ACTION_REESTABLISH)
                .putExtra(FluxVpnService.EXTRA_PER_APP, perApp)
                .putExtra(FluxVpnService.EXTRA_IPV6, ipv6),
        )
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

    /** 出站模式变化（界面里改设置、通知栏按钮改的）后刷新通知文案，父任务 design §7 */
    @Command
    fun vpn_notify(invoke: Invoke) {
        FluxVpnService.updateMode(invoke.getArgs().optString("mode", "rule"))
        invoke.resolve()
    }

    /** 界面主题变了，系统栏图标跟着换深浅。改窗口外观只能在主线程 */
    @Command
    fun set_system_bars(invoke: Invoke) {
        val dark = invoke.getArgs().optBoolean("dark", false)
        activity.runOnUiThread {
            MainActivity.setDarkTheme(dark)
            invoke.resolve()
        }
    }

    /** 装了并且申请了 INTERNET 权限的应用（父任务 design §5）。查包在后台线程，按应用名排序给界面直接用。 */
    @Command
    fun list_apps(invoke: Invoke) {
        worker.execute {
            // ColorOS / MIUI 没授权时只会看到 FluxGate 自己；Rust 命令会先挡一层，这里再挡一次
            if (appListState() == "denied") {
                invoke.reject("需要先允许读取应用列表")
                return@execute
            }
            try {
                val entries = mutableListOf<Triple<String, String, Boolean>>()
                packageManager.getInstalledApplications(0).forEach { info ->
                    if (!hasInternetPermission(info.packageName)) {
                        return@forEach
                    }
                    val system =
                        (info.flags and (ApplicationInfo.FLAG_SYSTEM or ApplicationInfo.FLAG_UPDATED_SYSTEM_APP)) != 0
                    entries.add(
                        Triple(
                            packageManager.getApplicationLabel(info).toString(),
                            info.packageName,
                            system,
                        ),
                    )
                }
                val apps = JSONArray()
                entries.sortedBy { it.first.lowercase() }.forEach { (label, packageName, system) ->
                    apps.put(
                        JSObject()
                            .put("package", packageName)
                            .put("label", label)
                            .put("system", system),
                    )
                }
                invoke.resolve(JSObject().put("apps", apps))
            } catch (e: Exception) {
                Log.e(FluxVpnService.TAG, "读取应用列表失败", e)
                invoke.reject("读取应用列表失败：${e.message ?: e.javaClass.simpleName}")
            }
        }
    }

    /** 48dp 的图标（PNG 的 base64）。前端按可见区域懒加载，别一次全要 */
    @Command
    fun app_icon(invoke: Invoke) {
        val packageName = invoke.getArgs().optString("package", "")
        if (packageName.isEmpty()) {
            invoke.reject("缺少包名")
            return
        }
        worker.execute {
            val icon = try {
                iconPng(packageName)?.let { Base64.encodeToString(it, Base64.NO_WRAP) }
            } catch (e: Exception) {
                Log.w(FluxVpnService.TAG, "读取 $packageName 的图标失败", e)
                null
            }
            invoke.resolve(JSObject().put("icon", icon))
        }
    }

    @Command
    fun notification_permission(invoke: Invoke) {
        invoke.resolve(JSObject().put("state", notificationState()))
    }

    /**
     * 弹系统的通知权限框。用户答完由 `onNotificationPermission` 回真实状态：
     * 拒绝也不影响前台服务，只是通知不显示。
     */
    @Command
    fun request_notification_permission(invoke: Invoke) {
        if (notificationState() != "denied") {
            invoke.resolve(JSObject().put("state", notificationState()))
            return
        }
        val target = handle
        if (target == null) {
            invoke.reject("插件还没就绪，请稍后再试")
            return
        }
        target.requestPermissions(
            invoke,
            arrayOf(Manifest.permission.POST_NOTIFICATIONS),
            "onNotificationPermission",
        )
    }

    @PermissionCallback
    fun onNotificationPermission(invoke: Invoke) {
        invoke.resolve(JSObject().put("state", notificationState()))
    }

    /**
     * ColorOS / MIUI 的「读取应用列表」权限（design §5 真机实测后补）：不授予它时
     * `getInstalledApplications` 只返回自己，QUERY_ALL_PACKAGES 已授予也没用。
     */
    @Command
    fun app_list_permission(invoke: Invoke) {
        invoke.resolve(JSObject().put("state", appListState()))
    }

    /** 弹系统的读取应用列表授权框。跟通知权限一样，用户答完由回调报真实状态。 */
    @Command
    fun request_app_list_permission(invoke: Invoke) {
        if (appListState() != "denied") {
            invoke.resolve(JSObject().put("state", appListState()))
            return
        }
        val target = handle
        if (target == null) {
            invoke.reject("插件还没就绪，请稍后再试")
            return
        }
        target.requestPermissions(invoke, arrayOf(APP_LIST_PERMISSION), "onAppListPermission")
    }

    @PermissionCallback
    fun onAppListPermission(invoke: Invoke) {
        invoke.resolve(JSObject().put("state", appListState()))
    }

    /**
     * 导入：系统「打开文档」选择器。类型放开成所有文件：有的 ROM 把 .json 报成 octet-stream，
     * 内容由 Rust 校验；读文本在后台线程，超过 16 MiB 直接拒绝。
     */
    @Command
    fun pick_import_text(invoke: Invoke) {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
        }
        startActivityForResult(invoke, intent, "onPickedImport")
    }

    @ActivityCallback
    fun onPickedImport(invoke: Invoke, result: ActivityResult) {
        if (result.resultCode != Activity.RESULT_OK) {
            invoke.resolve(JSObject().put("text", null))
            return
        }
        val uri = result.data?.data
        if (uri == null) {
            invoke.reject("没有选择文件")
            return
        }
        worker.execute {
            try {
                val text = app.contentResolver.openInputStream(uri)?.use(::readLimited)
                    ?: throw IOException("无法打开所选文件")
                invoke.resolve(JSObject().put("text", text))
            } catch (e: Exception) {
                Log.w(FluxVpnService.TAG, "读取导入文件失败", e)
                invoke.reject(fileError(e, "读取配置文件失败"))
            }
        }
    }

    /**
     * 导出：系统「创建文档」选择器。文本由 Rust 生成（含订阅 token），不经过前端；
     * 回调里拿 Uri 再写到用户选的位置。
     */
    @Command
    fun save_export_text(invoke: Invoke) {
        val args = invoke.getArgs()
        val text = args.optString("text", "")
        val fileName = args.optString("fileName", "fluxgate-config.json")
        if (text.isEmpty()) {
            invoke.reject("没有可导出的配置")
            return
        }
        pendingExportText = text
        pendingExportName = fileName
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "application/json"
            putExtra(Intent.EXTRA_TITLE, fileName)
        }
        startActivityForResult(invoke, intent, "onSavedExport")
    }

    @ActivityCallback
    fun onSavedExport(invoke: Invoke, result: ActivityResult) {
        val text = pendingExportText
        val fallbackName = pendingExportName
        pendingExportText = null
        if (result.resultCode != Activity.RESULT_OK) {
            invoke.resolve(JSObject().put("saved", null))
            return
        }
        val uri = result.data?.data
        if (uri == null || text == null) {
            invoke.reject("没有选择保存位置")
            return
        }
        worker.execute {
            try {
                app.contentResolver.openOutputStream(uri, "wt")?.use { out ->
                    out.write(text.toByteArray(Charsets.UTF_8))
                } ?: throw IOException("无法写入所选文件")
                invoke.resolve(JSObject().put("saved", displayName(uri) ?: fallbackName))
            } catch (e: Exception) {
                Log.w(FluxVpnService.TAG, "写入导出文件失败", e)
                invoke.reject(fileError(e, "导出配置失败"))
            }
        }
    }

    @Command
    fun battery_optimization(invoke: Invoke) {
        val power = app.getSystemService(PowerManager::class.java)
        val ignoring = power?.isIgnoringBatteryOptimizations(app.packageName) == true
        invoke.resolve(JSObject().put("ignoring", ignoring))
    }

    /** 打开系统的「忽略电池优化」授权页（建议项，不是必需，父任务 design §6） */
    @Command
    fun request_ignore_battery_optimization(invoke: Invoke) {
        val intent = Intent(
            Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
            Uri.parse("package:${app.packageName}"),
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            app.startActivity(intent)
            invoke.resolve(JSObject().put("requested", true))
        } catch (e: Exception) {
            invoke.reject("系统没有电池优化设置页：${e.message ?: e.javaClass.simpleName}")
        }
    }

    /**
     * 装更新包（已由 Rust 校验过）。没有「安装未知应用」授权时先打开本应用的授权页，回来再接着装；
     * 有的系统会在授权后结束进程，那种情况下安装包还在，用户再点一次即可。
     */
    @Command
    fun install_apk(invoke: Invoke) {
        val file = File(invoke.getArgs().optString("path", ""))
        if (!file.isFile) {
            invoke.reject("安装包不见了，请重新下载")
            return
        }
        pendingApk = file
        if (packageManager.canRequestPackageInstalls()) {
            openInstaller(invoke)
            return
        }
        val intent = Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:${app.packageName}"),
        )
        try {
            startActivityForResult(invoke, intent, "onInstallAllowed")
        } catch (e: Exception) {
            invoke.reject("系统没有「安装未知应用」设置页：${e.message ?: e.javaClass.simpleName}")
        }
    }

    @ActivityCallback
    fun onInstallAllowed(invoke: Invoke, result: ActivityResult) {
        // 这个设置页不返回结果码，直接看授权状态
        if (packageManager.canRequestPackageInstalls()) {
            openInstaller(invoke)
        } else {
            invoke.reject("需要先允许 FluxGate 安装未知应用")
        }
    }

    private fun openInstaller(invoke: Invoke) {
        val file = pendingApk
        if (file == null) {
            invoke.reject("安装包不见了，请重新下载")
            return
        }
        try {
            val uri = FileProvider.getUriForFile(app, "${app.packageName}.fileprovider", file)
            val intent = Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            // 不等安装器的结果：装上时本进程会被系统结束，取消时回调也可能丢，等着只会让按钮一直停用
            app.startActivity(intent)
            invoke.resolve()
        } catch (e: Exception) {
            Log.w(FluxVpnService.TAG, "打开系统安装器失败", e)
            invoke.reject("无法打开系统安装器：${e.message ?: e.javaClass.simpleName}")
        }
    }

    @Command
    fun open_url(invoke: Invoke) {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(invoke.getArgs().optString("url", "")))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            app.startActivity(intent)
            invoke.resolve()
        } catch (e: Exception) {
            invoke.reject("没有可用的浏览器：${e.message ?: e.javaClass.simpleName}")
        }
    }

    private fun hasInternetPermission(packageName: String): Boolean = try {
        packageManager.getPackageInfo(packageName, PackageManager.GET_PERMISSIONS)
            .requestedPermissions
            ?.contains(Manifest.permission.INTERNET) == true
    } catch (e: PackageManager.NameNotFoundException) {
        false
    }

    private fun notificationState(): String = when {
        Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU -> "not_required"
        app.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED -> "granted"
        else -> "denied"
    }

    /** 系统没定义这个权限（原生 Android）时是 not_required，界面不该给用户一个点不出结果的按钮 */
    private fun appListState(): String = when {
        !definesAppListPermission() -> "not_required"
        app.checkSelfPermission(APP_LIST_PERMISSION) == PackageManager.PERMISSION_GRANTED -> "granted"
        else -> "denied"
    }

    private fun definesAppListPermission(): Boolean = try {
        packageManager.getPermissionInfo(APP_LIST_PERMISSION, 0)
        true
    } catch (e: PackageManager.NameNotFoundException) {
        false
    }

    /** 压成 48dp 的 PNG：几百个应用各传一张原图，内存和 IPC 都撑不住 */
    private fun iconPng(packageName: String): ByteArray? {
        val size = (48 * app.resources.displayMetrics.density).toInt().coerceAtLeast(48)
        val drawable = packageManager.getApplicationIcon(packageName)
        val bitmap = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        drawable.setBounds(0, 0, size, size)
        drawable.draw(canvas)
        return ByteArrayOutputStream().use { out ->
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
            out.toByteArray()
        }
    }

    /** 导入文件逐块读，超过上限就抛：不能先整个读进内存再判断大小 */
    private fun readLimited(stream: InputStream): String {
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(8 * 1024)
        var total = 0
        while (true) {
            val read = stream.read(buffer)
            if (read < 0) break
            total += read
            if (total > MAX_IMPORT_BYTES) throw IOException("文件超过 16 MiB，不像是 FluxGate 配置")
            out.write(buffer, 0, read)
        }
        return out.toByteArray().toString(Charsets.UTF_8)
    }

    /** 保存后告诉用户实际文件名；查不到就回退到传入的默认名 */
    private fun displayName(uri: Uri): String? = try {
        app.contentResolver.query(uri, null, null, null, null)?.use { cursor ->
            val index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (index >= 0 && cursor.moveToFirst()) cursor.getString(index) else null
        }
    } catch (e: Exception) {
        null
    }

    private fun fileError(e: Exception, prefix: String): String {
        val message = e.message
        return if (message != null) "$prefix：$message" else "$prefix：${e.javaClass.simpleName}"
    }
}
