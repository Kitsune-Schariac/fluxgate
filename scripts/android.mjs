// Android 构建环境（fg-android-runtime R1）：把 spike 的 env.ps1 改写成 Node，和 check-android.mjs 一样自己算路径。
//
// 用法：node scripts/android.mjs <tauri android 的子命令和参数…>
// package.json 的 android:init / android:dev / android:build 都走这里，不依赖调用方先设好环境变量。
//
// 做三件事：
// 1. JAVA_HOME 指到 Android Studio 自带的 jbr（全局 JAVA_HOME 是 1.8，别的项目在用，不能改）；
//    ANDROID_HOME 默认 C:\dev_tools\Android\SDK，NDK 取 SDK 下版本最大的那个
// 2. 用户目录含非 ASCII 字符时，给 rustup 目录建 ASCII 路径的目录联接，并把 --sysroot 放进 RUSTFLAGS
//    （Tauri CLI 自己会设 RUSTFLAGS 并追加链接参数，放 CARGO_TARGET_*_RUSTFLAGS 会被它覆盖）
// 3. 有 HTTP(S)_PROXY 时转成 JAVA_TOOL_OPTIONS：Gradle 不读环境变量里的代理，依赖解析又跑在 daemon 里

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const isWindows = process.platform === 'win32';
const exe = isWindows ? '.exe' : '';

/** Android Studio 自带的 JDK；找不到时提示用环境变量指定。 */
function findJavaHome() {
  if (process.env.FLUXGATE_JAVA_HOME) return process.env.FLUXGATE_JAVA_HOME;
  const candidates = [
    'C:\\Program Files\\Android\\Android Studio\\jbr',
    'C:\\Program Files\\Android\\Android Studio\\jre',
    join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Android Studio', 'jbr'),
  ];
  const found = candidates.find((p) => p && existsSync(join(p, 'bin', `java${exe}`)));
  if (!found) {
    console.error('找不到 Android Studio 自带的 JDK，请设置 FLUXGATE_JAVA_HOME 指向 jbr 目录');
    process.exit(1);
  }
  return found;
}

/** SDK 路径；NDK 优先用显式指定的，否则取 ndk/ 下版本号最大的那个。 */
function findNdk(sdk) {
  const explicit = process.env.NDK_HOME || process.env.ANDROID_NDK_HOME;
  if (explicit) return explicit;
  const dir = join(sdk, 'ndk');
  if (!existsSync(dir)) {
    console.error('SDK 里没有 ndk 目录，请在 Android Studio 的 SDK Tools 里装 NDK');
    process.exit(1);
  }
  const versions = readdirSync(dir).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true }),
  );
  if (versions.length === 0) {
    console.error('SDK 的 ndk/ 是空的，请在 Android Studio 的 SDK Tools 里装 NDK');
    process.exit(1);
  }
  return join(dir, versions.at(-1));
}

/**
 * 用户目录含中文时 NDK 的 clang 驱动给 ld.lld 写响应文件用当前代码页（GBK），ld.lld 按 UTF-8 读，
 * rustup 工具链里 std rlib 的路径就打不开。只设 RUSTUP_HOME 不够：rustc 会把联接解析回原路径，
 * 所以既建联接，也显式传 --sysroot。
 */
function sysrootFlag() {
  const result = spawnSync('rustc', ['--print', 'sysroot'], { encoding: 'utf8' });
  if (result.status !== 0) {
    console.error('读取 rustc sysroot 失败：', result.stderr);
    process.exit(1);
  }
  const sysroot = result.stdout.trim();
  if (!/[^\x00-\x7F]/.test(sysroot)) return null;

  const asciiRustup = 'C:\\dev_tools\\rustup';
  const rustupHome = join(process.env.USERPROFILE ?? '', '.rustup');
  if (!existsSync(asciiRustup)) {
    if (!existsSync(rustupHome)) {
      console.error(`发现用户目录含非 ASCII 字符，但找不到 rustup 目录 ${rustupHome}`);
      process.exit(1);
    }
    try {
      symlinkSync(rustupHome, asciiRustup, 'junction');
    } catch (e) {
      console.error(`建目录联接 ${asciiRustup} → ${rustupHome} 失败：${e.message}`);
      console.error('请手动执行（管理员不需要）：mklink /J C:\\dev_tools\\rustup %USERPROFILE%\\.rustup');
      process.exit(1);
    }
  }
  const asciiSysroot = sysroot.replace(/^.*?[\\/]\.rustup[\\/]/, `${asciiRustup}\\`);
  console.log(`RUSTFLAGS=--sysroot=${asciiSysroot}`);
  return `--sysroot=${asciiSysroot}`;
}

