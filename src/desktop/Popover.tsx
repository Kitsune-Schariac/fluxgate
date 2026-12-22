import { useEffect, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';

import { growFrom } from './motion';

interface PopoverProps {
  /** 触发它的控件：弹层从这里长出来，关闭后焦点还回去 */
  anchor: RefObject<HTMLElement | null>;
  label: string;
  width: number;
  maxHeight?: number;
  onClose: () => void;
  children: ReactNode;
}

const EDGE = 12;
const GAP = 8;

/** 非模态弹层。放到 body 下：触发它的路牌自己是一个层叠上下文，留在里面会被别的卡片盖住 */
export function Popover({ anchor, label, width, maxHeight = 480, onClose, children }: PopoverProps) {
  const ref = useRef<HTMLDivElement>(null);
  const plateRef = useRef<HTMLElement>(null);
  const close = useRef(onClose);

  useEffect(() => {
    close.current = onClose;
  }, [onClose]);

  useLayoutEffect(() => {
    const el = ref.current;
    const plate = plateRef.current;
    const trigger = anchor.current;
    if (el === null || plate === null) return;
    // 路牌上的按钮很小，从整块路牌长出来才连得上
    const from = (trigger?.closest('.sign') ?? trigger)?.getBoundingClientRect() ?? null;
    if (from !== null) {
      const { innerWidth, innerHeight } = window;
      const x = from.x + width > innerWidth - EDGE ? from.right - width : from.x;
      const below = innerHeight - from.bottom - GAP - EDGE;
      const above = from.top - GAP - EDGE;
      const height = Math.min(maxHeight, el.scrollHeight);
      // 下面放得下就放下面；不够就看哪边大，宁可矮一点也不越出窗口
      const down = below >= height || below >= above;
      const room = Math.min(maxHeight, down ? below : above);
      el.style.left = `${Math.max(EDGE, x)}px`;
      el.style.maxHeight = `${Math.max(160, room)}px`;
      if (down) el.style.top = `${from.bottom + GAP}px`;
      else el.style.bottom = `${innerHeight - from.top + GAP}px`;
    }
    growFrom(el, plate, from);
    (el.querySelector<HTMLElement>('input, button') ?? el).focus({ preventScroll: true });
    return () => {
      // 焦点还在弹层里才还给触发控件；已经点到别处的不抢
      if (el.contains(document.activeElement)) trigger?.focus({ preventScroll: true });
    };
  }, [anchor, width, maxHeight]);

  useEffect(() => {
    const inside = (target: EventTarget | null) =>
      target instanceof Node &&
      (ref.current?.contains(target) === true || anchor.current?.contains(target) === true);
    const onPointer = (e: PointerEvent) => {
      if (!inside(e.target)) close.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close.current();
    };
    const onResize = () => {
      close.current();
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
    };
  }, [anchor]);

  return createPortal(
    <div ref={ref} role="dialog" aria-label={label} tabIndex={-1} className="pop" style={{ width }}>
      <i ref={plateRef} aria-hidden className="pop-bg" />
      {children}
    </div>,
    document.body,
  );
}
