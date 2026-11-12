import { ChevronDown, ChevronUp, CircleAlert, Pencil, Plus, Search, Trash2, Zap } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type SyntheticEvent } from 'react';

import { CompileStatusBar } from '../components/CompileStatusBar';
import { Field } from '../components/Field';
import { DialogActions, Modal } from '../components/Modal';
import { PageHeader } from '../components/PageHeader';
import { Panel } from '../components/Panel';
import { Switch } from '../components/Switch';
import { useCompileStatus } from '../hooks/useCompileStatus';
import { useRouting } from '../hooks/useRouting';
import {
  createRule,
  deleteRule,
  errorMessage,
  moveRule,
  updateRule,
  type Issue,
  type Node,
  type OverrideRule,
  type ProviderView,
  type Routing,
  type RoutingSource,
  type RuleInput,
  type RuleType,
} from '../lib/ipc';
import {
  defaultRule,
  parseBaseRule,
  RULE_TYPES,
  ruleTypeInfo,
  targetLabel,
} from '../lib/routing';
import { BUTTON, CONTROL, ICON_BUTTON, INPUT, PANEL_PRIMARY_BUTTON } from '../lib/styles';
import { QuickRuleDialog } from './rules/QuickRuleDialog';
import { TargetPicker } from './rules/TargetPicker';

interface RulesPageProps {
  summary: string;
  focus: Issue['location'] | null;
  onLocate: (location: Issue['location']) => void;
}

type DialogState =
  | { kind: 'quick' }
  | { kind: 'rule'; rule: OverrideRule | null }
  | { kind: 'delete'; rule: OverrideRule }
  | null;

export function RulesPage({ summary, focus, onLocate }: RulesPageProps) {
  const { state, reload } = useRouting();
  const status = useCompileStatus();
  const [dialog, setDialog] = useState<DialogState>(null);
  const [error, setError] = useState<string | null>(null);
  const focusKey = focus?.kind === 'rule' && focus.id !== null ? `rule-${String(focus.id)}` : null;

  // 从状态条定位过来：滚动到对应的覆盖规则（只操作 DOM，不改状态）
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

  const { routing, nodes } = state;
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
      {error !== null && (
        <p role="alert" className="mb-4 text-xs text-danger">
          {error}
        </p>
      )}
      <div className="flex flex-col gap-4">
        <Panel
          title="我的规则"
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
          {routing.overrideRules.length === 0 ? (
            <p className="text-sm text-fg-muted">
              还没有覆盖规则。覆盖规则排在底规则之前，命中后可以走某个代理组或具体节点。
            </p>
          ) : (
            <ol className="-mx-2 flex flex-col gap-0.5" aria-label="覆盖规则列表">
              {routing.overrideRules.map((rule, index) => {
                const invalid = rule.invalid;
                const muted = !rule.enabled || invalid !== null;
                return (
                  <li
                    key={rule.id}
                    id={`rule-${String(rule.id)}`}
                    className={[
                      'flex flex-col gap-1 rounded-md px-2 py-1',
                      focusKey === `rule-${String(rule.id)}` ? 'ring-2 ring-accent' : '',
                      muted ? 'text-fg-muted' : '',
                    ].join(' ')}
                  >
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 sm:flex-nowrap">
                      <span className="w-6 shrink-0 text-right text-xs text-fg-muted tabular-nums">
                        {index + 1}
                      </span>
                      <Switch
                        label={`启用第 ${String(index + 1)} 条规则`}
                        checked={rule.enabled}
                        onChange={(enabled) => {
                          run(
                            updateRule(rule.id, {
                              ruleType: rule.ruleType,
                              payload: rule.payload,
                              target: rule.target,
                              noResolve: rule.noResolve,
                              enabled,
                            }),
                          );
                        }}
                      />
                      <span
                        className={[
                          'min-w-0 flex-1 truncate text-sm',
                          rule.enabled ? '' : 'line-through',
                        ].join(' ')}
                      >
                        <span className="mr-2 text-xs text-fg-muted">
                          {ruleTypeInfo(rule.ruleType).label}
                        </span>
                        <span className="font-mono text-xs select-text">{rule.payload}</span>
                        {rule.noResolve && <span className="ml-2 text-xs text-fg-muted">不解析域名</span>}
                      </span>
                      <span className="max-w-36 shrink-0 truncate text-sm">
                        → {targetLabel(rule.target)}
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
                          disabled={index === routing.overrideRules.length - 1}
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
                            setDialog({ kind: 'delete', rule });
                          }}
                        >
                          <Trash2 aria-hidden size={15} />
                        </button>
                      </span>
                    </div>
                    {invalid !== null && (
                      <p className="flex items-start gap-1.5 pl-8 text-xs">
                        <CircleAlert aria-hidden size={13} className="mt-0.5 shrink-0 text-danger" />
                        <span className="min-w-0 break-words">{invalid}</span>
                      </p>
                    )}
                  </li>
                );
              })}
            </ol>
          )}
        </Panel>

        <BaseRulesPanel source={routing.source} rules={routing.baseRules} />
        <ProviderPanel providers={routing.providers} sourceKind={routing.source.kind} />
      </div>

      {dialog?.kind === 'quick' && (
        <QuickRuleDialog
          groups={routing.groups}
          nodes={nodes}
          onClose={() => {
            setDialog(null);
          }}
          onSaved={closeAndReload}
        />
      )}
      {dialog?.kind === 'rule' && (
        <RuleDialog
          rule={dialog.rule}
          routing={routing}
          nodes={nodes}
          onClose={() => {
            setDialog(null);
          }}
          onSaved={closeAndReload}
        />
      )}
      {dialog?.kind === 'delete' && (
        <ConfirmDelete
          text={`确定删除「${ruleTypeInfo(dialog.rule.ruleType).label} ${dialog.rule.payload}」这条规则吗？`}
          action={() => deleteRule(dialog.rule.id)}
          onClose={() => {
            setDialog(null);
          }}
          onDone={closeAndReload}
        />
      )}
    </>
  );
}

