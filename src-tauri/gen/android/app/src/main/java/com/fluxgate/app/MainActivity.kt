package com.fluxgate.app

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.lang.ref.WeakReference

/**
 * 主 Activity（fg-mobile-ui U2，design §4、§7）：
 * - 把 WindowInsets 写成 CSS 变量（`--inset-*`、`--ime-bottom`），页面加载完成后再补写一次；
 * - 返回键：WebView 能后退就后退（前端用 History API 表达层级），否则退到后台，不断开 VPN；
 * - 接收「用 FluxGate 打开」和系统分享进来的配置，读好交给 Rust 的待导入。
 */
class MainActivity : TauriActivity() {
  private var webView: WebView? = null

  /** 最后一次算好的变量脚本：页面加载完成时用它补写（insets 可能比 document 先到） */
  private var insetScript: String? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    current = WeakReference(this)
    applySystemBars()
    // 连接归属由 Rust 从后台线程经 JNI 查，得先有 Context（V5）
    OwnerResolver.init(applicationContext)
    // 数据目录必须是最早一批交给 Rust 的东西：Tauri 的 main 跑在 ProcessLifecycleOwner 回调里，
    // 已经晚于 so 加载、早于 Rust setup；Activity 重建时再调一次，Rust 只认第一次
    NativeBridge.nativeInit(filesDir.absolutePath, applicationInfo.nativeLibraryDir ?: "")
    setupInsets()
    setupBackNavigation()
    // Activity 重建时 intent 还是最初那个：只在首次创建时消费，避免重复导入同一份配置
    if (savedInstanceState == null) handleIncomingIntent(intent)
    Log.i("FluxGate", "MainActivity.onCreate id=$id restored=${savedInstanceState != null}")
    // Activity 被回收后 wry 删掉了它的 webview；Rust 发现 Tauri 还在、main 窗口没了就重建。
    // 旧 Activity 还没销毁时（覆盖升级后系统会带 CLEAR_TASK 自己重开一次）main 还挂在它身上，
    // 这时建不了，留给它的 onDestroy 来通知
    liveCount++
    if (liveCount == 1) NativeBridge.nativeOnActivityCreated()
  }

  /** enableEdgeToEdge 只看系统深浅色；应用里单独选了主题时，状态栏图标要跟着应用走，否则黑字落在黑底上 */
  private fun applySystemBars() {
    val dark = darkTheme ?: return
    WindowCompat.getInsetsController(window, window.decorView).apply {
      isAppearanceLightStatusBars = !dark
      isAppearanceLightNavigationBars = !dark
    }
  }

  override fun onDestroy() {
    super.onDestroy()
    liveCount--
    if (liveCount == 0) return
    // 还有新的 Activity 在等窗口。wry 按窗口名清理旧 webview 的回调，消息走主线程的管道，刚刚才发出：
    // 抢在它前面建，新窗口的回调会被一起清掉，页面拿不到脚本，还是白屏
    Handler(Looper.getMainLooper()).postDelayed({ NativeBridge.nativeOnActivityCreated() }, 100)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    handleIncomingIntent(intent)
  }

  override fun onWebViewCreate(webView: WebView) {
    this.webView = webView
    // wry 0.57 没有暴露 onPageFinished：轮询 readyState，加载完成后补写一次变量
    awaitPageReady(webView, 30)
  }

  /**
   * 听 WindowInsets（系统栏 + 刘海 + 软键盘），把 dp 换成 CSS px 写到 documentElement 上。
   * 只靠 env(safe-area-inset-*) 不可靠：国产 ROM 的旧 WebView 在 edge-to-edge 下常常报 0。
   */
  private fun setupInsets() {
    ViewCompat.setOnApplyWindowInsetsListener(findViewById(android.R.id.content)) { _, insets ->
      pushInsets(insets)
      insets
    }
  }

  private fun pushInsets(insets: WindowInsetsCompat) {
    // 刘海在 displayCutout 里，普通系统栏在 systemBars 里，按边取并集
    val bars = insets.getInsets(
      WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
    )
    val imeBottom = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
    val density = resources.displayMetrics.density
    fun css(px: Int): String = (px / density).toString() + "px"
    val script = """
      (function () {
        var style = document.documentElement.style;
        style.setProperty('--inset-top', '${css(bars.top)}');
        style.setProperty('--inset-right', '${css(bars.right)}');
        style.setProperty('--inset-bottom', '${css(bars.bottom)}');
        style.setProperty('--inset-left', '${css(bars.left)}');
        style.setProperty('--ime-bottom', '${css(imeBottom)}');
        window.dispatchEvent(new Event('fluxgate:insets'));
      })();
    """.trimIndent()
    insetScript = script
    webView?.evaluateJavascript(script, null)
  }

  /**
   * 页面加载完成后再写一次：insets 可能比 document 先到，导航之后变量会跟着旧文档一起丢。
   * 每 200ms 问一次 readyState，最多约 6 秒；写完就停。
   */
  private fun awaitPageReady(target: WebView, remaining: Int) {
    target.evaluateJavascript("document.readyState") { state ->
      val ready = state?.trim('"') == "complete"
      if (ready || remaining <= 0) {
        insetScript?.let { target.evaluateJavascript(it, null) }
      } else {
        target.postDelayed({ awaitPageReady(target, remaining - 1) }, 200)
      }
    }
  }

  private fun setupBackNavigation() {
    // TauriActivity 的 handleBackNavigation = false，wry 自己不注册返回键；
    // 内置 AppPlugin 注册的回调在 WebView 退不动时只会 finish。这里后加（dispatcher 后加先收到），
    // 按 WebView 能不能后退分流：能后退就交给前端 History（弹层 / 二级页），
    // 退不动就 moveTaskToBack，VPN 和内核留在后台，不 finish。
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        val view = webView
        if (view != null && view.canGoBack()) view.goBack() else moveTaskToBack(true)
      }
    })
  }

  private fun handleIncomingIntent(intent: Intent?) {
    if (intent == null) return
    when (intent.action) {
      Intent.ACTION_VIEW -> intent.data?.let(::readSharedUri)
      Intent.ACTION_SEND -> {
        // 分享面板给的是文件 Uri 时读文件，纯文本（JSON）直接存
        val stream = sharedStream(intent)
        if (stream != null) readSharedUri(stream)
        else intent.getStringExtra(Intent.EXTRA_TEXT)?.let(::storePending)
      }
    }
    // 处理过的 intent 不再保留 action：Activity 重建时不该再消费一次
    intent.action = null
  }

  private fun sharedStream(intent: Intent): Uri? =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
    } else {
      @Suppress("DEPRECATION")
      intent.getParcelableExtra(Intent.EXTRA_STREAM)
    }

  /** 读文件不能占主线程：几百 KiB 的配置在首帧期间读也会卡一下 */
  private fun readSharedUri(uri: Uri) {
    Thread {
      try {
        val text = contentResolver.openInputStream(uri)?.use(::readLimited)
          ?: throw IOException("无法打开分享的文件")
        NativeBridge.nativeSetPendingImport(text)
      } catch (e: Exception) {
        Log.w("FluxGate", "读取分享的配置失败", e)
        NativeBridge.nativeSetPendingImportError(describeReadError(e))
      }
    }.start()
  }

  private fun storePending(text: String) {
    if (text.toByteArray(Charsets.UTF_8).size > MAX_IMPORT_BYTES) {
      NativeBridge.nativeSetPendingImportError("文件超过 16 MiB，不像是 FluxGate 配置")
      return
    }
    NativeBridge.nativeSetPendingImport(text)
  }

  /** 与 Rust / 桌面导入一致的 16 MiB 上限：先读大小再拒，不把巨型文件吃进内存 */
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

  private fun describeReadError(e: Exception): String {
    val message = e.message
    return if (message != null) "读取配置失败：$message" else "读取配置失败：${e.javaClass.simpleName}"
  }

  companion object {
    private const val MAX_IMPORT_BYTES = 16 * 1024 * 1024

    /** 已创建、还没销毁的 MainActivity 个数，只在主线程读写 */
    private var liveCount = 0

    /** 界面最近一次报来的主题；null 表示还没报过，先跟随系统。Activity 重建后要接着用，所以放在这里 */
    private var darkTheme: Boolean? = null

    /** 插件只拿得到第一个 Activity，重建之后要改的是最新这个 */
    private var current: WeakReference<MainActivity>? = null

    /** 只在主线程调 */
    fun setDarkTheme(dark: Boolean) {
      darkTheme = dark
      current?.get()?.applySystemBars()
    }
  }
}
