import { RotateCw } from 'lucide-react';
import { createContext, useContext, useEffect, useId, useRef, type ReactNode } from 'react';

import { useBackStack } from '../hooks/useBackStack';
import { useImeBottom } from '../hooks/useImeBottom';
import { IS_ANDROID } from '../lib/platform';
import { BUTTON, BUTTON_TALL, PRIMARY_BUTTON, PRIMARY_BUTTON_TALL } from '../lib/styles';

/**
 * 弹层自己的关闭入口。Android 上它走 history.back()，这样界面上的「取消」和系统返回键
 * 落到同一个 popstate 处理，界面状态和浏览器历史不会错位（design §3）。
 * 放在 context 里是因为取消按钮由 DialogActions 渲染，而它拿到的 onClose 是父组件传的。
 */
const ModalCloseContext = createContext<(() => void) | null>(null);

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

  // 打开时压一层：系统返回键先关弹层；有请求在跑时不关。
  // 开发模式下 StrictMode 会把 effect 跑两遍，多出来的那层会被标记成没人管，返回键顺手跳过
  useEffect(() => {
    push(() => {
      if (!latest.current.busy) latest.current.onClose();
    });
  }, [push]);

  const close = () => {
    if (IS_ANDROID) back();
    else onClose();
  };

  return (
    <ModalCloseContext value={close}>
      <dialog
        ref={ref}
        aria-labelledby={titleId}
        onCancel={(e) => {
          e.preventDefault();
          if (!busy) close();
        }}
        className={
          IS_ANDROID
            ? [
                // 手机上贴底、全宽、上圆角：内容区内部滚动，底部让出安全区
                'mt-auto mb-0 flex max-h-[85vh] w-full max-w-none flex-col rounded-t-2xl',
                'border-0 bg-surface p-0 pb-safe text-fg shadow-lg backdrop:bg-scrim sheet-in',
              ].join(' ')
            : 'dialog m-auto w-[min(32rem,calc(100vw-2rem))]'
        }
      >
        {IS_ANDROID && (
          // 只是视觉上的拖拽指示条：手势关闭不做，返回键和取消按钮才是关法
          <span aria-hidden className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-line" />
        )}
        <h2
          id={titleId}
          className={
            IS_ANDROID
              ? 'border-b border-line px-4 py-2.5 text-sm font-medium'
              : 'px-5 pt-4 pb-1 text-base font-semibold'
          }
        >
          {title}
        </h2>
        {/* 内容比窗口高时在弹窗内部滚，底部的提交按钮不会被挤到屏幕外。
            键盘弹出时底部让出键盘高度，不然输入框会藏在键盘下面 */}
        <div
          className={
            IS_ANDROID
              ? 'min-h-0 flex-1 overflow-y-auto px-4 pt-3 pb-4'
              : 'max-h-[calc(100vh-8rem)] overflow-y-auto px-5 pt-2 pb-5'
          }
          style={IS_ANDROID && ime > 0 ? { paddingBottom: ime + 16 } : undefined}
        >
          {children}
        </div>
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
