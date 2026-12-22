import { Pause, Play } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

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

const LEVELS: readonly SegmentOption<LogLevel>[] = [
  { value: 'debug', label: '调试' },
  { value: 'info', label: '信息' },
  { value: 'warning', label: '警告' },
  { value: 'error', label: '错误' },
];
/** 离底边这么近就算「在看最新的」，新日志来了继续跟着滚 */
const NEAR_BOTTOM = 40;

interface Row extends LogEntry {
  id: number;
}

/** 日志：内核打的每一行。往上翻时不抢滚动位置，回到底部又继续跟 */
export function LogsPage() {
  const [level, setLevel] = useState<LogLevel>('info');
  const [rows, setRows] = useState<Row[]>([]);
  const [paused, setPaused] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 事件回调里要读最新的暂停状态，但不能因为暂停 / 继续就重新订阅内核
  const pausedRef = useRef(paused);
  const nextId = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  const follow = useRef(true);

  // 级别变化时重新向内核订阅（内核按订阅级别过滤，比前端过滤省流量）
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

  useEffect(() => {
    const el = listRef.current;
    if (el !== null && follow.current) el.scrollTop = el.scrollHeight;
  }, [rows]);

  return (
    <>
      <div className="bar">
        <h1 className="title">日志</h1>
        <span className="min-w-0 truncate text-xs text-fg-muted">
          {rows.length} / {MAX_LOG_ENTRIES} 条{paused && '，已暂停，期间的新日志不会显示'}
        </span>
        <span className="flex-1" />
        <span id="log-level" className="sr-only">
          级别
        </span>
        <SegmentedControl
          labelledBy="log-level"
          options={LEVELS}
          value={level}
          onChange={(next) => {
            setError(null);
            setLevel(next);
          }}
        />
        <button
          type="button"
          className="btn"
          onClick={() => {
            setPaused((p) => !p);
          }}
        >
          {paused ? <Play aria-hidden size={16} /> : <Pause aria-hidden size={16} />}
          {paused ? '继续' : '暂停'}
        </button>
        <button
          type="button"
          className="btn btn-quiet"
          disabled={rows.length === 0}
          onClick={() => {
            setRows([]);
          }}
        >
          清空
        </button>
      </div>
      {error !== null && (
        <p role="alert" className="px-1 text-danger">
          订阅内核日志失败：{error}
        </p>
      )}
      <section aria-label="内核日志" className="card list-card">
        <div
          ref={listRef}
          role="log"
          aria-live={paused ? 'off' : 'polite'}
          className="page-scroll"
          onScroll={(e) => {
            const el = e.currentTarget;
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM;
          }}
        >
          {rows.length === 0 ? (
            <p className="px-3 py-1 text-fg-muted">暂无日志</p>
          ) : (
            rows.map((row) => (
              <div
                key={row.id}
                className={[
                  'log-line',
                  row.level === 'warning' ? 'log-warning' : row.level === 'error' ? 'log-error' : '',
                ].join(' ')}
              >
                <span className="text-fg-muted">{formatTime(row.time)}</span>
                <span>{LEVELS.find((l) => l.value === row.level)?.label ?? row.level}</span>
                <span className="wrap-anywhere">{row.message}</span>
              </div>
            ))
          )}
        </div>
      </section>
    </>
  );
}
