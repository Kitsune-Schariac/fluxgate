import { Check, Search, ShieldAlert } from 'lucide-react';
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';

import { Modal, DialogActions } from '../components/Modal';
import { Panel } from '../components/Panel';
import { SegmentedControl, type SegmentOption } from '../components/SegmentedControl';
import { Switch } from '../components/Switch';
import { useToast } from '../hooks/useToast';
import { appListHint } from '../lib/android';
import {
  appIcon,
  appListPermission,
  errorMessage,
  listApps,
  perAppGet,
  perAppSet,
  requestAppListPermission,
  vpnStatus,
  type AndroidApp,
  type AppListPermission,
  type PerAppConfig,
  type PerAppMode,
} from '../lib/ipc';
import {
  PER_APP_ROW_HEIGHT,
  canSave,
  filterApps,
  isDirty,
  listKeyOf,
  saveDisabledReason,
  selectedOf,
  sortApps,
  togglePackage,
  visibleRange,
} from '../lib/perApp';
import {
  BUTTON_TALL,
  INPUT,
  PRIMARY_BUTTON_TALL,
} from '../lib/styles';

interface PerAppPageProps {
  /**
   * 注册「离开前检查」：外壳在返回 / 切标签前调用，返回 false 表示页面自己弹了确认。
   * proceed 是「确认放弃后继续这次离开」的动作，由外壳提供。
   */
  onBeforeLeave?: (guard: ((proceed: () => void) => boolean) | null) => void;
}

const MODE_OPTIONS: readonly SegmentOption<PerAppMode>[] = [
  { value: 'off', label: '关闭' },
  { value: 'allow', label: '仅选中' },
  { value: 'deny', label: '绕过选中' },
];

const MODE_HINT: Record<PerAppMode, string> = {
  off: '全部应用走 VPN，只排除 FluxGate 自己。',
  allow: '只有勾选的应用走 VPN，其余应用直连。',
  deny: '勾选的应用不走 VPN，其余应用照常走 VPN。',
};

// 图标按包名缓存在模块级：页面重进、切模式都不再请求同一个应用（design §6）
const iconCache = new Map<string, string | null>();
const iconPending = new Set<string>();

function requestIcon(pkg: string, done: () => void) {
  if (iconCache.has(pkg) || iconPending.has(pkg)) return;
  iconPending.add(pkg);
  appIcon(pkg)
    .then((icon) => {
      iconCache.set(pkg, icon);
    })
    .catch(() => {
      // 取不到图标不该让整页报错：缓存成 null，这个应用只显示占位块
      iconCache.set(pkg, null);
    })
    .finally(() => {
      iconPending.delete(pkg);
      done();
    });
}

/**
 * 分应用代理（design §6）：模式切换、搜索、显示系统应用、虚拟滚动的应用列表、两份名单分开存。
 *
 * 数据全部来自 fg-android-runtime：`per_app_get` / `per_app_set` / `list_apps` / `app_icon`。
 * ColorOS 上没授权「读取应用列表」时 `list_apps` 会报错，页面据此显示授权引导。
 */
