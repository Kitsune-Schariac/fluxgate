import { CircleAlert, GripVertical, Pencil, Plus, Trash2, Zap } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type SyntheticEvent,
} from 'react';

import { SegmentedControl } from '../components/SegmentedControl';
import { Switch } from '../components/Switch';
import type { RoutingController } from '../hooks/useRouting';
import { useToast } from '../hooks/useToast';
import {
  createQuickRule,
  createRule,
  deleteRule,
  errorMessage,
  moveRule,
  moveRuleTo,
  updateRule,
  type Issue,
  type OverrideRule,
  type ProviderView,
  type Routing,
  type RoutingSource,
  type Target,
} from '../lib/ipc';
import { parseMatch } from '../lib/quickRule';
import { indexAtCenters, reorderTo } from '../lib/reorder';
import { inputOf, parseBaseRule, ruleTypeInfo, targetKey, targetLabel, type RulePrefill } from '../lib/routing';
import { QuickRuleDialog } from '../pages/rules/QuickRuleDialog';
import { RuleDialog } from '../pages/rules/RuleDialog';
import { EASE, reducedMotion } from '../lib/motion';
import { SearchField, TargetMark } from '../components/ui';

type Tab = 'mine' | 'base' | 'set';
type DialogState = { kind: 'service' } | { kind: 'rule'; rule: OverrideRule | null } | null;

