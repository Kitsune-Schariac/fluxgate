import { Download, Pipette, RotateCw, Upload } from 'lucide-react';
import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type SyntheticEvent,
} from 'react';

import { ExportDialog, ImportConfirmDialog, ImportReportDialog } from '../components/ConfigTransfer';
import { SegmentedControl, type SegmentOption } from '../components/SegmentedControl';
import { Switch } from '../components/Switch';
import { UpdateDetails } from '../components/UpdateDetails';
import { useAutostart } from '../hooks/useAutostart';
import type { CoreStatusController } from '../hooks/useCoreStatus';
import type { RoutingController } from '../hooks/useRouting';
import type { ThemeController } from '../hooks/useTheme';
import { useToast } from '../hooks/useToast';
import type { UpdateController } from '../hooks/useUpdate';
import { ACCENT_PRESETS, readableOn } from '../lib/accent';
import {
  configBackupDir,
  errorMessage,
  getAppInfo,
  importConfig,
  listNetworkInterfaces,
  pickImportPath,
  updateCompilerSettings,
  validateScore,
  type AppInfo,
  type CompilerSettings,
  type CoreStatus,
  type DnsMode,
  type EngineSettings,
  type ImportReport,
  type Issue,
  type NetworkInterface,
  type NetworkInterfacesView,
} from '../lib/ipc';
import { SCORE_VARIABLES } from '../lib/routing';
import type { ThemePreference } from '../lib/theme';
import { BUSY_PHASES, pendingRelease, updateSummary } from '../lib/update';
import { Flip } from './Flip';
import { reducedMotion } from './motion';

const THEMES: readonly SegmentOption<ThemePreference>[] = [
  { value: 'system', label: '跟随系统' },
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
];
const DNS_MODES: readonly SegmentOption<DnsMode>[] = [
  { value: 'fake-ip', label: 'fake-ip' },
  { value: 'redir-host', label: 'redir-host' },
];

const SECTIONS = [
  { id: 'look', label: '外观' },
  { id: 'start', label: '启动' },
  { id: 'network', label: '网络' },
  { id: 'core', label: '内核' },
  { id: 'engine', label: '智能切换' },
  { id: 'transfer', label: '配置迁移' },
  { id: 'about', label: '关于' },
] as const;
type SectionId = (typeof SECTIONS)[number]['id'];