export function PerAppPage({ onBeforeLeave }: PerAppPageProps) {
  const toast = useToast();
  const [saved, setSaved] = useState<PerAppConfig | null>(null);
  const [draft, setDraft] = useState<PerAppConfig | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [apps, setApps] = useState<AndroidApp[] | null>(null);
  const [appsError, setAppsError] = useState<string | null>(null);
  const [appList, setAppList] = useState<AppListPermission | null>(null);
  const [loadingApps, setLoadingApps] = useState(false);
  const [vpnRunning, setVpnRunning] = useState(false);
  const [query, setQuery] = useState('');
  const [showSystem, setShowSystem] = useState(false);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [confirmRestart, setConfirmRestart] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  // 图标请求完成不改变数据，只让这一页重渲染（模块级缓存已经是最新）
  const [, bumpIcons] = useReducer((n: number) => n + 1, 0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const leaveProceed = useRef<(() => void) | null>(null);

  const loadApps = useCallback(async () => {
    setLoadingApps(true);
    setAppsError(null);
    try {
      setApps(await listApps());
    } catch (e: unknown) {
      setAppsError(errorMessage(e));
    } finally {
      setLoadingApps(false);
    }
  }, []);

  // 先读「读取应用列表」权限：ColorOS 没授权时 listApps 只会返回自己并报错，
  // 与其展示一个错误不如直接给授权引导（真机实测的设计补充，runtime §5）
  useEffect(() => {
    let cancelled = false;
    const start = async () => {
      try {
        const permission = await appListPermission();
        if (cancelled) return;
        setAppList(permission.state);
        if (permission.state === 'denied') return;
      } catch (e: unknown) {
        if (!cancelled) setAppsError(errorMessage(e));
      }
      if (!cancelled) await loadApps();
    };
    void start();
    return () => {
      cancelled = true;
    };
  }, [loadApps]);

  // 已保存的设置和 VPN 运行状态各读一次；保存确认要知道当前是否在跑
  useEffect(() => {
    let cancelled = false;
    perAppGet()
      .then((next) => {
        if (cancelled) return;
        setSaved(next);
        setDraft(next);
      })
      .catch((e: unknown) => {
        if (!cancelled) setLoadError(errorMessage(e));
      });
    vpnStatus()
      .then((next) => {
        if (!cancelled) setVpnRunning(next.running);
      })
      .catch(() => {
        // 读不到就按未运行处理：保存前最多少一次断网提醒，不影响保存本身
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 用户去系统设置开权限再回来时刷新一次运行状态
  useEffect(() => {
    const onFocus = () => {
      vpnStatus()
        .then((next) => {
          setVpnRunning(next.running);
        })
        .catch(() => undefined);
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
    };
  }, []);

  // 列表高度用 CSS 固定，这里量实际像素给虚拟滚动算可见区间。
  // 依赖 apps：列表容器要等应用列表回来才渲染，挂载时 ref 还是空的
  useEffect(() => {
    const el = scrollRef.current;
    if (el === null) return;
    const measure = () => {
      setViewport(el.clientHeight);
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(el);
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [apps]);

  const selected = useMemo(() => (draft === null ? new Set<string>() : selectedOf(draft)), [draft]);
  const shownApps = useMemo(() => {
    if (apps === null) return [];
    return sortApps(filterApps(apps, query, showSystem), selected);
  }, [apps, query, showSystem, selected]);
  const range = visibleRange(scrollTop, viewport, shownApps.length);
  const rows = shownApps.slice(range.start, range.end);

  // 只给可见行要图标；缓存和去重都在 requestIcon 里
  useEffect(() => {
    for (const app of rows) requestIcon(app.package, bumpIcons);
  }, [rows]);

  const dirty = isDirty(saved, draft);
  // 外壳的返回回调读的是 ref：dirty 变化时不能重压历史
  const dirtyRef = useRef(dirty);
  useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);

  useEffect(() => {
    onBeforeLeave?.((proceed) => {
      if (!dirtyRef.current) return true;
      leaveProceed.current = proceed;
      setConfirmLeave(true);
      return false;
    });
    return () => {
      onBeforeLeave?.(null);
    };
  }, [onBeforeLeave]);

  const allowAppList = async () => {
    setAppsError(null);
    try {
      const next = await requestAppListPermission();
      setAppList(next.state);
      if (next.state === 'granted') {
        await loadApps();
        toast.show('已允许读取应用列表');
      } else {
        toast.show('仍未允许读取应用列表', { tone: 'error' });
      }
    } catch (e: unknown) {
      setAppsError(errorMessage(e));
    }
  };

  const setMode = (mode: PerAppMode) => {
    if (draft === null) return;
    // 只换模式，两份名单都保留：切回去时不用重新勾
    setDraft({ ...draft, mode });
  };

  const toggle = (pkg: string) => {
    if (draft === null) return;
    const key = listKeyOf(draft.mode);
    if (key === null) return;
    setDraft({ ...draft, [key]: togglePackage(draft[key], pkg) });
  };

  const doSave = async () => {
    if (draft === null) return;
    setSaving(true);
    setSaveError(null);
    try {
      const next = await perAppSet(draft);
      setSaved(next);
      setDraft(next);
      setConfirmRestart(false);
      toast.show(
        vpnRunning ? '已保存，VPN 会短暂断网后按新名单重建' : '分应用设置已保存',
      );
    } catch (e: unknown) {
      setSaveError(errorMessage(e));
      setConfirmRestart(false);
    } finally {
      setSaving(false);
    }
  };

  const save = () => {
    if (draft === null || !canSave(draft)) return;
    // VPN 运行中保存会重建 TUN：先确认，别让用户以为只是写个设置
    if (vpnRunning) {
      setConfirmRestart(true);
      return;
    }
    void doSave();
  };

  const discard = () => {
    const proceed = leaveProceed.current;
    leaveProceed.current = null;
    setConfirmLeave(false);
    // 先清 dirty：补回的那条历史再被返回时不应重复弹确认
    dirtyRef.current = false;
    onBeforeLeave?.(null);
    proceed?.();
  };

  const disabledReason = draft === null ? null : saveDisabledReason(draft);
  const mode = draft?.mode ?? 'off';

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <div className="flex shrink-0 flex-col gap-2 rounded-xl bg-surface p-4 shadow-sm">
        <span id="per-app-mode-label" className="text-sm font-medium">
          代理范围
        </span>
        <SegmentedControl
          labelledBy="per-app-mode-label"
          options={MODE_OPTIONS}
          value={mode}
          disabled={draft === null}
          onChange={setMode}
        />
        <p className="text-xs leading-5 text-fg-muted">{MODE_HINT[mode]}</p>
        <p className="text-xs leading-5 text-fg-muted">
          被绕过的应用不经过 FluxGate：不受规则影响，也不会出现在连接和统计里。分应用代理按应用分流，规则按域名 / IP 分流；两者同时生效，规则不会改变某个应用是否走 VPN。
        </p>
      </div>

      {loadError !== null && (
        <p role="alert" className="text-xs text-danger">
          读取分应用设置失败：{loadError}
        </p>
      )}

      <div className="flex shrink-0 items-center gap-2">
        <label className="relative min-w-0 flex-1">
          <Search
            aria-hidden
            size={15}
            className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-muted"
          />
          <input
            type="search"
            value={query}
            placeholder="搜索应用名或包名"
            aria-label="搜索应用"
            onChange={(e) => {
              setQuery(e.target.value);
            }}
            className={[INPUT, 'h-11 pl-8'].join(' ')}
          />
        </label>
        <label className="flex shrink-0 items-center gap-2 text-xs text-fg-muted">
          <Switch
            label="显示系统应用"
            checked={showSystem}
            onChange={setShowSystem}
          />
          系统应用
        </label>
      </div>

      {appList === 'denied' && (
        <Panel title="需要先允许读取应用列表">
          <p className="flex items-start gap-2 text-xs leading-5 text-fg-muted">
            <ShieldAlert aria-hidden size={15} className="mt-0.5 shrink-0 text-warn" />
            <span>{appListHint(appList)}</span>
          </p>
          <button
            type="button"
            className={[BUTTON_TALL, 'mt-3'].join(' ')}
            onClick={() => {
              void allowAppList();
            }}
          >
            允许读取应用列表
          </button>
        </Panel>
      )}

      {appsError !== null && appList !== 'denied' && (
        <p role="alert" className="text-xs text-danger">
          {appsError}
        </p>
      )}

      {apps === null && loadingApps && (
        <p className="shrink-0 text-xs text-fg-muted">正在读取应用列表…</p>
      )}

      {apps !== null && (
        <div
          ref={scrollRef}
          onScroll={(e) => {
            setScrollTop(e.currentTarget.scrollTop);
          }}
          className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-xl border border-line bg-surface"
        >
          <p className="sr-only" aria-live="polite">
            共 {shownApps.length} 个应用
          </p>
          {shownApps.length === 0 ? (
            <p className="px-4 py-6 text-center text-xs text-fg-muted">
              {apps.length === 0 ? '没有可显示的应用' : '没有匹配的应用'}
            </p>
          ) : (
            // 外层高度撑出滚动条，内层只渲染可见区间：几百个应用也不会卡
            <div style={{ height: shownApps.length * PER_APP_ROW_HEIGHT }} className="relative">
              <ul style={{ transform: `translateY(${range.start * PER_APP_ROW_HEIGHT}px)` }}>
                {rows.map((app) => {
                  const checked = selected.has(app.package);
                  const icon = iconCache.get(app.package);
                  return (
                    <li key={app.package} style={{ height: PER_APP_ROW_HEIGHT }}>
                      <button
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        disabled={mode === 'off'}
                        onClick={() => {
                          toggle(app.package);
                        }}
                        className={[
                          'flex h-full w-full items-center gap-3 px-3 text-left outline-none',
                          'focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-60',
                          'hover:bg-surface-2 motion-safe:transition-colors',
                        ].join(' ')}
                      >
                        {typeof icon === 'string' ? (
                          <img
                            src={`data:image/png;base64,${icon}`}
                            alt=""
                            className="size-8 shrink-0 rounded-md"
                          />
                        ) : (
                          <span aria-hidden className="size-8 shrink-0 rounded-md bg-surface-2" />
                        )}
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm">{app.label}</span>
                          <span className="block truncate text-xs text-fg-muted">
                            {app.package}
                          </span>
                        </span>
                        <span
                          aria-hidden
                          className={[
                            'flex size-5 shrink-0 items-center justify-center rounded-md border',
                            checked ? 'border-accent bg-accent text-accent-fg' : 'border-line',
                          ].join(' ')}
                        >
                          {checked && <Check size={14} strokeWidth={3} />}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>
      )}

      <div className="mt-auto -mx-4 shrink-0 border-t border-line bg-canvas px-4 pt-2 pb-1">
        {saveError !== null && (
          <p role="alert" className="mb-1 text-xs text-danger">
            {saveError}
          </p>
        )}
        <button
          type="button"
          disabled={draft === null || !canSave(draft) || saving}
          onClick={save}
          className={[PRIMARY_BUTTON_TALL, 'w-full justify-center'].join(' ')}
        >
          {saving ? '正在保存…' : '保存'}
        </button>
        {disabledReason !== null && (
          <p className="mt-1 text-center text-xs text-fg-muted">{disabledReason}</p>
        )}
      </div>

      {confirmRestart && (
        <Modal
          title="保存分应用设置"
          busy={saving}
          onClose={() => {
            setConfirmRestart(false);
          }}
        >
          <div className="flex flex-col gap-3 text-sm">
            <p>
              VPN 正在运行：保存后会短暂断网（约 1 秒），现有连接会断开，随后按新名单重建。
            </p>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void doSave();
              }}
            >
              <DialogActions
                busy={saving}
                busyText="正在保存…"
                submitText="保存并重建"
                error={saveError}
                onClose={() => {
                  setConfirmRestart(false);
                }}
              />
            </form>
          </div>
        </Modal>
      )}

      {confirmLeave && (
        <Modal
          title="放弃修改？"
          busy={false}
          onClose={() => {
            setConfirmLeave(false);
            leaveProceed.current = null;
          }}
        >
          <div className="flex flex-col gap-3 text-sm">
            <p>分应用代理还有未保存的修改，离开后这些修改会丢失。</p>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                className={BUTTON_TALL}
                onClick={() => {
                  setConfirmLeave(false);
                  leaveProceed.current = null;
                }}
              >
                继续编辑
              </button>
              <button type="button" className={PRIMARY_BUTTON_TALL} onClick={discard}>
                放弃修改
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
