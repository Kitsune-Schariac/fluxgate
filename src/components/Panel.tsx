import type { ReactNode } from 'react';

interface PanelProps {
  title: string;
  /** 标题栏右侧的操作（例如「添加订阅」按钮） */
  actions?: ReactNode;
  children: ReactNode;
}

/** 页面内的分组卡片：标题 + 内容。页面由若干 Panel 纵向堆叠。 */
export function Panel({ title, actions, children }: PanelProps) {
  return (
    // 与首页、代理页等新页面的卡片一致：白卡片 + 轻阴影，不描边
    <section className="rounded-xl bg-surface shadow-sm">
      <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-2.5">
        <h2 className="text-sm font-semibold">{title}</h2>
        {/* 负外边距：h-7 的按钮不撑高标题栏，有无操作时标题栏一样高 */}
        {actions && <div className="-my-1 flex items-center gap-2">{actions}</div>}
      </div>
      <div className="px-4 py-3">{children}</div>
    </section>
  );
}
