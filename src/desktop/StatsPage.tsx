import { RotateCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { SegmentedControl, type SegmentOption } from '../components/SegmentedControl';
import { useSubscriptions } from '../hooks/useSubscriptions';
import { errorMessage, getTrafficTop, getTrafficTrend, type Dimension, type TrafficTop } from '../lib/ipc';
import { axisStep, barStarts, bucketize, keyText, rangeOf, type RangeId, type Series } from '../lib/stats';
import { expireText, formatBytes, usageOf } from '../lib/subscription';
import { Meter } from '../components/ui';

const RANGES: readonly SegmentOption<RangeId>[] = [
  { value: 'today', label: '今天' },
  { value: '7d', label: '7 天' },
  { value: '30d', label: '30 天' },
  { value: '90d', label: '90 天' },
];
/** 每隔几根柱子标一次时间，标全了会叠在一起 */
const LABEL_EVERY: Record<RangeId, number> = { today: 3, '7d': 1, '30d': 4, '90d': 2 };

const DIMENSIONS: readonly SegmentOption<Dimension>[] = [
  { value: 'host', label: '域名' },
  { value: 'process', label: '进程' },
  { value: 'node', label: '节点' },
  { value: 'rule', label: '规则' },
];
const TOP_LIMIT = 20;

type Loadable<T> = { status: 'loading' } | { status: 'ready'; data: T } | { status: 'error'; message: string };

/** 统计：什么时候用了多少，用在了哪里 */
export function StatsPage() {
  const [range, setRange] = useState<RangeId>('7d');
  const [dimension, setDimension] = useState<Dimension>('host');
  // 自增触发重新查询（刷新按钮）
  const [version, setVersion] = useState(0);
  // 换范围时先留着旧图，新数据到了再换：每次都闪一下「正在读取」反而看不清变化
  const [trend, setTrend] = useState<Loadable<{ range: RangeId; series: Series }>>({ status: 'loading' });
  const [top, setTop] = useState<Loadable<TrafficTop>>({ status: 'loading' });

  useEffect(() => {
    let cancelled = false;
    const r = rangeOf(range, new Date());
    getTrafficTrend(r.from, r.to, 'hour')
      .then((points) => {
        if (cancelled) return;
        setTrend({ status: 'ready', data: { range, series: bucketize(points, barStarts(range, r)) } });
      })
      .catch((e: unknown) => {
        if (!cancelled) setTrend({ status: 'error', message: errorMessage(e) });
      });
    return () => {
      cancelled = true;
    };
  }, [range, version]);

  useEffect(() => {
    let cancelled = false;
    const r = rangeOf(range, new Date());
    getTrafficTop(r.from, r.to, dimension, TOP_LIMIT)
      .then((data) => {
        if (!cancelled) setTop({ status: 'ready', data });
      })
      .catch((e: unknown) => {
        if (!cancelled) setTop({ status: 'error', message: errorMessage(e) });
      });
    return () => {
      cancelled = true;
    };
  }, [range, dimension, version]);

  return (
    <>
      <div className="bar">
        <h1 className="title">统计</h1>
        <span className="flex-1" />
        <span id="stats-range" className="sr-only">
          时间范围
        </span>
        <SegmentedControl labelledBy="stats-range" options={RANGES} value={range} onChange={setRange} />
        <button
          type="button"
          className="icon-btn"
          aria-label="刷新"
          title="刷新"
          onClick={() => {
            setVersion((v) => v + 1);
          }}
        >
          <RotateCw aria-hidden size={16} />
        </button>
      </div>
      <div className="page-scroll stack">
        <section aria-label="流量趋势" className="card p-5">
          {trend.status === 'loading' ? (
            <p className="text-fg-muted">正在读取…</p>
          ) : trend.status === 'error' ? (
            <p role="alert" className="text-danger">
              读取流量趋势失败：{trend.message}
            </p>
          ) : (
            <Trend range={trend.data.range} series={trend.data.series} />
          )}
        </section>
        <div className="grid grid-cols-[minmax(0,1fr)_264px] items-start gap-3 max-[1000px]:grid-cols-1">
          <section aria-labelledby="stats-top" className="card">
            <div className="flex items-center gap-2">
              <h2 id="stats-top" className="flex-1 font-semibold">
                流量排行
              </h2>
              <span id="stats-dimension" className="sr-only">
                排行维度
              </span>
              <SegmentedControl
                labelledBy="stats-dimension"
                options={DIMENSIONS}
                value={dimension}
                onChange={setDimension}
              />
            </div>
            {top.status === 'loading' ? (
              <p className="mt-2 text-fg-muted">正在读取…</p>
            ) : top.status === 'error' ? (
              <p role="alert" className="mt-2 text-danger">
                读取流量排行失败：{top.message}
              </p>
            ) : (
              <Top top={top.data} dimension={dimension} />
            )}
          </section>
          <Remaining />
        </div>
      </div>
    </>
  );
}

function Trend({ range, series }: { range: RangeId; series: Series }) {
  const chart = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(0);
  const [tip, setTip] = useState<{ x: number; y: number; text: string } | null>(null);
  const { xs, up, down } = series;
  const upSum = up.reduce((a, b) => a + b, 0);
  const downSum = down.reduce((a, b) => a + b, 0);
  const totals = xs.map((_, i) => (down[i] ?? 0) + (up[i] ?? 0));
  const step = axisStep(Math.max(1, ...totals));
  const lines = Math.max(1, Math.ceil(Math.max(...totals) / step));
  const max = lines * step;
  const focused = Math.min(active, xs.length - 1);

  const show = (el: HTMLElement, i: number) => {
    const box = el.getBoundingClientRect();
    const bar = ((totals[i] ?? 0) / max) * box.height;
    setTip({
      // 两端的柱子：提示框不能伸出窗口
      x: Math.min(window.innerWidth - 80, Math.max(80, box.x + box.width / 2)),
      y: box.bottom - bar - 8,
      text: `${spanText(range, xs[i] ?? 0)}\n下载 ${formatBytes(down[i] ?? 0)}\n上传 ${formatBytes(up[i] ?? 0)}`,
    });
  };
  const hide = () => {
    setTip(null);
  };

  return (
    <>
      <div className="flex items-end">
        <dl className="facts flex-1">
          <div>
            <dt>合计</dt>
            <dd>{formatBytes(downSum + upSum)}</dd>
          </div>
          <div>
            <dt>下载</dt>
            <dd>{formatBytes(downSum)}</dd>
          </div>
          <div>
            <dt>上传</dt>
            <dd>{formatBytes(upSum)}</dd>
          </div>
        </dl>
        <p aria-hidden className="flex gap-4 text-xs text-fg-muted">
          <span className="legend [--k:var(--chart-down)]">下载</span>
          <span className="legend [--k:var(--chart-up)]">上传</span>
        </p>
      </div>
      <div
        ref={chart}
        role="group"
        aria-label={`流量趋势，下载 ${formatBytes(downSum)}，上传 ${formatBytes(upSum)}`}
        className="chart"
        // 整张图只占一个 Tab 位，左右键在柱子之间走
        onKeyDown={(e) => {
          const move = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
          const next = focused + move;
          if (move === 0 || next < 0 || next >= xs.length) return;
          e.preventDefault();
          setActive(next);
          chart.current?.querySelector<HTMLElement>(`[data-bar="${String(next)}"]`)?.focus();
        }}
      >
        {Array.from({ length: lines }, (_, i) => (
          <div key={i} aria-hidden className="chart-line" style={{ bottom: `${((i + 1) / lines) * 100}%` }}>
            <span className="text-xs text-fg-muted">{formatBytes((i + 1) * step)}</span>
          </div>
        ))}
        {xs.map((x, i) => (
          <div
            key={x}
            data-bar={i}
            role="img"
            tabIndex={i === focused ? 0 : -1}
            aria-label={`${spanText(range, x)}，下载 ${formatBytes(down[i] ?? 0)}，上传 ${formatBytes(up[i] ?? 0)}`}
            className="chart-col"
            onMouseEnter={(e) => {
              show(e.currentTarget, i);
            }}
            onMouseLeave={hide}
            onFocus={(e) => {
              setActive(i);
              show(e.currentTarget, i);
            }}
            onBlur={hide}
          >
            {(totals[i] ?? 0) > 0 && (
              <>
                <i style={{ height: `${((up[i] ?? 0) / max) * 100}%` }} />
                <i style={{ height: `${((down[i] ?? 0) / max) * 100}%` }} />
              </>
            )}
          </div>
        ))}
      </div>
      <div aria-hidden className="mt-2 ml-14 flex text-xs text-fg-muted">
        {xs.map((x, i) => (
          <span key={x} className="flex w-0 flex-1 justify-center whitespace-nowrap">
            {i % LABEL_EVERY[range] === 0 ? tickText(range, x) : ''}
          </span>
        ))}
      </div>
      {tip !== null && (
        <div aria-hidden className="tip" style={{ left: tip.x, top: tip.y }}>
          {tip.text}
        </div>
      )}
    </>
  );
}

/** 柱子下面的短标签 */
function tickText(range: RangeId, at: number): string {
  const d = new Date(at * 1000);
  return range === 'today' ? `${String(d.getHours())}:00` : `${String(d.getMonth() + 1)}/${String(d.getDate())}`;
}

/** 一根柱子代表的时间段 */
function spanText(range: RangeId, at: number): string {
  const text = tickText(range, at);
  if (range === 'today') return `${text}–${String(new Date(at * 1000).getHours() + 1)}:00`;
  if (range !== '90d') return text;
  const last = new Date(at * 1000);
  last.setDate(last.getDate() + 6);
  // 最后一段还没满 7 天，写到今天为止
  return `${text}–${tickText(range, Math.min(last.getTime(), Date.now()) / 1000)}`;
}

function Top({ top, dimension }: { top: TrafficTop; dimension: Dimension }) {
  const total = top.total.upload + top.total.download;
  if (total === 0 && top.items.length === 0) {
    return <p className="mt-2 text-fg-muted">这段时间还没有流量</p>;
  }
  const other = top.unattributed.upload + top.unattributed.download;
  const rows = [
    ...top.items.map((item) => ({
      ...item,
      label: item.key === 'DIRECT' ? '直连' : keyText(item.key),
      muted: item.key === '',
    })),
    ...(other > 0 ? [{ ...top.unattributed, key: '\u0000', label: '未归属（短连接）', muted: true }] : []),
  ];
  const biggest = Math.max(1, ...rows.map((r) => r.upload + r.download));
  return (
    <>
      <table className="data mt-2 table-fixed">
        <thead>
          <tr>
            <th scope="col" className="w-2/5">
              名称
            </th>
            <td aria-hidden className="border-0" />
            <th scope="col" className="num w-20">
              下载
            </th>
            <th scope="col" className="num w-20">
              上传
            </th>
            <th scope="col" className="num w-20">
              合计
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <td
                className={['truncate select-text', r.muted ? 'text-fg-muted' : ''].join(' ')}
                title={r.label}
              >
                {r.label}
              </td>
              <td aria-hidden>
                <i
                  className={[
                    'rank-bar',
                    r.muted ? 'bg-line-strong' : r.key === 'DIRECT' ? 'bg-direct' : '',
                  ].join(' ')}
                  style={{ width: `${Math.max(1, ((r.upload + r.download) / biggest) * 100)}%` }}
                />
              </td>
              <td className="num text-fg-muted">{formatBytes(r.download)}</td>
              <td className="num text-fg-muted">{formatBytes(r.upload)}</td>
              <td className="num font-semibold">{formatBytes(r.upload + r.download)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-2 text-xs text-fg-muted">
        总量 {formatBytes(total)}，取自内核计数。1 秒内建立又关闭的短连接归不到具体
        {DIMENSIONS.find((d) => d.value === dimension)?.label}，单独列为「未归属」。
        {dimension === 'process' &&
          top.items.some((i) => i.key === '') &&
          '进程显示「未知」时，可以在设置的「内核」里打开「识别进程」。'}
      </p>
    </>
  );
}

function Remaining() {
  const { state } = useSubscriptions();
  const [now] = useState(() => Math.floor(Date.now() / 1000));
  const list =
    state.status === 'ready'
      ? state.subscriptions.flatMap((sub) => {
          const usage = usageOf(sub);
          return usage === null ? [] : [{ sub, usage }];
        })
      : [];
  return (
    <section aria-labelledby="stats-remaining" className="card">
      <h2 id="stats-remaining" className="font-semibold">
        订阅剩余流量
      </h2>
      {state.status === 'loading' && <p className="mt-2 text-fg-muted">正在读取…</p>}
      {state.status === 'error' && (
        <p role="alert" className="mt-2 text-danger">
          读取订阅失败：{state.message}
        </p>
      )}
      {state.status === 'ready' && list.length === 0 && (
        <p className="mt-2 text-fg-muted">没有订阅提供流量信息</p>
      )}
      <ul>
        {list.map(({ sub, usage }) => (
          <li key={sub.id} className="mt-3">
            <p className="flex items-baseline gap-2">
              <span className="min-w-0 flex-1 truncate" title={sub.name}>
                {sub.name}
              </span>
              <span className="text-xs whitespace-nowrap text-fg-muted">
                {usage.total > 0
                  ? `剩 ${formatBytes(Math.max(0, usage.total - usage.used))} / ${formatBytes(usage.total)}`
                  : `已用 ${formatBytes(usage.used)}`}
              </span>
            </p>
            {usage.ratio !== null && (
              <Meter label={`${sub.name} 已用流量`} ratio={usage.ratio} className="mt-1 h-1.5" />
            )}
            {sub.expireAt !== null && (
              <p className="mt-1 text-xs text-fg-muted">{expireText(sub.expireAt, now)}</p>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
