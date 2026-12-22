import { useCallback, useEffect, useState } from 'react';

import {
  errorMessage,
  getRouting,
  listNodes,
  listSubscriptions,
  onSubscriptionsChanged,
  type Node,
  type Routing,
} from '../lib/ipc';
import { readPageCache, writePageCache } from '../lib/pageCache';

export type RoutingState =
  | { status: 'loading' }
  | { status: 'ready'; routing: Routing; nodes: Node[] }
  | { status: 'error'; message: string };

export interface RoutingController {
  state: RoutingState;
  /** 写操作完成后回读真实状态 */
  reload: () => void;
}

/** 底的视图 + 可用节点一次读全。节点只留启用订阅的：编译不会带上停用订阅的节点，目标选择器也不该列它。
 *  订阅变化（节点增删、改名）时自动重读。 */
export function useRouting(): RoutingController {
  const [state, setState] = useState<RoutingState>(
    () => (readPageCache('routing') as RoutingState | undefined) ?? { status: 'loading' },
  );
  const [version, setVersion] = useState(0);

  const reload = useCallback(() => {
    setVersion((v) => v + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    onSubscriptionsChanged(reload)
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch((e: unknown) => {
        if (!cancelled) setState({ status: 'error', message: errorMessage(e) });
      });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [reload]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([getRouting(), listNodes(), listSubscriptions()])
      .then(([routing, nodes, subscriptions]) => {
        // 编译只使用启用订阅的节点；停用订阅的节点在这里过滤掉，目标选择器不会给出一个选了就失效的节点
        const enabled = new Set(subscriptions.filter((s) => s.enabled).map((s) => s.id));
        if (!cancelled) {
          const next: RoutingState = {
            status: 'ready',
            routing,
            nodes: nodes.filter((n) => enabled.has(n.subscriptionId)),
          };
          writePageCache('routing', next);
          setState(next);
        }
      })
      .catch((e: unknown) => {
        if (!cancelled) setState({ status: 'error', message: errorMessage(e) });
      });
    return () => {
      cancelled = true;
    };
  }, [version]);

  return { state, reload };
}
