import { useState, type SyntheticEvent } from 'react';

import {
  errorMessage,
  exportConfig,
  exportFileName,
  pickExportPath,
  saveExportText,
  type ImportReport,
} from '../lib/ipc';
import { IS_ANDROID } from '../lib/platform';
import { PRIMARY_BUTTON, PRIMARY_BUTTON_TALL } from '../lib/styles';
import { DialogActions, Modal } from './Modal';

// 配置迁移的弹层：桌面选路径、Android 选文档 Uri，确认和结果弹层两边共用（design §7）。
// 页面里只留「谁在什么时候打开哪个弹层」。

/** 桌面导出：先提示文件里有 token，再弹保存对话框 */
export function ExportDialog({ onClose, onDone }: { onClose: () => void; onDone: (path: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    pickExportPath()
      .then((path) => {
        // 用户取消保存对话框：什么都不做，也不提示
        if (path === null) {
          setBusy(false);
          onClose();
          return;
        }
        return exportConfig(path).then(() => {
          onDone(path);
        });
      })
      .catch((err: unknown) => {
        setBusy(false);
        setError(errorMessage(err));
      });
  };

  return (
    <Modal title="导出配置" busy={busy} onClose={onClose}>
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <p className="text-sm">
          导出的文件里有订阅链接和其中的 token，等同于密码，请不要发给别人。
        </p>
        <p className="text-xs text-fg-muted">
          文件里包含订阅、覆盖规则、智能组、链式代理和相关设置；节点、探测样本、流量统计和桌面专属设置不带。
        </p>
        <DialogActions
          busy={busy}
          busyText="正在导出…"
          submitText="选择保存位置"
          error={error}
          onClose={onClose}
        />
      </form>
    </Modal>
  );
}

/** Android 导出：文本由 Rust 生成（含 token），系统「创建文档」选择器只负责选位置 */
export function AndroidExportDialog({ onClose, onDone }: { onClose: () => void; onDone: (name: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    saveExportText(exportFileName())
      .then((saved) => {
        // 用户取消「创建文档」：不提示，直接关掉
        if (saved === null) {
          setBusy(false);
          onClose();
          return;
        }
        onDone(saved);
      })
      .catch((err: unknown) => {
        setBusy(false);
        setError(errorMessage(err));
      });
  };

  return (
    <Modal title="导出配置" busy={busy} onClose={onClose}>
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <p className="text-sm">
          导出的文件里有订阅链接和其中的 token，等同于密码，请不要发给别人。
        </p>
        <p className="text-xs text-fg-muted">
          文件里包含订阅、覆盖规则、智能组、链式代理和相关设置；节点、探测样本、流量统计和桌面专属设置不带。
        </p>
        <DialogActions
          busy={busy}
          busyText="正在导出…"
          submitText="选择保存位置"
          error={error}
          onClose={onClose}
        />
      </form>
    </Modal>
  );
}

/**
 * 导入确认：先告诉用户会整体替换、旧配置备份到哪，再执行真正的导入。
 * `onImport` 由调用方决定走路径（桌面）还是文本（Android 文档选择器 / 分享进来）。
 */
export function ImportConfirmDialog({
  backupDir,
  onImport,
  onClose,
  onDone,
  onError,
}: {
  backupDir: string;
  onImport: () => Promise<ImportReport>;
  onClose: () => void;
  onDone: (report: ImportReport) => void;
  /** 失败时关掉确认框，用 toast 显示后端原文 */
  onError: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    onImport().then(onDone, (err: unknown) => {
      setBusy(false);
      onError(errorMessage(err));
    });
  };

  return (
    <Modal title="导入配置" busy={busy} onClose={onClose}>
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <p className="text-sm">
          导入会整体替换当前的订阅、覆盖规则、智能组、链式代理和相关设置。
        </p>
        <div className="text-sm">
          导入前会自动备份当前配置到
          <span className="mt-1 block font-mono text-xs break-all text-fg-muted select-text">
            {backupDir}
          </span>
        </div>
        <DialogActions
          busy={busy}
          busyText="正在导入…"
          submitText="导入"
          error={null}
          onClose={onClose}
        />
      </form>
    </Modal>
  );
}

/** 导入结果：导入了什么、哪些订阅没刷新、哪些节点暂时接不回 */
export function ImportReportDialog({ report, onClose }: { report: ImportReport; onClose: () => void }) {
  return (
    <Modal title="导入完成" busy={false} onClose={onClose}>
      <div className="flex flex-col gap-3 text-sm">
        <p>
          已导入 {report.subscriptions} 个订阅、{report.overrideRules} 条覆盖规则、
          {report.smartGroups} 个智能组、{report.nodeFronts} 条链式代理。
        </p>
        {report.refreshFailed.length > 0 && (
          <section>
            <h3 className="text-xs font-medium text-fg-muted">这些订阅没有刷新成功</h3>
            <ul className="mt-1 flex flex-col gap-1 text-xs">
              {report.refreshFailed.map((failure) => (
                <li key={failure.name}>
                  <span className="font-medium">{failure.name}</span>：{failure.reason}
                </li>
              ))}
            </ul>
          </section>
        )}
        {report.unresolved.length > 0 && (
          <section>
            <h3 className="text-xs font-medium text-fg-muted">
              这些节点暂时没找到，订阅刷新成功后会自动接回
            </h3>
            <ul className="mt-1 flex flex-col gap-1 text-xs">
              {report.unresolved.map((ref) => (
                <li key={`${ref.source}-${ref.owner}-${ref.node}`}>
                  <span className="font-mono">{ref.node}</span>
                  <span className="text-fg-muted"> · {ref.owner}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
        {report.warnings.length > 0 && (
          <ul role="alert" className="flex flex-col gap-1 text-xs text-danger">
            {report.warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        )}
        <div className="text-xs text-fg-muted">
          导入前的配置已备份到
          <span className="mt-1 block font-mono break-all select-text">{report.backupPath}</span>
        </div>
        <div className="flex justify-end">
          <button
            type="button"
            className={IS_ANDROID ? PRIMARY_BUTTON_TALL : PRIMARY_BUTTON}
            onClick={onClose}
          >
            知道了
          </button>
        </div>
      </div>
    </Modal>
  );
}
