// 拉取随包内置的 mihomo 内核与 geo 数据到 resources/（不提交 git，父任务 design.md §9）。
//
// 用法：
// - pnpm fetch-resources：桌面内核 + geo 数据
// - pnpm fetch-resources --android：再加 Android 内核（arm64 给真机、x86_64 给模拟器，约 110 MB）
//   Android 构建脚本（scripts/android.mjs）自己会带上这个参数，桌面流程不会下这一份。
// 通过 node --use-env-proxy 复用环境里的 HTTP(S)_PROXY。
// - mihomo 固定版本 + 写死 sha256：内核升级必须改这里，杜绝构建时悄悄换了二进制
// - geo 数据是滚动更新的 latest 发布，按同名 .sha256sum 校验完整性，实际哈希记入 resources/manifest.json

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const MIHOMO_VERSION = 'v1.19.33';
const MIHOMO_ASSET = `mihomo-windows-amd64-compatible-${MIHOMO_VERSION}.zip`;
const MIHOMO_SHA256 = '7aaf636a4f2172dcd8ec34ac4f52797b059195e5afd6409508c963e545f8864d';
const MIHOMO_URL = `https://github.com/MetaCubeX/mihomo/releases/download/${MIHOMO_VERSION}/${MIHOMO_ASSET}`;
const GEO_BASE = 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest';
const GEO_FILES = ['geosite.dat', 'country.mmdb'];

// Android 内核用官方 linux 资产（fg-mobile-spike V4）：官方 android 资产在非 root 应用里要读
// /data/system/packages.xml，TUN 起不来；linux 资产是静态链接，从 nativeLibraryDir 执行没问题。
// 打包成 jniLibs/<abi>/libmihomo.so，配合 legacy packaging 由安装器解压到 nativeLibraryDir。
const ANDROID_KERNELS = [
  {
    abi: 'arm64-v8a',
    asset: `mihomo-linux-arm64-${MIHOMO_VERSION}.gz`,
    // 压缩包与 GitHub Releases API 的 digest 一致；解压后的哈希在写入前再校验一次
    gzSha256: 'ba408b317080ee265c46cb923a50018c1b82cbd708551cdd46a1e3e307396187',
    sha256: '8c73570d9a5f388bc2f58eee0b347ccfab84fb3cf1a0f8f2cf5eac7005fbcdc0',
  },
  {
    abi: 'x86_64',
    asset: `mihomo-linux-amd64-${MIHOMO_VERSION}.gz`,
    gzSha256: '132f6f3edf9a65e62f04853aed3358472e0b2b7666daa8419edfa2ddf5bb6323',
    sha256: '09c2cb429cf45fb56884ceb91a0e5b17cc8b2c866c07811bcf75dfb59fef7662',
  },
];

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'resources');
const args = process.argv.slice(2);
const force = args.includes('--force');
const withAndroid = args.includes('--android');

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

