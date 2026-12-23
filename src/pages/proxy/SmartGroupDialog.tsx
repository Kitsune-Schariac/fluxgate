import { useId, useMemo, useState, type SyntheticEvent } from 'react';

import { Field } from '../../components/Field';
import { DialogActions, Modal } from '../../components/Modal';
import { SegmentedControl, type SegmentOption } from '../../components/SegmentedControl';
import { Switch } from '../../components/Switch';
import {
  createSmartGroup,
  errorMessage,
  updateSmartGroup,
  type Node,
  type Pool,
  type SmartGroupView,
} from '../../lib/ipc';
import { nodesBySubscription } from '../../lib/routing';
import { CONTROL, INPUT } from '../../lib/styles';
import { regionName } from '../../lib/subscription';

interface SmartGroupDialogProps {
  /** null = 新建 */
  group: SmartGroupView | null;
  /** 启用订阅的节点：编译只用它们，池也只从它们里面选 */
  nodes: readonly Node[];
  onClose: () => void;
  onSaved: () => void;
}

type PoolKind = Pool['kind'];

const POOL_KINDS: readonly SegmentOption<PoolKind>[] = [
  { value: 'region', label: '按地区' },
  { value: 'nodes', label: '手选节点' },
];

/** 新建 / 编辑智能组：名字、节点池、探测地址、是否只在故障时切换。校验以后端为准，这里只管输入体验 */
export function SmartGroupDialog({ group, nodes, onClose, onSaved }: SmartGroupDialogProps) {
  const [name, setName] = useState(group?.name ?? '');
  const [poolKind, setPoolKind] = useState<PoolKind>(group?.pool.kind ?? 'region');
  const [region, setRegion] = useState(group?.pool.kind === 'region' ? group.pool.code : '');
  const [picked, setPicked] = useState(group?.pool.kind === 'nodes' ? group.pool.nodes : []);
  const [probeUrl, setProbeUrl] = useState(group?.probeUrl ?? '');
  const [failoverOnly, setFailoverOnly] = useState(group?.failoverOnly ?? false);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const poolLabelId = useId();

  // 地区选项来自当前节点里出现过的地区，节点多的排前面；识别不出地区的节点只能手选
  const regions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const node of nodes) {
      if (node.region !== null) counts.set(node.region, (counts.get(node.region) ?? 0) + 1);
    }
    // 正在编辑的地区已经没有节点了也要列出来，否则下拉会悄悄换成别的地区
    if (region !== '' && !counts.has(region)) counts.set(region, 0);
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [nodes, region]);

  const needle = query.trim().toLowerCase();
  const sections = useMemo(
    () =>
      nodesBySubscription(nodes)
        .map((section) => ({
          name: section.name,
          nodes: section.nodes.filter((n) => needle === '' || n.name.toLowerCase().includes(needle)),
        }))
        .filter((section) => section.nodes.length > 0),
    [nodes, needle],
  );
  // 选过、但现在不在订阅里的节点：保存时原样带上，节点回来后后端按名称找回
  const missing = picked.filter((p) => !nodes.some((n) => n.id === p.id || n.name === p.name)).length;
  const renamed = group !== null && name.trim() !== '' && name.trim() !== group.name;

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const input = {
      name,
      pool: poolKind === 'region' ? { kind: poolKind, code: region } : { kind: poolKind, nodes: picked },
      probeUrl: probeUrl.trim() === '' ? null : probeUrl,
      failoverOnly,
    };
    (group ? updateSmartGroup(group.id, input) : createSmartGroup(input)).then(onSaved).catch((err: unknown) => {
      setBusy(false);
      setError(errorMessage(err));
    });
  };

  return (
    <Modal title={group ? '编辑智能组' : '新建智能组'} busy={busy} onClose={onClose}>
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <Field
          label="名称"
          hint={renamed ? '改名后，各代理组里对它的选择需要重新选一次。' : undefined}
        >
          <input
            className={INPUT}
            value={name}
            placeholder="例如：美国稳定"
            required
            disabled={busy}
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
        </Field>

        <div className="flex flex-col gap-1.5">
          <span id={poolLabelId} className="text-sm">
            节点池
          </span>
          <div>
            <SegmentedControl
              options={POOL_KINDS}
              value={poolKind}
              onChange={setPoolKind}
              labelledBy={poolLabelId}
              disabled={busy}
            />
          </div>
          {poolKind === 'region' ? (
            <>
              <select
                className={[CONTROL, 'w-full'].join(' ')}
                aria-label="地区"
                value={region}
                required
                disabled={busy}
                onChange={(e) => {
                  setRegion(e.target.value);
                }}
              >
                <option value="">选择地区…</option>
                {regions.map(([code, count]) => (
                  <option key={code} value={code}>
                    {regionName(code)}（{count} 个节点）
                  </option>
                ))}
              </select>
              <p className="text-xs text-fg-muted">
                包含全部启用订阅里这个地区的节点，订阅更新后自动跟随。
              </p>
            </>
          ) : (
            <>
              <input
                type="search"
                className={INPUT}
                aria-label="搜索节点"
                placeholder="搜索节点"
                value={query}
                disabled={busy}
                onChange={(e) => {
                  setQuery(e.target.value);
                }}
              />
              <div className="max-h-52 overflow-y-auto rounded-md border border-line p-1">
                {sections.map((section) => (
                  <div key={section.name} role="group" aria-label={`节点 · ${section.name}`}>
                    {section.nodes.map((node) => {
                      const checked = picked.some((p) => p.id === node.id || p.name === node.name);
                      return (
                        <label
                          key={node.id}
                          className="flex h-8 min-w-0 items-center gap-2 rounded-md px-2 hover:bg-surface-2 max-sm:h-11"
                        >
                          <input
                            type="checkbox"
                            className="accent-accent"
                            checked={checked}
                            disabled={busy}
                            onChange={() => {
                              setPicked(
                                checked
                                  ? picked.filter((p) => p.id !== node.id && p.name !== node.name)
                                  : [...picked, { id: node.id, name: node.name }],
                              );
                            }}
                          />
                          <span className="truncate">{node.name}</span>
                        </label>
                      );
                    })}
                  </div>
                ))}
                {sections.length === 0 && (
                  <p className="px-2 py-1.5 text-sm text-fg-muted">
                    {nodes.length === 0 ? '还没有可用的节点。' : '没有匹配的节点。'}
                  </p>
                )}
              </div>
              <p className="text-xs text-fg-muted">
                已选 {picked.length} 个节点
                {missing > 0 && `，其中 ${String(missing)} 个现在不在订阅里，回来后自动生效`}。
              </p>
            </>
          )}
        </div>

        <Field label="探测地址" hint="留空使用设置页的全局测速地址。填一个这类流量真正要访问的地址，选出来的节点才贴合用途。">
          <input
            className={[INPUT, 'font-mono text-xs'].join(' ')}
            value={probeUrl}
            placeholder="https://"
            disabled={busy}
            onChange={(e) => {
              setProbeUrl(e.target.value);
            }}
          />
        </Field>

        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 flex-col gap-1">
            <span className="text-sm">只在故障时切换</span>
            <span className="text-xs text-fg-muted">
              当前节点能用就不换，哪怕别的节点更快。适合换出口会触发风控的服务。
            </span>
          </div>
          <Switch checked={failoverOnly} onChange={setFailoverOnly} label="只在故障时切换" disabled={busy} />
        </div>

        <DialogActions busy={busy} busyText="正在保存" submitText="保存" error={error} onClose={onClose} />
      </form>
    </Modal>
  );
}
