// 拉取随包内置的 mihomo 内核与 geo 数据到 resources/（不提交 git，父任务 design.md §9）。
//
// 用法：pnpm fetch-resources（通过 node --use-env-proxy 复用环境里的 HTTP(S)_PROXY）
// - mihomo 固定版本 + 写死 sha256：内核升级必须改这里，杜绝构建时悄悄换了二进制
// - geo 数据是滚动更新的 latest 发布，按同名 .sha256sum 校验完整性，实际哈希记入 resources/manifest.json

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIHOMO_VERSION = 'v1.19.33';
const MIHOMO_ASSET = `mihomo-windows-amd64-compatible-${MIHOMO_VERSION}.zip`;
const MIHOMO_SHA256 = '7aaf636a4f2172dcd8ec34ac4f52797b059195e5afd6409508c963e545f8864d';
const MIHOMO_URL = `https://github.com/MetaCubeX/mihomo/releases/download/${MIHOMO_VERSION}/${MIHOMO_ASSET}`;
const GEO_BASE = 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest';
const GEO_FILES = ['geosite.dat', 'country.mmdb'];

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'resources');
const force = process.argv.includes('--force');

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

mkdirSync(outDir, { recursive: true });
const manifest = readManifest();
const mihomo = await fetchMihomo(manifest);
const geo = {};
for (const name of GEO_FILES) geo[name] = await fetchGeo(name, manifest);
writeFileSync(
  join(outDir, 'manifest.json'),
  JSON.stringify({ fetchedAt: new Date().toISOString(), mihomo, geo }, null, 2) + '\n',
);
console.log('resources/ 就绪');
