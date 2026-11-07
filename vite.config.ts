import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// Tauri 开发约定：固定端口（与 tauri.conf.json 的 devUrl 一致），端口被占就直接失败而不是换端口，
// 否则 Tauri 会连到一个不存在的地址。1420 避开了 FlClash 占用的 7890–7892
export default defineConfig({
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: { ignored: ['**/src-tauri/**', '**/target/**'] },
  },
  build: {
    // WebView2 跟随 Edge 常青更新，不需要为旧浏览器降级
    target: 'es2023',
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
  },
});
