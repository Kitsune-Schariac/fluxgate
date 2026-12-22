import { useCallback, useEffect, useState } from 'react';

import {
  errorMessage,
  listNodes,
  listSubscriptions,
  onSubscriptionsChanged,
  type Node,
  type Subscription,
} from '../lib/ipc';
import { readPageCache, writePageCache } from '../lib/pageCache';

export type SubscriptionsState =
  | { status: 'loading' }
  | { status: 'ready'; subscriptions: Subscription[]; nodes: Node[] }
  | { status: 'error'; message: string };

export interface SubscriptionsController {
  state: SubscriptionsState;
  /** 写操作完成后回读真实状态（也会收到 subscriptions-changed 事件，这里是兜底） */
  reload: () => void;
}

export function useSubscriptions(): SubscriptionsController {
  const [state, setState] = useState<SubscriptionsState>(
    () => (readPageCache('subscriptions') as SubscriptionsState | undefined) ?? { status: 'loading' },
  );
  // 每次自增触发一次重新读取；事件和 reload 都走这里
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
    Promise.all([listSubscriptions(), listNodes()])
      .then(([subscriptions, nodes]) => {
        if (cancelled) return;
        const next: SubscriptionsState = { status: 'ready', subscriptions, nodes };
        writePageCache('subscriptions', next);
        setState(next);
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
