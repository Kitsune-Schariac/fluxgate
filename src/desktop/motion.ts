// 桌面端过渡动画的公共部分。只动 transform 和 opacity，全部可以半路打断

export const EASE = 'cubic-bezier(.32,.72,0,1)';

export function reducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** 弹层从触发它的控件长出来：底板从控件的位置和大小变过去，内容过半再出，字不会跟着拉扁 */
export function growFrom(panel: HTMLElement, plate: HTMLElement, from: DOMRect | null) {
  // jsdom 没有 Web Animations
  if (typeof panel.animate !== 'function') return;
  if (from === null || reducedMotion()) {
    panel.animate([{ opacity: 0 }, { opacity: 1 }], 150);
    return;
  }
  const to = panel.getBoundingClientRect();
  if (to.width === 0) return;
  const shift = `translate(${from.x - to.x}px,${from.y - to.y}px)`;
  plate.animate(
    [
      { transform: `${shift} scale(${from.width / to.width},${from.height / to.height})`, opacity: 0.4 },
      { opacity: 1, offset: 0.3 },
      { transform: 'none' },
    ],
    { duration: 260, easing: EASE },
  );
  for (const child of panel.children) {
    if (child === plate) continue;
    child.animate([{ opacity: 0 }, { opacity: 0, offset: 0.45 }, { opacity: 1 }], { duration: 260 });
  }
}
