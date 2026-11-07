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

// 未开启 vitest globals，Testing Library 不会自动清理，需要手动注册
afterEach(() => {
  cleanup();
  localStorage.clear();
  delete document.documentElement.dataset.theme;
});
