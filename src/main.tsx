import { isTauri } from '@tauri-apps/api/core';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './App';
import './index.css';
import { applyAccent, readAccent } from './lib/accent';
import { IS_ANDROID } from './lib/platform';
import { applyTheme, DARK_QUERY, readPreference, resolveTheme } from './lib/theme';

// 控件在手机上要更大的点击区，靠这个属性区分（index.css）
document.documentElement.dataset.shell = IS_ANDROID ? 'mobile' : 'desktop';
// 首次渲染前就写好主题和强调色，避免用户选了深色却先闪一下系统主题
applyTheme(resolveTheme(readPreference(), window.matchMedia(DARK_QUERY).matches));
applyAccent(readAccent());

// 普通浏览器里打开 dev server 时没有 Rust 后端：装一个假的，用来看界面。生产构建里这段会被整个去掉
if (import.meta.env.DEV && !isTauri()) {
  const { installMockBackend } = await import('./dev/mockBackend');
  installMockBackend();
}

const root = document.getElementById('root');
if (!root) throw new Error('index.html 缺少 #root 节点');

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
