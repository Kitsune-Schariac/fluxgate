import { RotateCw } from 'lucide-react';
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';

import { EASE, reducedMotion } from '../desktop/motion';
import { useBackStack } from '../hooks/useBackStack';
import { useImeBottom } from '../hooks/useImeBottom';
import { playExit } from '../lib/exit';
import { currentShift } from '../lib/paneTransition';
import { IS_ANDROID } from '../lib/platform';
import { BUTTON, BUTTON_TALL, PRIMARY_BUTTON, PRIMARY_BUTTON_TALL } from '../lib/styles';

/**
 * 弹层自己的关闭入口。Android 上它走 history.back()，这样界面上的「取消」和系统返回键
 * 落到同一个 popstate 处理，界面状态和浏览器历史不会错位（design §3）。
 * 放在 context 里是因为取消按钮由 DialogActions 渲染，而它拿到的 onClose 是父组件传的。
 */
const ModalCloseContext = createContext<(() => void) | null>(null);

const SHEET_IN_MS = 400;
const SHEET_OUT_MS = 260;
/** 松手时往下的速度（px/ms）超过它就关，不看拖了多远 */
const FLING = 0.5;

/** 正在拖的弹层：起点、最近一次位置和速度 */
interface SheetDrag {
  startY: number;
  /** 按下时面板已有的位移（进场动画没播完就被按住） */
  base: number;
  y: number;
  at: number;
  velocity: number;
}

