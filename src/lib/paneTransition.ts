// 手机端切页过渡。旧页面照常卸载（连接页的实时订阅要跟着停），
// 换页前先把它的画面克隆一份留在原地，新旧两层一起推。只动 transform 和 opacity。
import { EASE, reducedMotion } from './motion';

/** push / pop：进出下一级；left / right：换到左边 / 右边的标签 */
export type PaneDirection = 'push' | 'pop' | 'left' | 'right';

const PUSH_MS = 420;
const POP_MS = 360;
const TAB_MS = 280;
/** 推入时旧页跟着左移多少，露出「压在下面」的关系 */
const PARALLAX = 0.25;

interface PaneParts {
  /** 真实的滚动容器，切页前后是同一个元素 */
  pane: HTMLElement;
  /** 放旧画面的空层，React 不往里渲染东西 */
  ghostHost: HTMLElement;
  /** 顶栏标题里的文字 */
  title: HTMLElement;
}

/** 正在飞的标题：中途又切页时从它当前的位置接着飞 */
let flight: { node: HTMLElement; target: HTMLElement; text: string } | null = null;
let lastDirection: PaneDirection | null = null;

export function currentShift(el: Element): { x: number; y: number } {
  const { transform } = getComputedStyle(el);
  if (transform === 'none' || transform === '') return { x: 0, y: 0 };
  const matrix = new DOMMatrixReadOnly(transform);
  return { x: matrix.m41, y: matrix.m42 };
}

/** flying：正要飞去顶栏的那个名字，旧画面里不能再留一份 */
function snapshot(pane: HTMLElement, flying: HTMLElement | null): { ghost: HTMLElement; restoreScroll: () => void } {
  const ghost = pane.cloneNode(true) as HTMLElement;
  const from = pane.querySelectorAll<HTMLElement>('*');
  const to = ghost.querySelectorAll<HTMLElement>('*');
  const scrolled: [HTMLElement, number][] = [[ghost, pane.scrollTop]];
  from.forEach((source, index) => {
    const copy = to[index];
    if (copy === undefined) return;
    // 同一个 id 在页面里只能有一份，否则标签和定位会指到旧画面上
    copy.removeAttribute('id');
    if (source === flying) copy.style.visibility = 'hidden';
    if (source.scrollTop > 0) scrolled.push([copy, source.scrollTop]);
    // 画布内容和下拉框的选中项不随 cloneNode 过来
    if (source instanceof HTMLCanvasElement && copy instanceof HTMLCanvasElement && source.width > 0) {
      copy.getContext('2d')?.drawImage(source, 0, 0);
    }
    if (source instanceof HTMLSelectElement && copy instanceof HTMLSelectElement) {
      copy.selectedIndex = source.selectedIndex;
    }
  });
  return {
    ghost,
    restoreScroll: () => {
      for (const [el, top] of scrolled) el.scrollTop = top;
    },
  };
}

/** 屏幕上名字正好是 text 的那一行（`data-nav-title` 标在行内的名字上） */
function findRowTitle(pane: HTMLElement, text: string, prefer: HTMLElement | null): HTMLElement | null {
  if (prefer !== null && prefer.isConnected && prefer.textContent === text) return prefer;
  const area = pane.getBoundingClientRect();
  for (const el of pane.querySelectorAll<HTMLElement>('[data-nav-title]')) {
    if (el.textContent !== text) continue;
    const rect = el.getBoundingClientRect();
    if (rect.bottom > area.top && rect.top < area.bottom) return el;
  }
  return null;
}

function endFlight() {
  if (flight === null) return;
  flight.node.remove();
  flight.target.style.visibility = '';
  flight = null;
}

/** 标题在列表行和顶栏之间移动：同一段文字按字号比例缩放，两端的真实文字先藏起来，落位再交还 */
function fly(text: string, from: { rect: DOMRect; size: number }, target: HTMLElement, duration: number) {
  const to = target.getBoundingClientRect();
  if (to.width === 0 || from.rect.width === 0) return;
  const style = getComputedStyle(target);
  const node = document.createElement('span');
  node.textContent = text;
  node.setAttribute('aria-hidden', 'true');
  Object.assign(node.style, {
    position: 'fixed',
    left: `${to.left}px`,
    top: `${to.top}px`,
    maxWidth: `${to.width + 1}px`,
    height: `${to.height}px`,
    lineHeight: `${to.height}px`,
    fontFamily: style.fontFamily,
    fontSize: style.fontSize,
    fontWeight: style.fontWeight,
    letterSpacing: style.letterSpacing,
    color: style.color,
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    transformOrigin: '0 0',
    pointerEvents: 'none',
    zIndex: '40',
  });
  document.body.append(node);
  target.style.visibility = 'hidden';
  const mine = { node, target, text };
  flight = mine;
  const scale = from.size / Number.parseFloat(style.fontSize);
  const dy = from.rect.top + from.rect.height / 2 - (to.top + (to.height * scale) / 2);
  const animation = node.animate(
    [
      { transform: `translate(${from.rect.left - to.left}px,${dy}px) scale(${scale})` },
      { transform: 'none' },
    ],
    { duration, easing: EASE },
  );
  animation.onfinish = () => {
    if (flight === mine) endFlight();
  };
}

