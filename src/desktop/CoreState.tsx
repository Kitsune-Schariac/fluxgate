import { CircleAlert, LocateFixed, RotateCw, TriangleAlert } from 'lucide-react';
import { useRef, useState } from 'react';

import type { CompileStatus, CoreStatus, Issue } from '../lib/ipc';
import { Popover } from './Popover';

/** 侧栏底部的状态：内核跑没跑、配置生没生效。有问题时点开看列表，逐条定位 */
export function CoreState({
  status,
  compile,
  onLocate,
}: {
  status: CoreStatus | null;
  compile: CompileStatus | null;
  onLocate: (location: Issue['location']) => void;
}) {
  const core = status?.core;
  const [tone, text] =
    core === undefined
      ? ['text-off-ring', '正在读取…']
      : core.state === 'running'
        ? ['text-ok', '内核运行中']
        : core.state === 'restarting'
          ? ['text-warn', `自动重启中（第 ${String(core.attempt)} 次）`]
          : core.state === 'faulted'
            ? ['text-danger', '内核故障']
            : ['text-off-ring', '内核未运行'];
  return (
    <div role="group" aria-label="运行状态" className="flex flex-col gap-0.5 text-xs text-fg-muted">
      <p
        className="flex items-center gap-3 px-3 py-0.5 max-[1000px]:gap-2 max-[1000px]:px-2"
        title={core?.state === 'faulted' ? core.reason : undefined}
      >
        <span aria-hidden className={['flex w-4 justify-center', tone].join(' ')}>
          <span className="dot" />
        </span>
        <span className={['min-w-0', core?.state === 'faulted' ? 'text-danger' : ''].join(' ')}>{text}</span>
      </p>
      {core?.state === 'faulted' && <p className="pb-0.5 pl-10 max-[1000px]:pl-8 break-words text-danger">{core.reason}</p>}
      <CompileState status={compile} onLocate={onLocate} />
    </div>
  );
}

function CompileState({
  status,
  onLocate,
}: {
  status: CompileStatus | null;
  onLocate: (location: Issue['location']) => void;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);

  if (status === null) return null;
  if (status.pending) {
    return (
      <p role="status" className="flex items-center gap-3 px-3 py-0.5 max-[1000px]:gap-2 max-[1000px]:px-2">
        <span className="flex w-4 justify-center">
          <RotateCw aria-hidden size={12} className="motion-safe:animate-spin" />
        </span>
        正在应用配置…
      </p>
    );
  }

  const failed = status.state !== 'ok';
  const issues = failed ? status.issues : status.warnings;
  if (issues.length === 0 && !failed) {
    return (
      <p role="status" className="py-0.5 pl-10 max-[1000px]:pl-8">
        配置已生效
      </p>
    );
  }
  const summary = failed
    ? status.state === 'invalid'
      ? `配置有 ${String(issues.length)} 个问题，未应用`
      : '内核拒绝了新配置'
    : `配置已生效，${String(issues.length)} 条提醒`;
  const Icon = failed ? CircleAlert : TriangleAlert;

  return (
    <>
      <button
        ref={anchor}
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        className={[
          'flex w-full items-start gap-3 rounded-lg px-3 py-1 text-left hover:bg-hover max-[1000px]:gap-2 max-[1000px]:px-2',
          failed ? 'text-danger' : 'text-warn',
        ].join(' ')}
        onClick={() => {
          setOpen((v) => !v);
        }}
      >
        <Icon aria-hidden size={16} className="shrink-0" />
        {/* 侧栏窄，这句话多半要折行：只在逗号后面折 */}
        <span className="min-w-0">
          {summary.split(/(?<=，)/).map((part) => (
            <span key={part} className="inline-block">
              {part}
            </span>
          ))}
        </span>
      </button>
      {open && (
        <Popover
          anchor={anchor}
          label="配置状态"
          width={400}
          onClose={() => {
            setOpen(false);
          }}
        >
          <div className="px-3 pt-1">
            <p className="font-semibold">
              {failed ? '没有应用，内核继续使用上一份配置' : '配置已生效，有几条提醒'}
            </p>
            {status.appliedAt !== null && (
              <p className="text-xs text-fg-muted">
                上次下发 {new Date(status.appliedAt * 1000).toLocaleTimeString('zh-CN')}
              </p>
            )}
          </div>
          <ul className="flex min-h-0 flex-col overflow-y-auto">
            {issues.map((issue, index) => (
              <li
                key={`${issue.message}-${String(index)}`}
                className="flex items-center gap-3 border-t border-line px-3 py-2"
              >
                <span className="min-w-0 flex-1 break-words select-text">{issue.message}</span>
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setOpen(false);
                    onLocate(issue.location);
                  }}
                >
                  <LocateFixed aria-hidden size={16} />
                  定位
                </button>
              </li>
            ))}
          </ul>
        </Popover>
      )}
    </>
  );
}
