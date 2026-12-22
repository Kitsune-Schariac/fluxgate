import { CircleAlert, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { IS_ANDROID } from '../lib/platform';
import { ToastContext, type ToastApi, type ToastOptions } from '../lib/toast';

interface ToastState extends ToastOptions {
  id: number;
  text: string;
}

// 带撤销的停留久一点，给人反应的时间
const DURATION_MS = 3000;
const UNDO_DURATION_MS = 6000;

/** 同一时间只显示一条：新的直接顶掉旧的（旧的撤销也随之作废）。 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<ToastState | null>(null);
  const nextId = useRef(0);

  const show = useCallback((text: string, options: ToastOptions = {}) => {
    nextId.current += 1;
    setToast({ id: nextId.current, text, ...options });
  }, []);
  const api = useMemo<ToastApi>(() => ({ show }), [show]);

  useEffect(() => {
    if (toast === null) return;
    const timer = window.setTimeout(
      () => {
        setToast((current) => (current?.id === toast.id ? null : current));
      },
      toast.undo ? UNDO_DURATION_MS : DURATION_MS,
    );
    return () => {
      window.clearTimeout(timer);
    };
  }, [toast]);

  return (
    <ToastContext value={api}>
      {children}
      {/* 读屏区域常驻，内容变化才会被播报 */}
      <div
        role={toast?.tone === 'error' ? 'alert' : 'status'}
        className={[
          'pointer-events-none fixed inset-x-0 z-50 flex justify-center px-4',
          IS_ANDROID ? 'bottom-14' : 'bottom-6',
        ].join(' ')}
      >
        {toast !== null && (
          // 反色胶囊：两种主题下都和页面拉开对比；错误只在前面加图标，不换底色（红底白字在深色主题下不达标）
          <div
            key={toast.id}
            className="pointer-events-auto flex max-w-xl items-center gap-3 rounded-xl bg-fg py-2 pr-2 pl-4 text-sm text-canvas shadow-lg"
          >
            {toast.tone === 'error' && <CircleAlert aria-hidden size={16} className="shrink-0" />}
            <span className="min-w-0 break-words">{toast.text}</span>
            {toast.undo && (
              <button
                type="button"
                onClick={() => {
                  toast.undo?.();
                  setToast(null);
                }}
                className="shrink-0 rounded-md px-2 py-0.5 font-semibold underline outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                撤销
              </button>
            )}
            <button
              type="button"
              aria-label="关闭提示"
              onClick={() => {
                setToast(null);
              }}
              className="flex size-6 shrink-0 items-center justify-center rounded-md opacity-70 outline-none hover:opacity-100 focus-visible:ring-2 focus-visible:ring-accent"
            >
              <X aria-hidden size={14} />
            </button>
          </div>
        )}
      </div>
    </ToastContext>
  );
}
