import { RotateCw } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';

import { PageHeader } from '../components/PageHeader';
import { Panel } from '../components/Panel';
import { SegmentedControl, type SegmentOption } from '../components/SegmentedControl';
import { Switch } from '../components/Switch';
import { TimeSeriesChart, type ChartLine } from '../components/TimeSeriesChart';
import { useCoreStatus } from '../hooks/useCoreStatus';
import { useRealtimeTraffic } from '../hooks/useRealtimeTraffic';
import { errorMessage, getAppInfo, type AppInfo, type CoreMode, type CoreStatus } from '../lib/ipc';
import { formatSpeed } from '../lib/stats';
import { formatBytes } from '../lib/subscription';

interface OverviewPageProps {
  summary: string;
}

type InfoState =
  | { status: 'loading' }
  | { status: 'ready'; info: AppInfo }
  | { status: 'error'; message: string };

// 模块级常量：图表按它重建，不能每次渲染新建
const RATE_LINES: readonly ChartLine[] = [
  { label: '下载', tone: 'accent' },
  { label: '上传', tone: 'muted' },
];

const MODE_OPTIONS: readonly SegmentOption<CoreMode>[] = [
  { value: 'rule', label: '规则' },
  { value: 'global', label: '全局' },
  { value: 'direct', label: '直连' },
];

