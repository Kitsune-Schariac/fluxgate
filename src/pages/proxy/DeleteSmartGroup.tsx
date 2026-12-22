import { useState } from 'react';

import { DialogActions, Modal } from '../../components/Modal';
import { deleteSmartGroup, errorMessage, type SmartGroupView } from '../../lib/ipc';

/** 删除智能组的确认：说清会影响几条规则 */
export function DeleteSmartGroup({
  smart,
  ruleCount,
  onClose,
  onDone,
}: {
  smart: SmartGroupView;
  ruleCount: number;
  onClose: () => void;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal title="删除智能组" busy={busy} onClose={onClose}>
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          deleteSmartGroup(smart.id)
            .then(onDone)
            .catch((err: unknown) => {
              setBusy(false);
              setError(errorMessage(err));
            });
        }}
      >
        <p className="text-sm">
          删除智能组「{smart.name}」？
          {ruleCount > 0 && `有 ${String(ruleCount)} 条覆盖规则指向它，删除后这些规则会失效。`}
          选中了它的代理组会回到各自的第一个成员。
        </p>
        <DialogActions busy={busy} busyText="正在删除" submitText="删除" error={error} onClose={onClose} danger />
      </form>
    </Modal>
  );
}