async function download(url) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`下载失败 ${res.status} ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

function readManifest() {
  try {
    return JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8'));
  } catch {
    return {};
  }
}

async function fetchMihomo(manifest) {
  const exe = join(outDir, 'mihomo.exe');
  if (!force && existsSync(exe) && manifest.mihomo?.version === MIHOMO_VERSION) {
    console.log(`mihomo ${MIHOMO_VERSION} 已存在，跳过（--force 强制重新下载）`);
    return manifest.mihomo;
  }
  console.log(`下载 ${MIHOMO_ASSET} ...`);
  const zip = await download(MIHOMO_URL);
  const actual = sha256(zip);
  if (actual !== MIHOMO_SHA256) {
    throw new Error(`mihomo 校验失败：期望 ${MIHOMO_SHA256}，实际 ${actual}`);
  }
  // 解压到独立的临时目录：下载内容不可信，不在仓库目录里展开
  const tmp = mkdtempSync(join(tmpdir(), 'fluxgate-mihomo-'));
  try {
    const zipPath = join(tmp, MIHOMO_ASSET);
    writeFileSync(zipPath, zip);
    // 用 Windows 10 起自带的 bsdtar 解 zip。必须写全路径：PATH 里排在前面的往往是 Git 自带的 GNU tar，
    // 它会把 `C:\...` 里的 `C:` 当成远程主机名而失败
    const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
    execFileSync(tar, ['-xf', zipPath, '-C', tmp]);
    const inner = `mihomo-windows-amd64-compatible.exe`;
    const candidates = [inner, `mihomo-windows-amd64-compatible-${MIHOMO_VERSION}.exe`];
    const found = candidates.map((n) => join(tmp, n)).find((p) => existsSync(p));
    if (!found) throw new Error(`zip 内未找到 mihomo 可执行文件（期望 ${candidates.join(' / ')}）`);
    renameSync(found, exe);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return { version: MIHOMO_VERSION, zipSha256: actual, exeSha256: sha256(readFileSync(exe)) };
}

async function fetchGeo(name, manifest) {
  const target = join(outDir, name);
  // Android 构建前置只要求数据在位（内核启动时读它）：文件与 manifest 记录还对得上就不联网。
  // 桌面流程保持原样，每次拉最新版（--force 可以强制重取）
  if (
    withAndroid &&
    !force &&
    existsSync(target) &&
    manifest.geo?.[name]?.sha256 === sha256(readFileSync(target))
  ) {
    console.log(`${name} 已存在，跳过`);
    return manifest.geo[name];
  }
  console.log(`下载 ${name} ...`);
  const [data, sumText] = await Promise.all([
    download(`${GEO_BASE}/${name}`),
    download(`${GEO_BASE}/${name}.sha256sum`).then((b) => b.toString('utf8')),
  ]);
  const expected = sumText.trim().split(/\s+/)[0]?.toLowerCase();
  const actual = sha256(data);
  if (expected !== actual) throw new Error(`${name} 校验失败：期望 ${expected}，实际 ${actual}`);
  if (!force && manifest.geo?.[name]?.sha256 === actual && existsSync(target)) {
    console.log(`${name} 未变化`);
  } else {
    writeFileSync(target, data);
  }
  return { sha256: actual, bytes: data.length };
}

async function fetchAndroidKernel(kernel) {
  const dir = join(outDir, 'android', kernel.abi);
  const target = join(dir, 'libmihomo.so');
  // 仓库里已经放了文件时按哈希判断要不要重下：一份 60 MB，不该每次构建都过一遍网络
  if (!force && existsSync(target) && sha256(readFileSync(target)) === kernel.sha256) {
    console.log(`Android 内核 ${kernel.abi} 已存在，跳过`);
    return { asset: kernel.asset, gzSha256: kernel.gzSha256, sha256: kernel.sha256 };
  }
  console.log(`下载 ${kernel.asset} ...`);
  const gz = await download(
    `https://github.com/MetaCubeX/mihomo/releases/download/${MIHOMO_VERSION}/${kernel.asset}`,
  );
  const gzActual = sha256(gz);
  if (gzActual !== kernel.gzSha256) {
    throw new Error(`${kernel.asset} 校验失败：期望 ${kernel.gzSha256}，实际 ${gzActual}`);
  }
  const bin = gunzipSync(gz);
  const binActual = sha256(bin);
  if (binActual !== kernel.sha256) {
    throw new Error(`${kernel.abi} 内核校验失败：期望 ${kernel.sha256}，实际 ${binActual}`);
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(target, bin);
  return { asset: kernel.asset, gzSha256: gzActual, sha256: binActual, bytes: bin.length };
}

// Gradle 的 assets.srcDir 指向这个目录（gen/android/app/build.gradle.kts）：geo 数据复用桌面那份，不重复下载
function stageAndroidAssets() {
  const geoDir = join(outDir, 'android', 'geo');
  mkdirSync(geoDir, { recursive: true });
  for (const name of GEO_FILES) copyFileSync(join(outDir, name), join(geoDir, name));
  console.log('Android assets（geo 数据）就绪');
}

mkdirSync(outDir, { recursive: true });
const manifest = readManifest();
const mihomo = await fetchMihomo(manifest);
const geo = {};
for (const name of GEO_FILES) geo[name] = await fetchGeo(name, manifest);

// 没带 --android 时保留上次的记录，别把已经有的一份抹掉
const android = withAndroid ? {} : manifest.android;
if (withAndroid) {
  for (const kernel of ANDROID_KERNELS) {
    android[kernel.abi] = await fetchAndroidKernel(kernel);
  }
  stageAndroidAssets();
}

writeFileSync(
  join(outDir, 'manifest.json'),
  JSON.stringify({ fetchedAt: new Date().toISOString(), mihomo, geo, ...(android ? { android } : {}) }, null, 2) + '\n',
);
console.log('resources/ 就绪');
