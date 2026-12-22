import { useId, useState, type SyntheticEvent } from 'react';

import { Field } from '../../components/Field';
import { DialogActions, Modal } from '../../components/Modal';
import { SegmentedControl, type SegmentOption } from '../../components/SegmentedControl';
import {
  createQuickRule,
  errorMessage,
  type GroupView,
  type Node,
  type QuickRuleInput,
  type Target,
} from '../../lib/ipc';
import { parseMatch, SERVICES } from '../../lib/quickRule';
import { CONTROL, INPUT } from '../../lib/styles';
import { TargetPicker } from './TargetPicker';

interface QuickRuleDialogProps {
  groups: GroupView[];
  nodes: Node[];
  /** 从「按服务添加」进来时直接停在服务上 */
  initialMode?: MatchMode;
  onClose: () => void;
  onSaved: () => void;
}

type MatchMode = 'domain' | 'service';

const MATCH_MODES: readonly SegmentOption<MatchMode>[] = [
  { value: 'domain', label: '域名' },
  { value: 'service', label: '服务' },
];

/** 快速规则：只问「匹配什么」和「走哪里」。规则类型和插到最前面都由后端处理。 */
export function QuickRuleDialog({
  groups,
  nodes,
  initialMode = 'domain',
  onClose,
  onSaved,
}: QuickRuleDialogProps) {
  const [mode, setMode] = useState<MatchMode>(initialMode);
  const [domain, setDomain] = useState('');
  const [service, setService] = useState(SERVICES[0]?.services[0]?.geosite ?? '');
  // 快速规则就是为指定出口准备的：默认选底里的第一个组，底里没有组时退回直连
  const [target, setTarget] = useState<Target>(() =>
    groups[0] === undefined ? { kind: 'direct' } : { kind: 'group', name: groups[0].name },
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
        <div className="flex flex-col gap-1">
          <span className="text-sm">走哪里</span>
          <TargetPicker
            groups={groups}
            nodes={nodes}
            value={target}
            disabled={busy}
            onChange={setTarget}
          />
        </div>
        <p className="text-xs text-fg-muted">新规则会放在规则列表最前面，优先于已有的规则。</p>
        <DialogActions busy={busy} busyText="正在添加" submitText="添加" error={error} onClose={onClose} />
      </form>
    </Modal>
  );
}
