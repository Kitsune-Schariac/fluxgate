import { RotateCw } from 'lucide-react';
import { useEffect, useState } from 'react';

import { Panel } from '../components/Panel';
import { SegmentedControl, type SegmentOption } from '../components/SegmentedControl';
import { TimeSeriesChart, type ChartLine } from '../components/TimeSeriesChart';
import { useSubscriptions } from '../hooks/useSubscriptions';
import {
  errorMessage,
  getTrafficTop,
  getTrafficTrend,
  type Dimension,
  type Subscription,
  type TrafficTop,
} from '../lib/ipc';
import {
  bucketStarts,
  bucketize,
  granularityOf,
  keyText,
  rangeOf,
  type RangeId,
  type Series,
} from '../lib/stats';
import { IS_ANDROID } from '../lib/platform';
import { BUTTON } from '../lib/styles';
import { expireText, formatBytes, usageOf } from '../lib/subscription';

const RANGE_OPTIONS: readonly SegmentOption<RangeId>[] = [
  { value: 'today', label: '今天' },
  { value: '7d', label: '7 天' },
  { value: '30d', label: '30 天' },
  { value: '90d', label: '90 天' },
];

const DIMENSION_OPTIONS: readonly SegmentOption<Dimension>[] = [
  { value: 'host', label: '域名' },
  { value: 'process', label: '进程' },
  { value: 'node', label: '节点' },
  { value: 'rule', label: '规则' },
];

const TOP_LIMIT = 20;

// 模块级常量：图表按它们重建，不能每次渲染新建
const TREND_LINES: readonly ChartLine[] = [
  { label: '下载', tone: 'accent' },
  { label: '上传', tone: 'muted' },
];

type Loadable<T> =
  | { status: 'loading' }
  | { status: 'ready'; data: T }
  | { status: 'error'; message: string };

