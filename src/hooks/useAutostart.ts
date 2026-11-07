import { disable, enable, isEnabled } from '@tauri-apps/plugin-autostart';
import { useCallback, useEffect, useState } from 'react';

import { errorMessage } from '../lib/ipc';

export interface AutostartState {
  /** null 表示还没读到当前状态 */
  enabled: boolean | null;
  busy: boolean;
  error: string | null;
  setEnabled: (next: boolean) => void;
}

export function useAutostart(): AutostartState {
  const [enabled, setEnabledState] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    isEnabled()
      .then((value) => {
        if (!cancelled) setEnabledState(value);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(errorMessage(e));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const setEnabled = useCallback((next: boolean) => {
    setBusy(true);
    setError(null);
    (next ? enable() : disable())
      // 以系统里的真实状态为准回显，而不是假设写注册表一定成功
      .then(() => isEnabled())
      .then(setEnabledState)
      .catch((e: unknown) => {
        setError(errorMessage(e));
      })
      .finally(() => {
        setBusy(false);
      });
  }, []);

  return { enabled, busy, error, setEnabled };
}