/** 原生 <dialog>：showModal 自带焦点约束、Esc 关闭和背景遮罩，不引入组件库。 */
export function Modal({
  title,
  busy,
  onClose,
  children,
}: {
  title: string;
  /** 进行中时不允许 Esc 关闭，避免请求还在跑界面就消失 */
  busy: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const openerRef = useRef<Element | null>(null);
  const titleId = useId();
  const { push, back } = useBackStack();
  const ime = useImeBottom();
  const scrimRef = useRef<HTMLSpanElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<SheetDrag | null>(null);
  // popstate 回调每层只有一个：用 ref 读最新的 busy / onClose，重渲染时不重复压历史
  const latest = useRef({ busy, onClose });

  useEffect(() => {
    latest.current = { busy, onClose };
  }, [busy, onClose]);

  useEffect(() => {
    const dialog = ref.current;
    // 只记第一次：StrictMode 会把 effect 跑两遍，第二遍时焦点已经在弹窗里了
    openerRef.current ??= document.activeElement;
    if (dialog && !dialog.open) dialog.showModal();
    // 关闭是父组件直接卸载，浏览器不会自己把焦点还回去：交还给打开它的那个控件。
    // 焦点已经落到别处（比如紧接着开了另一个弹窗）就不抢
    return () => {
      const active = document.activeElement;
      if (active !== null && active !== document.body && !(dialog?.contains(active) ?? false)) return;
      const opener = openerRef.current;
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  // 手机上的进出场。父组件关弹层就是直接卸载，退场靠把卸下来的节点接回来播完（lib/exit.ts），
  // 这样返回键、取消、保存成功几条关闭路径不用各接一遍
  useLayoutEffect(() => {
    const dialog = ref.current;
    const scrim = scrimRef.current;
    const panel = panelRef.current;
    if (!IS_ANDROID || dialog === null || scrim === null || panel === null) return;
    if (typeof panel.animate !== 'function') return;
    if (!dialog.open) dialog.showModal();
    if (reducedMotion()) {
      dialog.animate([{ opacity: 0 }, { opacity: 1 }], 150);
    } else {
      panel.animate([{ transform: 'translateY(100%)' }, { transform: 'none' }], {
        duration: SHEET_IN_MS,
        easing: EASE,
      });
      scrim.animate([{ opacity: 0 }, { opacity: 1 }], { duration: SHEET_IN_MS * 0.6 });
    }
    return () => {
      // 从当前位置滑出去：拖到一半松手、进场没播完就返回，都接得上
      const { y } = currentShift(panel);
      const { opacity } = getComputedStyle(scrim);
      const height = panel.offsetHeight;
      playExit(dialog, () => {
        if (reducedMotion()) return dialog.animate([{ opacity: 1 }, { opacity: 0 }], 150);
        scrim.animate([{ opacity }, { opacity: 0 }], { duration: SHEET_OUT_MS, fill: 'forwards' });
        return panel.animate(
          [{ transform: `translateY(${y}px)` }, { transform: `translateY(${height}px)` }],
          { duration: SHEET_OUT_MS, easing: 'cubic-bezier(.3,0,.8,.6)', fill: 'forwards' },
        );
      });
    };
  }, []);

  // 打开时压一层：系统返回键先关弹层；有请求在跑时不关。
  // 开发模式下 StrictMode 会把 effect 跑两遍，多出来的那层会被标记成没人管，返回键顺手跳过
  useEffect(() => {
    push(() => {
      if (!latest.current.busy) latest.current.onClose();
    });
  }, [push]);

  const close = back;

  const settle = () => {
    const panel = panelRef.current;
    const scrim = scrimRef.current;
    if (panel === null || scrim === null) return;
    const { y } = currentShift(panel);
    panel.style.transform = '';
    scrim.style.opacity = '';
    if (y === 0 || reducedMotion()) return;
    panel.animate([{ transform: `translateY(${y}px)` }, { transform: 'none' }], {
      duration: 280,
      easing: EASE,
    });
  };

  const startDrag = (e: ReactPointerEvent<HTMLElement>) => {
    const panel = panelRef.current;
    if (panel === null || e.button !== 0) return;
    const base = currentShift(panel).y;
    for (const animation of panel.getAnimations()) animation.cancel();
    panel.style.transform = `translateY(${base}px)`;
    dragRef.current = { startY: e.clientY, base, y: base, at: e.timeStamp, velocity: 0 };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const moveDrag = (e: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    const panel = panelRef.current;
    const scrim = scrimRef.current;
    if (drag === null || panel === null || scrim === null) return;
    const raw = drag.base + e.clientY - drag.startY;
    // 往上没有可去的地方，请求进行中也关不掉：都只给一点阻尼
    const y = raw < 0 ? 0 : busy ? raw * 0.15 : raw;
    const elapsed = e.timeStamp - drag.at;
    if (elapsed > 0) drag.velocity = drag.velocity * 0.4 + ((y - drag.y) / elapsed) * 0.6;
    drag.y = y;
    drag.at = e.timeStamp;
    panel.style.transform = `translateY(${y}px)`;
    scrim.style.opacity = String(1 - Math.min(y / panel.offsetHeight, 1));
  };

  const endDrag = (e: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    const panel = panelRef.current;
    dragRef.current = null;
    if (drag === null || panel === null) return;
    // 停住一会儿再松手不算甩
    const velocity = e.timeStamp - drag.at > 80 ? 0 : drag.velocity;
    const far = drag.y > panel.offsetHeight * 0.35 && velocity > -FLING;
    if (busy || e.type === 'pointercancel' || !(velocity > FLING || far)) {
      settle();
      return;
    }
    close();
    // 正常情况下弹层随即卸载；父组件不让关时不能停在半截
    window.setTimeout(() => {
      if (panel.isConnected && ref.current !== null) settle();
    }, 300);
  };

  if (IS_ANDROID) {
    return (
      <ModalCloseContext value={close}>
        {/* 对话框本身铺满屏、透明：遮罩和面板都是普通元素，才能跟手和接着当前位置做动画 */}
        <dialog
          ref={ref}
          aria-labelledby={titleId}
          onCancel={(e) => {
            e.preventDefault();
            if (!busy) close();
          }}
          className="fixed inset-0 m-0 flex h-full max-h-none w-full max-w-none flex-col justify-end overflow-hidden border-0 bg-transparent p-0 text-fg backdrop:bg-transparent"
        >
          <span ref={scrimRef} aria-hidden className="absolute inset-0 bg-scrim" />
          <div
            ref={panelRef}
            className="relative flex max-h-[85vh] flex-col rounded-t-2xl bg-surface pb-safe shadow-lg"
          >
            {/* 手柄和标题都能往下拖着关；内容区照常滚动 */}
            <div
              className="shrink-0 cursor-grab touch-none border-b border-line select-none"
              onPointerDown={startDrag}
              onPointerMove={moveDrag}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
            >
              <span aria-hidden className="mx-auto mt-2 block h-1 w-9 rounded-full bg-fg-muted/40" />
              <h2 id={titleId} className="px-4 pt-2 pb-3 text-base font-semibold break-words">
                {title}
              </h2>
            </div>
            {/* 键盘弹出时底部让出键盘高度，不然输入框会藏在键盘下面 */}
            <div
              className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-3 pb-4 outline-none"
              style={ime > 0 ? { paddingBottom: ime + 16 } : undefined}
            >
              {children}
            </div>
          </div>
        </dialog>
      </ModalCloseContext>
    );
  }

  return (
    <ModalCloseContext value={onClose}>
      <dialog
        ref={ref}
        aria-labelledby={titleId}
        onCancel={(e) => {
          e.preventDefault();
          if (!busy) onClose();
        }}
        className="dialog m-auto w-[min(32rem,calc(100vw-2rem))]"
      >
        <h2 id={titleId} className="px-5 pt-4 pb-1 text-base font-semibold">
          {title}
        </h2>
        {/* 内容比窗口高时在弹窗内部滚，底部的提交按钮不会被挤到屏幕外 */}
        <div className="max-h-[calc(100vh-8rem)] overflow-y-auto px-5 pt-2 pb-5">{children}</div>
      </dialog>
    </ModalCloseContext>
  );
}

/** 对话框底部：错误提示 + 取消 / 提交。提交按钮是 type=submit，放在 <form> 里用。 */
export function DialogActions({
  busy,
  busyText,
  submitText,
  error,
  onClose,
  danger = false,
}: {
  busy: boolean;
  busyText: string;
  submitText: string;
  error: string | null;
  onClose: () => void;
  danger?: boolean;
}) {
  // 在弹层里时用弹层自己的关闭路径（手机上走 history.back()）；单独用 DialogActions 时退回传进来的
  const modalClose = useContext(ModalCloseContext);
  const cancel = modalClose ?? onClose;
  return (
    <>
      {error !== null && (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2 pt-1">
        <button
          type="button"
          className={IS_ANDROID ? BUTTON_TALL : BUTTON}
          disabled={busy}
          onClick={cancel}
        >
          取消
        </button>
        <button
          type="submit"
          disabled={busy}
          className={
            danger
              ? IS_ANDROID
                ? [BUTTON_TALL, 'border-danger text-danger'].join(' ')
                : 'btn btn-danger'
              : IS_ANDROID
                ? PRIMARY_BUTTON_TALL
                : PRIMARY_BUTTON
          }
        >
          {busy && <RotateCw aria-hidden size={15} className="motion-safe:animate-spin" />}
          {busy ? busyText : submitText}
        </button>
      </div>
    </>
  );
}
