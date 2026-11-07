// 打包前准备：release 构建 fluxgate-svc，复制成 Tauri externalBin 要求的「带 target triple 后缀」文件名，
// 并确认 resources/ 已由 pnpm fetch-resources 准备好。只在 pnpm bundle 时运行，日常开发与质量门禁不依赖它。

import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const TRIPLE = 'x86_64-pc-windows-msvc';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

for (const f of ['mihomo.exe', 'geosite.dat', 'country.mmdb']) {
  if (!existsSync(join(root, 'resources', f))) {
    console.error(`缺少 resources/${f}，请先运行 pnpm fetch-resources`);
    process.exit(1);
  }
}

execFileSync('cargo', ['build', '--release', '-p', 'fluxgate-svc'], { cwd: root, stdio: 'inherit' });

const outDir = join(root, 'src-tauri', 'binaries');
mkdirSync(outDir, { recursive: true });
copyFileSync(
  join(root, 'target', 'release', 'fluxgate-svc.exe'),
  join(outDir, `fluxgate-svc-${TRIPLE}.exe`),
);
console.log(`已准备 src-tauri/binaries/fluxgate-svc-${TRIPLE}.exe`);
