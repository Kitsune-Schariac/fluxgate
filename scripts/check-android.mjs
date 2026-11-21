// fluxgate-core 的 Android 目标检查（fg-core-extract）：守住「核心不依赖 tauri / windows-sys」，Android 才能直接复用。
// rusqlite 的 bundled 特性要用 NDK 的 clang 编 SQLite 的 C 源码，cc 默认找不到它，这里按 NDK 路径显式指定。
// 需要本机装了 NDK（Android Studio → SDK Tools → NDK (Side by side)），所以不放进 pnpm check。

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const TARGET = 'aarch64-linux-android';
// 与 minSdk 一致（父任务决策 M8：最低 Android 10 = API 29）
const API = 29;
const HOST_TAG = { win32: 'windows-x86_64', linux: 'linux-x86_64', darwin: 'darwin-x86_64' }[process.platform];
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// 优先用显式指定的 NDK；否则在 SDK 的 ndk/ 下取版本号最大的那个
let ndk = process.env.NDK_HOME || process.env.ANDROID_NDK_HOME;
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
if (!ndk && sdk && existsSync(join(sdk, 'ndk'))) {
  const versions = readdirSync(join(sdk, 'ndk')).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (versions.length > 0) ndk = join(sdk, 'ndk', versions.at(-1));
}
if (!ndk || !HOST_TAG) {
  console.error('找不到 Android NDK：请设置 NDK_HOME（或 ANDROID_HOME，并在 SDK Tools 里装好 NDK）');
  process.exit(1);
}

const bin = join(ndk, 'toolchains', 'llvm', 'prebuilt', HOST_TAG, 'bin');
const ext = process.platform === 'win32' ? '.cmd' : '';
const cc = join(bin, `${TARGET}${API}-clang${ext}`);
if (!existsSync(cc)) {
  console.error(`NDK 里没有 ${cc}，请确认 NDK 版本完整`);
  process.exit(1);
}

const key = TARGET.replaceAll('-', '_');
const result = spawnSync('cargo', ['check', '--target', TARGET, '-p', 'fluxgate-core'], {
  cwd: root,
  stdio: 'inherit',
  env: {
    ...process.env,
    [`CC_${key}`]: cc,
    [`AR_${key}`]: join(bin, `llvm-ar${process.platform === 'win32' ? '.exe' : ''}`),
  },
});
process.exit(result.status ?? 1);
