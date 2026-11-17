import { CircleAlert, CircleCheck, LocateFixed, RotateCw, TriangleAlert } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import type { CoreStatusController } from '../hooks/useCoreStatus';
import type { RealtimeTraffic } from '../hooks/useRealtimeTraffic';
import { useToast } from '../hooks/useToast';
import type { CompileStatus, CoreMode, CoreStatus, Issue } from '../lib/ipc';
import { formatSpeed } from '../lib/stats';
import { SegmentedControl, type SegmentOption } from './SegmentedControl';
import { Switch } from './Switch';

interface StatusBarProps {
  core: CoreStatusController;
  traffic: RealtimeTraffic;
  compile: CompileStatus | null;
  onLocate: (location: Issue['location']) => void;
}

const MODE_OPTIONS: readonly SegmentOption<CoreMode>[] = [
  { value: 'rule', label: '规则' },
  { value: 'global', label: '全局' },
  { value: 'direct', label: '直连' },
];

/** 窗口底部常驻：内核状态、出站模式、系统代理、TUN、配置编译状态、实时速率。任何页面都能看、能改。 */
export function StatusBar({ core, traffic, compile, onLocate }: StatusBarProps) {
  const toast = useToast();
  const status = core.status;
  const settings = status?.settings;
  const disabled = status === null || core.busy;
  const tunAvailable = status?.tunAvailable ?? true;

  // 改设置失败时的原因：状态栏放不下一行错误，交给全局提示
  useEffect(() => {
    if (core.actionError !== null) toast.show(core.actionError, { tone: 'error' });
  }, [core.actionError, toast]);

  return (
    <footer
      aria-label="状态栏"
      className="relative flex h-10 shrink-0 items-center gap-4 border-t border-line bg-sidebar px-3.5 text-xs"
    >
      <CoreState status={status} />
      <span aria-hidden className="h-4 w-px bg-line" />
      <span id="statusbar-mode" className="sr-only">
        出站模式
      </span>
      <SegmentedControl
        labelledBy="statusbar-mode"
        options={MODE_OPTIONS}
        value={settings?.mode ?? 'rule'}
        disabled={disabled}
        compact
        onChange={(mode) => {
          core.update({ mode });
        }}
      />
      <span className="flex items-center gap-2">
        系统代理
        <Switch
          label="系统代理"
          checked={settings?.systemProxy ?? false}
          disabled={disabled}
          onChange={(next) => {
            core.update({ systemProxy: next });
          }}
        />
      </span>
      <span
        className="flex items-center gap-2"
        title={tunAvailable ? undefined : '未安装 FluxGate 服务，TUN 模式不可用'}
      >
        TUN
        <Switch
          label="TUN 模式"
          checked={settings?.tun ?? false}
          disabled={disabled || !tunAvailable}
          onChange={(next) => {
            core.update({ tun: next });
          }}
        />
        {!tunAvailable && <span className="text-fg-muted">未安装服务</span>}
      </span>
      <span className="flex-1" />
      <CompileState status={compile} onLocate={onLocate} />
      <span className="min-w-40 text-right font-mono text-fg-muted tabular-nums">
        {status?.core.state === 'running'
          ? `↓ ${formatSpeed(traffic.down.at(-1) ?? 0)}  ↑ ${formatSpeed(traffic.up.at(-1) ?? 0)}`
          : '—'}
      </span>
    </footer>
  );
}

function CoreState({ status }: { status: CoreStatus | null }) {
  if (status === null) return <span className="text-fg-muted">正在读取…</span>;
  const core = status.core;
  const [tone, text] =
    core.state === 'running'
      ? ['bg-ok', '内核运行中']
      : core.state === 'restarting'
        ? ['bg-warn', `自动重启中（第 ${String(core.attempt)} 次）`]
        : core.state === 'faulted'
          ? ['bg-danger', '内核故障']
          : ['bg-fg-muted', '内核未运行'];
  return (
    <span
      className="flex shrink-0 items-center gap-2"
      title={core.state === 'faulted' ? core.reason : undefined}
    >
      <span aria-hidden className={['size-2 rounded-full', tone].join(' ')} />
      {text}
    </span>
  );
}

/** 编译状态：平时一行摘要，点开是问题列表，每条可以定位到对应页面。 */
function CompileState({
  status,
  onLocate,
}: {
  status: CompileStatus | null;
  onLocate: (location: Issue['location']) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  // 点外面或按 Esc 收起
  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (status === null) return null;
  if (status.pending) {
    return (
      <span role="status" className="flex items-center gap-1.5 text-fg-muted">
        <RotateCw aria-hidden size={13} className="motion-safe:animate-spin" />
        正在应用配置…
      </span>
    );
  }

  const failed = status.state !== 'ok';
  const issues = failed ? status.issues : status.warnings;
  const summary = failed
    ? status.state === 'invalid'
      ? `配置有 ${String(status.issues.length)} 个问题，未应用`
      : '内核拒绝了新配置'
    : issues.length > 0
      ? `配置已生效 · ${String(issues.length)} 条提醒`
      : '配置已生效';
  const Icon = failed ? CircleAlert : issues.length > 0 ? TriangleAlert : CircleCheck;
  const tone = failed ? 'text-danger' : issues.length > 0 ? 'text-warn' : 'text-fg-muted';

  if (issues.length === 0 && !failed) {
    return (
      <span role="status" className="flex items-center gap-1.5 text-fg-muted">
        <Icon aria-hidden size={13} className="text-ok" />
        {summary}
      </span>
    );
  }

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => {
          setOpen((v) => !v);
        }}
        className={[
          'flex h-7 items-center gap-1.5 rounded-md px-2 font-medium outline-none',
          'hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-accent',
          tone,
        ].join(' ')}
      >
        <Icon aria-hidden size={13} />
        {summary}
      </button>
      {open && (
        <div
          role="dialog"
          aria-label="配置状态"
          className="absolute right-0 bottom-full mb-2 w-96 max-w-[calc(100vw-2rem)] rounded-xl border border-line bg-surface p-3 text-sm shadow-xl"
        >
          <p className="mb-2 px-1 font-medium">
            {failed ? '没有应用，内核继续使用上一份配置' : '配置已生效，有几条提醒'}
            {status.appliedAt !== null && (
              <span className="ml-2 text-xs font-normal text-fg-muted">
                上次下发 {new Date(status.appliedAt * 1000).toLocaleTimeString('zh-CN')}
              </span>
            )}
          </p>
          <ul className="flex max-h-72 flex-col gap-1.5 overflow-y-auto">
            {issues.map((issue, index) => (
              <li
                key={`${issue.message}-${String(index)}`}
                className="flex items-start gap-2 rounded-lg bg-surface-2 p-2 text-xs"
              >
                <span className="min-w-0 flex-1 break-words select-text">{issue.message}</span>
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onLocate(issue.location);
                  }}
                  className={[
                    'flex shrink-0 items-center gap-1 rounded-md bg-surface px-2 py-0.5 text-accent-text outline-none',
                    'hover:bg-accent-soft focus-visible:ring-2 focus-visible:ring-accent',
                  ].join(' ')}
                >
                  <LocateFixed aria-hidden size={13} />
                  定位
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