/** Gradle 的代理走 JVM 系统属性：依赖解析在 daemon 里，GRADLE_OPTS 只管客户端 JVM。 */
function javaProxyOptions() {
  const raw = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy;
  const match = /^https?:\/\/([^:/]+):(\d+)/.exec(raw ?? '');
  if (!match) return null;
  const [, host, port] = match;
  return [
    `-Dhttp.proxyHost=${host}`,
    `-Dhttp.proxyPort=${port}`,
    `-Dhttps.proxyHost=${host}`,
    `-Dhttps.proxyPort=${port}`,
    '-Dhttp.nonProxyHosts=localhost|127.0.0.1',
  ].join(' ');
}

// pnpm 会把 `--` 原样传给脚本（`pnpm android:build -- --debug`），Tauri CLI 不认这个分隔符：
// 带进去它会把后面的选项当成 cargo runner 参数（以为要同时传 --debug 和 --release），这里先剔掉
const args = process.argv.slice(2).filter((arg) => arg !== '--');
if (args.length === 0) {
  console.error('用法：node scripts/android.mjs <tauri android 的子命令和参数…>，例如 build --apk --target aarch64');
  process.exit(1);
}

const tauriCli = join(root, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
if (!existsSync(tauriCli)) {
  console.error(`找不到 Tauri CLI：${tauriCli}，先跑 pnpm install`);
  process.exit(1);
}

// release 签名只从环境变量取（design §8）。这里先查一遍再去编 Rust：
// release 构建动辄十几分钟，缺变量应该在开工前就报，而不是等到 gradle 里才失败
const releaseSigningVars = [
  ['FLUXGATE_KEYSTORE', 'keystore 文件的绝对路径（.jks / .keystore，不能提交进仓库）'],
  ['FLUXGATE_KEYSTORE_PASSWORD', 'keystore 的密码'],
  ['FLUXGATE_KEY_ALIAS', '签名密钥的别名'],
  ['FLUXGATE_KEY_PASSWORD', '签名密钥的密码'],
];

/** `tauri android build` 默认打 release；带 --debug 时不读也不需要这四个变量。 */
function checkReleaseSigning() {
  const debug = args.includes('--debug');
  if (args[0] !== 'build' || debug) return;
  const missing = releaseSigningVars.filter(([name]) => !(process.env[name] ?? '').trim());
  if (missing.length === 0) return;
  console.error('release 构建缺少签名环境变量（debug 构建不需要它们）：');
  for (const [name, desc] of missing) console.error(`  ${name}  ${desc}`);
  console.error('四个变量都要设置，缺一个 release 构建就失败；不会退回 debug 签名。');
  process.exit(1);
}

checkReleaseSigning();

const javaHome = findJavaHome();
const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? 'C:\\dev_tools\\Android\\SDK';
const ndk = findNdk(sdk);
const env = {
  ...process.env,
  JAVA_HOME: javaHome,
  ANDROID_HOME: sdk,
  NDK_HOME: ndk,
  PATH: [join(javaHome, 'bin'), join(sdk, 'platform-tools'), process.env.PATH ?? ''].join(
    isWindows ? ';' : ':',
  ),
};
const sysroot = sysrootFlag();
if (sysroot) env.RUSTFLAGS = [env.RUSTFLAGS, sysroot].filter(Boolean).join(' ');
const proxy = javaProxyOptions();
if (proxy) env.JAVA_TOOL_OPTIONS = [env.JAVA_TOOL_OPTIONS, proxy].filter(Boolean).join(' ');

console.log(`JAVA_HOME=${javaHome}`);
console.log(`ANDROID_HOME=${sdk}`);
console.log(`NDK_HOME=${ndk}`);

function run(command, argv) {
  const result = spawnSync(command, argv, { cwd: root, stdio: 'inherit', env });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const sub = args[0];
// 构建 / 调试都要内核和 geo 在位；fetch-resources 会按哈希跳过已经下好的（桌面流程不跑这一支）
if (sub === 'build' || sub === 'dev' || sub === 'run') {
  run(process.execPath, [
    '--use-env-proxy',
    join(root, 'scripts', 'fetch-resources.mjs'),
    '--android',
  ]);
}

run(process.execPath, [tauriCli, 'android', ...args]);
