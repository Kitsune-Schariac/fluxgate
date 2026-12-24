import { useState, type SyntheticEvent } from 'react';

import { Field } from '../../components/Field';
import { DialogActions, Modal } from '../../components/Modal';
import {
  errorMessage,
  setNodeFront,
  type ChainView,
  type GroupView,
  type Node,
  type Target,
} from '../../lib/ipc';
import { TargetPicker } from '../rules/TargetPicker';

interface ChainDialogProps {
  /** null = 新增 */
  chain: ChainView | null;
  nodes: readonly Node[];
  groups: readonly GroupView[];
  onClose: () => void;
  onSaved: () => void;
}

const FRONT_HINT = '流量先经过它，再交给落地。可以是节点、智能组或机场的代理组';

/** 新增 / 修改一条链：落地 + 前置。成环不在这里拦，引擎组会随时变，由编译期按整张图处理 */
export function ChainDialog({ chain, nodes, groups, onClose, onSaved }: ChainDialogProps) {
  const [landing, setLanding] = useState<Target | null>(
    chain === null ? null : { kind: 'node', id: chain.nodeId, name: chain.nodeName },
  );
  // 订阅自带的行没有用户设置，打开时前置是空的，选了就算新建一条
  const [target, setTarget] = useState<Target | null>(chain?.target ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const landingNode =
    landing?.kind === 'node' ? (nodes.find((n) => n.id === landing.id) ?? null) : null;
  // 前置不能是落地自己：直接从选项里去掉，比保存后报错少一次往返
  const frontNodes = landingNode === null ? nodes : nodes.filter((n) => n.id !== landingNode.id);
  const editing = chain !== null;

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    if (landing === null || landing.kind !== 'node') {
      setError('先选择落地节点');
      return;
    }
    if (target === null) {
      setError('先选择前置');
      return;
    }
    setBusy(true);
    setError(null);
    setNodeFront(landing.id, landing.name, target)
      .then(onSaved)
      .catch((err: unknown) => {
        setBusy(false);
        setError(errorMessage(err));
      });
  };

  return (
    <Modal title={editing ? '修改链式代理' : '新增链式代理'} busy={busy} onClose={onClose}>
      <form className="flex flex-col gap-3" onSubmit={submit}>
        {editing ? (
          <div className="flex flex-col gap-3">
            <p className="text-sm">
              落地节点：<span className="font-medium">{chain.nodeName}</span>
            </p>
            <Field label="前置" hint={FRONT_HINT}>
              <TargetPicker
                groups={groups}
                nodes={frontNodes}
                kinds={['node', 'smart', 'group']}
                label="前置"
                value={target}
                disabled={busy}
                onChange={setTarget}
              />
            </Field>
          </div>
        ) : (
          // 窗口够宽时两个选择器并排：各带一个 208px 的列表，竖排在最小窗口下要滚很久
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="落地节点" hint="流量最后从这个节点出去，它仍然是普通节点">
              <TargetPicker
                groups={groups}
                nodes={nodes}
                kinds={['node']}
                label="落地节点"
                value={landing}
                disabled={busy}
                onChange={setLanding}
              />
            </Field>
            <Field label="前置" hint={FRONT_HINT}>
              <TargetPicker
                groups={groups}
                nodes={frontNodes}
                kinds={['node', 'smart', 'group']}
                label="前置"
                value={target}
                disabled={busy}
                onChange={setTarget}
              />
            </Field>
          </div>
        )}
        {chain !== null && chain.subscriptionFront !== null && (
          <p className="text-xs text-fg-muted">
            订阅自带的前置是「{chain.subscriptionFront}」，保存后会被这次设置覆盖，清除设置即恢复。
          </p>
        )}
        {/* 窗口矮时内容区会滚动，操作条贴在底部，不用滚到底才能保存。
            sticky 停在内容区的下内边距之上，负边距把那一条也盖住，不然列表的字会从按钮下面露出来 */}
        <div className="sticky -bottom-4 -mb-4 bg-surface pt-1 pb-4 sm:-bottom-5 sm:-mb-5 sm:pb-5">
          <DialogActions
            busy={busy}
            busyText="正在保存"
            submitText="保存"
            error={error}
            onClose={onClose}
          />
        </div>
      </form>
    </Modal>
  );
}
