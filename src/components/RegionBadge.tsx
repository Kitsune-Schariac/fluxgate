import { regionName } from '../lib/subscription';

/** 节点的地区码徽标：没有地区信息时显示破折号，悬停给出地区中文名 */
export function RegionBadge({ region }: { region: string | null }) {
  return (
    <span
      title={region === null ? undefined : regionName(region)}
      className="inline-flex h-5 items-center justify-center rounded-md bg-surface-2 px-1 font-mono text-xs font-semibold text-fg-muted"
    >
      {region ?? '—'}
    </span>
  );
}