/** 设置：左边分类，右边一页滚到底 */
export function SettingsPage({
  theme,
  core,
  update,
  routing: { state, reload },
  focus,
}: {
  theme: ThemeController;
  core: CoreStatusController;
  update: UpdateController;
  routing: RoutingController;
  focus: Issue['location'] | null;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<SectionId>('look');
  // 点分类跳过去时，最后几节滚不到顶：以点的为准，等人自己滚了再按位置算
  const jumped = useRef(false);

  const jump = (id: SectionId) => {
    jumped.current = true;
    setActive(id);
    const el = scroller.current?.querySelector(`[data-section="${id}"]`);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' });
    }
  };
  const track = () => {
    const box = scroller.current;
    if (box === null || jumped.current) return;
    let current: SectionId = 'look';
    for (const { id } of SECTIONS) {
      const el = box.querySelector<HTMLElement>(`[data-section="${id}"]`);
      if (el !== null && el.offsetTop <= box.scrollTop + 48) current = id;
    }
    if (box.scrollTop + box.clientHeight >= box.scrollHeight - 2) current = 'about';
    setActive(current);
  };
  const unlock = () => {
    jumped.current = false;
  };

  const settings = state.status === 'ready' ? state.routing.settings : null;
  const source = state.status === 'ready' ? state.routing.source : null;
  const pending =
    state.status === 'error' ? (
      <p role="alert" className="py-3 text-danger">
        读取内核配置失败：{state.message}
      </p>
    ) : (
      <p className="py-3 text-fg-muted">正在读取…</p>
    );

  return (
    <div className="split grid-cols-[136px_minmax(0,1fr)]">
      <div className="flex flex-col">
        <h1 className="title px-1 pb-2">设置</h1>
        <nav aria-label="设置分类" className="flex flex-col gap-0.5">
          {SECTIONS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              aria-current={id === active ? 'true' : undefined}
              className="nav-item"
              onClick={() => {
                jump(id);
              }}
            >
              {id === active && <Flip id="settings" className="thumb" />}
              {label}
              {id === 'about' && pendingRelease(update.status) !== null && (
                <span className="dot ml-auto text-accent-text">
                  <span className="sr-only">有新版本</span>
                </span>
              )}
            </button>
          ))}
        </nav>
      </div>
      <div
        ref={scroller}
        className="page-scroll stack"
        onScroll={track}
        onWheel={unlock}
        onPointerDown={unlock}
        onKeyDown={unlock}
      >
        <Section id="look">
          <div className="setting">
            <p id="theme-label" className="flex-1">
              主题
            </p>
            <SegmentedControl
              labelledBy="theme-label"
              options={THEMES}
              value={theme.preference}
              onChange={theme.setPreference}
            />
          </div>
          <Accent theme={theme} />
        </Section>
        <Section id="start">
          <Autostart />
        </Section>
        <Section id="network">
          <Setting
            title="混合端口"
            hint="HTTP 与 SOCKS5 共用，浏览器插件和终端代理里填它。范围 1024–65535，保存后立即生效"
          >
            {core.status === null ? (
              <span className="text-fg-muted">正在读取…</span>
            ) : (
              <TextForm
                // 保存成功后端口变了就重建：草稿以后端返回的为准
                key={core.status.settings.mixedPort}
                label="混合端口"
                value={String(core.status.settings.mixedPort)}
                port
                busy={core.busy}
                className="w-22"
                onSave={(next) => {
                  core.update({ mixedPort: Number(next) });
                }}
              />
            )}
          </Setting>
          <Setting title="局域网共享" hint="允许同一局域网的设备通过本机的混合端口上网">
            <Switch
              label="局域网共享"
              checked={core.status?.settings.allowLan ?? false}
              disabled={core.status === null || core.busy}
              onChange={(allowLan) => {
                core.update({ allowLan });
              }}
            />
          </Setting>
          {settings !== null && <Outbound settings={settings} onSaved={reload} />}
        </Section>
        <Section id="core">
          {settings === null ? (
            pending
          ) : (
            <CoreSettings
              settings={settings}
              dnsProvider={source?.providesDns === true ? (source.subscriptionName ?? '未命名订阅') : null}
              focus={focus}
              onSaved={reload}
            />
          )}
        </Section>
        <Section id="engine">
          {settings === null ? (
            pending
          ) : (
            // 保存成功后按后端返回的引擎参数重建表单
            <Engine key={JSON.stringify(settings.engine)} settings={settings} onSaved={reload} />
          )}
        </Section>
        <Section id="transfer">
          <Transfer onImported={reload} />
        </Section>
        <Section id="about">
          <About core={core} update={update} />
        </Section>
      </div>
    </div>
  );
}

function Section({ id, children }: { id: SectionId; children: ReactNode }) {
  return (
    <section aria-labelledby={`set-${id}`} data-section={id} className="card scroll-mt-1 pt-3 pb-1">
      <h2 id={`set-${id}`} className="font-semibold">
        {SECTIONS.find((s) => s.id === id)?.label}
      </h2>
      {children}
    </section>
  );
}