/** 规则：上面一句话加规则，下面是命中顺序。虚线把条件连到去向 */
export function RulesPage({
  focus,
  prefill = null,
  routing: { state, reload },
  onOpenGroup,
}: {
  focus: Issue['location'] | null;
  /** 从连接页「为它加规则」过来：预填域名和出口 */
  prefill?: RulePrefill | null;
  routing: RoutingController;
  onOpenGroup: (name: string) => void;
}) {
  const toast = useToast();
  const [tab, setTab] = useState<Tab>('mine');
  const [dialog, setDialog] = useState<DialogState>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');

  // 定位过来的是我的规则：停在别的标签上时先切回来
  const [seenFocus, setSeenFocus] = useState(focus);
  if (focus !== seenFocus) {
    setSeenFocus(focus);
    if (focus?.kind === 'rule') setTab('mine');
  }

  if (state.status !== 'ready') {
    return (
      <>
        <div className="bar">
          <h1 className="title">规则</h1>
        </div>
        {state.status === 'loading' ? (
          <p className="px-1 text-fg-muted">正在读取…</p>
        ) : (
          <p role="alert" className="px-1 text-danger">
            读取规则失败：{state.message}
          </p>
        )}
      </>
    );
  }

  const { routing, nodes } = state;
  const rules = routing.overrideRules;
  const baseTitle = baseTitleOf(routing.source);
  const run = (p: Promise<unknown>) => {
    setError(null);
    p.then(reload).catch((e: unknown) => {
      setError(errorMessage(e));
      // 排序是先动界面再落库：失败时重读，把界面拉回真实顺序
      reload();
    });
  };
  const closeDialog = () => {
    setDialog(null);
  };
  const saved = () => {
    setDialog(null);
    reload();
  };
  const openTarget = (target: Target) =>
    target.kind === 'group' || target.kind === 'smart'
      ? () => {
          onOpenGroup(target.name);
        }
      : undefined;

  // 删除不弹确认：立即删，提示里给「撤销」。撤销 = 按原字段重建，再放回原来的位置
  const remove = (rule: OverrideRule, index: number) => {
    setError(null);
    deleteRule(rule.id)
      .then(() => {
        reload();
        toast.show(`已删除「${ruleTypeInfo(rule.ruleType).label} ${rule.payload}」`, {
          undo: () => {
            createRule(inputOf(rule))
              .then((created) => moveRuleTo(created.id, index))
              .then(reload)
              .catch((e: unknown) => {
                toast.show(`撤销失败：${errorMessage(e)}`, { tone: 'error' });
              });
          },
        });
      })
      .catch((e: unknown) => {
        setError(errorMessage(e));
      });
  };

  return (
    <>
      <h1 className="sr-only">规则</h1>
      <QuickAdd
        // 每次「为它加规则」都带来新的预填：换 key 重建输入行
        key={prefill === null ? 'blank' : `${prefill.host}|${prefill.group ?? ''}`}
        routing={routing}
        prefill={prefill}
        onAdded={() => {
          setTab('mine');
          reload();
        }}
        onService={() => {
          setDialog({ kind: 'service' });
        }}
      />
      {error !== null && (
        <p role="alert" className="flex items-start gap-2 px-1 text-danger">
          <CircleAlert aria-hidden size={16} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </p>
      )}
      <section aria-label="规则列表" className="card list-card">
        <div className="bar">
          <span id="rule-source" className="sr-only">
            规则来源
          </span>
          <SegmentedControl<Tab>
            labelledBy="rule-source"
            options={[
              { value: 'mine', label: `我的规则 ${String(rules.length)}` },
              { value: 'base', label: `${baseTitle} ${routing.baseRules.length.toLocaleString('zh-CN')}` },
              { value: 'set', label: `规则集 ${String(routing.providers.length)}` },
            ]}
            value={tab}
            onChange={(next) => {
              setTab(next);
              setQuery('');
            }}
          />
          <span className="flex-1" />
          {tab === 'mine' ? (
            <>
              <span className="text-xs text-fg-muted max-[1000px]:hidden">
                从上往下匹配，命中就停；都没命中再看{baseTitle}
              </span>
              <button
                type="button"
                className="btn btn-quiet"
                onClick={() => {
                  setDialog({ kind: 'rule', rule: null });
                }}
              >
                <Plus aria-hidden size={16} />
                完整规则
              </button>
            </>
          ) : (
            tab === 'base' && (
              <SearchField
                label={`搜索${baseTitle}`}
                placeholder="规则内容或去向"
                value={query}
                onChange={setQuery}
                className="w-56"
              />
            )
          )}
        </div>
        {tab === 'mine' ? (
          rules.length === 0 ? (
            <p className="px-3 py-1 text-fg-muted">
              还没有自己的规则。在上面输入域名、选好出口就能添加，它们排在{baseTitle}之前。
            </p>
          ) : (
            <MyRules
              rules={rules}
              focus={focus}
              onMove={(id, to) => {
                run(moveRuleTo(id, to));
              }}
              onStep={(id, delta) => {
                run(moveRule(id, delta));
              }}
              onToggle={(rule, enabled) => {
                run(updateRule(rule.id, { ...inputOf(rule), enabled }));
              }}
              onEdit={(rule) => {
                setDialog({ kind: 'rule', rule });
              }}
              onRemove={remove}
              openTarget={openTarget}
            />
          )
        ) : tab === 'base' ? (
          // 换搜索词重建列表：原来的滚动位置对新结果没有意义
          <BaseRules key={query} title={baseTitle} source={routing.source} rules={routing.baseRules} query={query} />
        ) : (
          <Providers providers={routing.providers} source={routing.source} />
        )}
      </section>

      {dialog?.kind === 'service' && (
        <QuickRuleDialog
          groups={routing.groups}
          nodes={nodes}
          initialMode="service"
          onClose={closeDialog}
          onSaved={saved}
        />
      )}
      {dialog?.kind === 'rule' && (
        <RuleDialog rule={dialog.rule} routing={routing} nodes={nodes} onClose={closeDialog} onSaved={saved} />
      )}
    </>
  );
}

function baseTitleOf(source: RoutingSource): string {
  return source.kind === 'airport' ? '机场规则' : source.kind === 'template' ? '默认规则' : '底规则';
}

