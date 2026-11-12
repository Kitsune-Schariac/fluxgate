import { useCallback, useEffect, useState } from 'react';

import {
  errorMessage,
  getSmartGroupStatus,
  listSwitchEvents,
  onEngineGroupUpdated,
  type SmartGroupStatus,
  type SwitchEvent,
} from '../lib/ipc';

/** 界面上最多显示的切换记录条数 */
const EVENT_LIMIT = 50;

export type SmartGroupRuntime =
  | { status: 'loading' }
  | { status: 'ready'; group: SmartGroupStatus; events: SwitchEvent[] }
  | { status: 'error'; message: string };

export interface SmartGroupRuntimeController {
  runtime: SmartGroupRuntime;
  reload: () => void;
}

/** 接管组的运行状态与切换历史。引擎每决策一次推一次 `engine-group-updated`，收到本组的就重读。 */
export function useSmartGroupStatus(groupName: string): SmartGroupRuntimeController {
  const [runtime, setRuntime] = useState<SmartGroupRuntime>({ status: 'loading' });
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    const read = () => {
      Promise.all([getSmartGroupStatus(groupName), listSwitchEvents(groupName, EVENT_LIMIT)])
        .then(([group, events]) => {
          if (!cancelled) setRuntime({ status: 'ready', group, events });
        })
        .catch((e: unknown) => {
          if (!cancelled) setRuntime({ status: 'error', message: errorMessage(e) });
        });
    };
    // 先订阅再读取：反过来的话，读取和订阅之间发生的决策会丢
    onEngineGroupUpdated((name) => {
      if (!cancelled && name === groupName) read();
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);
    read();
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [groupName, version]);

  const reload = useCallback(() => {
    setVersion((v) => v + 1);
  }, []);

  return { runtime, reload };
}
