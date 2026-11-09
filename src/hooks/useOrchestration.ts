import { useCallback, useEffect, useState } from 'react';

import {
  errorMessage,
  getOrchestration,
  listNodes,
  listSubscriptions,
  onSubscriptionsChanged,
  type Node,
  type Orchestration,
  type Subscription,
} from '../lib/ipc';

export type OrchestrationState =
  | { status: 'loading' }
  | { status: 'ready'; model: Orchestration; nodes: Node[]; subscriptions: Subscription[] }
  | { status: 'error'; message: string };

export interface OrchestrationController {
  state: OrchestrationState;
  /** 写操作完成后回读真实状态 */
  reload: () => void;
}

/** 编排模型 + 节点 + 订阅一次读全。订阅变化（节点增删、改名）时自动重读，成员和预览里的节点名跟着更新。 */
export function useOrchestration(): OrchestrationController {
  const [state, setState] = useState<OrchestrationState>({ status: 'loading' });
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
    Promise.all([getOrchestration(), listNodes(), listSubscriptions()])
      .then(([model, nodes, subscriptions]) => {
        if (!cancelled) setState({ status: 'ready', model, nodes, subscriptions });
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