export function OverviewPage({ summary }: OverviewPageProps) {
  const [info, setInfo] = useState<InfoState>({ status: 'loading' });
  const core = useCoreStatus();

  useEffect(() => {
    let cancelled = false;
    getAppInfo()
      .then((next) => {
        if (!cancelled) setInfo({ status: 'ready', info: next });
      })
      .catch((e: unknown) => {
        if (!cancelled) setInfo({ status: 'error', message: errorMessage(e) });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const status = core.status;
  const settings = status?.settings;
  const controlsDisabled = status === null || core.busy;

  return (
    <>
      <PageHeader title="概览" summary={summary} />
      <div className="flex flex-col gap-4">
        <Panel title="内核">
          {status === null ? (
            <p className="text-sm text-fg-muted">读取中…</p>
          ) : (
            <div className="flex items-start justify-between gap-4">
              <dl className="grid grid-cols-[7rem_1fr] gap-y-2 text-sm">
                <dt className="text-fg-muted">状态</dt>
                <dd>
                  <CoreStateText status={status} />
                </dd>
                <dt className="text-fg-muted">运行方式</dt>
                <dd>{backendText(status)}</dd>
                <dt className="text-fg-muted">混合端口</dt>
                <dd className="font-mono text-xs leading-5 select-text">
                  127.0.0.1:{status.settings.mixedPort}
                </dd>
              </dl>
              <button
                type="button"
                onClick={core.restart}
                disabled={controlsDisabled}
                className={[
                  'flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-line px-3 text-sm',
                  'outline-none hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-accent',
                  'disabled:cursor-not-allowed disabled:opacity-50 motion-safe:transition-colors',
                ].join(' ')}
              >
                <RotateCw aria-hidden size={15} />
                重启内核
              </button>
            </div>
          )}
          {status?.error && (
            <p role="alert" className="mt-3 text-xs text-danger">
              {status.error}
            </p>
          )}
        </Panel>

        <Panel title="实时">
          {status?.core.state === 'running' ? (
            <RealtimeTraffic />
          ) : (
            <p className="text-sm text-fg-muted">内核未运行</p>
          )}
        </Panel>

        <Panel title="代理">
          <div className="flex flex-col divide-y divide-line">
            <Row
              title="系统代理"
              description={`将 Windows 系统代理指向 127.0.0.1:${String(settings?.mixedPort ?? '')}，退出 FluxGate 时恢复原设置`}
            >
              <Switch
                label="系统代理"
                checked={settings?.systemProxy ?? false}
                disabled={controlsDisabled}
                onChange={(next) => {
                  core.update({ systemProxy: next });
                }}
              />
            </Row>
            <Row
              title="TUN 模式"
              description={
                status === null || status.tunAvailable
                  ? '通过虚拟网卡接管所有程序的流量，包括不支持系统代理的程序'
                  : '未安装 FluxGate 服务，TUN 模式不可用'
              }
            >
              <Switch
                label="TUN 模式"
                checked={settings?.tun ?? false}
                disabled={controlsDisabled || !status.tunAvailable}
                onChange={(next) => {
                  core.update({ tun: next });
                }}
              />
            </Row>
            <Row title="局域网共享" description="允许同一局域网的设备通过本机的混合端口上网">
              <Switch
                label="局域网共享"
                checked={settings?.allowLan ?? false}
                disabled={controlsDisabled}
                onChange={(next) => {
                  core.update({ allowLan: next });
                }}
              />
            </Row>
            <Row title={<span id="mode-label">出站模式</span>} description="规则：按规则分流；全局：全部走代理；直连：全部不走代理">
              <SegmentedControl
                labelledBy="mode-label"
                options={MODE_OPTIONS}
                value={settings?.mode ?? 'rule'}
                disabled={controlsDisabled}
                onChange={(mode) => {
                  core.update({ mode });
                }}
              />
            </Row>
          </div>
          {core.actionError !== null && (
            <p role="alert" className="mt-2 text-xs text-danger">
              {core.actionError}
            </p>
          )}
        </Panel>

        <Panel title="应用信息">
          {info.status === 'loading' && <p className="text-sm text-fg-muted">读取中…</p>}
          {info.status === 'error' && (
            <p role="alert" className="text-sm text-danger">
              读取应用信息失败：{info.message}
            </p>
          )}
          {info.status === 'ready' && (
            <dl className="grid grid-cols-[7rem_1fr] gap-y-2 text-sm">
              <dt className="text-fg-muted">版本</dt>
              <dd>v{info.info.version}</dd>
              <dt className="text-fg-muted">数据库版本</dt>
              <dd>v{info.info.schemaVersion}</dd>
              <dt className="text-fg-muted">数据目录</dt>
              <dd className="font-mono text-xs leading-5 break-all select-text">
                {info.info.dataDir}
              </dd>
            </dl>
          )}
        </Panel>
      </div>
    </>
  );
}

/** 单独成组件：只在内核运行、面板显示时挂载，挂载期间后端才订阅 /traffic 与 /memory */
function RealtimeTraffic() {
  const { xs, up, down, memory, error } = useRealtimeTraffic();
  const lastUp = up.at(-1) ?? 0;
  const lastDown = down.at(-1) ?? 0;
  return (
    <>
      <dl className="mb-3 flex gap-6 text-sm">
        <div>
          <dt className="text-xs text-fg-muted">下载</dt>
          <dd className="tabular-nums">{formatSpeed(lastDown)}</dd>
        </div>
        <div>
          <dt className="text-xs text-fg-muted">上传</dt>
          <dd className="tabular-nums">{formatSpeed(lastUp)}</dd>
        </div>
        <div>
          <dt className="text-xs text-fg-muted">内核内存</dt>
          <dd className="tabular-nums">{memory === null ? '—' : formatBytes(memory)}</dd>
        </div>
      </dl>
      <TimeSeriesChart
        lines={RATE_LINES}
        xs={xs}
        data={[down, up]}
        formatValue={formatSpeed}
        label={`最近 60 秒的速率：当前下载 ${formatSpeed(lastDown)}，上传 ${formatSpeed(lastUp)}`}
        height={140}
      />
      {error !== null && (
        <p role="alert" className="mt-2 text-xs text-danger">
          订阅实时速率失败：{error}
        </p>
      )}
    </>
  );
}

function Row({
  title,
  description,
  children,
}: {
  title: ReactNode;
  description: string;
  children: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-4 py-2.5 first:pt-0 last:pb-0">
      <div className="min-w-0">
        <p className="text-sm">{title}</p>
        <p className="mt-0.5 text-xs text-fg-muted">{description}</p>
      </div>
      {children}
    </div>
  );
}

function CoreStateText({ status }: { status: CoreStatus }) {
  const core = status.core;
  switch (core.state) {
    case 'running':
      return (
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="size-2 rounded-full bg-accent" />
          运行中
          <span className="text-xs text-fg-muted">PID {core.pid}</span>
        </span>
      );
    case 'restarting':
      return (
        <span>
          自动重启中（第 {core.attempt} 次，{Math.ceil(core.delayMs / 1000)} 秒后重试）
        </span>
      );
    case 'faulted':
      return <span className="text-danger">故障：{core.reason}</span>;
    case 'stopped':
      return <span className="text-fg-muted">未运行</span>;
  }
}

function backendText(status: CoreStatus): string {
  switch (status.backend) {
    case 'service':
      return 'FluxGate 服务（系统权限）';
    case 'user':
      return '降级模式（未安装服务，以当前用户权限运行）';
    case 'unavailable':
      return '未连接';
  }
}
