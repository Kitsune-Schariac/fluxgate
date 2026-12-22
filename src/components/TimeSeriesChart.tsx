import { useEffect, useRef, useState } from 'react';
import uPlot from 'uplot';
import 'uplot/dist/uPlot.min.css';

import { formatAxisTime, formatPointTime } from '../lib/stats';

export interface ChartLine {
  label: string;
  /** accent：强调色（下行）；muted：次要文字色（上行）。只用颜色令牌，两种主题都成立 */
  tone: 'accent' | 'muted';
}

interface TimeSeriesChartProps {
  /** 曲线定义。图表按它重建，调用方要传模块级常量，别每次渲染新建 */
  lines: readonly ChartLine[];
  /** x 轴，Unix 秒 */
  xs: readonly number[];
  /** 与 lines 一一对应 */
  data: readonly (readonly number[])[];
  /** y 轴与图例的数值格式。同样要传模块级函数 */
  formatValue: (value: number) => string;
  /** 给读屏的说明：图表本身是 canvas，读不出内容 */
  label: string;
  height?: number;
  /** 只画曲线，不要坐标轴和图例（手机首页：触屏上图例没有悬停可看） */
  bare?: boolean;
}

/** uPlot 的薄封装：时序折线图，宽度跟随容器，主题切换时按新颜色重建。 */
export function TimeSeriesChart({
  lines,
  xs,
  data,
  formatValue,
  label,
  height = 180,
  bare = false,
}: TimeSeriesChartProps) {
  const ref = useRef<HTMLDivElement>(null);
  const plotRef = useRef<uPlot | null>(null);
  // 重建时要拿到当前数据，而重建不该因为数据变化而发生（实时曲线每秒都在变）
  const dataRef = useRef<uPlot.AlignedData>([[]]);
  const [theme, setTheme] = useState(paletteKey);

  // 颜色来自 CSS 变量，canvas 不会跟着变，所以主题或强调色切换时要重建
  useEffect(() => {
    const observer = new MutationObserver(() => {
      setTheme(paletteKey());
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-accent'],
    });
    return () => {
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const css = getComputedStyle(document.documentElement);
    const color = (name: string) => css.getPropertyValue(name).trim();
    const muted = color('--fg-muted');
    const line = color('--line');
    const axis: uPlot.Axis = {
      stroke: muted,
      grid: { stroke: line, width: 1 },
      ticks: { stroke: line, width: 1 },
      font: '12px "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", sans-serif',
    };
    const plot = new uPlot(
      {
        width: el.clientWidth,
        height,
        scales: { x: { time: true }, y: { range: (_u, _min, max) => [0, Math.max(max, 1)] } },
        series: [
          // uPlot 默认的「Time」和美式日期不符合界面语言
          {
            label: '时间',
            value: (_u: uPlot, v: number | null) => (v === null ? '—' : formatPointTime(v)),
          },
          ...lines.map((l) => ({
            label: l.label,
            stroke: color(l.tone === 'accent' ? '--accent-text' : '--fg-muted'),
            width: 1.5,
            points: { show: false },
            value: (_u: uPlot, v: number | null) => (v === null ? '—' : formatValue(v)),
          })),
        ],
        legend: { show: !bare },
        ...(bare ? { padding: [4, 0, 0, 0] as uPlot.Padding } : {}),
        axes: [
          {
            ...axis,
            show: !bare,
            values: (_u, splits, _axis, _space, incr) =>
              splits.map((v) => formatAxisTime(v, incr)),
          },
          {
            ...axis,
            show: !bare,
            size: 72,
            values: (_u, splits) => splits.map((v) => formatValue(v)),
          },
        ],
        cursor: { show: !bare, drag: { x: false, y: false } },
      },
      dataRef.current,
      el,
    );
    plotRef.current = plot;
    const resize = new ResizeObserver(() => {
      plot.setSize({ width: el.clientWidth, height });
    });
    resize.observe(el);
    return () => {
      resize.disconnect();
      plot.destroy();
      plotRef.current = null;
    };
    // theme 不在函数体里用到：它只负责在主题切换时触发重建，颜色从 CSS 变量重新读
  }, [lines, formatValue, height, bare, theme]);

  useEffect(() => {
    dataRef.current = [[...xs], ...data.map((d) => [...d])];
    plotRef.current?.setData(dataRef.current);
  }, [xs, data]);

  return <div ref={ref} role="img" aria-label={label} className="w-full text-xs text-fg-muted" />;
}

function paletteKey(): string {
  const { theme = '', accent = '' } = document.documentElement.dataset;
  return `${theme}|${accent}`;
}
