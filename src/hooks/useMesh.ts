import { useEffect, useState } from 'react';

import { errorMessage, getMesh, onMeshStatus, saveMesh, type MeshSettings, type MeshView } from '../lib/ipc';

export interface MeshController {
  /** null 表示还没读到 */
  view: MeshView | null;
  loadError: string | null;
  busy: boolean;
  /** 最近一次保存的错误，下一次保存开始时清空 */
  saveError: string | null;
  /** 返回有没有存进去 */
  save: (next: MeshSettings) => Promise<boolean>;
}

export function useMesh(): MeshController {
  const [view, setView] = useState<MeshView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    const fail = (e: unknown) => {
      if (!cancelled) setLoadError(errorMessage(e));
    };
    // 先订阅再读取：反过来的话，读取和订阅之间发生的状态变化会丢
    onMeshStatus((status) => {
      if (!cancelled) setView((current) => (current === null ? current : { ...current, status }));
    })
      .then((fn) => {
        if (cancelled) {
          fn();
          return;
        }
        unlisten = fn;
        return getMesh().then((next) => {
          setView(next);
        });
      })
      .catch(fail);
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  const save = async (next: MeshSettings) => {
    setBusy(true);
    setSaveError(null);
    try {
      const saved = await saveMesh(next);
      // 状态只听事件的：这里带回来的可能比刚收到的事件旧
      setView((current) => ({ settings: saved.settings, status: current?.status ?? saved.status }));
      return true;
    } catch (e: unknown) {
      setSaveError(errorMessage(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  return { view, loadError, busy, saveError, save };
}
