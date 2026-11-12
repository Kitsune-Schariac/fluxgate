import { useId, useState, type SyntheticEvent } from 'react';

import { Field } from '../../components/Field';
import { DialogActions, Modal } from '../../components/Modal';
import { SegmentedControl, type SegmentOption } from '../../components/SegmentedControl';
import {
  createQuickRule,
  errorMessage,
  type Group,
  type Node,
  type QuickRuleInput,
  type Subscription,
} from '../../lib/ipc';
import { parseMatch, regionOptions, SERVICES } from '../../lib/quickRule';
import { CONTROL, INPUT } from '../../lib/styles';

interface QuickRuleDialogProps {
  groups: Group[];
  nodes: Node[];
  subscriptions: Subscription[];
  onClose: () => void;
  onSaved: () => void;
}

type MatchMode = 'domain' | 'service';

const MATCH_MODES: readonly SegmentOption<MatchMode>[] = [
  { value: 'domain', label: '域名' },
  { value: 'service', label: '服务' },
];

/** 快速规则：只问「匹配什么」和「走哪里」。规则类型、地区组的创建、插到最前面都由后端处理。 */
export function QuickRuleDialog({ groups, nodes, subscriptions, onClose, onSaved }: QuickRuleDialogProps) {
  const regions = regionOptions(nodes, subscriptions);
  const [mode, setMode] = useState<MatchMode>('domain');
  const [domain, setDomain] = useState('');
  const [service, setService] = useState(SERVICES[0]?.services[0]?.geosite ?? '');
  // 这个入口就是为「按地区分流」准备的，所以默认选节点最多的地区；一个地区都没有时退回直连
  const [target, setTarget] = useState<QuickRuleInput['target']>(
    regions[0] ? `region:${regions[0].code}` : 'DIRECT',
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const modeLabelId = useId();

  const match = parseMatch(domain);

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    let input: QuickRuleInput;
    if (mode === 'service') {
      input = { ruleType: 'GEOSITE', payload: service, noResolve: false, target };
    } else if (match.ok) {
      input = { ruleType: match.ruleType, payload: match.payload, noResolve: match.noResolve, target };
    } else {
      setError(match.message);
      return;
    }
    setBusy(true);
    setError(null);
    createQuickRule(input)
      .then(onSaved)
      .catch((err: unknown) => {
        setBusy(false);
        setError(errorMessage(err));
      });
  };

  return (
    <Modal title="快速规则" busy={busy} onClose={onClose}>
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <div className="flex flex-col gap-1">
          <span id={modeLabelId} className="text-sm">
            匹配什么
          </span>
          <div>
            <SegmentedControl
              labelledBy={modeLabelId}
              options={MATCH_MODES}
              value={mode}
              disabled={busy}
              onChange={(next) => {
                setMode(next);
                setError(null);
              }}
            />
          </div>
        </div>
        {mode === 'domain' ? (
          <Field
            label="域名或网址"
            // 输入的是网址时，让用户在提交前就看到实际会匹配什么
            hint={
              match.ok
                ? match.ruleType === 'IP-CIDR'
                  ? `将匹配 IP 地址 ${match.payload.replace('/32', '')}`
                  : `将匹配 ${match.payload} 及其所有子域名`
                : '可以直接粘贴完整网址，会自动取出域名'
            }
          >
            <input
              className={[INPUT, 'font-mono text-xs'].join(' ')}
              value={domain}
              placeholder="example.com"
              spellCheck={false}
              required
              disabled={busy}
              onChange={(e) => {
                setDomain(e.target.value);
                setError(null);
              }}
            />
          </Field>
        ) : (
          <Field label="服务">
            <select
              className={[CONTROL, 'w-full'].join(' ')}
              value={service}
              disabled={busy}
              onChange={(e) => {
                setService(e.target.value);
              }}
            >
              {SERVICES.map((group) => (
                <optgroup key={group.label} label={group.label}>
                  {group.services.map((s) => (
                    <option key={s.geosite} value={s.geosite}>
                      {s.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </Field>
        )}
        <Field
          label="走哪里"
          hint={
            target.startsWith('region:')
              ? '按地区分流用的是这个地区的智能组：已经有就直接用，没有会自动创建，之后可以在编排页调整'
              : undefined
          }
        >
          <select
            className={[CONTROL, 'w-full'].join(' ')}
            value={target}
            disabled={busy}
            onChange={(e) => {
              setTarget(e.target.value as QuickRuleInput['target']);
            }}
          >
            {regions.length > 0 && (
              <optgroup label="地区">
                {regions.map((r) => (
                  <option key={r.code} value={`region:${r.code}`}>
                    {r.name}（{r.count} 个节点）
                  </option>
                ))}
              </optgroup>
            )}
            {groups.length > 0 && (
              <optgroup label="组">
                {groups.map((g) => (
                  <option key={g.id} value={`group:${String(g.id)}`}>
                    {g.name}
                  </option>
                ))}
              </optgroup>
            )}
            <optgroup label="出站">
              <option value="DIRECT">直连</option>
              <option value="REJECT">拒绝</option>
            </optgroup>
          </select>
        </Field>
        <p className="text-xs text-fg-muted">新规则会放在规则列表最前面，优先于已有的规则。</p>
        <DialogActions busy={busy} busyText="正在添加" submitText="添加" error={error} onClose={onClose} />
      </form>
    </Modal>
  );
}
