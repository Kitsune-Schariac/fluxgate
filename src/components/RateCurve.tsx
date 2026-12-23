import { useId, useLayoutEffect, useRef } from 'react';

import { reducedMotion } from '../lib/motion';
import { formatSpeed, REALTIME_POINTS } from '../lib/stats';

const H = 100;
const LAST = REALTIME_POINTS - 1;

/** 60 个点连成的平滑曲线，y 朝下 */
function path(values: readonly number[], max: number): string {
  // 刚打开时不足 60 个点：靠右画，新的点总在最右
  const ys = [...Array.from({ length: Math.max(0, REALTIME_POINTS - values.length) }, () => 0), ...values].map(
    (v) => H - 1 - (v / max) * (H - 6),
  );
  let d = `M0 ${(ys[0] ?? H).toFixed(1)}`;
  for (let i = 1; i < ys.length; i++) {
    const [a = H, b = H] = [ys[i - 1], ys[i]];
    d += `Q${String(i - 1)} ${a.toFixed(1)} ${String(i - 0.5)} ${((a + b) / 2).toFixed(1)}`;
  }
  return `${d}L${String(LAST)} ${(ys[LAST] ?? H).toFixed(1)}`;
}

/** 量程取整到 1、2、5 倍：最大值小幅变化时曲线不会整条伸缩 */
function niceMax(value: number): number {
  const base = 10 ** Math.floor(Math.log10(Math.max(value, 1024)));
  return ([1, 2, 5].find((k) => k * base >= value) ?? 10) * base;
}

/** 最近一分钟的下载和上传。每来一个点整条左移一格；没在工作时落平成灰线 */
export function RateCurve({
  down,
  up,
  live,
  className = '',
}: {
  down: readonly number[];
  up: readonly number[];
  live: boolean;
  className?: string;
}) {
  const fade = useId();
  const ref = useRef<SVGSVGElement>(null);
  const first = useRef(true);
  const max = niceMax(Math.max(...down, ...up));
  const downPath = path(down, max);

  useLayoutEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const svg = ref.current;
    if (svg === null || typeof svg.animate !== 'function' || !live || reducedMotion()) return;
    // 画布比容器宽一格，停下时最后一格正好露全（translateX 的百分比按画布自己的宽度算）
    const run = svg.animate(
      [{ transform: 'none' }, { transform: `translateX(${String(-100 / LAST)}%)` }],
      { duration: 1000 },
    );
    return () => {
      run.cancel();
    };
  }, [down, live]);

  return (
    <div
      role="img"
      aria-label={live ? `最近 60 秒的速率，现在下载 ${formatSpeed(down.at(-1) ?? 0)}` : '没有在工作，速率为 0'}
      className={['rates', live ? '' : 'rates-off', className].join(' ')}
    >
      <div className="rates-wave">
        <svg
          ref={ref}
          viewBox={`0 0 ${String(LAST)} ${String(H)}`}
          preserveAspectRatio="none"
          className="block h-full max-w-none"
          style={{
            width: `${String((LAST / (LAST - 1)) * 100)}%`,
            transform: `translateX(${String(-100 / LAST)}%)`,
          }}
        >
          <defs>
            <linearGradient id={fade} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="var(--chart-down)" stopOpacity="0.14" />
              <stop offset="1" stopColor="var(--chart-down)" stopOpacity="0" />
            </linearGradient>
          </defs>
          <path d={`${downPath}V${String(H)}H0Z`} fill={`url(#${fade})`} />
          {[path(up, max), downPath].map((d, i) => (
            <path
              key={i}
              d={d}
              fill="none"
              stroke={i === 0 ? 'var(--chart-up)' : 'var(--chart-down)'}
              strokeWidth="1.5"
              vectorEffect="non-scaling-stroke"
            />
          ))}
        </svg>
      </div>
      <span className="rates-flat" />
    </div>
  );
}

/** 一个速率：色点、名称、数字。色点和曲线同色，兼当图例 */
export function RateValue({ kind, value }: { kind: 'down' | 'up'; value: number | null }) {
  const [number, unit] = value === null ? ['—'] : formatSpeed(value).split(' ');
  return (
    <span className="flex items-baseline gap-2">
      <span
        aria-hidden
        className="size-2 self-center rounded-full transition-colors duration-300"
        style={{ background: value === null ? 'var(--idle)' : `var(--chart-${kind})` }}
      />
      <span className="text-xs text-fg-muted">{kind === 'down' ? '下载' : '上传'}</span>
      <span className="min-w-18 whitespace-nowrap">
        <span className="text-base font-semibold">{number}</span>
        {unit !== undefined && <span className="text-xs text-fg-muted"> {unit}</span>}
      </span>
    </span>
  );
}
