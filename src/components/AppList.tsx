import { useRef } from 'react';

import { useListMotion } from '../hooks/useListMotion';
import type { AppTraffic } from '../lib/apps';
import { formatSpeed } from '../lib/stats';
import { TargetMark } from './ui';

// 首字母块的底色：借地区那几种，不含绿、橙、红
const HUES = ['JP', 'HK', 'SG', 'TW', 'US'] as const;
const hueOf = (name: string) => HUES[Array.from(name).reduce((sum, ch) => sum + (ch.codePointAt(0) ?? 0), 0) % HUES.length];

/** 正在用网的程序：谁在用、走哪个组、从哪出去、多快 */
export function AppList({
  apps,
  infoOf,
  onOpenGroup,
}: {
  apps: readonly AppTraffic[];
  /** 手机上把包名换成应用名和图标 */
  infoOf?: (name: string) => { label?: string; icon?: string };
  onOpenGroup: (name: string) => void;
}) {
  const ref = useRef<HTMLUListElement>(null);
  useListMotion(ref, apps.map((a) => a.name).join('\n'));
  return (
    <ul ref={ref} aria-label="正在用网的程序" className="relative">
      {apps.map(({ name, rate, group, exit, more }) => {
        const { label = name, icon } = infoOf?.(name) ?? {};
        return (
        <li key={name} data-motion-key={name} className="app-row">
          <AppIcon name={name} label={label} icon={icon} />
          <span className="truncate" title={name}>
            {label}
          </span>
          {group === null ? (
            <span className="max-sm:hidden" />
          ) : (
            <button
              type="button"
              title={`在代理页打开「${group}」`}
              className="truncate text-left text-xs max-sm:hidden text-fg-muted hover:text-accent-text"
              onClick={() => {
                onOpenGroup(group);
              }}
            >
              {group}
            </button>
          )}
          <span className="flex min-w-0 items-center gap-2">
            <TargetMark name={exit} />
            {more > 0 && <span className="shrink-0 text-xs text-fg-muted max-sm:hidden">等 {more + 1} 条</span>}
          </span>
          <span className="text-right whitespace-nowrap text-fg-muted">{rate < 1 ? '—' : formatSpeed(rate)}</span>
        </li>
        );
      })}
    </ul>
  );
}

/** 应用图标；没有就用名字的第一个字，底色按 name 固定 */
export function AppIcon({ name, label, icon }: { name: string; label: string; icon: string | undefined }) {
  return icon === undefined ? (
    <span aria-hidden data-hue={hueOf(name)} className="app-mark">
      {Array.from(label)[0]?.toUpperCase()}
    </span>
  ) : (
    <img alt="" src={`data:image/png;base64,${icon}`} className="app-mark" />
  );
}