const ROW_HEIGHT = 32;
const VIEWPORT_HEIGHT = 384;
/** 可视范围外多渲染几行，滚动时不至于露出空白 */
const OVERSCAN = 6;

/** 底规则只读：几千条时按固定行高只渲染可视范围附近的行，搜索是对原文做不区分大小写的子串匹配 */
function BaseRulesPanel({ source, rules }: { source: RoutingSource; rules: string[] }) {
  const [query, setQuery] = useState('');
  const [scrollTop, setScrollTop] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return needle === '' ? rules : rules.filter((line) => line.toLowerCase().includes(needle));
  }, [rules, query]);

  const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const end = Math.min(
    visible.length,
    Math.ceil((scrollTop + VIEWPORT_HEIGHT) / ROW_HEIGHT) + OVERSCAN,
  );
  const rendered = visible.slice(start, end);

  const title = source.kind === 'airport' ? '机场规则' : source.kind === 'template' ? '默认规则' : '底规则';

  return (
    <Panel title={title}>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <label className="relative min-w-40 flex-1">
          <Search
            aria-hidden
            size={15}
            className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-muted"
          />
          <input
            type="search"
            aria-label={`搜索${title}`}
            placeholder="搜索规则内容或目标"
            className={[INPUT, 'pl-8'].join(' ')}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              // 过滤后原来的滚动位置没有意义，回到顶部
              if (listRef.current !== null) listRef.current.scrollTop = 0;
              setScrollTop(0);
            }}
          />
        </label>
        <span className="text-xs text-fg-muted">
          {visible.length === rules.length
            ? `共 ${String(rules.length)} 条`
            : `${String(visible.length)} / ${String(rules.length)} 条`}
        </span>
      </div>

      {source.kind === 'none' ? (
        <p className="text-sm text-fg-muted">还没有启用任何订阅，当前配置全部直连，没有底规则。</p>
      ) : visible.length === 0 ? (
        <p className="text-sm text-fg-muted">
          {rules.length === 0 ? '底里没有规则。' : '没有匹配的规则。'}
        </p>
      ) : (
        <div
          ref={listRef}
          className="overflow-y-auto rounded-md border border-line"
          style={{ height: VIEWPORT_HEIGHT }}
          onScroll={(e) => {
            setScrollTop(e.currentTarget.scrollTop);
          }}
        >
          <ul
            aria-label={title}
            className="relative"
            style={{ height: visible.length * ROW_HEIGHT }}
          >
            {rendered.map((line, index) => {
              const row = start + index;
              const rule = parseBaseRule(line);
              return (
                <li
                  key={row}
                  style={{ top: row * ROW_HEIGHT, height: ROW_HEIGHT }}
                  className="absolute inset-x-0 flex items-center gap-3 px-2"
                >
                  <span className="w-10 shrink-0 text-right text-xs text-fg-muted tabular-nums">
                    {row + 1}
                  </span>
                  {rule.kind === 'raw' ? (
                    <span className="min-w-0 flex-1 truncate font-mono text-xs select-text">
                      {rule.text}
                    </span>
                  ) : (
                    <span className="grid min-w-0 flex-1 grid-cols-[6.5rem_minmax(0,1fr)_8rem] items-center gap-2 text-xs">
                      <span className="truncate text-fg-muted">{rule.type}</span>
                      <span className="truncate font-mono select-text" title={rule.payload}>
                        {rule.payload}
                      </span>
                      <span className="truncate" title={rule.target}>
                        {rule.target}
                      </span>
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </Panel>
  );
}

function ProviderPanel({
  providers,
  sourceKind,
}: {
  providers: ProviderView[];
  sourceKind: RoutingSource['kind'];
}) {
  return (
    <Panel title="规则集">
      {providers.length === 0 ? (
        <p className="text-sm text-fg-muted">
          {sourceKind === 'none'
            ? '还没有启用任何订阅，暂时没有规则集。'
            : '底里没有规则集。覆盖规则只能引用底自带的规则集。'}
        </p>
      ) : (
        <ul aria-label="规则集列表" className="flex flex-col divide-y divide-line">
          {providers.map((p) => (
            <li
              key={p.name}
              className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2 text-sm first:pt-0 last:pb-0"
            >
              <span className="max-w-56 truncate font-medium">{p.name}</span>
              <span className="text-xs text-fg-muted">
                {[p.type, p.behavior, p.format].filter((part) => part !== null && part !== '').join(' · ')}
              </span>
              <span
                className="min-w-0 flex-1 truncate font-mono text-xs text-fg-muted select-text"
                title={p.url ?? undefined}
              >
                {p.url ?? '本地文件'}
              </span>
              {p.intervalSec !== null && (
                <span className="text-xs text-fg-muted">每 {String(p.intervalSec)} 秒更新</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function RuleDialog({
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
    rule === null
      ? defaultRule()
      : {
          ruleType: rule.ruleType,
          payload: rule.payload,
          target: rule.target,
          noResolve: rule.noResolve,
          enabled: rule.enabled,
        },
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

function ConfirmDelete({
  text,
  action,
  onClose,
  onDone,
}: {
  text: string;
  action: () => Promise<void>;
  onClose: () => void;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal title="删除规则" busy={busy} onClose={onClose}>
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
