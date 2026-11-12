import { ChevronDown, ChevronUp, Pencil, Plus, Trash2, Zap } from 'lucide-react';
import { useEffect, useId, useState, type SyntheticEvent } from 'react';

import { ApplyTemplateButton } from '../components/ApplyTemplateButton';
import { CompileStatusBar } from '../components/CompileStatusBar';
import { Field } from '../components/Field';
import { DialogActions, Modal } from '../components/Modal';
import { PageHeader } from '../components/PageHeader';
import { Panel } from '../components/Panel';
import { RoutingModeNotice } from '../components/RoutingModeNotice';
import { Switch } from '../components/Switch';
import { useCompileStatus } from '../hooks/useCompileStatus';
import { useOrchestration } from '../hooks/useOrchestration';
import {
  createRule,
  createRuleProvider,
  deleteRule,
  deleteRuleProvider,
  errorMessage,
  moveRule,
  updateCompilerSettings,
  updateRule,
  updateRuleProvider,
  type Group,
  type Issue,
  type Orchestration,
  type Provider,
  type ProviderBehavior,
  type ProviderFormat,
  type ProviderInput,
  type Rule,
  type RuleInput,
  type RuleType,
  type Target,
} from '../lib/ipc';
import { defaultRule, RULE_TYPES, rulePayloadText, ruleTypeInfo, targetLabel } from '../lib/orchestration';
import { BUTTON, CONTROL, ICON_BUTTON, INPUT, PANEL_PRIMARY_BUTTON } from '../lib/styles';
import { hostOf } from '../lib/subscription';
import { QuickRuleDialog } from './rules/QuickRuleDialog';

interface RulesPageProps {
  summary: string;
  focus: Issue['location'] | null;
  onLocate: (location: Issue['location']) => void;
}

type DialogState =
  | { kind: 'quick' }
  | { kind: 'rule'; rule: Rule | null }
  | { kind: 'provider'; provider: Provider | null }
  | { kind: 'delete-rule'; rule: Rule }
  | { kind: 'delete-provider'; provider: Provider }
  | null;

const PROVIDER_INTERVALS: readonly { value: number; label: string }[] = [
  { value: 0, label: '不自动更新' },
  { value: 6 * 3600, label: '每 6 小时' },
  { value: 24 * 3600, label: '每天' },
  { value: 7 * 24 * 3600, label: '每周' },
];

