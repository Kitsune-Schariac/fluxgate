import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useBackStack } from './useBackStack';

// 桌面分支（IS_ANDROID 为假）在 platform.test.ts 里测判断逻辑，这里只测手机上的行为
vi.mock('../lib/platform', () => ({ IS_ANDROID: true }));

// jsdom 的 history.back() 是异步遍历：测试里换成同步派发 popstate，顺序才可断言
function spySyncBack() {
  return vi.spyOn(window.history, 'back').mockImplementation(() => {
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
}

// 每个用例结束后把残留的层清空（它们的 onPop 只是往旧数组里写，不影响后面的用例）
afterEach(() => {
  vi.restoreAllMocks();
  // 清残留时不能真的 history.back()：jsdom 的异步遍历会在下一个用例里冒出一次 popstate
  const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
  for (let i = 0; i < 10; i += 1) window.dispatchEvent(new PopStateEvent('popstate'));
  back.mockRestore();
});

describe('useBackStack', () => {
  it('pops layers last in, first out', () => {
    const order: string[] = [];
    const { result } = renderHook(() => useBackStack());
    result.current.push(() => order.push('first'));
    result.current.push(() => order.push('second'));

    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(order).toEqual(['second']);

    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(order).toEqual(['second', 'first']);
  });

  it('closes through history.back so the UI and the system key share one path', () => {
    const onPop = vi.fn();
    const backSpy = spySyncBack();
    const { result } = renderHook(() => useBackStack());
    result.current.push(onPop);

    result.current.back();

    expect(backSpy).toHaveBeenCalledTimes(1);
    expect(onPop).toHaveBeenCalledTimes(1);
  });

  it('does not touch history when nothing is open', () => {
    const backSpy = spySyncBack();
    const { result } = renderHook(() => useBackStack());
    result.current.back();
    expect(backSpy).not.toHaveBeenCalled();
  });

  it('skips layers their owner already closed on its own', () => {
    const closed = vi.fn();
    const stillOpen = vi.fn();
    const first = renderHook(() => useBackStack());
    first.result.current.push(closed);
    first.unmount();

    const second = renderHook(() => useBackStack());
    second.result.current.push(stillOpen);

    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(closed).not.toHaveBeenCalled();
    expect(stillOpen).toHaveBeenCalledTimes(1);
  });

  it('forwards one back press past a layer closed on its own, keeping history aligned', () => {
    const below = vi.fn();
    const backSpy = spySyncBack();
    const lower = renderHook(() => useBackStack());
    lower.result.current.push(below);
    const upper = renderHook(() => useBackStack());
    upper.result.current.push(vi.fn());
    // 上面那层自己关掉了（保存成功后卸载），它的历史记录还在
    upper.unmount();

    // 系统返回键：先退掉上层那条没用的历史，再自动退一步，关掉下面还开着的层
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(backSpy).toHaveBeenCalledTimes(1);
    expect(below).toHaveBeenCalledTimes(1);

    // 栈已经空了：再按返回不会再退历史
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(backSpy).toHaveBeenCalledTimes(1);
  });

  it('reuses its own cleared layer instead of stacking another history entry', () => {
    const pushState = vi.spyOn(window.history, 'pushState');
    const first = vi.fn();
    const second = vi.fn();
    const { result } = renderHook(() => useBackStack());
    result.current.push(first);
    result.current.clear();
    result.current.push(second);

    expect(pushState).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
  });

  it('stops responding to layers after clear', () => {
    const onPop = vi.fn();
    const { result } = renderHook(() => useBackStack());
    result.current.push(onPop);
    result.current.clear();

    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(onPop).not.toHaveBeenCalled();
  });
});
