import type { ReactNode } from 'react';

interface PanelProps {
  title: string;
  children: ReactNode;
}

/** 页面内的分组卡片：标题 + 内容。页面由若干 Panel 纵向堆叠。 */
export function Panel({ title, children }: PanelProps) {
  return (
    <section className="rounded-lg border border-line bg-surface">
      <h2 className="border-b border-line px-4 py-2.5 text-sm font-medium">{title}</h2>
      <div className="px-4 py-3">{children}</div>
    </section>
  );
}
