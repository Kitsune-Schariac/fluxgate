import { RotateCw } from 'lucide-react';
import { useEffect, useId, useRef, type ReactNode } from 'react';

import { BUTTON, PRIMARY_BUTTON } from '../lib/styles';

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
  const titleId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
      className={[
        'm-auto w-[min(32rem,calc(100vw-2rem))] rounded-lg border border-line bg-surface p-0 text-fg',
        'shadow-lg backdrop:bg-scrim',
      ].join(' ')}
    >
      <h2 id={titleId} className="border-b border-line px-4 py-2.5 text-sm font-medium">
        {title}
      </h2>
      {/* 内容比窗口高时在弹窗内部滚，底部的提交按钮不会被挤到屏幕外 */}
      <div className="max-h-[calc(100vh-8rem)] overflow-y-auto px-4 py-3">{children}</div>
    </dialog>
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
  return (
    <>
      {error !== null && (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2 pt-1">
        <button type="button" className={[BUTTON, 'h-8 px-3'].join(' ')} disabled={busy} onClick={onClose}>
          取消
        </button>
        <button
          type="submit"
          disabled={busy}
          className={
            danger
              ? [BUTTON, 'h-8 border-danger px-3 text-danger'].join(' ')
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
