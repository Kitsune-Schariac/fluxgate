import { CircleAlert, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import { EASE, reducedMotion } from '../lib/motion';
import { playExit } from '../lib/exit';
import { currentShift } from '../lib/paneTransition';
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
          // 手机上让开标签栏（56px）和它下面的手势条
          IS_ANDROID ? 'bottom-[calc(var(--sa-bottom)+64px)]' : 'bottom-6',
        ].join(' ')}
      >
        {toast !== null && (
          <Pill
            key={toast.id}
            toast={toast}
            onClose={() => {
              setToast(null);
            }}
          />
        )}
      </div>
    </ToastContext>
  );
}

/**
 * 单独一个组件：退场要量它在屏幕上的位置，只有它自己被卸载时，清理函数才跑在节点摘掉之前。
 * 写在 ToastProvider 里的话，量到的位置和宽度全是 0。
 */
function Pill({ toast, onClose }: { toast: ToastState; onClose: () => void }) {
  const pillRef = useRef<HTMLDivElement>(null);

  // 手机上从标签栏上沿滑出来，消失时滑回去；桌面保持原样
  useLayoutEffect(() => {
    const pill = pillRef.current;
    if (!IS_ANDROID || pill === null || typeof pill.animate !== 'function') return;
    const hidden = reducedMotion() ? 'none' : 'translateY(24px)';
    pill.animate(
      [
        { transform: hidden, opacity: 0 },
        { transform: 'none', opacity: 1 },
      ],
      { duration: reducedMotion() ? 150 : 280, easing: EASE },
    );
    return () => {
      const rect = pill.getBoundingClientRect();
      const { y } = currentShift(pill);
      const { opacity } = getComputedStyle(pill);
      playExit(pill, () => {
        Object.assign(pill.style, {
          position: 'fixed',
          left: `${rect.left}px`,
          top: `${rect.top - y}px`,
          width: `${rect.width}px`,
          zIndex: '50',
          pointerEvents: 'none',
        });
        return pill.animate(
          [
            { transform: `translateY(${y}px)`, opacity },
            { transform: hidden, opacity: 0 },
          ],
          { duration: 160, fill: 'forwards' },
        );
      });
    };
  }, []);

  // 反色胶囊：两种主题下都和页面拉开对比；错误只在前面加图标，不换底色（红底白字在深色主题下不达标）
  return (
    <div
      ref={pillRef}
      className="pointer-events-auto flex max-w-xl items-center gap-3 rounded-xl bg-fg py-2 pr-2 pl-4 text-sm text-canvas shadow-lg"
    >
      {toast.tone === 'error' && <CircleAlert aria-hidden size={16} className="shrink-0" />}
      <span className="min-w-0 break-words">{toast.text}</span>
      {toast.undo && (
        <button
          type="button"
          onClick={() => {
            toast.undo?.();
            onClose();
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
          onClose();
        }}
        className="flex size-6 shrink-0 items-center justify-center rounded-md opacity-70 outline-none hover:opacity-100 focus-visible:ring-2 focus-visible:ring-accent"
      >
        <X aria-hidden size={14} />
      </button>
    </div>
  );
}