/** 一行设置：左边名称和说明，右边控件 */
function Setting({
  title,
  hint,
  error = null,
  children,
}: {
  title: string;
  hint?: ReactNode;
  error?: string | null;
  children: ReactNode;
}) {
  return (
    <div className="setting">
      <div className="min-w-0 flex-1">
        <p>{title}</p>
        {hint !== undefined && <p className="text-xs text-fg-muted">{hint}</p>}
        {error !== null && (
          <p role="alert" className="text-xs text-danger">
            {error}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}

/** 单行输入，改过才出现「保存」。Esc 还原 */
function TextForm({
  label,
  value,
  busy,
  className,
  port = false,
  onSave,
}: {
  label: string;
  value: string;
  busy: boolean;
  className: string;
  /** 端口：数字输入，限 1024–65535 */
  port?: boolean;
  onSave: (next: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const dirty = draft.trim() !== value;
  return (
    <form
      className="flex items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty) onSave(draft.trim());
      }}
    >
      {dirty && (
        <button type="submit" className="btn btn-main" disabled={busy}>
          保存
        </button>
      )}
      <input
        className={['input', className].join(' ')}
        aria-label={label}
        type={port ? 'number' : 'text'}
        min={port ? 1024 : undefined}
        max={port ? 65535 : undefined}
        required
        spellCheck={false}
        value={draft}
        onChange={(e) => {
          setDraft(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') setDraft(value);
        }}
      />
    </form>
  );
}

/** 强调色：六个预设加自定义 */
function Accent({ theme }: { theme: ThemeController }) {
  const { accent } = theme;
  const custom = accent.kind === 'custom';
  // 还没选过自定义色时，取色器从一个和预设都不同的橙红开始
  const color = custom ? accent.color : '#e8590c';
  return (
    <Setting title="强调色" hint="用在开关、选中项和进度条，路网的绿和蓝不跟着变">
      <div role="radiogroup" aria-label="强调色" className="flex items-center gap-3">
        {ACCENT_PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            role="radio"
            aria-checked={accent.kind === 'preset' && accent.id === preset.id}
            aria-label={preset.label}
            title={preset.label}
            className="swatch"
            style={{ '--k': preset.color } as CSSProperties}
            onClick={() => {
              theme.setAccent({ kind: 'preset', id: preset.id });
            }}
          />
        ))}
        <label
          title="自定义颜色"
          data-checked={custom}
          className="swatch relative grid cursor-pointer place-items-center has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-accent-text"
          style={{ '--k': color, color: readableOn(color) } as CSSProperties}
        >
          <Pipette aria-hidden size={14} />
          <input
            type="color"
            aria-label="自定义强调色"
            value={color}
            className="absolute inset-0 size-full cursor-pointer opacity-0"
            onChange={(e) => {
              theme.setAccent({ kind: 'custom', color: e.target.value.toLowerCase() });
            }}
          />
        </label>
      </div>
    </Setting>
  );
}

function Autostart() {
  const autostart = useAutostart();
  return (
    <Setting
      title="开机自启"
      hint="登录 Windows 后在后台启动，只显示托盘图标"
      error={autostart.error === null ? null : `开机自启设置失败：${autostart.error}`}
    >
      <Switch
        label="开机自启"
        checked={autostart.enabled ?? false}
        disabled={autostart.enabled === null || autostart.busy}
        onChange={autostart.setEnabled}
      />
    </Setting>
  );
}

/** 改一项存一项：成功后回读，失败时原因显示在那一行 */
function useSave(onSaved: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = (next: CompilerSettings) => {
    setBusy(true);
    setError(null);
    updateCompilerSettings(next)
      .then(onSaved)
      .catch((e: unknown) => {
        setError(errorMessage(e));
      })
      .finally(() => {
        setBusy(false);
      });
  };
  return { busy, error, save };
}

function Outbound({ settings, onSaved }: { settings: CompilerSettings; onSaved: () => void }) {
  const { busy, error, save } = useSave(onSaved);
  const [version, setVersion] = useState(0);
  const [data, setData] = useState<NetworkInterfacesView | null>(null);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    listNetworkInterfaces()
      .then((next) => {
        if (cancelled) return;
        setData(next);
        setReadError(null);
      })
      .catch((e: unknown) => {
        if (!cancelled) setReadError(errorMessage(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [version]);

  const chosen = settings.outboundInterface;
  const interfaces = data?.interfaces ?? [];
  return (
    <Setting
      title="TUN 出站网卡"
      hint={
        chosen === null
          ? '仅 TUN 模式生效，自动选在线且带默认路由的网卡，换网络时跟着换'
          : `仅 TUN 模式生效，固定用「${chosen}」，换网络时不会跟着换`
      }
      error={error ?? (readError === null ? null : `读取本机网卡列表失败：${readError}`)}
    >
      <select
        className="input w-56"
        aria-label="TUN 出站网卡"
        value={chosen ?? ''}
        disabled={busy}
        onChange={(e) => {
          save({ ...settings, outboundInterface: e.target.value === '' ? null : e.target.value });
        }}
      >
        <option value="">自动{data?.detected != null && `（当前：${data.detected}）`}</option>
        {chosen !== null && !interfaces.some((i) => i.name === chosen) && (
          <option value={chosen}>{chosen}（当前不可用）</option>
        )}
        {interfaces.map((i) => (
          <option key={i.name} value={i.name} title={i.description || undefined}>
            {interfaceText(i)}
          </option>
        ))}
      </select>
      <button
        type="button"
        className="icon-btn"
        aria-label="刷新网卡列表"
        title="刷新网卡列表"
        disabled={loading}
        onClick={() => {
          setLoading(true);
          setVersion((v) => v + 1);
        }}
      >
        <RotateCw aria-hidden size={16} className={loading ? 'motion-safe:animate-spin' : ''} />
      </button>
    </Setting>
  );
}

function interfaceText(i: NetworkInterface): string {
  return `${i.name}（${i.up ? (i.hasDefaultRoute ? '已连接，默认路由' : '已连接') : '未连接'}）`;
}

function CoreSettings({
  settings,
  dnsProvider,
  focus,
  onSaved,
}: {
  settings: CompilerSettings;
  /** 自带 DNS 的主订阅名；为 null 时 TUN 模式用 FluxGate 的默认 DNS */
  dnsProvider: string | null;
  focus: Issue['location'] | null;
  onSaved: () => void;
}) {
  const { busy, error, save } = useSave(onSaved);
  return (
    <>
      {error !== null && (
        <p role="alert" className="pt-2 text-danger">
          {error}
        </p>
      )}
      <Setting title="IPv6" hint="允许内核使用 IPv6 连接与解析">
        <Switch
          label="IPv6"
          checked={settings.ipv6}
          disabled={busy}
          onChange={(ipv6) => {
            save({ ...settings, ipv6 });
          }}
        />
      </Setting>
      <Setting
        title="识别进程"
        hint="记录每条连接来自哪个程序，首页和统计才能按应用区分；关闭后只有用到进程规则时才识别"
      >
        <Switch
          label="识别进程"
          checked={settings.findProcess}
          disabled={busy}
          onChange={(findProcess) => {
            save({ ...settings, findProcess });
          }}
        />
      </Setting>
      <div className="setting">
        <div className="min-w-0 flex-1">
          <p id="dns-label">DNS 模式</p>
          <p className="text-xs text-fg-muted">
            {dnsProvider === null
              ? '只在 TUN 模式下生效'
              : `主订阅「${dnsProvider}」自带 DNS 配置，TUN 模式下沿用机场的设置，此项不生效`}
          </p>
        </div>
        <SegmentedControl
          labelledBy="dns-label"
          options={DNS_MODES}
          value={settings.dnsMode}
          // 机场 DNS 整段沿用，这里改了也不会进配置；保留已存的值，换回不带 DNS 的订阅时照常生效
          disabled={busy || dnsProvider !== null}
          onChange={(dnsMode) => {
            save({ ...settings, dnsMode });
          }}
        />
      </div>
      <Setting title="全局测速地址" hint="引擎经各节点访问它来测延迟和失败率，接管组自己没有地址时使用">
        <TextForm
          key={settings.probeUrl}
          label="全局测速地址"
          value={settings.probeUrl}
          busy={busy}
          className="w-72 max-[1000px]:w-56"
          onSave={(probeUrl) => {
            save({ ...settings, probeUrl });
          }}
        />
      </Setting>
      <OverrideYaml
        key={settings.overrideYaml}
        value={settings.overrideYaml}
        busy={busy}
        focus={focus?.kind === 'override' ? focus : null}
        onSave={(overrideYaml) => {
          save({ ...settings, overrideYaml });
        }}
      />
    </>
  );
}

function OverrideYaml({
  value,
  busy,
  focus,
  onSave,
}: {
  value: string;
  busy: boolean;
  focus: Issue['location'] | null;
  onSave: (next: string) => void;
}) {
  const ref = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState(value);
  const dirty = draft !== value;

  useEffect(() => {
    if (focus !== null && typeof ref.current?.scrollIntoView === 'function') {
      ref.current.scrollIntoView({ block: 'center' });
    }
  }, [focus]);

  return (
    <form
      ref={ref}
      className="setting block!"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(draft);
      }}
    >
      <div className={['rounded-lg', focus === null ? '' : 'located'].join(' ')}>
        <label htmlFor="override-yaml">高级覆写（YAML）</label>
        <p id="override-hint" className="mb-2 text-xs text-fg-muted">
          叠加在编译结果上：映射逐层合并，数组整体替换，值写 null 表示删除该项。控制接口等安全相关字段仍由服务强制改写
        </p>
        <textarea
          id="override-yaml"
          aria-describedby="override-hint"
          className="input"
          rows={6}
          spellCheck={false}
          placeholder={'log-level: debug\nsniffer:\n  enable: true'}
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
          }}
        />
      </div>
      <SaveRow dirty={dirty} busy={busy} text="保存覆写" />
    </form>
  );
}

function SaveRow({ dirty, busy, text }: { dirty: boolean; busy: boolean; text: string }) {
  return (
    <div className="flex items-center justify-end gap-3 pt-2 pb-1">
      {dirty && <span className="text-xs text-fg-muted">有改动还没保存</span>}
      <button type="submit" className="btn btn-main" disabled={busy || !dirty}>
        {busy && <RotateCw aria-hidden size={16} className="motion-safe:animate-spin" />}
        {text}
      </button>
    </div>
  );
}

/** 切换引擎的全局参数：接管开关、打分和防抖，全局一份，改完一起保存 */
function Engine({ settings, onSaved }: { settings: CompilerSettings; onSaved: () => void }) {
  const { busy, error, save } = useSave(onSaved);
  const [draft, setDraft] = useState<EngineSettings>(settings.engine);
  const [scoreError, setScoreError] = useState<string | null>(null);
  const scoreId = useId();
  const { select } = draft;
  const setSelect = (patch: Partial<EngineSettings['select']>) => {
    setDraft({ ...draft, select: { ...select, ...patch } });
  };
  const number = (
    label: string,
    hint: string,
    value: number,
    min: number,
    max: number,
    onChange: (next: number) => void,
  ) => (
    <label className="flex flex-col gap-1">
      <span>{label}</span>
      <input
        type="number"
        className="input"
        value={value}
        min={min}
        max={max}
        required
        disabled={busy}
        onChange={(e) => {
          onChange(Number(e.target.value));
        }}
      />
      <span className="text-xs text-fg-muted">
        {hint}
        <span className="inline-block">
          {min}–{max}
        </span>
      </span>
    </label>
  );

  return (
    <form
      onSubmit={(e: SyntheticEvent) => {
        e.preventDefault();
        save({ ...settings, engine: draft });
      }}
    >
      <Setting
        title="接管自动选择组"
        hint="成员全是节点的 url-test / fallback 组改由 FluxGate 引擎按打分选节点，抖动更小；关闭后退回内核原生行为"
      >
        <Switch
          label="接管自动选择组"
          checked={draft.takeover}
          disabled={busy}
          onChange={(takeover) => {
            setDraft({ ...draft, takeover });
          }}
        />
      </Setting>
      <Setting
        title="故障切换时断开旧连接"
        hint="已建立的连接仍走旧节点，断开它们让应用立刻改走新节点。找到更优节点时的切换不会断开"
      >
        <Switch
          label="故障切换时断开旧连接"
          checked={select.disconnectOnFailover}
          disabled={busy}
          onChange={(disconnectOnFailover) => {
            setSelect({ disconnectOnFailover });
          }}
        />
      </Setting>
      <div className="setting block!">
        <label htmlFor={scoreId}>打分表达式</label>
        <p className="mb-2 text-xs text-fg-muted">算出来的分数越小越好</p>
        <input
          id={scoreId}
          className="input w-full font-mono text-xs aria-invalid:border-danger"
          value={draft.score}
          spellCheck={false}
          disabled={busy}
          aria-invalid={scoreError !== null}
          onChange={(e) => {
            setScoreError(null);
            setDraft({ ...draft, score: e.target.value });
          }}
          onBlur={() => {
            validateScore(draft.score)
              .then(() => {
                setScoreError(null);
              })
              .catch((e: unknown) => {
                setScoreError(errorMessage(e));
              });
          }}
        />
        {scoreError !== null && (
          <p role="alert" className="mt-1 text-xs text-danger">
            {scoreError}
          </p>
        )}
        <details className="mt-2 text-xs text-fg-muted">
          <summary className="cursor-pointer rounded">可用变量与函数</summary>
          <ul className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1">
            {SCORE_VARIABLES.map((v) => (
              <li key={v.name}>
                <code className="font-mono text-fg select-text">{v.name}</code> {v.label}
              </li>
            ))}
          </ul>
          <p className="mt-2">
            支持 + - * / 和括号，以及 min、max、abs、sqrt、floor 等函数，例如
            <code className="ml-1 font-mono text-fg select-text">
              {'if consecutive_fails > 2.0 { 99999.0 } else { latency_p50 }'}
            </code>
          </p>
        </details>
      </div>
      <div className="setting grid! grid-cols-[repeat(auto-fit,minmax(160px,1fr))] items-start gap-4">
        {number('探测间隔（秒）', '', draft.intervalSec, 10, 3600, (intervalSec) => {
          setDraft({ ...draft, intervalSec });
        })}
        {number('探测超时（毫秒）', '', draft.timeoutMs, 500, 30000, (timeoutMs) => {
          setDraft({ ...draft, timeoutMs });
        })}
        {number('冷却时间（秒）', '两次切换至少间隔多久，', select.cooldownSec, 0, 86400, (cooldownSec) => {
          setSelect({ cooldownSec });
        })}
        {number('最小改善幅度（%）', '分数至少好这么多才切换，', select.minImprovePct, 0, 100, (minImprovePct) => {
          setSelect({ minImprovePct });
        })}
        {number('连续失败几次立即切换', '', select.failSwitchAfter, 1, 20, (failSwitchAfter) => {
          setSelect({ failSwitchAfter });
        })}
      </div>
      {error !== null && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
      <SaveRow dirty={JSON.stringify(draft) !== JSON.stringify(settings.engine)} busy={busy} text="保存" />
    </form>
  );
}

/** 配置迁移：导出前提醒文件里有 token，导入前说明会整体替换并先备份 */
function Transfer({ onImported }: { onImported: () => void }) {
  const toast = useToast();
  const [exporting, setExporting] = useState(false);
  const [picking, setPicking] = useState(false);
  const [source, setSource] = useState<{ path: string; backupDir: string } | null>(null);
  const [report, setReport] = useState<ImportReport | null>(null);

  const choose = () => {
    setPicking(true);
    pickImportPath()
      // 先取备份目录再弹确认框：用户要知道备份会出现在哪，才决定要不要导入
      .then(async (path) => {
        if (path !== null) setSource({ path, backupDir: await configBackupDir() });
      })
      .catch((e: unknown) => {
        toast.show(errorMessage(e), { tone: 'error' });
      })
      .finally(() => {
        setPicking(false);
      });
  };

  return (
    <>
      <Setting title="导出配置" hint="订阅、规则、智能组、链式代理和设置导出成一个文件，换台设备导入即可还原">
        <button
          type="button"
          className="btn"
          onClick={() => {
            setExporting(true);
          }}
        >
          <Upload aria-hidden size={16} />
          导出配置
        </button>
      </Setting>
      <Setting
        title="导入配置"
        hint="整体替换当前配置，导入前自动备份；订阅刷新失败时先保留名称快照，之后刷新成功会自动接回"
      >
        <button type="button" className="btn" disabled={picking} onClick={choose}>
          <Download aria-hidden size={16} />
          导入配置
        </button>
      </Setting>
      {exporting && (
        <ExportDialog
          onClose={() => {
            setExporting(false);
          }}
          onDone={(path) => {
            setExporting(false);
            toast.show(`已导出到 ${path}`);
          }}
        />
      )}
      {source !== null && (
        <ImportConfirmDialog
          backupDir={source.backupDir}
          onImport={() => importConfig(source.path)}
          onClose={() => {
            setSource(null);
          }}
          onDone={(next) => {
            setSource(null);
            setReport(next);
            onImported();
          }}
          onError={(message) => {
            setSource(null);
            toast.show(message, { tone: 'error' });
          }}
        />
      )}
      {report !== null && (
        <ImportReportDialog
          report={report}
          onClose={() => {
            setReport(null);
          }}
        />
      )}
    </>
  );
}

function About({ core, update }: { core: CoreStatusController; update: UpdateController }) {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { status } = core;

  useEffect(() => {
    let cancelled = false;
    getAppInfo()
      .then((next) => {
        if (!cancelled) setInfo(next);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(errorMessage(e));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <>
      <Setting
        title="内核"
        hint={status === null ? '正在读取…' : `${coreText(status)}，${backendText(status)}`}
        error={status?.error ?? null}
      >
        <button type="button" className="btn" disabled={status === null || core.busy} onClick={core.restart}>
          <RotateCw aria-hidden size={16} />
          重启内核
        </button>
      </Setting>
      <Setting
        title="版本"
        hint={info === null ? undefined : `数据库版本 ${String(info.schemaVersion)}`}
        error={error === null ? null : `读取应用信息失败：${error}`}
      >
        <span className="text-fg-muted select-text">{info?.version}</span>
      </Setting>
      <div className="border-t border-line">
        <Setting title="检查更新" hint={<span role="status">{updateSummary(update.status)}</span>}>
          <button
            type="button"
            className="btn"
            disabled={update.status === null || BUSY_PHASES.includes(update.status.state.phase)}
            onClick={update.check}
          >
            检查更新
          </button>
        </Setting>
        <UpdateDetails update={update} />
      </div>
      <Setting title="自动检查更新" hint="启动后和每 24 小时检查一次，只提示，不会自动下载">
        <Switch
          label="自动检查更新"
          checked={update.status?.autoCheck ?? true}
          disabled={update.status === null}
          onChange={update.setAutoCheck}
        />
      </Setting>
      <Setting title="数据目录">
        <span className="break-all text-fg-muted select-text">{info?.dataDir}</span>
      </Setting>
    </>
  );
}

function coreText({ core }: CoreStatus): string {
  switch (core.state) {
    case 'running':
      return `运行中（PID ${String(core.pid)}）`;
    case 'restarting':
      return `自动重启中（第 ${String(core.attempt)} 次，${String(Math.ceil(core.delayMs / 1000))} 秒后重试）`;
    case 'faulted':
      return `故障：${core.reason}`;
    case 'stopped':
      return '未运行';
  }
}

function backendText({ backend }: CoreStatus): string {
  switch (backend) {
    case 'service':
      return 'FluxGate 服务（系统权限）';
    case 'user':
      return '降级模式（未安装服务，以当前用户权限运行）';
    case 'unavailable':
      return '未连接';
  }
}
