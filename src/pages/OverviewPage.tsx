import { useEffect, useState } from 'react';

import { PageHeader } from '../components/PageHeader';
import { Panel } from '../components/Panel';
import { errorMessage, getAppInfo, type AppInfo } from '../lib/ipc';

interface OverviewPageProps {
  summary: string;
}

type InfoState =
  | { status: 'loading' }
  | { status: 'ready'; info: AppInfo }
  | { status: 'error'; message: string };

export function OverviewPage({ summary }: OverviewPageProps) {
  const [state, setState] = useState<InfoState>({ status: 'loading' });

  useEffect(() => {
    let cancelled = false;
    getAppInfo()
      .then((info) => {
        if (!cancelled) setState({ status: 'ready', info });
      })
      .catch((e: unknown) => {
        if (!cancelled) setState({ status: 'error', message: errorMessage(e) });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <>
      <PageHeader title="概览" summary={summary} />
      <div className="flex flex-col gap-4">
        <Panel title="运行状态">
          <dl className="grid grid-cols-[7rem_1fr] gap-y-2 text-sm">
            <dt className="text-fg-muted">内核</dt>
            <dd>未接入</dd>
          </dl>
        </Panel>
        <Panel title="应用信息">
          {state.status === 'loading' && <p className="text-sm text-fg-muted">读取中…</p>}
          {state.status === 'error' && (
            <p role="alert" className="text-sm text-danger">
              读取应用信息失败：{state.message}
            </p>
          )}
          {state.status === 'ready' && (
            <dl className="grid grid-cols-[7rem_1fr] gap-y-2 text-sm">
              <dt className="text-fg-muted">版本</dt>
              <dd>v{state.info.version}</dd>
              <dt className="text-fg-muted">数据库版本</dt>
              <dd>v{state.info.schemaVersion}</dd>
              <dt className="text-fg-muted">数据目录</dt>
              <dd className="font-mono text-xs leading-5 break-all select-text">
                {state.info.dataDir}
              </dd>
            </dl>
          )}
        </Panel>
      </div>
    </>
  );
}
