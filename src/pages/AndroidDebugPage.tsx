import { BatteryCharging, Bell, ListChecks, Moon, Power, ShieldCheck, Unplug, Upload } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

import { Panel } from '../components/Panel';
import { useToast } from '../hooks/useToast';
import type { CoreStatusController } from '../hooks/useCoreStatus';
import {
  appIcon,
  appListPermission,
  batteryOptimization as readBattery,
  errorMessage,
  importConfigText,
  listApps,
  notificationPermission,
  perAppGet,
  perAppSet,
  requestAppListPermission,
  requestIgnoreBatteryOptimization,
  requestNotificationPermission,
  screenState,
  vpnConnect,
  vpnDisconnect,
  vpnPrepare,
  vpnStatus,
  onVpnError,
  type AndroidApp,
  type AppListPermission,
  type BatteryState,
  type CoreStatus,
  type ImportReport,
  type NotificationPermission,
  type PerAppConfig,
  type PerAppMode,
  type VpnState,
} from '../lib/ipc';
import { BUTTON, CONTROL, PRIMARY_BUTTON } from '../lib/styles';

interface AndroidDebugPageProps {
  core: CoreStatusController;
}

/**
 * Android 调试页（fg-android-runtime R2 / R3）：VPN 授权 / 连接 / 断开、状态、粘贴导入，
 * 以及分应用代理、通知权限、电池豁免和当前的熄屏调度状态。
 *
 * 正式界面归 fg-mobile-ui，这里只求能用：沿用现有样式令牌，不做视觉打磨。
 * 应用图标（`app_icon`）留给正式的分应用选择页，这里不逐个加载。
 */
