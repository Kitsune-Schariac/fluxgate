import { Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { HeaderActions } from '../components/HeaderActions';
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
    // 外壳的内容区本身就是定高滚动容器，直接吃满
    <div className="flex h-full min-h-64 flex-col">
      <HeaderActions>
        <button
          type="button"
          className="btn"
          aria-pressed={paused}
          onClick={() => {
            setPaused((p) => !p);
          }}
        >
          {paused ? '继续' : '暂停'}
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label="清空"
          onClick={() => {
            setRows([]);
          }}
        >
          <Trash2 aria-hidden size={20} />
        </button>
      </HeaderActions>
      <span id="log-level-label" className="sr-only">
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
      <p className="my-2 text-xs text-fg-muted">
        {paused ? '已暂停：暂停期间的新日志不会显示' : `${String(rows.length)} / ${String(MAX_LOG_ENTRIES)} 条`}
      </p>
      {error !== null && (
        <p role="alert" className="mb-2 text-xs text-danger">
          订阅内核日志失败：{error}
        </p>
      )}
      <div
        ref={listRef}
        role="log"
        aria-live={paused ? 'off' : 'polite'}
        className="card min-h-0 flex-1 overflow-y-auto p-2 font-mono text-xs leading-5 select-text"
      >
        {rows.length === 0 ? (
          <p className="p-2 text-fg-muted">暂无日志</p>
        ) : (
          rows.map((row) => (
            // 时间和级别跟正文接着写：手机窄，分三列正文只剩半屏
            <p
              key={row.id}
              className={[
                'rounded-sm px-2 py-1 wrap-anywhere',
                row.level === 'error' ? 'bg-danger-soft text-danger' : row.level === 'warning' ? 'text-warn' : '',
              ].join(' ')}
            >
              <span className={row.level === 'error' ? '' : 'text-fg-muted'}>{formatTime(row.time)}</span>{' '}
              {LEVEL_OPTIONS.find((o) => o.value === row.level)?.label ?? row.level} {row.message}
            </p>
          ))
        )}
      </div>
    </div>
  );
}
