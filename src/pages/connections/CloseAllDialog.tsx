import { useState, type SyntheticEvent } from 'react';

import { DialogActions, Modal } from '../../components/Modal';
import { closeAllConnections, errorMessage } from '../../lib/ipc';

export function CloseAllDialog({ count, onClose }: { count: number; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    closeAllConnections()
      .then(onClose)
      .catch((err: unknown) => {
        setBusy(false);
        setError(errorMessage(err));
      });
  };

  return (
    <Modal title="断开全部连接" busy={busy} onClose={onClose}>
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <p className="text-sm">
          将断开当前全部 {count} 条连接。正在进行的下载、视频、远程会话会中断，程序通常会自动重连。
        </p>
        <DialogActions
          busy={busy}
          busyText="正在断开…"
          submitText="断开全部"
          error={error}
          onClose={onClose}
          danger
        />
      </form>
    </Modal>
  );
}
