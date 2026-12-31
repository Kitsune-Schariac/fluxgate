# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile

# 只有 Rust 经 JNI 按名字调它（src/android/owners.rs），R8 看不到调用方，会当成没用的代码删掉：
# 调试包不压缩所以正常，正式包里每条连接的应用都成了「未知」
-keep class com.fluxgate.app.OwnerResolver {
  public static java.lang.String[] resolve(int[], java.lang.String[], int[], java.lang.String[], int[]);
}

# 同上：通知里的实时速率、出站模式和组网的唤醒锁由 Rust 调（src/android/mod.rs 的 watch_rate、watch_mode、watch_mesh_access）
-keep class com.fluxgate.app.FluxVpnService {
  public static void updateRate(long, long);
  public static void updateMode(java.lang.String);
  public static void updateMeshAccess(boolean);
}