export function RulesPage({ summary, focus, onLocate }: RulesPageProps) {
  const { state, reload } = useOrchestration();
  const status = useCompileStatus();
  const [dialog, setDialog] = useState<DialogState>(null);
  const [error, setError] = useState<string | null>(null);
  const focusKey = focus === null ? null : `${focus.kind}-${String(focus.id)}`;

  // 从状态条定位过来：滚动到对应的规则 / 规则集（只操作 DOM，不改状态）
  useEffect(() => {
    if (focusKey === null || state.status !== 'ready') return;
    document.getElementById(focusKey)?.scrollIntoView({ block: 'center' });
  }, [focusKey, state.status]);

  if (state.status !== 'ready') {
    return (
      <>
        <PageHeader title="规则" summary={summary} />
        {state.status === 'loading' ? (
          <p className="text-sm text-fg-muted">正在读取…</p>
        ) : (
          <p role="alert" className="text-sm text-danger">
            读取规则失败：{state.message}
          </p>
        )}
      </>
    );
  }

  const { model, nodes, subscriptions } = state;
  const issueIds = new Set(
    (status?.state === 'invalid' ? status.issues : []).map(
      (i) => `${i.location.kind}-${String(i.location.id)}`,
    ),
  );
  const run = (p: Promise<unknown>) => {
    setError(null);
    p.then(reload).catch((e: unknown) => {
      setError(errorMessage(e));
    });
  };
  const closeAndReload = () => {
    setDialog(null);
    reload();
  };

  return (
    <>
      <PageHeader title="规则" summary={summary} />
      <CompileStatusBar status={status} onLocate={onLocate} />
      <RoutingModeNotice settings={model.settings} />
      {error !== null && (
        <p role="alert" className="mb-4 text-xs text-danger">
          {error}
        </p>
      )}
      <div className="flex flex-col gap-4">
        <Panel
          title="自定义规则"
          actions={
            <>
              <button
                type="button"
                className={PANEL_PRIMARY_BUTTON}
                onClick={() => {
                  setDialog({ kind: 'quick' });
                }}
              >
                <Zap aria-hidden size={15} />
                快速规则
              </button>
              <button
                type="button"
                className={BUTTON}
                onClick={() => {
                  setDialog({ kind: 'rule', rule: null });
                }}
              >
                <Plus aria-hidden size={15} />
                新增规则
              </button>
            </>
          }
        >
          {model.rules.length === 0 ? (
            <div className="flex flex-col gap-3">
              <p className="text-sm text-fg-muted">还没有规则。规则从上往下匹配，第一条命中的生效；都没命中的流量走下面的兜底。</p>
              {/* 只在组和规则都为空时提供：模板不会覆盖已有的编排 */}
              {model.groups.length === 0 && <ApplyTemplateButton onApplied={reload} />}
            </div>
          ) : (
            <ol className="-mx-2 flex flex-col gap-0.5" aria-label="规则列表">
              {model.rules.map((rule, index) => {
                const key = `rule-${String(rule.id)}`;
                const highlighted = focusKey === key;
                return (
                  <li
                    key={rule.id}
                    id={key}
                    className={[
                      'flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md px-2 py-1 sm:flex-nowrap',
                      highlighted ? 'ring-2 ring-accent' : 'hover:bg-surface-2',
                    ].join(' ')}
                  >
                    <span className="w-6 shrink-0 text-right text-xs text-fg-muted tabular-nums">{index + 1}</span>
                    <Switch
                      label={`启用第 ${String(index + 1)} 条规则`}
                      checked={rule.enabled}
                      onChange={(enabled) => {
                        run(updateRule(rule.id, { ...rule, enabled }));
                      }}
                    />
                    <span
                      className={[
                        'min-w-0 flex-1 truncate text-sm',
                        rule.enabled ? '' : 'text-fg-muted line-through',
                      ].join(' ')}
                    >
                      <span className="mr-2 text-xs text-fg-muted">{ruleTypeInfo(rule.ruleType).label}</span>
                      <span className="font-mono text-xs select-text">{rulePayloadText(rule, model.providers)}</span>
                      {rule.noResolve && <span className="ml-2 text-xs text-fg-muted">不解析域名</span>}
                    </span>
                    <span
                      className={[
                        'max-w-36 shrink-0 truncate text-sm',
                        issueIds.has(key) ? 'text-danger' : '',
                      ].join(' ')}
                    >
                      → {targetLabel(rule.target, model.groups)}
                    </span>
                    <span className="flex shrink-0">
                      <button
                        type="button"
                        aria-label={`上移第 ${String(index + 1)} 条规则`}
                        className={ICON_BUTTON}
                        disabled={index === 0}
                        onClick={() => {
                          run(moveRule(rule.id, -1));
                        }}
                      >
                        <ChevronUp aria-hidden size={15} />
                      </button>
                      <button
                        type="button"
                        aria-label={`下移第 ${String(index + 1)} 条规则`}
                        className={ICON_BUTTON}
                        disabled={index === model.rules.length - 1}
                        onClick={() => {
                          run(moveRule(rule.id, 1));
                        }}
                      >
                        <ChevronDown aria-hidden size={15} />
                      </button>
                      <button
                        type="button"
                        aria-label={`编辑第 ${String(index + 1)} 条规则`}
                        className={ICON_BUTTON}
                        onClick={() => {
                          setDialog({ kind: 'rule', rule });
                        }}
                      >
                        <Pencil aria-hidden size={15} />
                      </button>
                      <button
                        type="button"
                        aria-label={`删除第 ${String(index + 1)} 条规则`}
                        className={ICON_BUTTON}
                        onClick={() => {
                          setDialog({ kind: 'delete-rule', rule });
                        }}
                      >
                        <Trash2 aria-hidden size={15} />
                      </button>
                    </span>
                  </li>
                );
              })}
            </ol>
          )}
        </Panel>

        <Panel title="兜底">
          <FinalTarget model={model} highlighted={focusKey === 'settings-null'} onSaved={reload} />
        </Panel>

        <Panel
          title="规则集"
          actions={
            <button
              type="button"
              className={BUTTON}
              onClick={() => {
                setDialog({ kind: 'provider', provider: null });
              }}
            >
              <Plus aria-hidden size={15} />
              新增规则集
            </button>
          }
        >
          {model.providers.length === 0 ? (
            <p className="text-sm text-fg-muted">规则集是远程维护的规则列表（如广告域名、国内 IP），在规则里用「规则集」类型引用。</p>
          ) : (
            <ul className="-mx-2 flex flex-col gap-0.5" aria-label="规则集列表">
              {model.providers.map((p) => {
                const key = `provider-${String(p.id)}`;
                return (
                  <li
                    key={p.id}
                    id={key}
                    className={[
                      'flex items-center gap-2 rounded-md px-2 py-1',
                      focusKey === key ? 'ring-2 ring-accent' : 'hover:bg-surface-2',
                    ].join(' ')}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm">{p.name}</span>
                      <span className="block truncate text-xs text-fg-muted">
                        {p.behavior} · {p.format} · {hostOf(p.url)} ·{' '}
                        {PROVIDER_INTERVALS.find((i) => i.value === p.intervalSec)?.label ??
                          `每 ${String(p.intervalSec)} 秒`}
                        {p.via !== null && ` · 经「${targetLabel(p.via, model.groups)}」下载`}
                      </span>
                    </span>
                    <button
                      type="button"
                      aria-label={`编辑规则集 ${p.name}`}
                      className={ICON_BUTTON}
                      onClick={() => {
                        setDialog({ kind: 'provider', provider: p });
                      }}
                    >
                      <Pencil aria-hidden size={15} />
                    </button>
                    <button
                      type="button"
                      aria-label={`删除规则集 ${p.name}`}
                      className={ICON_BUTTON}
                      onClick={() => {
                        setDialog({ kind: 'delete-provider', provider: p });
                      }}
                    >
                      <Trash2 aria-hidden size={15} />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>
      </div>

      {dialog?.kind === 'quick' && (
        <QuickRuleDialog
          groups={model.groups}
          nodes={nodes}
          subscriptions={subscriptions}
          onClose={() => {
            setDialog(null);
          }}
          onSaved={closeAndReload}
        />
      )}
      {dialog?.kind === 'rule' && (
        <RuleDialog
          rule={dialog.rule}
          model={model}
          onClose={() => {
            setDialog(null);
          }}
          onSaved={closeAndReload}
        />
      )}
      {dialog?.kind === 'provider' && (
        <ProviderDialog
          provider={dialog.provider}
          groups={model.groups}
          onClose={() => {
            setDialog(null);
          }}
          onSaved={closeAndReload}
        />
      )}
      {dialog?.kind === 'delete-rule' && (
        <ConfirmDelete
          title="删除规则"
          text={`确定删除「${ruleTypeInfo(dialog.rule.ruleType).label} ${rulePayloadText(dialog.rule, model.providers)}」这条规则吗？`}
          action={() => deleteRule(dialog.rule.id)}
          onClose={() => {
            setDialog(null);
          }}
          onDone={closeAndReload}
        />
      )}
      {dialog?.kind === 'delete-provider' && (
        <ConfirmDelete
          title="删除规则集"
          text={`确定删除规则集「${dialog.provider.name}」吗？被规则引用时不能删除。`}
          action={() => deleteRuleProvider(dialog.provider.id)}
          onClose={() => {
            setDialog(null);
          }}
          onDone={closeAndReload}
        />
      )}
    </>
  );
}

function TargetOptions({ groups, allowReject = true }: { groups: Group[]; allowReject?: boolean }) {
  return (
    <>
      <option value="DIRECT">直连</option>
      {allowReject && <option value="REJECT">拒绝</option>}
      {groups.length > 0 && (
        <optgroup label="组">
          {groups.map((g) => (
            <option key={g.id} value={`group:${String(g.id)}`}>
              {g.name}
            </option>
          ))}
        </optgroup>
      )}
    </>
  );
}

function FinalTarget({
  model,
  highlighted,
  onSaved,
}: {
  model: Orchestration;
  highlighted: boolean;
  onSaved: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const selectId = useId();
  return (
    <div id="settings-null" className={['flex flex-col gap-1 rounded-md', highlighted ? 'ring-2 ring-accent' : ''].join(' ')}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label htmlFor={selectId} className="text-sm">
          没有命中任何规则的流量走
        </label>
        <select
          id={selectId}
          className={CONTROL}
          value={model.settings.finalTarget}
          onChange={(e) => {
            setError(null);
            updateCompilerSettings({ ...model.settings, finalTarget: e.target.value as Target })
              .then(onSaved)
              .catch((err: unknown) => {
                setError(errorMessage(err));
              });
          }}
        >
          <TargetOptions groups={model.groups} />
        </select>
      </div>
      {error !== null && (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

function RuleDialog({
  rule,
  model,
  onClose,
  onSaved,
}: {
  rule: Rule | null;
  model: Orchestration;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [value, setValue] = useState<RuleInput>(rule ?? defaultRule());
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
          <Field label="规则集" hint={model.providers.length === 0 ? '还没有规则集，先在「规则集」里添加' : undefined}>
            <select
              className={[CONTROL, 'w-full'].join(' ')}
              value={value.payload}
              required
              onChange={(e) => {
                setValue({ ...value, payload: e.target.value });
              }}
            >
              <option value="">选择规则集…</option>
              {model.providers.map((p) => (
                <option key={p.id} value={String(p.id)}>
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
        <Field label="命中后走">
          <select
            className={[CONTROL, 'w-full'].join(' ')}
            value={value.target}
            onChange={(e) => {
              setValue({ ...value, target: e.target.value as Target });
            }}
          >
            <TargetOptions groups={model.groups} />
          </select>
        </Field>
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

function ProviderDialog({
  provider,
  groups,
  onClose,
  onSaved,
}: {
  provider: Provider | null;
  groups: Group[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [value, setValue] = useState<ProviderInput>(
    provider ?? { name: '', url: '', behavior: 'domain', format: 'yaml', intervalSec: 24 * 3600, via: null },
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    (provider ? updateRuleProvider(provider.id, value) : createRuleProvider(value))
      .then(onSaved)
      .catch((err: unknown) => {
        setBusy(false);
        setError(errorMessage(err));
      });
  };

  return (
    <Modal title={provider ? '编辑规则集' : '新增规则集'} busy={busy} onClose={onClose}>
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <Field label="名称">
          <input
            className={INPUT}
            value={value.name}
            maxLength={64}
            required
            onChange={(e) => {
              setValue({ ...value, name: e.target.value });
            }}
          />
        </Field>
        <Field label="链接" hint="只支持 http(s) 远程规则集">
          <input
            className={[INPUT, 'font-mono text-xs'].join(' ')}
            value={value.url}
            required
            placeholder="https://"
            onChange={(e) => {
              setValue({ ...value, url: e.target.value });
            }}
          />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="内容类型">
            <select
              className={[CONTROL, 'w-full'].join(' ')}
              value={value.behavior}
              onChange={(e) => {
                setValue({ ...value, behavior: e.target.value as ProviderBehavior });
              }}
            >
              <option value="domain">域名（domain）</option>
              <option value="ipcidr">IP 段（ipcidr）</option>
              <option value="classical">混合规则（classical）</option>
            </select>
          </Field>
          <Field label="文件格式">
            <select
              className={[CONTROL, 'w-full'].join(' ')}
              value={value.format}
              onChange={(e) => {
                setValue({ ...value, format: e.target.value as ProviderFormat });
              }}
            >
              <option value="yaml">YAML</option>
              <option value="text">纯文本</option>
              <option value="mrs">mrs（二进制）</option>
            </select>
          </Field>
          <Field label="自动更新">
            <select
              className={[CONTROL, 'w-full'].join(' ')}
              value={value.intervalSec}
              onChange={(e) => {
                setValue({ ...value, intervalSec: Number(e.target.value) });
              }}
            >
              {PROVIDER_INTERVALS.some((i) => i.value === value.intervalSec) ? null : (
                <option value={value.intervalSec}>每 {value.intervalSec} 秒</option>
              )}
              {PROVIDER_INTERVALS.map((i) => (
                <option key={i.value} value={i.value}>
                  {i.label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="下载方式">
            <select
              className={[CONTROL, 'w-full'].join(' ')}
              value={value.via ?? 'DIRECT'}
              onChange={(e) => {
                const via = e.target.value as Target;
                setValue({ ...value, via: via === 'DIRECT' ? null : via });
              }}
            >
              <TargetOptions groups={groups} allowReject={false} />
            </select>
          </Field>
        </div>
        <DialogActions busy={busy} busyText="正在保存" submitText="保存" error={error} onClose={onClose} />
      </form>
    </Modal>
  );
}

function ConfirmDelete({
  title,
  text,
  action,
  onClose,
  onDone,
}: {
  title: string;
  text: string;
  action: () => Promise<void>;
  onClose: () => void;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal title={title} busy={busy} onClose={onClose}>
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          action()
            .then(onDone)
            .catch((err: unknown) => {
              setBusy(false);
              setError(errorMessage(err));
            });
        }}
      >
        <p className="text-sm">{text}</p>
        <DialogActions busy={busy} busyText="正在删除" submitText="删除" error={error} onClose={onClose} danger />
      </form>
    </Modal>
  );
}
