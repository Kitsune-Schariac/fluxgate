import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './App';
import './index.css';
import { applyTheme, DARK_QUERY, readPreference, resolveTheme } from './lib/theme';

// 首次渲染前就写好 data-theme，避免用户选了深色却先闪一下系统主题
applyTheme(resolveTheme(readPreference(), window.matchMedia(DARK_QUERY).matches));

const root = document.getElementById('root');
if (!root) throw new Error('index.html 缺少 #root 节点');

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
