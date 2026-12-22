import { useState, type SyntheticEvent } from 'react';

import { Field } from '../../components/Field';
import { DialogActions, Modal } from '../../components/Modal';
import {
  createRule,
  errorMessage,
  updateRule,
  type Node,
  type OverrideRule,
  type Routing,
  type RuleInput,
  type RuleType,
} from '../../lib/ipc';
import { defaultRule, inputOf, RULE_TYPES, ruleTypeInfo } from '../../lib/routing';
import { CONTROL, INPUT } from '../../lib/styles';
import { TargetPicker } from './TargetPicker';

/** 新增 / 编辑一条完整的覆盖规则 */
export function RuleDialog({
  rule,
  routing,
  nodes,
  onClose,
  onSaved,
}: {
  rule: OverrideRule | null;
  routing: Routing;
  nodes: Node[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [value, setValue] = useState<RuleInput>(() =>
    rule === null ? defaultRule() : inputOf(rule),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const info = ruleTypeInfo(value.ruleType);

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const input = { ...value, noResolve: info.noResolve && value.noResolve };
    (rule ? updateRule(rule.id, input) : createRule(input)).then(onSaved).catch((err: unknown) => {
      setBusy(false);
      setError(errorMessage(err));
    });
  };

  return (
    <Modal title={rule ? '编辑规则' : '新增规则'} busy={busy} onClose={onClose}>
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <Field label="类型">
          <select
            className={[CONTROL, 'w-full'].join(' ')}
            value={value.ruleType}
            onChange={(e) => {
              const ruleType = e.target.value as RuleType;
              // 换类型时清空匹配内容：域名填进端口规则里只会报错
              setValue({ ...value, ruleType, payload: '' });
            }}
          >
            {RULE_TYPES.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}（{t.value}）
              </option>
            ))}
          </select>
        </Field>
        {value.ruleType === 'RULE-SET' ? (
          <Field
            label="规则集"
            hint={
              routing.providers.length === 0
                ? '底里没有规则集，这条规则保存后会是失效状态'
                : '只能引用底自带的规则集'
            }
          >
            <select
              className={[CONTROL, 'w-full'].join(' ')}
              value={value.payload}
              required
              onChange={(e) => {
                setValue({ ...value, payload: e.target.value });
              }}
            >
              <option value="">选择规则集…</option>
              {routing.providers.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
        ) : (
          <Field label="匹配内容">
            <input
              className={[INPUT, 'font-mono text-xs'].join(' ')}
              value={value.payload}
              placeholder={info.placeholder}
              required
              onChange={(e) => {
                setValue({ ...value, payload: e.target.value });
              }}
            />
          </Field>
        )}
        <div className="flex flex-col gap-1">
          <span className="text-sm">命中后走</span>
          <TargetPicker
            groups={routing.groups}
            nodes={nodes}
            value={value.target}
            disabled={busy}
            onChange={(target) => {
              setValue({ ...value, target });
            }}
          />
        </div>
        {info.noResolve && (
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="accent-accent"
              checked={value.noResolve}
              onChange={(e) => {
                setValue({ ...value, noResolve: e.target.checked });
              }}
            />
            不为匹配这条规则解析域名（no-resolve）
          </label>
        )}
        <DialogActions busy={busy} busyText="正在保存" submitText="保存" error={error} onClose={onClose} />
      </form>
    </Modal>
  );
}
