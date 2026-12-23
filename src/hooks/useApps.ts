import { useMemo, useState } from 'react';

import { summarizeApps, type AppTraffic } from '../lib/apps';
import type { ConnectionView } from '../lib/ipc';
import { useConnections } from './useConnections';

/** 程序的速率取最近几次推送的平均：每秒一次，就是 3 秒 */
const SMOOTH = 3;

/** 首页「正在用网的程序」。live 为假时推送已经停了，手里剩的是停之前那一秒的，不能接着列 */
export function useApps(live: boolean): { apps: AppTraffic[]; connections: number; error: string | null } {
  const { connections, error } = useConnections();
  const history = useRecent(connections);
  const apps = useMemo(() => (live ? summarizeApps(history) : []), [live, history]);
  return { apps, connections: live ? (connections?.length ?? 0) : 0, error };
}

/** 最近几次推送。推送对象每次都是新的，变了就追加 */
function useRecent(connections: ConnectionView[] | null): readonly (readonly ConnectionView[])[] {
  const [seen, setSeen] = useState<ConnectionView[] | null>(null);
  const [history, setHistory] = useState<ConnectionView[][]>([]);
  if (connections !== null && connections !== seen) {
    setSeen(connections);
    setHistory((prev) => [...prev, connections].slice(-SMOOTH));
  }
  return history;
}
