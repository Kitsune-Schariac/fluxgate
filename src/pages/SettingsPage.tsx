import { Monitor, Moon, Sun, type LucideIcon } from 'lucide-react';

import { PageHeader } from '../components/PageHeader';
import { Panel } from '../components/Panel';
import { Switch } from '../components/Switch';
import { useAutostart } from '../hooks/useAutostart';
import type { ThemeController } from '../hooks/useTheme';
import type { ThemePreference } from '../lib/theme';

interface SettingsPageProps {
  summary: string;
  theme: ThemeController;
}

const THEME_OPTIONS: { value: ThemePreference; label: string; icon: LucideIcon }[] = [
  { value: 'system', label: '跟随系统', icon: Monitor },
  { value: 'light', label: '浅色', icon: Sun },
  { value: 'dark', label: '深色', icon: Moon },
];

export function SettingsPage({ summary, theme }: SettingsPageProps) {
  const autostart = useAutostart();

  return (
    <>
      <PageHeader title="设置" summary={summary} />
      <div className="flex flex-col gap-4">
        <Panel title="外观">
          <div className="flex items-center justify-between gap-4">
            <span id="theme-label" className="text-sm">
              主题
            </span>
            <div
              role="radiogroup"
              aria-labelledby="theme-label"
              className="inline-flex rounded-md border border-line bg-surface-2 p-0.5"
            >
              {THEME_OPTIONS.map(({ value, label, icon: Icon }) => {
                const selected = theme.preference === value;
                return (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => {
                      theme.setPreference(value);
                    }}
                    className={[
                      'flex h-7 items-center gap-1.5 rounded px-3 text-sm outline-none',
                      'focus-visible:ring-2 focus-visible:ring-accent motion-safe:transition-colors',
                      selected
                        ? 'bg-surface font-medium text-fg shadow-sm'
                        : 'text-fg-muted hover:text-fg',
                    ].join(' ')}
                  >
                    <Icon aria-hidden size={15} />
                    {label}
                  </button>
                );
              })}
            </div>
          </div>
        </Panel>
        <Panel title="启动">
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="text-sm">开机自启</p>
              <p className="mt-0.5 text-xs text-fg-muted">登录 Windows 后在后台启动，只显示托盘图标</p>
            </div>
            <Switch
              label="开机自启"
              checked={autostart.enabled ?? false}
              disabled={autostart.enabled === null || autostart.busy}
              onChange={autostart.setEnabled}
            />
          </div>
          {autostart.error !== null && (
            <p role="alert" className="mt-2 text-xs text-danger">
              开机自启设置失败：{autostart.error}
            </p>
          )}
        </Panel>
      </div>
    </>
  );
}
