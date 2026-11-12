import { Monitor, Moon, RotateCw, Save, Sun } from 'lucide-react';
import { useState } from 'react';

import { CompileStatusBar } from '../components/CompileStatusBar';
import { PageHeader } from '../components/PageHeader';
import { Panel } from '../components/Panel';
import { SegmentedControl, type SegmentOption } from '../components/SegmentedControl';
import { Switch } from '../components/Switch';
import { useAutostart } from '../hooks/useAutostart';
import { useCompileStatus } from '../hooks/useCompileStatus';
import { useCoreStatus } from '../hooks/useCoreStatus';
import { useOrchestration } from '../hooks/useOrchestration';
import type { ThemeController } from '../hooks/useTheme';
import {
  errorMessage,
  updateCompilerSettings,
  type CompilerSettings,
  type DnsMode,
  type Issue,
} from '../lib/ipc';
import { CONTROL, INPUT, PRIMARY_BUTTON } from '../lib/styles';
import type { ThemePreference } from '../lib/theme';

interface SettingsPageProps {
  summary: string;
  theme: ThemeController;
  focus: Issue['location'] | null;
  onLocate: (location: Issue['location']) => void;
}

const THEME_OPTIONS: readonly SegmentOption<ThemePreference>[] = [
  { value: 'system', label: '跟随系统', icon: Monitor },
  { value: 'light', label: '浅色', icon: Sun },
  { value: 'dark', label: '深色', icon: Moon },
];

const DNS_OPTIONS: readonly SegmentOption<DnsMode>[] = [
  { value: 'fake-ip', label: 'fake-ip' },
  { value: 'redir-host', label: 'redir-host' },
];

const OVERRIDE_PLACEHOLDER = 'log-level: debug\nsniffer:\n  enable: true';

export function SettingsPage({ summary, theme, focus, onLocate }: SettingsPageProps) {
  const autostart = useAutostart();
  const core = useCoreStatus();
  const orchestration = useOrchestration();
  const status = useCompileStatus();

  return (
    <>
      <PageHeader title="设置" summary={summary} />
      <CompileStatusBar status={status} onLocate={onLocate} />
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
        <Panel title="端口">
          {core.status === null ? (
            <p className="text-sm text-fg-muted">正在读取…</p>
          ) : (
            <PortForm
              // 保存成功后端口变了就重建表单，草稿以后端返回的为准
              key={core.status.settings.mixedPort}
              port={core.status.settings.mixedPort}
              busy={core.busy}
              onSave={(mixedPort) => {
                core.update({ mixedPort });
              }}
            />
          )}
          {core.actionError !== null && (
            <p role="alert" className="mt-2 text-xs text-danger">
              {core.actionError}
            </p>
          )}
        </Panel>
        <Panel title="内核配置">
          {orchestration.state.status === 'ready' ? (
            <CompilerSettingsForm
              // 保存后回读到的设置变了就重建表单：覆写草稿以后端为准
              key={JSON.stringify(orchestration.state.model.settings)}
              settings={orchestration.state.model.settings}
              highlighted={focus?.kind === 'override'}
              onSaved={orchestration.reload}
            />
          ) : orchestration.state.status === 'error' ? (
            <p role="alert" className="text-sm text-danger">
              读取内核配置失败：{orchestration.state.message}
            </p>
          ) : (
            <p className="text-sm text-fg-muted">正在读取…</p>
          )}
        </Panel>
      </div>
    </>
  );
}

function PortForm({
  port,
  busy,
  onSave,
}: {
  port: number;
  busy: boolean;
  onSave: (port: number) => void;
}) {
  const [draft, setDraft] = useState(String(port));
  return (
    <form
      className="flex flex-col gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(Number(draft));
      }}
    >
      <label htmlFor="mixed-port" className="text-sm">
        混合端口
      </label>
      <span className="text-xs text-fg-muted">
        HTTP 与 SOCKS5 代理共用的本机端口，浏览器插件、终端代理里填的就是它。范围 1024–65535，保存后立即生效，不需要重启内核
      </span>
      <div className="mt-1 flex gap-2">
        <input
          id="mixed-port"
          type="number"
          className={[CONTROL, 'w-32 font-mono'].join(' ')}
          value={draft}
          min={1024}
          max={65535}
          required
          onChange={(e) => {
            setDraft(e.target.value);
          }}
        />
        <button
          type="submit"
          className={[PRIMARY_BUTTON, 'shrink-0'].join(' ')}
          disabled={busy || Number(draft) === port}
        >
          <Save aria-hidden size={15} />
          保存
        </button>
      </div>
    </form>
  );
}