/** 「让 … 走 …」：规则类型由 lib/quickRule.ts 从输入里认，后端插到第一条 */
function QuickAdd({
  routing,
  prefill,
  onAdded,
  onService,
}: {
  routing: Routing;
  prefill: RulePrefill | null;
  onAdded: () => void;
  onService: () => void;
}) {
  const toast = useToast();
  const groups = routing.groups.filter((g) => g.smartId === null);
  const smart = routing.smartGroups.filter((s) => s.inConfig);
  const targets: Target[] = [
    ...groups.map((g): Target => ({ kind: 'group', name: g.name })),
    ...smart.map((s): Target => ({ kind: 'smart', id: s.id, name: s.name })),
    { kind: 'direct' },
    { kind: 'reject' },
  ];
  const [text, setText] = useState(prefill?.host ?? '');
  // 预填的出口按名字找：连接链路里只有组名
  const [target, setTarget] = useState<Target>(
    () =>
      targets.find((t) => (t.kind === 'group' || t.kind === 'smart') && t.name === prefill?.group) ??
      targets[0] ?? { kind: 'direct' },
  );
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const match = parseMatch(text);
  const invalid = touched && !match.ok;

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    if (!match.ok) {
      setTouched(true);
      return;
    }
    setBusy(true);
    createQuickRule({
      ruleType: match.ruleType,
      payload: match.payload,
      noResolve: match.noResolve,
      target,
    })
      .then(() => {
        toast.show(`已添加为第 1 条规则：${match.payload} → ${targetLabel(target)}`);
        setText('');
        setTouched(false);
        onAdded();
      })
      .catch((err: unknown) => {
        toast.show(errorMessage(err), { tone: 'error' });
      })
      .finally(() => {
        setBusy(false);
      });
  };

  const options = (list: readonly Target[]) =>
    list.map((t) => (
      <option key={targetKey(t)} value={targetKey(t)}>
        {targetLabel(t)}
      </option>
    ));

  return (
    <form
      aria-label="快速添加规则"
      className={['card', prefill === null ? '' : 'located'].join(' ')}
      onSubmit={submit}
    >
      <div className="say">
        让
        <input
          className="input flex-[1_1_160px] aria-invalid:border-danger max-w-90"
          aria-label="匹配内容"
          aria-invalid={invalid}
          aria-describedby="quick-hint"
          placeholder="域名、网址或 IP"
          spellCheck={false}
          autoComplete="off"
          autoFocus={prefill !== null}
          value={text}
          disabled={busy}
          onChange={(e) => {
            setText(e.target.value);
            setTouched(false);
          }}
        />
        走
        <select
          className="input max-w-48"
          aria-label="出口"
          value={targetKey(target)}
          disabled={busy}
          onChange={(e) => {
            const next = targets.find((t) => targetKey(t) === e.target.value);
            if (next) setTarget(next);
          }}
        >
          {groups.length > 0 && (
            <optgroup label="代理组">{options(targets.filter((t) => t.kind === 'group'))}</optgroup>
          )}
          {smart.length > 0 && (
            <optgroup label="智能组">{options(targets.filter((t) => t.kind === 'smart'))}</optgroup>
          )}
          <optgroup label="出站">{options([{ kind: 'direct' }, { kind: 'reject' }])}</optgroup>
        </select>
        <button type="submit" className="btn btn-main" disabled={busy}>
          添加规则
        </button>
        <button type="button" className="btn btn-quiet" title="Netflix、OpenAI 等常用服务" onClick={onService}>
          <Zap aria-hidden size={16} />
          按服务添加
        </button>
      </div>
      <p
        id="quick-hint"
        role={invalid ? 'alert' : undefined}
        className={['mt-2 text-xs', invalid ? 'text-danger' : 'text-fg-muted'].join(' ')}
      >
        {text.trim() === ''
          ? '新规则排在第一条，优先于其他规则'
          : match.ok
            ? `将添加为：${ruleTypeInfo(match.ruleType).label} ${match.payload}，排在第一条`
            : match.message}
      </p>
    </form>
  );
}

// ---- 我的规则：拖动排序 ----

/** 靠近列表上下边缘多少像素时自动滚动 */
const EDGE = 40;

interface Drag {
  id: number;
  y: number;
  /** 指针按下时离这一行顶边多远：拖动中行顶 = 指针 - grab */
  grab: number;
}