export function AndroidDebugPage({ core }: AndroidDebugPageProps) {
  const toast = useToast();
  const [vpn, setVpn] = useState<VpnState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [importing, setImporting] = useState(false);
  const [report, setReport] = useState<ImportReport | null>(null);
  const [perApp, setPerApp] = useState<PerAppConfig | null>(null);
  const [savingPerApp, setSavingPerApp] = useState(false);
  const [apps, setApps] = useState<AndroidApp[] | null>(null);
  const [loadingApps, setLoadingApps] = useState(false);
  const [notification, setNotification] = useState<NotificationPermission | null>(null);
  const [appList, setAppList] = useState<AppListPermission | null>(null);
  const [battery, setBattery] = useState<BatteryState | null>(null);
  const [screenOn, setScreenOn] = useState<boolean | null>(null);
  // 图标按需拉：一次要几百个会把 IPC 和内存吃满（父任务 design §5）
  const [icons, setIcons] = useState<Record<string, string | null>>({});

  // VPN 状态没有推送通道（服务里的事件只在失败时发），轮询 2 秒；失败事件用来立刻提示。
  // 熄屏状态跟着同一轮轮询刷新：它是引擎里的一个状态，只在切屏时变化
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    const read = () => {
      vpnStatus()
        .then((next) => {
          if (!cancelled) setVpn(next);
        })
        .catch((e: unknown) => {
          if (!cancelled) setError(errorMessage(e));
        });
      screenState()
        .then((next) => {
          if (!cancelled) setScreenOn(next.screenOn);
        })
        .catch(() => {
          // 引擎还没起来时读不到，下一页轮询再试
        });
    };
    read();
    const timer = window.setInterval(read, 2000);
    onVpnError((message) => {
      if (!cancelled) setError(message);
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(errorMessage(e));
      });
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      unlisten?.();
    };
  }, []);

  // 分应用设置、通知权限、电池豁免都不常变，进页面读一次
  useEffect(() => {
    let cancelled = false;
    const failed = (e: unknown) => {
      if (!cancelled) setError(errorMessage(e));
    };
    perAppGet()
      .then((next) => {
        if (!cancelled) setPerApp(next);
      })
      .catch(failed);
    notificationPermission()
      .then((next) => {
        if (!cancelled) setNotification(next.state);
      })
      .catch(failed);
    appListPermission()
      .then((next) => {
        if (!cancelled) setAppList(next.state);
      })
      .catch(failed);
    readBattery()
      .then((next) => {
        if (!cancelled) setBattery(next);
      })
      .catch(failed);
    return () => {
      cancelled = true;
    };
  }, []);

  const selected = useMemo(() => {
    if (perApp === null || perApp.mode === 'off') return new Set<string>();
    return new Set(perApp.mode === 'allow' ? perApp.allow : perApp.deny);
  }, [perApp]);

  const run = async (action: () => Promise<string>) => {
    setBusy(true);
    setError(null);
    try {
      toast.show(await action());
      setVpn(await vpnStatus());
    } catch (e: unknown) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const authorize = () =>
    run(async () => {
      const result = await vpnPrepare();
      if (!result.granted) throw new Error('VPN 授权被拒绝');
      return 'VPN 已授权';
    });

  const connect = () =>
    run(async () => {
      // 用户可能还没授权过；先走系统的授权框，拒绝就不拉服务
      const result = await vpnPrepare();
      if (!result.granted) throw new Error('VPN 授权被拒绝，无法连接');
      await vpnConnect();
      return '已请求连接，等内核起来';
    });

  const disconnect = () =>
    run(async () => {
      await vpnDisconnect();
      return 'VPN 已断开';
    });

  const importText = async () => {
    if (text.trim() === '') {
      setError('请先粘贴配置 JSON');
      return;
    }
    setImporting(true);
    setError(null);
    try {
      setReport(await importConfigText(text));
      toast.show('配置已导入');
    } catch (e: unknown) {
      setError(errorMessage(e));
    } finally {
      setImporting(false);
    }
  };

  const loadApps = async () => {
    setLoadingApps(true);
    setError(null);
    try {
      setApps(await listApps());
    } catch (e: unknown) {
      setError(errorMessage(e));
    } finally {
      setLoadingApps(false);
    }
  };

  const togglePackage = (pkg: string) => {
    if (perApp === null || perApp.mode === 'off') return;
    const listKey = perApp.mode === 'allow' ? 'allow' : 'deny';
    const list = perApp[listKey];
    const next = list.includes(pkg) ? list.filter((item) => item !== pkg) : [...list, pkg];
    setPerApp({ ...perApp, [listKey]: next });
  };

  const savePerApp = async () => {
    if (perApp === null) return;
    setSavingPerApp(true);
    setError(null);
    try {
      setPerApp(await perAppSet(perApp));
      toast.show(
        vpn?.running === true ? '已保存，VPN 会短暂断网后按新名单重建' : '分应用设置已保存',
      );
    } catch (e: unknown) {
      setError(errorMessage(e));
    } finally {
      setSavingPerApp(false);
    }
  };

  const askNotification = async () => {
    setError(null);
    try {
      const next = await requestNotificationPermission();
      setNotification(next.state);
      toast.show(next.state === 'granted' ? '通知权限已开启' : '通知权限仍未开启');
    } catch (e: unknown) {
      setError(errorMessage(e));
    }
  };

  // ColorOS / MIUI 单独管着「读取应用列表」：授权之后直接读一次，省得用户再点一下
  const askAppList = async () => {
    setError(null);
    try {
      const next = await requestAppListPermission();
      setAppList(next.state);
      toast.show(next.state === 'granted' ? '已允许读取应用列表' : '读取应用列表仍未允许');
      if (next.state === 'granted') await loadApps();
    } catch (e: unknown) {
      setError(errorMessage(e));
    }
  };

  const askBattery = async () => {
    setError(null);
    try {
      await requestIgnoreBatteryOptimization();
      toast.show('请在系统页面里选择「不限制」');
    } catch (e: unknown) {
      setError(errorMessage(e));
    }
  };

  const loadIcon = async (pkg: string) => {
    try {
      const icon = await appIcon(pkg);
      setIcons((prev) => ({ ...prev, [pkg]: icon }));
    } catch (e: unknown) {
      setError(errorMessage(e));
    }
  };

  const shownError = error ?? vpn?.error ?? core.status?.error ?? null;
  const modeHint =
    perApp?.mode === 'off'
      ? '关：全部应用走 VPN，只排除 FluxGate 自己'
      : perApp?.mode === 'allow'
        ? '白名单：只有勾选的应用走 VPN，至少勾一个'
        : '黑名单：勾选的应用不走 VPN';

  return (
    <div className="flex max-w-3xl flex-col gap-4">
      <Panel title="VPN">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className={BUTTON}
            disabled={busy}
            onClick={() => {
              void authorize();
            }}
          >
            <ShieldCheck aria-hidden size={15} />
            授权
          </button>
          <button
            type="button"
            className={PRIMARY_BUTTON}
            disabled={busy}
            onClick={() => {
              void connect();
            }}
          >
            <Power aria-hidden size={15} />
            连接
          </button>
          <button
            type="button"
            className={BUTTON}
            disabled={busy}
            onClick={() => {
              void disconnect();
            }}
          >
            <Unplug aria-hidden size={15} />
            断开
          </button>
        </div>
        <dl className="mt-4 grid grid-cols-[6rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-sm">
          <dt className="text-fg-muted">VPN 服务</dt>
          <dd>{vpn === null ? '读取中…' : vpn.running ? '运行中' : '未运行'}</dd>
          <dt className="text-fg-muted">内核</dt>
          <dd>{coreText(core.status)}</dd>
          <dt className="text-fg-muted">最近错误</dt>
          <dd className="break-words text-danger">{shownError ?? '无'}</dd>
        </dl>
      </Panel>

      <Panel title="分应用代理">
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-sm text-fg-muted" htmlFor="per-app-mode">
            模式
          </label>
          <select
            id="per-app-mode"
            className={CONTROL}
            value={perApp?.mode ?? 'off'}
            disabled={perApp === null || savingPerApp}
            onChange={(e) => {
              const mode = e.target.value as PerAppMode;
              if (perApp !== null) setPerApp({ ...perApp, mode });
            }}
          >
            <option value="off">关闭</option>
            <option value="allow">白名单</option>
            <option value="deny">黑名单</option>
          </select>
          <button
            type="button"
            className={BUTTON}
            disabled={loadingApps}
            onClick={() => {
              void loadApps();
            }}
          >
            <ListChecks aria-hidden size={15} />
            {loadingApps ? '读取中…' : '读取应用列表'}
          </button>
          <button
            type="button"
            className={BUTTON}
            disabled={appList !== 'denied'}
            onClick={() => {
              void askAppList();
            }}
          >
            <ShieldCheck aria-hidden size={15} />
            申请读取应用列表
          </button>
          <button
            type="button"
            className={PRIMARY_BUTTON}
            disabled={perApp === null || savingPerApp}
            onClick={() => {
              void savePerApp();
            }}
          >
            保存
          </button>
        </div>
        <p className="mt-2 text-xs text-fg-muted">{modeHint}</p>
        <p className="mt-1 text-xs text-fg-muted">
          读取应用列表权限：{appListText(appList)}
        </p>
        {apps === null ? (
          <p className="mt-2 text-xs text-fg-muted">读取应用列表后勾选要代理（或排除）的应用。</p>
        ) : (
          <>
            <p className="mt-2 text-xs text-fg-muted">
              共 {apps.length} 个申请了联网权限的应用
              {perApp !== null && perApp.mode !== 'off' ? `，已勾选 ${selected.size} 个` : ''}
            </p>
            <ul className="mt-1 max-h-64 overflow-y-auto rounded-md border border-line">
              {apps.map((app) => {
                const icon = icons[app.package];
                return (
                  <li
                    key={app.package}
                    className="flex items-center gap-2 px-2 py-1 hover:bg-surface-2"
                  >
                    <label className="flex min-w-0 flex-1 items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        className="shrink-0 accent-accent"
                        checked={selected.has(app.package)}
                        disabled={perApp === null || perApp.mode === 'off'}
                        onChange={() => {
                          togglePackage(app.package);
                        }}
                      />
                      <span className="min-w-0 flex-1 truncate">{app.label}</span>
                      <span className="min-w-0 max-w-[45%] truncate text-xs text-fg-muted">
                        {app.package}
                      </span>
                    </label>
                    {icon === undefined ? (
                      <button
                        type="button"
                        className="shrink-0 text-xs text-fg-muted outline-none hover:text-fg focus-visible:ring-2 focus-visible:ring-accent"
                        onClick={() => {
                          void loadIcon(app.package);
                        }}
                      >
                        图标
                      </button>
                    ) : (
                      icon !== null && (
                        <img
                          src={`data:image/png;base64,${icon}`}
                          alt=""
                          className="size-5 shrink-0 rounded-sm"
                        />
                      )
                    )}
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </Panel>

      <Panel title="通知与功耗">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className={BUTTON}
            disabled={notification !== 'denied'}
            onClick={() => {
              void askNotification();
            }}
          >
            <Bell aria-hidden size={15} />
            申请通知权限
          </button>
          <button
            type="button"
            className={BUTTON}
            disabled={battery?.ignoring === true}
            onClick={() => {
              void askBattery();
            }}
          >
            <BatteryCharging aria-hidden size={15} />
            申请忽略电池优化
          </button>
        </div>
        <dl className="mt-4 grid grid-cols-[6rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-sm">
          <dt className="text-fg-muted">通知权限</dt>
          <dd>{notificationText(notification)}</dd>
          <dt className="text-fg-muted">电池优化</dt>
          <dd>
            {battery === null ? '读取中…' : battery.ignoring ? '已在白名单里' : '未在白名单里'}
          </dd>
          <dt className="text-fg-muted">熄屏策略</dt>
          <dd className="flex items-center gap-1.5">
            <Moon aria-hidden size={14} className="text-fg-muted" />
            {screenText(screenOn)}；熄屏时只探当前节点，间隔放大到至少 5 分钟
          </dd>
        </dl>
      </Panel>

      <Panel title="导入配置">
        <p className="mb-2 text-xs text-fg-muted">
          粘贴桌面导出的 FluxGate 配置 JSON，整体替换当前配置（导入前会自动备份）。
        </p>
        <textarea
          value={text}
          onChange={(e) => {
            setText(e.target.value);
          }}
          spellCheck={false}
          placeholder='{"format":"fluxgate-config",…}'
          className="min-h-40 w-full resize-y rounded-md border border-line bg-surface p-2 font-mono text-xs leading-5 break-all select-text outline-none focus-visible:ring-2 focus-visible:ring-accent"
        />
        <div className="mt-2 flex items-center gap-2">
          <button
            type="button"
            className={PRIMARY_BUTTON}
            disabled={importing || text.trim() === ''}
            onClick={() => {
              void importText();
            }}
          >
            <Upload aria-hidden size={15} />
            导入
          </button>
          <span className="text-xs text-fg-muted">
            {importing ? '正在导入，订阅刷新可能要一会儿…' : '导入后会立即刷新订阅'}
          </span>
        </div>
        {report !== null && (
          <div className="mt-3 text-xs leading-5">
            <p>
              已导入 {report.subscriptions} 个订阅、{report.overrideRules} 条覆盖规则、
              {report.smartGroups} 个智能组。
            </p>
            {report.refreshFailed.length > 0 && (
              <p className="text-warn">
                刷新失败：{report.refreshFailed.map((item) => item.name).join('、')}
              </p>
            )}
            {report.unresolved.length > 0 && (
              <p className="text-warn">还有 {report.unresolved.length} 个节点引用接不回</p>
            )}
            {report.backupPath !== '' && <p className="break-all text-fg-muted">备份：{report.backupPath}</p>}
          </div>
        )}
      </Panel>
    </div>
  );
}

function coreText(status: CoreStatus | null): string {
  if (status === null) return '读取中…';
  switch (status.core.state) {
    case 'stopped':
      return '未运行';
    case 'running':
      return `运行中（pid ${String(status.core.pid)}）`;
    case 'restarting':
      return `重启中（第 ${String(status.core.attempt)} 次，${String(status.core.delayMs)}ms 后）`;
    case 'faulted':
      return `故障：${status.core.reason}`;
  }
}

function screenText(screenOn: boolean | null): string {
  if (screenOn === null) return '读取中…';
  return screenOn ? '亮屏（正常频率）' : '熄屏（低频探测）';
}

function notificationText(state: NotificationPermission | null): string {
  switch (state) {
    case null:
      return '读取中…';
    case 'granted':
      return '已允许';
    case 'denied':
      return '未允许（不影响连接，只是看不到通知）';
    case 'not_required':
      return '这个 Android 版本不需要';
  }
}

function appListText(state: AppListPermission | null): string {
  switch (state) {
    case null:
      return '读取中…';
    case 'granted':
      return '已允许';
    case 'denied':
      return '未允许（读不到别的应用，系统弹窗不出来的话请到「应用信息 → 权限」里打开）';
    case 'not_required':
      return '这个系统不单独管这个权限';
  }
}
