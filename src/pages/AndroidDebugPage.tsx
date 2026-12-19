import { Power, ShieldCheck, Unplug, Upload } from 'lucide-react';
import { useEffect, useState } from 'react';

import { Panel } from '../components/Panel';
import { useToast } from '../hooks/useToast';
import type { CoreStatusController } from '../hooks/useCoreStatus';
import {
  errorMessage,
  importConfigText,
  onVpnError,
  vpnConnect,
  vpnDisconnect,
  vpnPrepare,
  vpnStatus,
  type CoreStatus,
  type ImportReport,
  type VpnState,
} from '../lib/ipc';
import { BUTTON, PRIMARY_BUTTON } from '../lib/styles';

interface AndroidDebugPageProps {
  core: CoreStatusController;
}

/**
 * Android 调试页（fg-android-runtime R2）：VPN 授权 / 连接 / 断开、状态、粘贴配置导入。
 *
 * 正式界面归 fg-mobile-ui，这里只求能用：沿用现有样式令牌，不做视觉打磨。
 */
export function AndroidDebugPage({ core }: AndroidDebugPageProps) {
  const toast = useToast();
  const [vpn, setVpn] = useState<VpnState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [importing, setImporting] = useState(false);
  const [report, setReport] = useState<ImportReport | null>(null);

  // VPN 状态没有推送通道（服务里的事件只在失败时发），轮询 2 秒；失败事件用来立刻提示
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

  const shownError = error ?? vpn?.error ?? core.status?.error ?? null;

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
        <p className="mt-3 text-xs text-fg-muted">
          分应用代理、通知权限和熄屏策略属于 R3，这个页面暂时只用于连接与导入测试配置。
        </p>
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
