import { cleanup } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

// jsdom 没有 matchMedia；默认按「系统为浅色」模拟，个别用例可再覆盖
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })),
});

// jsdom 31 的 <dialog> 没有实现 showModal / close：补最小行为（切换 open 属性、close 时派发 close 事件）
if (typeof HTMLDialogElement.prototype.showModal !== 'function') {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.open = false;
    this.dispatchEvent(new Event('close'));
  };
}

// 未开启 vitest globals，Testing Library 不会自动清理，需要手动注册
afterEach(() => {
  cleanup();
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.accent;
  document.documentElement.removeAttribute('style');
});
