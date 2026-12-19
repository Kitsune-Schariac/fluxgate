import java.io.File
import java.util.Properties
import org.gradle.api.GradleException
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

// release 签名只从环境变量取（父任务 design §8）：密钥文件绝不入库，CI 和本地用同一套配置。
// 这里只在配置阶段读值，是否齐全留到 release 构建真正执行时再校验——debug 构建不该受这四个变量影响。
// 密码不做 trim：前后空格可能是密码的一部分；空字符串按未设置处理，避免拿空密码去签名。
val releaseKeystorePath = System.getenv("FLUXGATE_KEYSTORE")?.trim()?.takeIf { it.isNotEmpty() }
val releaseKeystorePassword = System.getenv("FLUXGATE_KEYSTORE_PASSWORD")?.takeIf { it.isNotEmpty() }
val releaseKeyAlias = System.getenv("FLUXGATE_KEY_ALIAS")?.takeIf { it.isNotEmpty() }
val releaseKeyPassword = System.getenv("FLUXGATE_KEY_PASSWORD")?.takeIf { it.isNotEmpty() }

android {
    compileSdk = 37
    namespace = "com.fluxgate.app"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        applicationId = "com.fluxgate.app"
        minSdk = 29
        targetSdk = 37
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.0")
    }
    signingConfigs {
        create("release") {
            // 缺值时保持 null：真正的失败由下面的 checkReleaseSigning 给出中文说明，
            // 而不是让 AGP 抛一句 "Keystore file not set"，更不能静默产出 unsigned 包
            storeFile = releaseKeystorePath?.let { File(it) }
            storePassword = releaseKeystorePassword
            keyAlias = releaseKeyAlias
            keyPassword = releaseKeyPassword
        }
    }
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {
                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            // 覆盖升级要求 versionCode 递增、签名不变：versionCode 由 Tauri 从 tauri.conf.json 的版本推出
            // （tauri.properties 里的 tauri.android.versionCode），签名换了等于换了应用身份，老用户升级会装不上
            signingConfig = signingConfigs.getByName("release")
            optimization {
               enable = true
            }
            proguardFiles(
                *fileTree(".") {
                  include("**/*.pro")
                  exclude("build/**")
                }.files.toTypedArray()
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    buildFeatures {
        buildConfig = true
    }
    // V3：内核以 libmihomo.so 的名义打包，legacy packaging 让安装器把它解压到 nativeLibraryDir，
    // Android 10 起只有这个目录里的文件能 exec
    packaging {
        jniLibs.useLegacyPackaging = true
    }
    sourceSets {
        getByName("main") {
            // 内核单独一个目录，不和 Tauri 拷进 jniLibs 的 Rust 库混在一起；ABI 由 RustPlugin 根据 --target 选定的 flavor 过滤
            jniLibs.srcDir("../../../../resources/android")
            // geo 数据复用桌面那份（fetch-resources --android 复制到这里），首次启动再复制到 filesDir/core（R2）
            assets.srcDir("../../../../resources/android/geo")
        }
    }
}

// release 签名前置检查。做成独立任务并挂在 release 的构建任务上，而不是在配置阶段抛错：
// 配置阶段抛错会让没设变量的 debug 构建一起失败，而 debug 压根不读这些变量
val checkReleaseSigning = tasks.register("checkReleaseSigning") {
    group = "verification"
    description = "检查 release 签名所需的四个环境变量和 keystore 文件"
    doLast {
        val required = listOf(
            "FLUXGATE_KEYSTORE" to "keystore 文件的绝对路径（.jks / .keystore，不能提交进仓库）",
            "FLUXGATE_KEYSTORE_PASSWORD" to "keystore 的密码",
            "FLUXGATE_KEY_ALIAS" to "签名密钥的别名",
            "FLUXGATE_KEY_PASSWORD" to "签名密钥的密码",
        )
        val missing = required.filter { (name, _) -> System.getenv(name).isNullOrBlank() }
        if (missing.isNotEmpty()) {
            throw GradleException(
                buildString {
                    appendLine("release 签名缺少环境变量（debug 构建不需要它们）：")
                    missing.forEach { (name, desc) -> appendLine("  $name  $desc") }
                    appendLine("四个变量都要设置，缺一个 release 构建就失败；不会退回 debug 签名。")
                }.trimEnd(),
            )
        }
        val keystore = File(System.getenv("FLUXGATE_KEYSTORE"))
        if (!keystore.isAbsolute) {
            throw GradleException("FLUXGATE_KEYSTORE 必须是绝对路径，当前是：${keystore.path}")
        }
        if (!keystore.isFile) {
            throw GradleException("FLUXGATE_KEYSTORE 指向的 keystore 文件不存在：${keystore.path}")
        }
    }
}

// 只挂在 release 的任务上：assemble / package / bundle 是产物打包，rustBuild 是耗时大头（尽早失败），
// validateSigning 是 AGP 自己的签名校验（改成依赖本任务后，检查失败就不用再听它那句英文报错）；
// debug、dev、run 的任务名不带 Release，不会依赖它
tasks.matching {
    it.name.endsWith("Release") &&
        listOf("assemble", "package", "bundle", "rustBuild", "sign", "validateSigning")
            .any { prefix -> it.name.startsWith(prefix) }
}.configureEach {
    dependsOn(checkReleaseSigning)
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.lifecycle:lifecycle-process:2.10.0")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

apply(from = file("tauri.build.gradle.kts"))
