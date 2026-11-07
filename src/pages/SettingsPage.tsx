import { Monitor, Moon, Sun } from 'lucide-react';

import { PageHeader } from '../components/PageHeader';
import { Panel } from '../components/Panel';
import { SegmentedControl, type SegmentOption } from '../components/SegmentedControl';
import { Switch } from '../components/Switch';
import { useAutostart } from '../hooks/useAutostart';
import type { ThemeController } from '../hooks/useTheme';
import type { ThemePreference } from '../lib/theme';

interface SettingsPageProps {
  summary: string;
  theme: ThemeController;
}

const THEME_OPTIONS: readonly SegmentOption<ThemePreference>[] = [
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
            <SegmentedControl
              labelledBy="theme-label"
              options={THEME_OPTIONS}
              value={theme.preference}
              onChange={theme.setPreference}
            />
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
