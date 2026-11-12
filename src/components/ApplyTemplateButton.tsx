import { LayoutTemplate, RotateCw } from 'lucide-react';
import { useState } from 'react';

import { applyDefaultTemplate, errorMessage } from '../lib/ipc';
import { PRIMARY_BUTTON } from '../lib/styles';

interface ApplyTemplateButtonProps {
  /** 生成成功后回读编排 */
  onApplied: () => void;
}

/** 编排页、规则页空状态里的「应用默认模板」。只在组和规则都为空时渲染：后端也只在空白时才肯生成。 */
export function ApplyTemplateButton({ onApplied }: ApplyTemplateButtonProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <div className="flex flex-col items-start gap-2">
      <p className="text-xs text-fg-muted">
        不想从零开始？默认模板会生成「节点选择」「自动选择」和各地区的组，以及国内直连、国外走代理的基础规则，之后可以随意修改。
      </p>
      <button
        type="button"
        className={PRIMARY_BUTTON}
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setError(null);
          applyDefaultTemplate()
            .then(() => {
              setBusy(false);
              onApplied();
            })
            .catch((e: unknown) => {
              setBusy(false);
              setError(errorMessage(e));
            });
        }}
      >
        {busy ? (
          <RotateCw aria-hidden size={15} className="motion-safe:animate-spin" />
        ) : (
          <LayoutTemplate aria-hidden size={15} />
        )}
        {busy ? '正在生成' : '应用默认模板'}
      </button>
      {error !== null && (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}
    </div>
  );
}