export function StatsPage() {
  const [range, setRange] = useState<RangeId>('today');
  const [dimension, setDimension] = useState<Dimension>('host');
  // 自增触发重新查询（刷新按钮）
  const [version, setVersion] = useState(0);
  const [trend, setTrend] = useState<Loadable<Series>>({ status: 'loading' });
  const [top, setTop] = useState<Loadable<TrafficTop>>({ status: 'loading' });

  useEffect(() => {
    let cancelled = false;
    const now = new Date();
    const r = rangeOf(range, now);
    getTrafficTrend(r.from, r.to, granularityOf(range))
      .then((points) => {
        if (!cancelled) {
          setTrend({ status: 'ready', data: bucketize(points, bucketStarts(range, r, now)) });
        }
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
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <span id="range-label" className="text-sm text-fg-muted">
          时间范围
        </span>
        <SegmentedControl
          labelledBy="range-label"
          options={RANGE_OPTIONS}
          value={range}
          onChange={setRange}
        />
        <button
          type="button"
          className={[BUTTON, 'ml-auto'].join(' ')}
          onClick={() => {
            setVersion((v) => v + 1);
          }}
        >
          <RotateCw aria-hidden size={15} />
          刷新
        </button>
      </div>
      <div className="flex flex-col gap-4">
        <Panel title="流量趋势">
          {trend.status === 'loading' && <p className="text-sm text-fg-muted">正在读取…</p>}
          {trend.status === 'error' && (
            <p role="alert" className="text-sm text-danger">
              读取流量趋势失败：{trend.message}
            </p>
          )}
          {trend.status === 'ready' && <TrendBody series={trend.data} />}
        </Panel>

        <Panel title="流量排行">
          {/* 手机上只有这一行允许横向滚动：选项再多也不会把页面撑宽 */}
          <div
            className={
              IS_ANDROID ? 'mb-3 flex items-center gap-3 overflow-x-auto' : 'mb-3 flex items-center gap-3'
            }
          >
            <span id="dimension-label" className="sr-only">
              排行维度
            </span>
            <SegmentedControl
              labelledBy="dimension-label"
              options={DIMENSION_OPTIONS}
              value={dimension}
              onChange={setDimension}
            />
          </div>
          {top.status === 'loading' && <p className="text-sm text-fg-muted">正在读取…</p>}
          {top.status === 'error' && (
            <p role="alert" className="text-sm text-danger">
              读取流量排行失败：{top.message}
            </p>
          )}
          {top.status === 'ready' && <TopTable top={top.data} dimension={dimension} />}
        </Panel>

        <SubscriptionUsage />
      </div>
    </>
  );
}

function TrendBody({ series }: { series: Series }) {
  const up = series.up.reduce((a, b) => a + b, 0);
  const down = series.down.reduce((a, b) => a + b, 0);
  return (
    <>
      <dl className="mb-3 flex gap-6 text-sm">
        <div>
          <dt className="text-xs text-fg-muted">下载</dt>
          <dd className="tabular-nums">{formatBytes(down)}</dd>
        </div>
        <div>
          <dt className="text-xs text-fg-muted">上传</dt>
          <dd className="tabular-nums">{formatBytes(up)}</dd>
        </div>
        <div>
          <dt className="text-xs text-fg-muted">合计</dt>
          <dd className="tabular-nums">{formatBytes(up + down)}</dd>
        </div>
      </dl>
      <TimeSeriesChart
        lines={TREND_LINES}
        xs={series.xs}
        data={[series.down, series.up]}
        formatValue={formatBytes}
        label={`流量趋势：下载 ${formatBytes(down)}，上传 ${formatBytes(up)}`}
      />
    </>
  );
}

function TopTable({ top, dimension }: { top: TrafficTop; dimension: Dimension }) {
  const totalSum = top.total.upload + top.total.download;
  const unattributed = top.unattributed.upload + top.unattributed.download;
  if (totalSum === 0 && top.items.length === 0) {
    return <p className="text-sm text-fg-muted">这段时间还没有流量</p>;
  }
  const unknownProcess =
    dimension === 'process' && top.items.some((i) => i.key === '' && i.upload + i.download > 0);
  // 条形长度以总量为基准，这样各行和「未归属」可以直接比较
  const base = Math.max(totalSum, 1);
  const rows = [
    ...top.items.map((i) => ({ ...i, label: keyText(i.key), muted: i.key === '' })),
    ...(unattributed > 0
      ? [
          {
            key: '\u0000unattributed',
            label: '未归属（短连接）',
            muted: true,
            ...top.unattributed,
          },
        ]
      : []),
  ];

  return (
    <>
      {/* 手机上换成两列列表：名称 + 流量。表格要六列，360px 放不下（design §5 统计） */}
      {IS_ANDROID ? (
        <ul aria-label="流量排行" className="flex flex-col">
          {rows.map((r) => {
            const sum = r.upload + r.download;
            return (
              <li key={r.key} className="flex items-center gap-3 border-b border-line py-2 last:border-b-0">
                <span className="min-w-0 flex-1">
                  <span
                    className={['block truncate text-sm select-text', r.muted ? 'text-fg-muted' : ''].join(' ')}
                    title={r.label}
                  >
                    {r.label}
                  </span>
                  <span aria-hidden className="mt-1 block h-1 rounded-full bg-surface-2">
                    <span
                      className="block h-1 rounded-full bg-accent"
                      style={{ width: `${String(Math.min(100, (sum / base) * 100))}%` }}
                    />
                  </span>
                </span>
                <span className="shrink-0 text-sm tabular-nums">{formatBytes(sum)}</span>
              </li>
            );
          })}
        </ul>
      ) : (
      <table className="w-full table-fixed text-left text-sm">
        <thead className="text-xs text-fg-muted">
          <tr className="border-b border-line">
            <th scope="col" className="py-1.5 pr-3 font-normal">
              名称
            </th>
            <th scope="col" className="w-24 py-1.5 pr-3 text-right font-normal">
              上传
            </th>
            <th scope="col" className="w-24 py-1.5 pr-3 text-right font-normal">
              下载
            </th>
            <th scope="col" className="w-24 py-1.5 text-right font-normal">
              合计
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const sum = r.upload + r.download;
            return (
              <tr key={r.key} className="border-b border-line last:border-b-0">
                <td className="py-1.5 pr-3">
                  <p
                    className={['truncate select-text', r.muted ? 'text-fg-muted' : ''].join(' ')}
                    title={r.label}
                  >
                    {r.label}
                  </p>
                  <div aria-hidden className="mt-1 h-1 rounded-full bg-surface-2">
                    <div
                      className="h-1 rounded-full bg-accent"
                      style={{ width: `${String(Math.min(100, (sum / base) * 100))}%` }}
                    />
                  </div>
                </td>
                <td className="py-1.5 pr-3 text-right tabular-nums">{formatBytes(r.upload)}</td>
                <td className="py-1.5 pr-3 text-right tabular-nums">{formatBytes(r.download)}</td>
                <td className="py-1.5 text-right tabular-nums">{formatBytes(sum)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      )}
      <p className="mt-3 text-xs text-fg-muted">
        总量 {formatBytes(totalSum)}，取自内核的全局计数。1 秒内建立又关闭的短连接只计入总量、无法归到具体
        {DIMENSION_OPTIONS.find((o) => o.value === dimension)?.label ?? ''}，列为「未归属」。
        {unknownProcess && ' 进程显示「未知」时，可在设置的「内核配置」里打开「识别进程」。'}
      </p>
    </>
  );
}

function SubscriptionUsage() {
  const { state } = useSubscriptions();
  const [now] = useState(() => Math.floor(Date.now() / 1000));

  return (
    <Panel title="订阅剩余流量">
      {state.status === 'loading' && <p className="text-sm text-fg-muted">正在读取…</p>}
      {state.status === 'error' && (
        <p role="alert" className="text-sm text-danger">
          读取订阅失败：{state.message}
        </p>
      )}
      {state.status === 'ready' && (
        <SubscriptionList subscriptions={state.subscriptions} now={now} />
      )}
    </Panel>
  );
}

function SubscriptionList({ subscriptions, now }: { subscriptions: Subscription[]; now: number }) {
  const withUsage = subscriptions.flatMap((s) => {
    const usage = usageOf(s);
    return usage === null ? [] : [{ sub: s, usage }];
  });
  if (withUsage.length === 0) {
    return <p className="text-sm text-fg-muted">没有订阅提供流量信息</p>;
  }
  return (
    <ul className="flex flex-col gap-3">
      {withUsage.map(({ sub, usage }) => (
        <li key={sub.id}>
          <div className="flex items-baseline justify-between gap-3 text-sm">
            <span className="truncate">{sub.name}</span>
            <span className="shrink-0 text-xs text-fg-muted tabular-nums">
              {usage.total > 0
                ? `剩余 ${formatBytes(Math.max(0, usage.total - usage.used))} / ${formatBytes(usage.total)}`
                : `已用 ${formatBytes(usage.used)}`}
            </span>
          </div>
          {usage.ratio !== null && (
            <div
              role="progressbar"
              aria-label={`${sub.name} 已用流量`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(usage.ratio * 100)}
              className="mt-1 h-1.5 rounded-full bg-surface-2"
            >
              <div
                className="h-1.5 rounded-full bg-accent"
                style={{ width: `${String(usage.ratio * 100)}%` }}
              />
            </div>
          )}
          {sub.expireAt !== null && (
            <p className="mt-1 text-xs text-fg-muted">{expireText(sub.expireAt, now)}</p>
          )}
        </li>
      ))}
    </ul>
  );
}
