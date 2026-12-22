// 发版前生成要上传到 GitHub Release 的整套文件（12-22-app-update design §6）。
//
// 先打好两端的包，再在 PowerShell 里：
//   . "$env:USERPROFILE\.fluxgate\signing\use-update-key.ps1"
//   node scripts/release-manifest.mjs --notes <更新说明.txt>
//
// 产物在 target/release-assets/<版本>/：两个安装包、latest.json、latest.json.sig、SHA256SUMS.txt，全部上传。
// 漏传 latest.json 时应用收不到这一版的提示；某一版要撤回，从 Release 里删掉它即可。
//
// 测试用：--base-url 换下载地址（配合编译时的 FLUXGATE_UPDATE_BASE），--only windows|android 只处理一端。

import { spawnSync } from 'node:child_process';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { values: args } = parseArgs({
  options: {
    notes: { type: 'string' },
    'base-url': { type: 'string' },
    only: { type: 'string' },
  },
});

function fail(message) {
  console.error(message);
  process.exit(1);
}

const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
if (!args.notes || !existsSync(args.notes)) fail('用 --notes 指定更新说明文件（纯文本，应用里按行显示）');
if (args.only && !['windows', 'android'].includes(args.only)) fail('--only 只能是 windows 或 android');
const notes = readFileSync(args.notes, 'utf8').replaceAll('\r\n', '\n').trim();
if (!notes) fail('更新说明是空的');
if (!process.env.TAURI_SIGNING_PRIVATE_KEY_PATH) {
  fail('没有设置更新签名变量，先在 PowerShell 里运行：. "$env:USERPROFILE\\.fluxgate\\signing\\use-update-key.ps1"');
}

const baseUrl =
  args['base-url'] ?? `https://github.com/Kitsune-Schariac/fluxgate/releases/download/v${version}`;
const apkDir = join(root, 'src-tauri/gen/android/app/build/outputs/apk/universal/release');
const packages = [
  {
    os: 'windows',
    platform: 'windows-x86_64',
    source: join(root, `target/release/bundle/nsis/FluxGate_${version}_x64-setup.exe`),
    name: `FluxGate_${version}_x64-setup.exe`,
  },
  {
    os: 'android',
    platform: 'android-aarch64',
    source: join(apkDir, 'app-universal-release.apk'),
    name: `FluxGate_${version}_android-arm64.apk`,
  },
].filter((p) => !args.only || p.os === args.only);

// APK 的文件名不带版本号，改了版本忘记重新打包时会把旧包当新版发出去
if (packages.some((p) => p.os === 'android')) {
  const metadata = join(apkDir, 'output-metadata.json');
  const built = existsSync(metadata)
    ? JSON.parse(readFileSync(metadata, 'utf8')).elements[0].versionName
    : '（还没打包）';
  if (built !== version) fail(`APK 的版本是 ${built}，与 package.json 的 ${version} 不一致，请重新打包`);
}

const outDir = join(root, 'target/release-assets', version);
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const assets = {};
const sums = [];
for (const { platform, source, name } of packages) {
  if (!existsSync(source)) fail(`找不到安装包：${source}`);
  const body = readFileSync(source);
  const sha256 = createHash('sha256').update(body).digest('hex');
  copyFileSync(source, join(outDir, name));
  assets[platform] = { url: `${baseUrl}/${name}`, size: body.length, sha256 };
  sums.push(`${sha256}  ${name}\n`);
}
writeFileSync(join(outDir, 'SHA256SUMS.txt'), sums.join(''));

const manifestPath = join(outDir, 'latest.json');
const manifest = Buffer.from(
  `${JSON.stringify({ version, publishedAt: new Date().toISOString(), notes, assets }, null, 2)}\n`,
);
writeFileSync(manifestPath, manifest);

// 直接跑 CLI 的 js 入口：经 pnpm 要开 shell，Windows 上路径里的空格和中文容易出问题
const signed = spawnSync(
  process.execPath,
  [join(root, 'node_modules/@tauri-apps/cli/tauri.js'), 'signer', 'sign', manifestPath],
  { cwd: root, encoding: 'utf8' },
);
if (signed.status !== 0) fail(`签名失败：\n${signed.stderr}`);

// 用代码里写死的公钥回验：拿错密钥签出来的清单，所有已安装的应用都会拒绝
const decode = (text) => Buffer.from(text.trim(), 'base64').toString('utf8').split('\n');
const source = readFileSync(join(root, 'crates/fluxgate-core/src/update.rs'), 'utf8');
const embedded = /const PUBLIC_KEY: &str\s*=\s*"([^"]+)"/.exec(source);
if (!embedded) fail('在 update.rs 里找不到 PUBLIC_KEY');
// minisign 格式：2 字节算法 + 8 字节密钥编号 + 正文
const publicKey = Buffer.from(decode(embedded[1])[1], 'base64');
const signature = Buffer.from(decode(readFileSync(`${manifestPath}.sig`, 'utf8'))[1], 'base64');
const key = createPublicKey({
  key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), publicKey.subarray(10)]),
  format: 'der',
  type: 'spki',
});
const digest = createHash('blake2b512').update(manifest).digest();
if (
  !publicKey.subarray(2, 10).equals(signature.subarray(2, 10)) ||
  !verify(null, digest, key, signature.subarray(10))
) {
  fail('签名与代码里的公钥对不上：用错了密钥');
}

console.log(`已生成 ${outDir}`);
for (const line of sums) process.stdout.write(`  ${line}`);
