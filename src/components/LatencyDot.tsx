import { latencyText, latencyTier } from '../lib/latency';

interface LatencyDotProps {
  delay: number | null | undefined;
  testing?: boolean;
  /** 只要圆点不要文字（组列表里节点名旁边） */
  dotOnly?: boolean;
}

const TIER_CLASS = {
  ok: 'bg-ok',
  warn: 'bg-warn',
  bad: 'bg-danger',
  unknown: 'bg-fg-muted/40',
} as const;

/** 延迟三档状态点 + 数值。颜色只是辅助，数值本身就说明了档位，色弱也能分辨 */
export function LatencyDot({ delay, testing = false, dotOnly = false }: LatencyDotProps) {
  const tier = testing ? 'unknown' : latencyTier(delay);
  const text = testing ? '测速中' : latencyText(delay);
  return (
    <span className="inline-flex items-center gap-1.5 tabular-nums" title={dotOnly ? text : undefined}>
      <span
        aria-hidden
        className={[
          'size-1.5 shrink-0 rounded-full',
          TIER_CLASS[tier],
          testing ? 'motion-safe:animate-pulse' : '',
        ].join(' ')}
      />
      {dotOnly ? <span className="sr-only">{text}</span> : text}
    </span>
  );
}