function CompilerSettingsForm({
  settings,
  highlighted,
  onSaved,
}: {
  settings: CompilerSettings;
  highlighted: boolean;
  onSaved: () => void;
}) {
  const [draft, setDraft] = useState(settings.overrideYaml);
  const [probeDraft, setProbeDraft] = useState(settings.probeUrl);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = (next: CompilerSettings) => {
    setBusy(true);
    setError(null);
    updateCompilerSettings(next)
      .then(() => {
        setBusy(false);
        onSaved();
      })
      .catch((e: unknown) => {
        setBusy(false);
        setError(errorMessage(e));
      });
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-4">
        <div>
          <p className="text-sm">IPv6</p>
          <p className="mt-0.5 text-xs text-fg-muted">允许内核使用 IPv6 连接与解析</p>
        </div>
        <Switch
          label="IPv6"
          checked={settings.ipv6}
          disabled={busy}
          onChange={(ipv6) => {
            save({ ...settings, ipv6 });
          }}
        />
      </div>
      <div className="flex items-center justify-between gap-4">
        <div>
          <p className="text-sm">识别进程</p>
          <p className="mt-0.5 text-xs text-fg-muted">
            记录每条连接来自哪个程序，统计页才能按进程排行；关闭后只有用到进程规则时才识别
          </p>
        </div>
        <Switch
          label="识别进程"
          checked={settings.findProcess}
          disabled={busy}
          onChange={(findProcess) => {
            save({ ...settings, findProcess });
          }}
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <p id="dns-mode-label" className="text-sm">
            DNS 模式
          </p>
          <p className="mt-0.5 text-xs text-fg-muted">只在 TUN 模式下生效</p>
        </div>
        <SegmentedControl
          labelledBy="dns-mode-label"
          options={DNS_OPTIONS}
          value={settings.dnsMode}
          disabled={busy}
          onChange={(dnsMode) => {
            save({ ...settings, dnsMode });
          }}
        />
      </div>
      <form
        className="flex flex-col gap-1"
        onSubmit={(e) => {
          e.preventDefault();
          save({ ...settings, probeUrl: probeDraft });
        }}
      >
        <label htmlFor="probe-url" className="text-sm">
          全局测速地址
        </label>
        <span className="text-xs text-fg-muted">
          切换引擎经各节点访问这个地址来测延迟和失败率；智能组没有单独填写测速地址时使用它
        </span>
        <div className="mt-1 flex gap-2">
          <input
            id="probe-url"
            className={INPUT}
            value={probeDraft}
            spellCheck={false}
            required
            onChange={(e) => {
              setProbeDraft(e.target.value);
            }}
          />
          <button
            type="submit"
            className={[PRIMARY_BUTTON, 'shrink-0'].join(' ')}
            disabled={busy || probeDraft.trim() === settings.probeUrl}
          >
            <Save aria-hidden size={15} />
            保存
          </button>
        </div>
      </form>
      <form
        className={[
          'flex flex-col gap-2 rounded-md',
          highlighted ? 'ring-2 ring-accent ring-offset-4 ring-offset-surface' : '',
        ].join(' ')}
        onSubmit={(e) => {
          e.preventDefault();
          save({ ...settings, overrideYaml: draft });
        }}
      >
        <label className="flex flex-col gap-1">
          <span className="text-sm">高级覆写（YAML）</span>
          <span className="text-xs text-fg-muted">
            叠加在编译结果上：映射逐层合并，数组整体替换，值写 null 表示删除该项。控制接口等安全相关字段仍由服务强制改写。
          </span>
          <textarea
            className={[
              'mt-1 min-h-40 w-full rounded-md border border-line bg-surface px-2.5 py-2 font-mono text-xs select-text',
              'outline-none focus-visible:ring-2 focus-visible:ring-accent',
            ].join(' ')}
            spellCheck={false}
            value={draft}
            placeholder={OVERRIDE_PLACEHOLDER}
            onChange={(e) => {
              setDraft(e.target.value);
            }}
          />
        </label>
        {error !== null && (
          <p role="alert" className="text-xs text-danger">
            {error}
          </p>
        )}
        <div className="flex justify-end">
          <button
            type="submit"
            className={PRIMARY_BUTTON}
            disabled={busy || draft === settings.overrideYaml}
          >
            {busy ? (
              <RotateCw aria-hidden size={15} className="motion-safe:animate-spin" />
            ) : (
              <Save aria-hidden size={15} />
            )}
            保存覆写
          </button>
        </div>
      </form>
    </div>
  );
}
