import {
  Check,
  ChevronRight,
  Download,
  Monitor,
  Moon,
  Pipette,
  RotateCw,
  Save,
  Sun,
  Upload,
} from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode, type SyntheticEvent } from 'react';

import {
  AndroidExportDialog,
  ImportConfirmDialog,
  ImportReportDialog,
} from '../components/ConfigTransfer';
import { Field } from '../components/Field';
import { Panel } from '../components/Panel';
import { SegmentedControl, type SegmentOption } from '../components/SegmentedControl';
import { Switch } from '../components/Switch';
import { UpdateDetails } from '../components/UpdateDetails';
import { reducedMotion } from '../desktop/motion';
import type { CoreStatusController } from '../hooks/useCoreStatus';
import { useRouting } from '../hooks/useRouting';
import type { ThemeController } from '../hooks/useTheme';
import { useToast } from '../hooks/useToast';
import type { UpdateController } from '../hooks/useUpdate';
import {
  appListPermission,
  batteryOptimization as readBattery,
  configBackupDir,
  errorMessage,
  getAppInfo,
  importConfigText,
  notificationPermission,
  pickImportText,
  requestAppListPermission,
  requestIgnoreBatteryOptimization,
  requestNotificationPermission,
  vpnPrepare,
  vpnStatus,
  updateCompilerSettings,
  type AppInfo,
  type AppListPermission,
  type BatteryState,
  type CoreStatus,
  type ImportReport,
  type NotificationPermission,
  type VpnState,
  validateScore,
  type CompilerSettings,
  type EngineSettings,
  type DnsMode,
  type Issue,
} from '../lib/ipc';
import { ACCENT_PRESETS, accentColor, readableOn } from '../lib/accent';
import {
  appListHint,
  batteryHint,
  notificationHint,
  permissionCanRequest,
  permissionText,
} from '../lib/android';
import { SCORE_VARIABLES } from '../lib/routing';
import {
  BUTTON,
  BUTTON_TALL,
  CONTROL,
  INPUT,
  PRIMARY_BUTTON,
} from '../lib/styles';
import type { ThemePreference } from '../lib/theme';
import { BUSY_PHASES, pendingRelease, updateSummary } from '../lib/update';

