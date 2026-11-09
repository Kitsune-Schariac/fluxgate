import type { ReactNode } from 'react';

/** 表单字段：标签在上、控件、可选的说明文字。整块是 <label>，点标签即聚焦控件。 */
export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-sm">{label}</span>
      {children}
      {hint !== undefined && <span className="text-xs text-fg-muted">{hint}</span>}
    </label>
  );
}
