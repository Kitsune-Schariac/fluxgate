import { CircleAlert, CircleCheck, LocateFixed, RotateCw, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';

import type { CompileStatus, Issue } from '../lib/ipc';

interface CompileStatusBarProps {
  status: CompileStatus | null;
  /** 点击某条问题的「定位」 */
  onLocate: (location: Issue['location']) => void;
}

/** 代理组、规则、设置三页顶部的编译状态：问题列表可点击定位；没问题时只显示一行「已生效」。 */
export function CompileStatusBar({ status, onLocate }: CompileStatusBarProps) {
  if (status === null) return null;

  if (status.pending) {
    return (
      <p className="mb-4 flex items-center gap-2 text-xs text-fg-muted" role="status">
        <RotateCw aria-hidden size={14} className="motion-safe:animate-spin" />
        正在编译并应用配置…
      </p>
    );
  }

  if (status.state === 'ok') {
    return (
      <div className="mb-4 flex flex-col gap-2" role="status">
        {status.appliedAt !== null && (
          <p className="flex items-center gap-2 text-xs text-fg-muted">
            <CircleCheck aria-hidden size={14} className="text-accent-text" />
            配置已生效（{new Date(status.appliedAt * 1000).toLocaleTimeString('zh-CN')}）
          </p>
        )}
        {status.warnings.length > 0 && (
          <IssueList
            issues={status.warnings}
            icon={<TriangleAlert aria-hidden size={14} className="shrink-0 text-fg-muted" />}
            onLocate={onLocate}
          />
        )}
      </div>
    );
  }

  const title =
    status.state === 'invalid'
      ? `配置有 ${String(status.issues.length)} 个问题，没有应用，内核继续使用上一份配置`
      : '内核拒绝了新配置，继续使用上一份配置';
  return (
    <div role="alert" className="mb-4 rounded-lg border border-danger/40 bg-surface px-4 py-3">
      <p className="flex items-center gap-2 text-sm font-medium text-danger">
        <CircleAlert aria-hidden size={16} />
        {title}
      </p>
      <div className="mt-2">
        <IssueList issues={status.issues} onLocate={onLocate} />
      </div>
    </div>
  );
}

function IssueList({
  issues,
  icon,
  onLocate,
}: {
  issues: Issue[];
  icon?: ReactNode;
  onLocate: (location: Issue['location']) => void;
}) {
  return (
    <ul className="flex flex-col gap-1">
      {issues.map((issue, index) => (
        <li key={`${issue.message}-${String(index)}`} className="flex items-start gap-2 text-xs">
          {icon}
          <span className="min-w-0 flex-1 break-words select-text">{issue.message}</span>
          <button
            type="button"
            onClick={() => {
              onLocate(issue.location);
            }}
            className={[
              'flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-accent-text outline-none',
              'hover:bg-accent-soft focus-visible:ring-2 focus-visible:ring-accent',
            ].join(' ')}
          >
            <LocateFixed aria-hidden size={13} />
            定位
          </button>
        </li>
      ))}
    </ul>
  );
}
