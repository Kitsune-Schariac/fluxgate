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
    <section className="card flex flex-col gap-3">
      <div className="flex min-h-5 items-center justify-between gap-3">
        <h2 className="font-semibold">{title}</h2>
        {/* 负外边距：按钮不撑高标题行，有无操作时一样高 */}
        {actions && <div className="-my-2 flex items-center gap-2">{actions}</div>}
      </div>
      <div>{children}</div>
    </section>
  );
}