/** 旧标题留一份淡出，不和新标题叠在一起 */
function fadeOutTitle(title: HTMLElement): () => void {
  const rect = title.getBoundingClientRect();
  const copy = title.cloneNode(true) as HTMLElement;
  // 逐项抄：设了数字等宽这类字形特性时，font 简写读出来是空的，旧标题会掉回正文字号
  const { fontFamily, fontSize, fontWeight, lineHeight, letterSpacing, color } = getComputedStyle(title);
  return () => {
    copy.removeAttribute('id');
    copy.setAttribute('aria-hidden', 'true');
    Object.assign(copy.style, {
      position: 'fixed',
      left: `${rect.left}px`,
      top: `${rect.top}px`,
      width: `${rect.width}px`,
      fontFamily,
      fontSize,
      fontWeight,
      lineHeight,
      letterSpacing,
      color,
      visibility: '',
      pointerEvents: 'none',
      zIndex: '30',
    });
    document.body.append(copy);
    copy.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 120, fill: 'forwards' }).onfinish = () => {
      copy.remove();
    };
  };
}

/**
 * 执行一次切页。commit 必须同步把新页面渲染出来并放好滚动位置。
 * 动画播到一半又切页：从两层当前的位置接着走，不等播完。
 */
export function transitionPane(
  { pane, ghostHost, title }: PaneParts,
  direction: PaneDirection,
  pressed: HTMLElement | null,
  commit: () => void,
): void {
  // jsdom 没有 Web Animations
  if (typeof pane.animate !== 'function') {
    commit();
    return;
  }
  if (reducedMotion()) {
    commit();
    pane.animate([{ opacity: 0 }, { opacity: 1 }], 150);
    return;
  }

  const width = pane.clientWidth;
  const paneX = currentShift(pane).x;
  const oldGhost = ghostHost.firstElementChild;
  // 推入到一半就返回（或反过来）：新露出来的正是上一张旧画面，接着它的位置走
  const reversed =
    (direction === 'pop' && lastDirection === 'push') || (direction === 'push' && lastDirection === 'pop');
  const resumeX = oldGhost !== null && reversed ? currentShift(oldGhost).x : null;
  const { ghost, restoreScroll } = snapshot(pane, direction === 'push' ? pressed : null);

  const oldText = title.textContent;
  const vertical = direction === 'push' || direction === 'pop';
  // 推入时名字从被点的那一行出发，返回时从顶栏出发；上一次还没飞完就从半路接
  const origin =
    flight !== null
      ? { el: flight.node, text: flight.text }
      : direction === 'push'
        ? { el: pressed, text: pressed?.textContent ?? '' }
        : { el: title, text: oldText };
  const from =
    vertical && origin.el !== null && origin.el.isConnected
      ? {
          rect: origin.el.getBoundingClientRect(),
          size:
            Number.parseFloat(getComputedStyle(origin.el).fontSize) *
            (flight === null ? 1 : new DOMMatrixReadOnly(getComputedStyle(origin.el).transform).a),
        }
      : null;
  endFlight();
  const leaveTitle = fadeOutTitle(title);

  for (const animation of pane.getAnimations()) animation.cancel();
  commit();
  lastDirection = direction;

  ghostHost.replaceChildren(ghost);
  restoreScroll();
  // 推入时新页盖在旧画面上，返回时旧画面盖在新页上
  ghostHost.style.zIndex = direction === 'push' ? '0' : '2';

  const newText = title.textContent;
  if (newText !== oldText) {
    const flown = direction === 'pop' ? oldText : newText;
    const target = direction === 'pop' ? findRowTitle(pane, oldText, null) : title;
    const flies = from !== null && origin.text === flown && target !== null;
    if (flies) fly(flown, from, target, direction === 'push' ? PUSH_MS : POP_MS);
    if (!(flies && direction === 'pop')) leaveTitle();
    if (!(flies && direction === 'push')) {
      title.animate([{ opacity: 0 }, { opacity: 0, offset: 0.4 }, { opacity: 1 }], TAB_MS);
    }
  }

  let enter: Animation;
  if (vertical) {
    const push = direction === 'push';
    const options = { duration: push ? PUSH_MS : POP_MS, easing: EASE };
    const startX = resumeX ?? (push ? width : -width * PARALLAX);
    ghost.animate(
      [
        { transform: `translateX(${paneX}px)` },
        { transform: `translateX(${push ? -width * PARALLAX : width}px)` },
      ],
      { ...options, fill: 'forwards' },
    );
    enter = pane.animate(
      [{ transform: `translateX(${startX}px)` }, { transform: 'none' }],
      options,
    );
  } else {
    // 换标签是高频操作：不整屏平移，旧内容先淡出，新内容再从所选一侧移进来
    const side = direction === 'right' ? 1 : -1;
    ghost.animate([{ opacity: 1 }, { opacity: 0 }], { duration: TAB_MS * 0.3, fill: 'forwards' });
    enter = pane.animate(
      [
        { transform: `translateX(${side * 24}px)`, opacity: 0 },
        // 等旧内容淡完再出现，两边不同时半透明
        {
          transform: `translateX(${side * 24}px)`,
          opacity: 0,
          offset: 0.3,
          easing: 'cubic-bezier(.2,0,0,1)',
        },
        { transform: 'none', opacity: 1 },
      ],
      { duration: TAB_MS },
    );
  }
  enter.onfinish = () => {
    if (ghost.parentElement === ghostHost) ghostHost.replaceChildren();
  };
}
