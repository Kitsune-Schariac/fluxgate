/**
 * 退场动画：React 直接卸载元素，浏览器来不及播。在卸载时（layout effect 的清理函数里）调用，
 * 等节点真的离开文档后把它接回 body，播完再丢。接回来的节点不响应任何操作，不挡下面的界面。
 */
export function playExit(node: HTMLElement, play: () => Animation): void {
  if (typeof node.animate !== 'function') return;
  queueMicrotask(() => {
    // 还在文档里：开发模式下 StrictMode 的假卸载，不是真的关
    if (node.isConnected) return;
    node.inert = true;
    node.setAttribute('aria-hidden', 'true');
    document.body.append(node);
    const done = () => {
      node.remove();
    };
    const animation = play();
    animation.onfinish = done;
    animation.oncancel = done;
  });
}