function MyRules({
  rules,
  focus,
  onMove,
  onStep,
  onToggle,
  onEdit,
  onRemove,
  openTarget,
}: {
  rules: readonly OverrideRule[];
  focus: Issue['location'] | null;
  onMove: (id: number, to: number) => void;
  onStep: (id: number, delta: -1 | 1) => void;
  onToggle: (rule: OverrideRule, enabled: boolean) => void;
  onEdit: (rule: OverrideRule) => void;
  onRemove: (rule: OverrideRule, index: number) => void;
  openTarget: (target: Target) => (() => void) | undefined;
}) {
  // 拖动中的预览顺序。松手后留着，等后端的新顺序到了再撤，避免先跳回旧顺序
  const [order, setOrder] = useState<number[] | null>(null);
  const [dragging, setDragging] = useState<number | null>(null);
  const [seen, setSeen] = useState(rules);
  const drag = useRef<Drag | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLOListElement>(null);
  /** 上一次排版时每行的位置和还没播完的位移动画 */
  const tops = useRef(new Map<number, number>());
  const moving = useRef(new Map<number, Animation>());
  const focusId = focus?.kind === 'rule' ? focus.id : null;

  if (rules !== seen) {
    setSeen(rules);
    if (dragging === null) setOrder(null);
  }
  const shown = order === null ? rules : order.flatMap((id) => rules.filter((r) => r.id === id));
  const layoutKey = shown.map((r) => r.id).join();

  useEffect(() => {
    if (focus?.kind !== 'rule') return;
    const el = list.current?.querySelector(`[data-rule="${String(focus.id)}"]`);
    if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center' });
  }, [focus]);

  const rowOf = useCallback(
    (id: number) => list.current?.querySelector<HTMLElement>(`[data-rule="${String(id)}"]`) ?? null,
    [],
  );
  /** 被拖的那一行跟着指针走。它在列表里的位置会随换位变，所以每次按当前排版重算 */
  const follow = useCallback(() => {
    const d = drag.current;
    const row = d === null ? null : rowOf(d.id);
    if (d === null || row === null || list.current === null) return;
    const listTop = list.current.getBoundingClientRect().top;
    row.style.transform = `translateY(${d.y - d.grab - listTop - row.offsetTop}px)`;
  }, [rowOf]);

  // 顺序变了：每行从原来的位置滑到新位置。动画播到一半又换位时，从当前所在的位置接着走
  useLayoutEffect(() => {
    const next = new Map<number, number>();
    for (const row of list.current?.children ?? []) {
      if (!(row instanceof HTMLElement)) continue;
      const id = Number(row.dataset.rule);
      const top = row.offsetTop;
      const before = tops.current.get(id);
      next.set(id, top);
      if (before === undefined || before === top || id === drag.current?.id) continue;
      if (typeof row.animate !== 'function' || reducedMotion()) continue;
      const offset = new DOMMatrix(getComputedStyle(row).transform).m42;
      moving.current.get(id)?.cancel();
      moving.current.set(
        id,
        row.animate([{ transform: `translateY(${before + offset - top}px)` }, { transform: 'none' }], {
          duration: 220,
          easing: EASE,
        }),
      );
    }
    tops.current = next;
    follow();
  }, [layoutKey, follow]);

  const startDrag = (e: ReactPointerEvent<HTMLButtonElement>, id: number) => {
    const row = rowOf(id);
    if (e.button !== 0 || row === null) return;
    // 不让浏览器开始选字；焦点仍要落到手柄上，松手后能接着用键盘调
    e.preventDefault();
    e.currentTarget.focus();
    let ids = shown.map((r) => r.id);
    const from = ids.indexOf(id);
    drag.current = { id, y: e.clientY, grab: e.clientY - row.getBoundingClientRect().top };
    setOrder(ids);
    setDragging(id);

    let frame = 0;
    const tick = () => {
      frame = requestAnimationFrame(tick);
      const d = drag.current;
      const box = scroller.current?.getBoundingClientRect();
      if (d === null || box === undefined || scroller.current === null || list.current === null) return;
      if (d.y < box.top + EDGE) scroller.current.scrollTop -= 8;
      else if (d.y > box.bottom - EDGE) scroller.current.scrollTop += 8;
      const listTop = list.current.getBoundingClientRect().top;
      const rows = [...list.current.children] as HTMLElement[];
      const to = indexAtCenters(
        rows.map((r) => r.offsetTop + r.offsetHeight / 2),
        d.y - d.grab - listTop + row.offsetHeight / 2,
      );
      if (to !== ids.indexOf(id)) {
        ids = reorderTo(ids, id, to);
        setOrder(ids);
      }
      follow();
    };
    frame = requestAnimationFrame(tick);

    const move = (event: PointerEvent) => {
      if (drag.current !== null) drag.current.y = event.clientY;
    };
    const finish = (commit: boolean) => {
      cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', drop);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', onKey, true);
      const lifted = row.style.transform;
      row.style.transform = '';
      drag.current = null;
      setDragging(null);
      if (lifted !== '' && typeof row.animate === 'function' && !reducedMotion()) {
        moving.current.set(
          id,
          row.animate([{ transform: lifted }, { transform: 'none' }], { duration: 180, easing: EASE }),
        );
      }
      const to = ids.indexOf(id);
      if (commit && to !== from) onMove(id, to);
      else setOrder(null);
    };
    const drop = () => {
      finish(true);
    };
    const cancel = () => {
      finish(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      cancel();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', drop);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', onKey, true);
  };

  return (
    <div ref={scroller} className="page-scroll">
      <ol ref={list} aria-label="我的规则" className="relative">
        {shown.map((rule, index) => {
          const label = `第 ${String(index + 1)} 条规则`;
          return (
            <li
              key={rule.id}
              data-rule={rule.id}
              className={[
                'relative rounded-lg',
                rule.id === focusId ? 'located' : '',
                rule.id === dragging ? 'rule-lifted' : '',
              ].join(' ')}
            >
              <div className={['rule', rule.enabled ? '' : 'rule-off'].join(' ')}>
                <button
                  type="button"
                  className="icon-btn keep grip"
                  aria-label={`调整${label}的顺序`}
                  title="拖动排序，或按 Alt+↑ / Alt+↓"
                  onPointerDown={(e) => {
                    startDrag(e, rule.id);
                  }}
                  onKeyDown={(e) => {
                    if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
                    e.preventDefault();
                    const delta = e.key === 'ArrowUp' ? -1 : 1;
                    if (index + delta >= 0 && index + delta < rules.length) onStep(rule.id, delta);
                  }}
                >
                  <GripVertical aria-hidden size={16} />
                </button>
                <span className="w-5 shrink-0 text-right text-xs text-fg-muted">{index + 1}</span>
                <span className="flex w-24 shrink-0 pl-2">
                  <span className="tag">{ruleTypeInfo(rule.ruleType).label}</span>
                </span>
                <span className="rule-payload min-w-0 truncate font-semibold select-text" title={rule.payload}>
                  {rule.payload}
                </span>
                {rule.noResolve && <span className="shrink-0 text-xs text-fg-muted">不解析域名</span>}
                <span aria-hidden className="lead" />
                <span className="flex max-w-48 shrink-0">
                  <TargetMark name={targetLabel(rule.target)} onOpen={openTarget(rule.target)} />
                </span>
                <span className="reveal keep">
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`编辑${label}`}
                    title="编辑"
                    onClick={() => {
                      onEdit(rule);
                    }}
                  >
                    <Pencil aria-hidden size={16} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`删除${label}`}
                    title="删除"
                    onClick={() => {
                      onRemove(rule, index);
                    }}
                  >
                    <Trash2 aria-hidden size={16} />
                  </button>
                </span>
                <span className="keep flex">
                  <Switch
                    label={`启用${label}`}
                    checked={rule.enabled}
                    onChange={(enabled) => {
                      onToggle(rule, enabled);
                    }}
                  />
                </span>
              </div>
              {rule.invalid !== null && (
                <p className="flex items-start gap-2 pb-2 pl-19 text-xs text-danger">
                  <CircleAlert aria-hidden size={16} className="shrink-0" />
                  <span className="min-w-0 break-words">{rule.invalid}</span>
                </p>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

// ---- 机场规则 / 规则集：只读 ----

const BASE_ROW = 36;
const OVERSCAN = 8;

/** 几千条时按固定行高只渲染可视范围附近的行 */
function BaseRules({
  title,
  source,
  rules,
  query,
}: {
  title: string;
  source: RoutingSource;
  rules: readonly string[];
  query: string;
}) {
  const [scrollTop, setScrollTop] = useState(0);
  const needle = query.trim().toLowerCase();
  // 搜索时也显示它在原列表里的序号：序号就是匹配顺序
  const visible = rules
    .map((line, i) => ({ line, no: i + 1 }))
    .filter(({ line }) => needle === '' || line.toLowerCase().includes(needle));
  const start = Math.max(0, Math.floor(scrollTop / BASE_ROW) - OVERSCAN);
  const end = Math.min(visible.length, Math.ceil((scrollTop + window.innerHeight) / BASE_ROW) + OVERSCAN);

  if (visible.length === 0) {
    return (
      <p className="px-3 py-1 text-fg-muted">
        {source.kind === 'none'
          ? '还没有启用任何订阅，当前配置全部直连，没有底规则。'
          : rules.length === 0
            ? '这份配置里没有规则。'
            : '没有匹配的规则。'}
      </p>
    );
  }
  return (
    <div
      className="page-scroll"
      onScroll={(e) => {
        // 四行一档，同一档里不重绘（和连接页一样）
        setScrollTop(Math.floor(e.currentTarget.scrollTop / (BASE_ROW * 4)) * BASE_ROW * 4);
      }}
    >
      <ol aria-label={title} className="relative" style={{ height: visible.length * BASE_ROW }}>
        {visible.slice(start, end).map(({ line, no }, i) => {
          const rule = parseBaseRule(line);
          return (
            <li key={no} className="rule rule-base absolute inset-x-0" style={{ top: (start + i) * BASE_ROW }}>
              <span className="w-10 shrink-0 text-right text-xs text-fg-muted">{no}</span>
              {rule.kind === 'raw' ? (
                <span className="min-w-0 truncate pl-2 select-text" title={rule.text}>
                  {rule.text}
                </span>
              ) : (
                <>
                  <span className="w-36 shrink-0 truncate pl-2 text-xs text-fg-muted">{rule.type}</span>
                  <span className="min-w-0 truncate select-text" title={rule.payload}>
                    {rule.payload === '' ? '其余全部流量' : rule.payload}
                  </span>
                  <span aria-hidden className="lead" />
                  <span className="flex max-w-48 shrink-0">
                    <TargetMark name={rule.target} />
                  </span>
                </>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function Providers({ providers, source }: { providers: readonly ProviderView[]; source: RoutingSource }) {
  if (providers.length === 0) {
    return (
      <p className="px-3 py-1 text-fg-muted">
        {source.kind === 'none'
          ? '还没有启用任何订阅，暂时没有规则集。'
          : '这份配置里没有规则集。自己的规则只能引用配置自带的规则集。'}
      </p>
    );
  }
  return (
    <div className="page-scroll">
      <ul aria-label="规则集">
        {providers.map((p) => (
          <li key={p.name} className="rule rule-base">
            <span className="w-44 shrink-0 truncate font-semibold select-text" title={p.name}>
              {p.name}
            </span>
            <span className="w-40 shrink-0 truncate text-xs text-fg-muted">
              {[p.type, p.behavior, p.format].filter((x) => x !== null && x !== '').join('，')}
            </span>
            <span
              className="min-w-0 flex-1 truncate text-xs text-fg-muted select-text"
              title={p.url ?? undefined}
            >
              {p.url ?? '本地文件'}
            </span>
            {p.intervalSec !== null && (
              <span className="shrink-0 text-xs text-fg-muted">{updateText(p.intervalSec)}</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function updateText(seconds: number): string {
  if (seconds >= 86_400 && seconds % 86_400 === 0) return `每 ${String(seconds / 86_400)} 天更新`;
  if (seconds >= 3600 && seconds % 3600 === 0) return `每 ${String(seconds / 3600)} 小时更新`;
  return `每 ${String(seconds)} 秒更新`;
}