interface SettingsPageProps {
  theme: ThemeController;
  /** App 顶层的那一份：改端口、局域网共享后，别处看到的是同一个状态 */
  core: CoreStatusController;
  update: UpdateController;
  focus: Issue['location'] | null;
  /** Android：打开「分应用代理」二级页 */
  onOpenPerApp?: () => void;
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

export function SettingsPage({ theme, core, update, focus, onOpenPerApp }: SettingsPageProps) {
  const routing = useRouting();
  const settings = routing.state.status === 'ready' ? routing.state.routing.settings : null;
  const source = routing.state.status === 'ready' ? routing.state.routing.source : null;
  const release = pendingRelease(update.status);
  const about = useRef<HTMLDivElement>(null);
  const dnsProvider =
    source?.providesDns === true ? (source.subscriptionName ?? '未命名订阅') : null;

  return (
    <>
      <div className="flex flex-col gap-4">
        {/* 更新在最底下的「关于」里，从标记点进来要能一步到位 */}
        {release !== null && (
          <button
            type="button"
            onClick={() => {
              about.current?.scrollIntoView({
                block: 'start',
                behavior: reducedMotion() ? 'auto' : 'smooth',
              });
            }}
            className="flex min-h-11 w-full items-center gap-2 rounded-xl bg-surface px-4 text-left text-sm shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <span className="min-w-0 flex-1">有新版本 {release.version}</span>
            <ChevronRight aria-hidden size={16} className="shrink-0 text-fg-muted" />
          </button>
        )}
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
          <AccentPicker theme={theme} />
        </Panel>
        {/* Android 专属：VPN 授权、通知、读取应用列表、电池豁免和分应用代理入口（design §5） */}
        <AndroidPanel onOpenPerApp={onOpenPerApp} />
        <Panel title="网络">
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
          <div className="mt-3 flex items-center justify-between gap-4 border-t border-line pt-3">
            <div>
              <p className="text-sm">局域网共享</p>
              <p className="mt-0.5 text-xs text-fg-muted">允许同一局域网的设备通过本机的混合端口上网</p>
            </div>
            <Switch
              label="局域网共享"
              checked={core.status?.settings.allowLan ?? false}
              disabled={core.status === null || core.busy}
              onChange={(next) => {
                core.update({ allowLan: next });
              }}
            />
          </div>
          {core.actionError !== null && (
            <p role="alert" className="mt-2 text-xs text-danger">
              {core.actionError}
            </p>
          )}
        </Panel>
        <Panel title="内核配置">
          {settings !== null ? (
            <CompilerSettingsForm
              // 保存后回读到的设置变了就重建表单：覆写草稿以后端为准
              key={JSON.stringify(settings)}
              settings={settings}
              dnsProvider={dnsProvider}
              highlighted={focus?.kind === 'override'}
              onSaved={routing.reload}
            />
          ) : routing.state.status === 'error' ? (
            <p role="alert" className="text-sm text-danger">
              读取内核配置失败：{routing.state.message}
            </p>
          ) : (
            <p className="text-sm text-fg-muted">正在读取…</p>
          )}
        </Panel>
        <Panel title="智能切换">
          {settings !== null ? (
            <EngineSettingsForm
              // 保存成功后按后端返回的引擎参数重建表单
              key={JSON.stringify(settings.engine)}
              settings={settings}
              onSaved={routing.reload}
            />
          ) : routing.state.status === 'error' ? (
            <p role="alert" className="text-sm text-danger">
              读取智能切换设置失败：{routing.state.message}
            </p>
          ) : (
            <p className="text-sm text-fg-muted">正在读取…</p>
          )}
        </Panel>
        {/* Android 的导出导入走系统文档选择器（design §7） */}
        <AndroidTransferPanel onImported={routing.reload} />
        <div ref={about}>
          <AboutPanel core={core} update={update} />
        </div>
      </div>
    </>
  );
}

/**
 * Android 设置分组（design §5）：VPN 授权、通知权限、读取应用列表、电池优化和分应用代理入口。
 * 每项只在需要时给按钮；not_required 的点不出结果，不给「去授权」。
 */
function AndroidPanel({
  onOpenPerApp,
}: {
  onOpenPerApp?: () => void;
}) {
  const toast = useToast();
  const [vpn, setVpn] = useState<VpnState | null>(null);
  const [notification, setNotification] = useState<NotificationPermission | null>(null);
  const [appList, setAppList] = useState<AppListPermission | null>(null);
  const [battery, setBattery] = useState<BatteryState | null>(null);
  const [busy, setBusy] = useState<'vpn' | 'notification' | 'appList' | 'battery' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const read = () => {
      vpnStatus()
        .then((next) => {
          if (!cancelled) setVpn(next);
        })
        .catch((e: unknown) => {
          if (!cancelled) setError(errorMessage(e));
        });
      notificationPermission()
        .then((next) => {
          if (!cancelled) setNotification(next.state);
        })
        .catch((e: unknown) => {
          if (!cancelled) setError(errorMessage(e));
        });
      appListPermission()
        .then((next) => {
          if (!cancelled) setAppList(next.state);
        })
        .catch((e: unknown) => {
          if (!cancelled) setError(errorMessage(e));
        });
      readBattery()
        .then((next) => {
          if (!cancelled) setBattery(next);
        })
        .catch((e: unknown) => {
          if (!cancelled) setError(errorMessage(e));
        });
    };
    read();
    // 用户去系统页面开权限再回来时，不重建页面也能刷新状态
    window.addEventListener('focus', read);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', read);
    };
  }, []);

  const authorize = async () => {
    setBusy('vpn');
    setError(null);
    try {
      const result = await vpnPrepare();
      // prepare 在已授权时不弹框：成功就说明授权已经可用，误报也只会让用户多看一步
      toast.show(result.granted ? 'VPN 已授权' : '没有拿到 VPN 授权');
      setVpn(await vpnStatus());
    } catch (e: unknown) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const askNotification = async () => {
    setBusy('notification');
    setError(null);
    try {
      const next = await requestNotificationPermission();
      setNotification(next.state);
      toast.show(next.state === 'granted' ? '通知权限已开启' : '通知权限仍未开启');
    } catch (e: unknown) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  // ColorOS / MIUI 把「读取应用列表」单独管着；授权后分应用页会自动重读，这里只需要刷新状态
  const askAppList = async () => {
    setBusy('appList');
    setError(null);
    try {
      const next = await requestAppListPermission();
      setAppList(next.state);
      toast.show(next.state === 'granted' ? '已允许读取应用列表' : '读取应用列表仍未允许');
    } catch (e: unknown) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const askBattery = async () => {
    setBusy('battery');
    setError(null);
    try {
      await requestIgnoreBatteryOptimization();
      toast.show('请在系统页面里选择「不限制」');
    } catch (e: unknown) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const vpnText =
    vpn === null ? '读取中…' : vpn.running ? '已连接' : vpn.error !== null ? '连接失败' : '未连接';

  return (
    <Panel title="Android">
      <div className="flex flex-col">
        <SettingRow
          title="VPN"
          hint={vpn?.error ?? '首次连接时系统会弹出 VPN 授权框；授权被撤销后连接时会重新请求'}
          action={
            vpn?.running !== true && (
              <button
                type="button"
                className={BUTTON_TALL}
                disabled={busy !== null}
                onClick={() => {
                  void authorize();
                }}
              >
                去授权
              </button>
            )
          }
        >
          <p className="text-xs text-fg-muted">{vpnText}</p>
        </SettingRow>

        <SettingRow
          title="通知权限"
          hint={notificationHint(notification)}
          action={
            permissionCanRequest(notification) && (
              <button
                type="button"
                className={BUTTON_TALL}
                disabled={busy !== null}
                onClick={() => {
                  void askNotification();
                }}
              >
                允许
              </button>
            )
          }
        >
          <p className="text-xs text-fg-muted">{permissionText(notification, 'notification')}</p>
        </SettingRow>

        <SettingRow
          title="读取应用列表"
          hint={appListHint(appList)}
          action={
            permissionCanRequest(appList) && (
              <button
                type="button"
                className={BUTTON_TALL}
                disabled={busy !== null}
                onClick={() => {
                  void askAppList();
                }}
              >
                允许
              </button>
            )
          }
        >
          <p className="text-xs text-fg-muted">{permissionText(appList, 'appList')}</p>
        </SettingRow>

        <SettingRow
          title="电池优化"
          hint={batteryHint(battery === null ? null : battery.ignoring)}
          action={
            battery !== null &&
            !battery.ignoring && (
              <button
                type="button"
                className={BUTTON_TALL}
                disabled={busy !== null}
                onClick={() => {
                  void askBattery();
                }}
              >
                去设置
              </button>
            )
          }
        >
          <p className="text-xs text-fg-muted">
            {battery === null ? '读取中…' : battery.ignoring ? '已豁免' : '未豁免'}
          </p>
        </SettingRow>

        <button
          type="button"
          onClick={() => {
            onOpenPerApp?.();
          }}
          className="flex min-h-14 w-full items-center gap-3 border-t border-line py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <span className="min-w-0 flex-1">
            <span className="flex text-sm">
              <span data-nav-title>分应用代理</span>
            </span>
            <span className="mt-0.5 block text-xs text-fg-muted">
              只让选中的应用走 VPN，或者绕过选中的应用
            </span>
          </span>
          <ChevronRight aria-hidden size={16} className="shrink-0 text-fg-muted" />
        </button>
      </div>
      {error !== null && (
        <p role="alert" className="mt-2 text-xs text-danger">
          {error}
        </p>
      )}
    </Panel>
  );
}

/** 设置行：标题 + 可选的一句说明 + 右侧操作；`children` 放在标题下面（状态文字） */
function SettingRow({
  title,
  hint,
  action,
  children,
}: {
  title: string;
  hint: string;
  action?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-3 border-b border-line py-3 last:border-b-0">
      <div className="min-w-0 flex-1">
        <p className="text-sm">{title}</p>
        {children}
        {hint !== '' && <p className="mt-0.5 text-xs leading-5 text-fg-muted">{hint}</p>}
      </div>
      {action != null && <div className="shrink-0">{action}</div>}
    </div>
  );
}

/** Android 的配置迁移：系统「创建 / 打开文档」选择器，确认和结果弹层与桌面共用 */
function AndroidTransferPanel({ onImported }: { onImported: () => void }) {
  const toast = useToast();
  const [exportOpen, setExportOpen] = useState(false);
  const [importText, setImportText] = useState<string | null>(null);
  const [backupDir, setBackupDir] = useState('');
  const [report, setReport] = useState<ImportReport | null>(null);
  const [picking, setPicking] = useState(false);

  const chooseImport = () => {
    setPicking(true);
    pickImportText()
      // 先取备份目录再弹确认框：用户要知道备份会出现在哪，才决定要不要导入
      .then(async (text) => {
        if (text === null) return;
        setBackupDir(await configBackupDir());
        setImportText(text);
      })
      .catch((e: unknown) => {
        toast.show(errorMessage(e), { tone: 'error' });
      })
      .finally(() => {
        setPicking(false);
      });
  };

  return (
    <Panel title="配置迁移">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm">导出配置</p>
          <p className="mt-0.5 text-xs text-fg-muted">
            订阅、覆盖规则、智能组、链式代理和设置导出成一个文件，换台设备导入即可还原
          </p>
        </div>
        <button
          type="button"
          className={BUTTON_TALL}
          onClick={() => {
            setExportOpen(true);
          }}
        >
          <Download aria-hidden size={14} />
          导出
        </button>
      </div>
      <div className="mt-3 flex items-center justify-between gap-4 border-t border-line pt-3">
        <div className="min-w-0">
          <p className="text-sm">导入配置</p>
          <p className="mt-0.5 text-xs text-fg-muted">
            整体替换当前的配置，导入前会自动备份；订阅刷新失败时先保留名称快照，之后刷新成功会自动接回
          </p>
        </div>
        <button type="button" className={BUTTON_TALL} disabled={picking} onClick={chooseImport}>
          <Upload aria-hidden size={14} />
          {picking ? '选择中…' : '导入'}
        </button>
      </div>
      {exportOpen && (
        <AndroidExportDialog
          onClose={() => {
            setExportOpen(false);
          }}
          onDone={(name) => {
            setExportOpen(false);
            toast.show(`已导出到 ${name}`);
          }}
        />
      )}
      {importText !== null && (
        <ImportConfirmDialog
          backupDir={backupDir}
          onImport={() => importConfigText(importText)}
          onClose={() => {
            setImportText(null);
          }}
          onDone={(next) => {
            setImportText(null);
            setReport(next);
            onImported();
          }}
          onError={(message) => {
            setImportText(null);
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
    </Panel>
  );
}

/** 关于：版本、数据位置、内核运行方式。原来在概览页，日常用不到，放到设置最后 */
function AboutPanel({ core, update }: { core: CoreStatusController; update: UpdateController }) {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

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

  const status = core.status;
  return (
    <Panel
      title="关于"
      actions={
        <button
          type="button"
          className={BUTTON}
          disabled={status === null || core.busy}
          onClick={core.restart}
        >
          <RotateCw aria-hidden size={14} />
          重启内核
        </button>
      }
    >
      <dl className="grid grid-cols-[7rem_minmax(0,1fr)] gap-y-2 text-sm">
        <dt className="text-fg-muted">内核</dt>
        <dd>{status === null ? '读取中…' : coreStateText(status)}</dd>
        {info !== null && (
          <>
            <dt className="text-fg-muted">版本</dt>
            <dd>v{info.version}</dd>
            <dt className="text-fg-muted">数据库版本</dt>
            <dd>v{info.schemaVersion}</dd>
            <dt className="text-fg-muted">数据目录</dt>
            <dd className="font-mono text-xs leading-5 break-all select-text">{info.dataDir}</dd>
          </>
        )}
      </dl>
      {error !== null && (
        <p role="alert" className="mt-2 text-xs text-danger">
          读取应用信息失败：{error}
        </p>
      )}
      {status?.error && (
        <p role="alert" className="mt-2 text-xs text-danger">
          {status.error}
        </p>
      )}
      <div className="mt-3 border-t border-line">
        {/* 单独包一层：SettingRow 自带的下边线会贴着更新说明 */}
        <div>
          <SettingRow
            title="检查更新"
            hint=""
            action={
              <button
                type="button"
                className={BUTTON_TALL}
                disabled={update.status === null || BUSY_PHASES.includes(update.status.state.phase)}
                onClick={update.check}
              >
                检查更新
              </button>
            }
          >
            <p role="status" className="mt-0.5 text-xs leading-5 text-fg-muted">
              {updateSummary(update.status)}
            </p>
          </SettingRow>
        </div>
        <UpdateDetails update={update} />
        <div className="flex items-center justify-between gap-3 border-t border-line pt-3">
          <div className="min-w-0 flex-1">
            <p className="text-sm">自动检查更新</p>
            <p className="mt-0.5 text-xs leading-5 text-fg-muted">
              启动后和每 24 小时检查一次，只提示，不会自动下载
            </p>
          </div>
          <Switch
            label="自动检查更新"
            checked={update.status?.autoCheck ?? true}
            disabled={update.status === null}
            onChange={update.setAutoCheck}
          />
        </div>
      </div>
    </Panel>
  );
}

function coreStateText(status: CoreStatus): string {
  const core = status.core;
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

const SWATCH = [
  // 描边：石墨这类深色色块放在深色卡片上会和底色糊在一起
  'relative flex size-7 shrink-0 items-center justify-center rounded-full border border-line outline-none',
  // 色块画 28px，热区扩到 36×44：再宽就和旁边的色块抢了（多出的 1px 是边框）
  "before:absolute before:-inset-x-[5px] before:-inset-y-[9px] before:content-['']",
  'focus-visible:ring-2 focus-visible:ring-accent-text focus-visible:ring-offset-2 focus-visible:ring-offset-surface',
].join(' ');
const SWATCH_SELECTED = 'ring-2 ring-accent-text ring-offset-2 ring-offset-surface';

/** 强调色：8 个预设 + 自定义取色，下面一行预览各类控件在当前颜色下的实际效果 */
function AccentPicker({ theme }: { theme: ThemeController }) {
  const current = theme.accent;
  // 还没选过自定义色时，取色器从一个和预设都不同的橙红开始
  const customHex = current.kind === 'custom' ? current.color : '#e8590c';
  const customSelected = current.kind === 'custom';

  return (
    <div className="mt-3 border-t border-line pt-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p id="accent-label" className="text-sm">
            强调色
          </p>
          <p className="mt-0.5 text-xs text-fg-muted">
            按钮、开关、进度条、图表和关键数字使用这个颜色
          </p>
        </div>
        <div role="group" aria-labelledby="accent-label" className="flex flex-wrap items-center gap-x-2 gap-y-4">
          {ACCENT_PRESETS.map((preset) => {
            const selected = current.kind === 'preset' && current.id === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                aria-label={preset.label}
                aria-pressed={selected}
                title={preset.label}
                onClick={() => {
                  theme.setAccent({ kind: 'preset', id: preset.id });
                }}
                className={[SWATCH, selected ? SWATCH_SELECTED : ''].join(' ')}
                // 色块本身就是要展示的内容，只能直接用预设的色值
                style={{ backgroundColor: preset.color }}
              >
                {selected && <Check aria-hidden size={14} style={{ color: readableOn(preset.color) }} />}
              </button>
            );
          })}
          <label
            title="自定义颜色"
            className={[
              SWATCH,
              'cursor-pointer focus-within:ring-2',
              'focus-within:ring-accent-text focus-within:ring-offset-2 focus-within:ring-offset-surface',
              customSelected ? SWATCH_SELECTED : '',
            ].join(' ')}
            style={{ backgroundColor: customHex }}
          >
            {customSelected ? (
              <Check aria-hidden size={14} style={{ color: readableOn(customHex) }} />
            ) : (
              <Pipette aria-hidden size={14} style={{ color: readableOn(customHex) }} />
            )}
            <input
              type="color"
              aria-label="自定义强调色"
              value={customHex}
              onChange={(e) => {
                theme.setAccent({ kind: 'custom', color: e.target.value.toLowerCase() });
              }}
              className="absolute -inset-x-[5px] -inset-y-[9px] h-11 w-9 cursor-pointer opacity-0"
            />
          </label>
        </div>
      </div>
      {/* 预览只是示意，不可交互，读屏跳过 */}
      <div
        aria-hidden
        className="mt-3 flex flex-wrap items-center gap-4 rounded-md bg-surface-2 px-3 py-2.5"
      >
        <span className="text-xs text-fg-muted">预览</span>
        <span className="inline-flex h-7 items-center rounded-md bg-accent px-3 text-sm font-medium text-accent-fg">
          主按钮
        </span>
        <span className="relative inline-flex h-5 w-9 items-center rounded-full bg-accent">
          <span className="inline-block size-4 translate-x-4.5 rounded-full bg-white shadow-sm" />
        </span>
        <span className="h-1.5 min-w-24 flex-1 overflow-hidden rounded-full bg-line">
          <span className="block h-full w-3/5 rounded-full bg-accent" />
        </span>
        <span className="text-sm font-semibold text-accent-text tabular-nums">3.4 MB/s</span>
        <span className="font-mono text-xs text-fg-muted select-text">
          {accentColor(current).toUpperCase()}
        </span>
      </div>
    </div>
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
  dnsProvider,
  highlighted,
  onSaved,
}: {
  settings: CompilerSettings;
  /** 自带 DNS 的主订阅名；为 null 时 TUN 模式用 FluxGate 的默认 DNS */
  dnsProvider: string | null;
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
          <p className="mt-0.5 text-xs text-fg-muted">
            {dnsProvider === null
              ? '只在 TUN 模式下生效'
              : `主订阅「${dnsProvider}」自带 DNS 配置，TUN 模式下沿用机场的设置，此项不生效`}
          </p>
        </div>
        <SegmentedControl
          labelledBy="dns-mode-label"
          options={DNS_OPTIONS}
          value={settings.dnsMode}
          // 机场 DNS 整段沿用，这里改了也不会进配置；保留已存的值，换回不带 DNS 的订阅时照常生效
          disabled={busy || dnsProvider !== null}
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
          切换引擎经各节点访问这个地址来测延迟和失败率；接管组自己没有测速地址时使用它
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

function NumberField({
  label,
  hint,
  value,
  min,
  max,
  disabled,
  onChange,
}: {
  label: string;
  hint: string;
  value: number;
  min: number;
  max: number;
  disabled: boolean;
  onChange: (next: number) => void;
}) {
  return (
    <Field label={label} hint={hint}>
      <input
        type="number"
        className={INPUT}
        value={value}
        min={min}
        max={max}
        required
        disabled={disabled}
        onChange={(e) => {
          onChange(Number(e.target.value));
        }}
      />
    </Field>
  );
}

/** 智能切换引擎的全局参数：接管开关、打分和防抖参数全局一份，不做每组可调 */
function EngineSettingsForm({
  settings,
  onSaved,
}: {
  settings: CompilerSettings;
  onSaved: () => void;
}) {
  const [draft, setDraft] = useState<EngineSettings>(settings.engine);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scoreError, setScoreError] = useState<string | null>(null);
  const dirty = JSON.stringify(draft) !== JSON.stringify(settings.engine);

  const save = (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    updateCompilerSettings({ ...settings, engine: draft })
      .then(() => {
        setBusy(false);
        onSaved();
      })
      .catch((err: unknown) => {
        setBusy(false);
        setError(errorMessage(err));
      });
  };

  return (
    <form className="flex flex-col gap-4" onSubmit={save}>
      <div className="flex items-center justify-between gap-4">
        <div>
          <p className="text-sm">接管自动选择组</p>
          <p className="mt-0.5 text-xs text-fg-muted">
            成员全是节点的 url-test / fallback 组改由 FluxGate 引擎按打分选节点，抖动更小；关闭后退回内核原生行为
          </p>
        </div>
        <Switch
          label="接管自动选择组"
          checked={draft.takeover}
          disabled={busy}
          onChange={(takeover) => {
            setDraft({ ...draft, takeover });
          }}
        />
      </div>

      <Field label="打分表达式" hint="越小越好，可用变量与函数如下">
        <input
          className={[INPUT, 'font-mono text-xs'].join(' ')}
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
              .catch((err: unknown) => {
                setScoreError(errorMessage(err));
              });
          }}
        />
      </Field>
      {scoreError !== null && (
        <p role="alert" className="-mt-2 text-xs text-danger">
          {scoreError}
        </p>
      )}
      <details className="text-xs text-fg-muted">
        <summary className="min-h-11 cursor-pointer py-3.5 outline-none focus-visible:ring-2 focus-visible:ring-accent">
          可用变量与函数
        </summary>
        <ul className="mt-1.5 grid gap-x-4 gap-y-0.5 sm:grid-cols-2">
          {SCORE_VARIABLES.map((v) => (
            <li key={v.name}>
              <code className="font-mono text-fg select-text">{v.name}</code> {v.label}
            </li>
          ))}
        </ul>
        <p className="mt-1.5">
          支持 + - * / 和括号，以及 min、max、abs、sqrt、floor 等函数，例如
          <code className="ml-1 font-mono text-fg select-text">
            if consecutive_fails &gt; 2.0 {'{'} 99999.0 {'}'} else {'{'} latency_p50 {'}'}
          </code>
        </p>
      </details>

      <div className="grid gap-3 sm:grid-cols-2">
        <NumberField
          label="探测间隔（秒）"
          hint="10–3600"
          value={draft.intervalSec}
          min={10}
          max={3600}
          disabled={busy}
          onChange={(intervalSec) => {
            setDraft({ ...draft, intervalSec });
          }}
        />
        <NumberField
          label="探测超时（毫秒）"
          hint="500–30000"
          value={draft.timeoutMs}
          min={500}
          max={30000}
          disabled={busy}
          onChange={(timeoutMs) => {
            setDraft({ ...draft, timeoutMs });
          }}
        />
        <NumberField
          label="冷却时间（秒）"
          hint="两次切换之间至少间隔多久，0–86400"
          value={draft.select.cooldownSec}
          min={0}
          max={86400}
          disabled={busy}
          onChange={(cooldownSec) => {
            setDraft({ ...draft, select: { ...draft.select, cooldownSec } });
          }}
        />
        <NumberField
          label="最小改善幅度（%）"
          hint="分数至少好这么多才切换，0–100"
          value={draft.select.minImprovePct}
          min={0}
          max={100}
          disabled={busy}
          onChange={(minImprovePct) => {
            setDraft({ ...draft, select: { ...draft.select, minImprovePct } });
          }}
        />
        <NumberField
          label="连续失败几次立即切换"
          hint="1–20"
          value={draft.select.failSwitchAfter}
          min={1}
          max={20}
          disabled={busy}
          onChange={(failSwitchAfter) => {
            setDraft({ ...draft, select: { ...draft.select, failSwitchAfter } });
          }}
        />
      </div>

      <div className="flex items-center justify-between gap-4">
        <div>
          <p className="text-sm">故障切换时断开旧连接</p>
          <p className="mt-0.5 text-xs text-fg-muted">
            内核切换节点后，已建立的连接仍走旧节点；旧节点故障时断开它们，让应用重新连接。找到更优节点时的切换不会断开
          </p>
        </div>
        <Switch
          label="故障切换时断开旧连接"
          checked={draft.select.disconnectOnFailover}
          disabled={busy}
          onChange={(disconnectOnFailover) => {
            setDraft({ ...draft, select: { ...draft.select, disconnectOnFailover } });
          }}
        />
      </div>

      {error !== null && (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}
      <div className="flex justify-end">
        <button type="submit" className={PRIMARY_BUTTON} disabled={busy || !dirty}>
          {busy ? (
            <RotateCw aria-hidden size={15} className="motion-safe:animate-spin" />
          ) : (
            <Save aria-hidden size={15} />
          )}
          保存
        </button>
      </div>
    </form>
  );
}
