import { Pause, Play, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';

import { SegmentedControl, type SegmentOption } from '../components/SegmentedControl';
import {
  errorMessage,
  onCoreLog,
  startCoreLogs,
  stopCoreLogs,
  type LogEntry,
  type LogLevel,
} from '../lib/ipc';
import { appendCapped, atLeast, formatTime, MAX_LOG_ENTRIES } from '../lib/logs';
import { IS_ANDROID } from '../lib/platform';

const LEVEL_OPTIONS: readonly SegmentOption<LogLevel>[] = [
  { value: 'debug', label: '调试' },
  { value: 'info', label: '信息' },
  { value: 'warning', label: '警告' },
  { value: 'error', label: '错误' },
];

interface Row extends LogEntry {
  id: number;
}

export function LogsPage() {
  const [level, setLevel] = useState<LogLevel>('info');
  const [rows, setRows] = useState<Row[]>([]);
  const [paused, setPaused] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 事件回调里要读最新的暂停状态，但不能因为暂停 / 继续就重新订阅内核
  const pausedRef = useRef(paused);
  const nextId = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);

  // 订阅：级别变化时重新向内核订阅（内核按订阅级别过滤，比前端过滤省流量）
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    onCoreLog((entry) => {
      if (cancelled || pausedRef.current || !atLeast(entry, level)) return;
      const row = { ...entry, id: nextId.current++ };
      setRows((prev) => appendCapped(prev, [row], MAX_LOG_ENTRIES));
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
        return startCoreLogs(level);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(errorMessage(e));
      });
    return () => {
      cancelled = true;
      unlisten?.();
      stopCoreLogs().catch(() => {
        // 窗口正在销毁时调用会失败；Rust 侧在窗口销毁时也会停止订阅
      });
    };
  }, [level]);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  // 新日志到达时贴底滚动；暂停时不动，方便翻看
  useEffect(() => {
    const el = listRef.current;
    if (el && !paused) el.scrollTop = el.scrollHeight;
  }, [rows, paused]);

  return (
    // 撑满内容区：桌面上减去外壳的标题行（约 4rem）、底部状态栏（2.5rem）和内容区下边距（1.75rem）；
    // 手机上外壳的内容区本身就是定高滚动容器，直接吃满
    <div
      className={
        IS_ANDROID
          ? 'flex h-full min-h-64 flex-col'
          : 'flex h-[calc(100vh-8.5rem)] min-h-64 flex-col'
      }
    >
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <span id="log-level-label" className="text-sm text-fg-muted">
          级别
        </span>
        <SegmentedControl
          labelledBy="log-level-label"
          options={LEVEL_OPTIONS}
          value={level}
          onChange={(next) => {
            setError(null);
            setLevel(next);
          }}
        />
        <div className="ml-auto flex items-center gap-2">
          <span className="text-xs text-fg-muted">
            {rows.length} / {MAX_LOG_ENTRIES} 条
          </span>
          <ToolbarButton
            onClick={() => {
              setPaused((p) => !p);
            }}
            pressed={paused}
          >
            {paused ? <Play aria-hidden size={15} /> : <Pause aria-hidden size={15} />}
            {paused ? '继续' : '暂停'}
          </ToolbarButton>
          <ToolbarButton
            onClick={() => {
              setRows([]);
            }}
          >
            <Trash2 aria-hidden size={15} />
            清空
          </ToolbarButton>
        </div>
      </div>
      {error !== null && (
        <p role="alert" className="mb-2 text-xs text-danger">
          订阅内核日志失败：{error}
        </p>
      )}
      {paused && <p className="mb-2 text-xs text-fg-muted">已暂停：暂停期间的新日志不会显示</p>}
      <div
        ref={listRef}
        role="log"
        aria-live={paused ? 'off' : 'polite'}
        className="min-h-0 flex-1 overflow-y-auto rounded-xl bg-surface p-2 font-mono text-xs leading-5 shadow-sm select-text"
      >
        {rows.length === 0 ? (
          <p className="p-2 text-fg-muted">暂无日志</p>
        ) : (
          rows.map((row) => (
            <div key={row.id} className="flex gap-3 px-1 hover:bg-surface-2">
              <span className="shrink-0 text-fg-muted">{formatTime(row.time)}</span>
              <span
                className={[
                  'w-12 shrink-0',
                  row.level === 'error' ? 'text-danger' : row.level === 'warning' ? 'font-semibold text-warn' : 'text-fg-muted',
                ].join(' ')}
              >
                {row.level}
              </span>
              <span className="min-w-0 break-all">{row.message}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

function ToolbarButton({
  onClick,
  pressed,
  children,
}: {
  onClick: () => void;
  pressed?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={pressed}
      className={[
        'flex h-7 items-center gap-1.5 rounded-md border border-line px-2.5 text-sm outline-none',
        'hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-accent motion-safe:transition-colors',
        pressed ? 'bg-surface-2' : '',
      ].join(' ')}
    >
      {children}
    </button>
  );
}
