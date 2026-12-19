import { ChevronRight, CircleAlert, GripVertical, Pencil, Plus, Search, Trash2, TriangleAlert, Zap } from 'lucide-react';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type SyntheticEvent,
} from 'react';

import { Field } from '../components/Field';
import { DialogActions, Modal } from '../components/Modal';
import { Switch } from '../components/Switch';
import { useRouting } from '../hooks/useRouting';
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
  type Node,
  type OverrideRule,
  type ProviderView,
  type Routing,
  type RoutingSource,
  type RuleInput,
  type RuleType,
  type Target,
} from '../lib/ipc';
import { parseMatch } from '../lib/quickRule';
import { IS_ANDROID } from '../lib/platform';
import { indexAtCenters } from '../lib/reorder';
import {
  defaultRule,
  parseBaseRule,
  RULE_TYPES,
  ruleTypeInfo,
  targetLabel,
  type RulePrefill,
} from '../lib/routing';
import {
  BUTTON,
  CONTROL,
  ICON_BUTTON,
  ICON_BUTTON_TALL,
  INPUT,
  PRIMARY_BUTTON,
  PRIMARY_BUTTON_TALL,
} from '../lib/styles';
import { QuickRuleDialog } from './rules/QuickRuleDialog';
import { TargetPicker } from './rules/TargetPicker';

interface RulesPageProps {
  focus: Issue['location'] | null;
  /** 从连接页「为它加规则」过来：预填域名和出口 */
  prefill?: RulePrefill | null;
}

type DialogState = { kind: 'service' } | { kind: 'rule'; rule: OverrideRule | null } | null;

/** 长按多久算拖动：太短会和普通滑动抢 */
const LONG_PRESS_MS = 400;
/** 拖动中手指靠近内容区上下边缘多少像素时开始自动滚动 */
const AUTOSCROLL_EDGE = 56;
const AUTOSCROLL_STEP = 12;

/** 手机上的长按拖动状态：timer 未触发时 active 还是 false，一滑动就当作滚动取消 */
interface Press {
  timer: number;
  id: number;
  startY: number;
  y: number;
  /** 当前落点下标：每次移动更新，松手时提交它 */
  index: number;
  active: boolean;
  /** 按下时各行的中心 y（不含后来的平移），滚动时按 scrollTop 差修正 */
  centers: number[];
  startScrollTop: number;
}

export function RulesPage({ focus, prefill = null }: RulesPageProps) {
  const { state, reload } = useRouting();
  const toast = useToast();
  const [dialog, setDialog] = useState<DialogState>(null);
  const [error, setError] = useState<string | null>(null);
  // 拖拽过程中的预览顺序：松手才一次性提交，中途不落库
  const [dragOrder, setDragOrder] = useState<number[] | null>(null);
  const [dragId, setDragId] = useState<number | null>(null);
  const droppedRef = useRef(false);
  // 手机上的长按拖动：HTML5 拖放在触摸屏上不触发，改用 pointer 事件自己跟手（design §5 规则）
  const listRef = useRef<HTMLOListElement>(null);
  const pressRef = useRef<Press | null>(null);
  const frameRef = useRef<number | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const [dragOffset, setDragOffset] = useState(0);
  // 减弱动态效果时不挪动行，只高亮落点
  const [reduceMotion] = useState(
    () => window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  const focusKey = focus?.kind === 'rule' && focus.id !== null ? `rule-${String(focus.id)}` : null;

  // 页面随时可能被切走：停掉还在跑的跟手循环和长按计时
  useEffect(
    () => () => {
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
      if (pressRef.current !== null) window.clearTimeout(pressRef.current.timer);
    },
    [],
  );

  // 从状态栏定位过来：滚动到对应的覆盖规则（只操作 DOM，不改状态）
  useEffect(() => {
    if (focusKey === null || state.status !== 'ready') return;
    document.getElementById(focusKey)?.scrollIntoView({ block: 'center' });
  }, [focusKey, state.status]);

  if (state.status !== 'ready') {
    return state.status === 'loading' ? (
      <p className="text-sm text-fg-muted">正在读取…</p>
    ) : (
      <p role="alert" className="text-sm text-danger">
        读取规则失败：{state.message}
      </p>
    );
  }

  const { routing, nodes } = state;
  const rules = routing.overrideRules;
  const shown =
    dragOrder === null ? rules : dragOrder.flatMap((id) => rules.filter((r) => r.id === id));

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

  const endDrag = () => {
    setDragId(null);
    setDragOrder(null);
  };

  // ---- 手机上的长按拖动 ----
  // 行不参与换位：被找的那一行跟着手指平移（只改 transform），落点用高亮行表示，松手才一次性落库
  const resetPress = () => {
    if (pressRef.current !== null) window.clearTimeout(pressRef.current.timer);
    pressRef.current = null;
    if (frameRef.current !== null) {
      window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
    setDragId(null);
    setDropIndex(null);
    setDragOffset(0);
  };

  const trackPress = () => {
    frameRef.current = window.requestAnimationFrame(trackPress);
    const press = pressRef.current;
    const list = listRef.current;
    if (press === null || !press.active || list === null) return;
    const container = scrollParentOf(list);
    // 用按下时的行位置算落点：被拖的那一行跟着手指平移，实时量会把它的新位置当成落点
    const shift = (container?.scrollTop ?? 0) - press.startScrollTop;
    const next = indexAtCenters(
      press.centers.map((center) => center - shift),
      press.y,
    );
    if (next !== press.index) {
      press.index = next;
      setDropIndex(next);
    }
    setDragOffset(press.y - press.startY);
    // 手指靠近上下边缘时自动滚动：长列表里拖动时目标行常常在屏幕外
    if (container !== null) {
      const rect = container.getBoundingClientRect();
      if (press.y < rect.top + AUTOSCROLL_EDGE) container.scrollTop -= AUTOSCROLL_STEP;
      else if (press.y > rect.bottom - AUTOSCROLL_EDGE) container.scrollTop += AUTOSCROLL_STEP;
    }
  };

  const startPress = (id: number) => {
    const press = pressRef.current;
    if (press === null) return;
    const list = listRef.current;
    press.centers =
      list === null
        ? []
        : [...list.children].map((item) => {
            const rect = item.getBoundingClientRect();
            return rect.top + rect.height / 2;
          });
    press.startScrollTop = list === null ? 0 : (scrollParentOf(list)?.scrollTop ?? 0);
    press.active = true;
    setDragId(id);
    setDropIndex(press.index);
    setDragOffset(press.y - press.startY);
    frameRef.current = window.requestAnimationFrame(trackPress);
  };

  const beginPress = (
    e: ReactPointerEvent<HTMLButtonElement>,
    rule: OverrideRule,
    index: number,
  ) => {
    if (e.button !== 0) return;
    resetPress();
    const id = rule.id;
    pressRef.current = {
      id,
      startY: e.clientY,
      y: e.clientY,
      index,
      active: false,
      centers: [],
      startScrollTop: 0,
      timer: window.setTimeout(() => {
        startPress(id);
      }, LONG_PRESS_MS),
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const movePress = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const press = pressRef.current;
    if (press === null) return;
    press.y = e.clientY;
    // 还没进入拖动就滑动：这是滚动列表，不是拖排序
    if (!press.active && Math.abs(e.clientY - press.startY) > 8) resetPress();
  };

  const finishPress = () => {
    const press = pressRef.current;
    if (press === null) return;
    const { active, id, index } = press;
    resetPress();
    const from = rules.findIndex((r) => r.id === id);
    if (!active || index === from) return;
    setError(null);
    moveRuleTo(id, index)
      .then(reload)
      .catch((err: unknown) => {
        setError(errorMessage(err));
      });
  };

  return (
    <>
      {error !== null && (
        <p role="alert" className="mb-4 text-xs text-danger">
          {error}
        </p>
      )}
      <div className="flex flex-col gap-4">
        <QuickAdd
          // 每次「为它加规则」都带来新的预填：换 key 重建输入行
          key={prefill === null ? 'blank' : `${prefill.host}|${prefill.group ?? ''}`}
          routing={routing}
          prefill={prefill}
          onAdded={reload}
          onService={() => {
            setDialog({ kind: 'service' });
          }}
        />

        <section aria-labelledby="my-rules" className="rounded-xl bg-surface p-2 shadow-sm">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2.5 pt-2 pb-2">
            <h2 id="my-rules" className="text-base font-semibold">
              我的规则
            </h2>
            <span className="text-xs text-fg-muted">
              {rules.length === 0
                ? '排在机场规则之前，命中后走指定的代理组或节点'
                : IS_ANDROID
                  ? `${String(rules.length)} 条 · 长按左侧手柄拖动排序，越靠上越先匹配`
                  : `${String(rules.length)} 条 · 拖动左侧手柄或按 Alt+↑/↓ 调整顺序，越靠上越先匹配`}
            </span>
            <span className="flex-1" />
            <button
              type="button"
              className={BUTTON}
              onClick={() => {
                setDialog({ kind: 'rule', rule: null });
              }}
            >
              <Plus aria-hidden size={15} />
              完整规则
            </button>
          </div>
          {rules.length === 0 ? (
            <p className="px-2.5 pb-2 text-sm text-fg-muted">
              还没有覆盖规则。在上面输入域名，选好出口就能添加。
            </p>
          ) : (
            <ol ref={listRef} className="flex flex-col gap-0.5" aria-label="覆盖规则列表">
              {shown.map((rule, index) => {
                const invalid = rule.invalid;
                const muted = !rule.enabled || invalid !== null;
                const label = `第 ${String(index + 1)} 条规则`;
                const dragging = dragId === rule.id;
                const dropTarget = dragId !== null && dropIndex === index;
                const toggle = (enabled: boolean) => {
                  run(updateRule(rule.id, { ...inputOf(rule), enabled }));
                };
                return (
                  <li
                    key={rule.id}
                    id={`rule-${String(rule.id)}`}
                    onDragOver={(e) => {
                      if (dragId === null || dragOrder === null) return;
                      e.preventDefault();
                      if (dragId === rule.id) return;
                      // 拖到哪一行上，被拖的规则就占那一行的位置
                      const next = dragOrder.filter((id) => id !== dragId);
                      next.splice(dragOrder.indexOf(rule.id), 0, dragId);
                      if (next.join() !== dragOrder.join()) setDragOrder(next);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (dragId === null || dragOrder === null) return;
                      droppedRef.current = true;
                      const to = dragOrder.indexOf(dragId);
                      const from = rules.findIndex((r) => r.id === dragId);
                      if (to === from) {
                        endDrag();
                        return;
                      }
                      setError(null);
                      // 预览顺序留到重读完成再撤掉，避免先跳回旧顺序再跳到新顺序
                      moveRuleTo(dragId, to)
                        .then(reload)
                        .catch((err: unknown) => {
                          setError(errorMessage(err));
                        })
                        .finally(endDrag);
                    }}
                    style={
                      // 只动 transform：不触发重排，滚动和绘制都稳
                      IS_ANDROID && dragging && !reduceMotion
                        ? { transform: `translateY(${String(dragOffset)}px) scale(0.98)` }
                        : undefined
                    }
                    className={[
                      'flex flex-col gap-1 rounded-lg px-2 py-1',
                      focusKey === `rule-${String(rule.id)}` ? 'ring-2 ring-accent' : '',
                      // 桌面拖拽用半透明表示原件；手机上是浮起来的一张卡片，不能透出下面的行
                      !IS_ANDROID && dragging ? 'opacity-40' : '',
                      IS_ANDROID && dropTarget ? 'ring-2 ring-accent' : '',
                      IS_ANDROID && dragging ? 'relative z-10 rounded-lg bg-surface shadow-lg' : '',
                      muted ? 'text-fg-muted' : '',
                    ].join(' ')}
                  >
                    <div className={IS_ANDROID ? 'flex items-start gap-1' : 'flex flex-wrap items-center gap-x-2 gap-y-1 sm:flex-nowrap'}>
                      <button
                        type="button"
                        draggable={!IS_ANDROID}
                        aria-label={`调整${label}的顺序`}
                        title={IS_ANDROID ? '长按拖动调整顺序' : '拖动调整顺序，或按 Alt+↑ / Alt+↓'}
                        onDragStart={(e) => {
                          e.dataTransfer.effectAllowed = 'move';
                          e.dataTransfer.setData('text/plain', String(rule.id));
                          droppedRef.current = false;
                          setDragId(rule.id);
                          setDragOrder(rules.map((r) => r.id));
                        }}
                        onDragEnd={() => {
                          // 拖到列表外松手：没有 drop，恢复原顺序
                          if (!droppedRef.current) endDrag();
                        }}
                        onKeyDown={(e) => {
                          if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
                          e.preventDefault();
                          const delta = e.key === 'ArrowUp' ? -1 : 1;
                          if (index + delta < 0 || index + delta >= rules.length) return;
                          run(moveRule(rule.id, delta));
                        }}
                        onPointerDown={
                          IS_ANDROID
                            ? (e) => {
                                beginPress(e, rule, index);
                              }
                            : undefined
                        }
                        onPointerMove={IS_ANDROID ? movePress : undefined}
                        onPointerUp={IS_ANDROID ? finishPress : undefined}
                        onPointerCancel={IS_ANDROID ? resetPress : undefined}
                        className={
                          IS_ANDROID
                            ? [
                                'flex h-11 w-8 shrink-0 touch-none items-center justify-center rounded-md text-fg-muted outline-none',
                                'focus-visible:ring-2 focus-visible:ring-accent',
                              ].join(' ')
                            : [ICON_BUTTON, 'cursor-grab active:cursor-grabbing'].join(' ')
                        }
                      >
                        <GripVertical aria-hidden size={15} />
                      </button>

                      {IS_ANDROID ? (
                        <>
                          <div className="flex min-w-0 flex-1 flex-col gap-1">
                            <div className="flex items-center gap-2 pt-2">
                              <span className="shrink-0 text-xs text-fg-muted tabular-nums">
                                {index + 1}
                              </span>
                              <span className="shrink-0 text-xs text-fg-muted">
                                {ruleTypeInfo(rule.ruleType).label}
                              </span>
                              <span
                                className={[
                                  'min-w-0 flex-1 truncate font-mono text-xs select-text',
                                  rule.enabled ? '' : 'line-through',
                                ].join(' ')}
                              >
                                {rule.payload}
                              </span>
                            </div>
                            <div className="flex items-center gap-2">
                              <span className="min-w-0 flex-1 truncate text-xs">
                                <span className="text-fg-muted">→ </span>
                                {targetLabel(rule.target)}
                              </span>
                              <button
                                type="button"
                                aria-label={`编辑${label}`}
                                className={ICON_BUTTON_TALL}
                                onClick={() => {
                                  setDialog({ kind: 'rule', rule });
                                }}
                              >
                                <Pencil aria-hidden size={15} />
                              </button>
                              <button
                                type="button"
                                aria-label={`删除${label}`}
                                className={ICON_BUTTON_TALL}
                                onClick={() => {
                                  remove(rule, index);
                                }}
                              >
                                <Trash2 aria-hidden size={15} />
                              </button>
                            </div>
                            {rule.noResolve && <p className="text-xs text-fg-muted">不解析域名</p>}
                            {invalid !== null && (
                              <p className="flex items-start gap-1.5 text-xs">
                                <CircleAlert aria-hidden size={13} className="mt-0.5 shrink-0 text-danger" />
                                <span className="min-w-0 break-words">{invalid}</span>
                              </p>
                            )}
                            {isProcessRule(rule.ruleType) && (
                              // 内核在 Android 上识别不了连接属于哪个应用（prd 对齐表 V5）
                              <p className="flex items-start gap-1.5 text-xs text-warn">
                                <TriangleAlert aria-hidden size={13} className="mt-0.5 shrink-0" />
                                <span className="min-w-0 break-words">
                                  Android 上不生效，按应用分流请用分应用代理
                                </span>
                              </p>
                            )}
                          </div>
                          <div className="pt-2.5">
                            <Switch label={`启用${label}`} checked={rule.enabled} onChange={toggle} />
                          </div>
                        </>
                      ) : (
                        <>
                          <span className="w-5 shrink-0 text-right text-xs text-fg-muted tabular-nums">
                            {index + 1}
                          </span>
                          <Switch label={`启用${label}`} checked={rule.enabled} onChange={toggle} />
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
                          <span className="max-w-40 shrink-0 truncate text-sm">
                            <span className="text-fg-muted">→ </span>
                            {targetLabel(rule.target)}
                          </span>
                          <span className="flex shrink-0">
                            <button
                              type="button"
                              aria-label={`编辑${label}`}
                              className={ICON_BUTTON}
                              onClick={() => {
                                setDialog({ kind: 'rule', rule });
                              }}
                            >
                              <Pencil aria-hidden size={15} />
                            </button>
                            <button
                              type="button"
                              aria-label={`删除${label}`}
                              className={ICON_BUTTON}
                              onClick={() => {
                                remove(rule, index);
                              }}
                            >
                              <Trash2 aria-hidden size={15} />
                            </button>
                          </span>
                        </>
                      )}
                    </div>
                    {!IS_ANDROID && invalid !== null && (
                      <p className="flex items-start gap-1.5 pl-16 text-xs">
                        <CircleAlert aria-hidden size={13} className="mt-0.5 shrink-0 text-danger" />
                        <span className="min-w-0 break-words">{invalid}</span>
                      </p>
                    )}
                  </li>
                );
              })}
            </ol>
          )}
        </section>

        <BaseRulesPanel source={routing.source} rules={routing.baseRules} />
        <ProviderPanel providers={routing.providers} sourceKind={routing.source.kind} />
      </div>

      {dialog?.kind === 'service' && (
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
    </>
  );
}

/** 内核在 Android 上识别不了连接属于哪个应用：这两类规则在手机上是无效的（prd 对齐表 V5） */
function isProcessRule(type: RuleType): boolean {
  return type === 'PROCESS-NAME' || type === 'PROCESS-PATH';
}

/** 拖动时自动滚动要找到真正在滚的容器：移动端是外壳的内容区，桌面是 main */
function scrollParentOf(el: HTMLElement): HTMLElement | null {
  let node = el.parentElement;
  while (node !== null) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY === 'auto' || overflowY === 'scroll') return node;
    node = node.parentElement;
  }
  return null;
}

function inputOf(rule: OverrideRule): RuleInput {
  return {
    ruleType: rule.ruleType,
    payload: rule.payload,
    target: rule.target,
    noResolve: rule.noResolve,
    enabled: rule.enabled,
  };
}

/** 出口下拉的取值：组按名字、智能组按 id、内置出站各一个 */
function targetKey(target: Target): string {
  switch (target.kind) {
    case 'direct':
      return 'direct';
    case 'reject':
      return 'reject';
    case 'group':
      return `g:${target.name}`;
    case 'smart':
      return `s:${String(target.id)}`;
    case 'node':
      return `n:${String(target.id)}`;
  }
}

/**
 * 顶部一行快速添加：输入域名、网址或 IPv4，选出口，回车。规则类型由 lib/quickRule.ts 识别，
 * 后端插到第一条。少见的类型（RULE-SET、进程名……）走「完整规则」对话框。
 */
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
  const inputId = useId();
  const targetId = useId();
  const baseGroups = routing.groups.filter((g) => g.smartId === null);
  const smartGroups = routing.smartGroups.filter((sg) => sg.inConfig);
  const targets: Target[] = [
    ...baseGroups.map((g): Target => ({ kind: 'group', name: g.name })),
    ...smartGroups.map((sg): Target => ({ kind: 'smart', id: sg.id, name: sg.name })),
    { kind: 'direct' },
    { kind: 'reject' },
  ];
  const [text, setText] = useState(prefill?.host ?? '');
  // 预填的出口按名字找：连接链路里只有组名
  const [target, setTarget] = useState<Target>(
    () =>
      targets.find(
        (t) => (t.kind === 'group' || t.kind === 'smart') && t.name === prefill?.group,
      ) ??
      targets[0] ?? { kind: 'direct' },
  );
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [highlight, setHighlight] = useState(prefill !== null);
  const match = parseMatch(text);

  // 从连接页带着域名过来：输入行闪一下，告诉人已经填好了，选出口就行
  useEffect(() => {
    if (!highlight) return;
    const timer = window.setTimeout(() => {
      setHighlight(false);
    }, 1800);
    return () => {
      window.clearTimeout(timer);
    };
  }, [highlight]);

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

  const invalid = touched && !match.ok;
  const hint =
    text.trim() === ''
      ? '输入域名、网址或 IPv4 地址，新规则排在第一条'
      : match.ok
        ? `将添加为：${ruleTypeInfo(match.ruleType).label} ${match.payload}，排在第一条`
        : match.message;

  return (
    <section
      aria-label="快速添加规则"
      className={[
        'flex flex-col gap-2 rounded-xl bg-surface p-4 shadow-sm motion-safe:transition-shadow',
        highlight ? 'ring-2 ring-accent' : '',
      ].join(' ')}
    >
      <form className="flex flex-wrap items-center gap-2" onSubmit={submit}>
        <label htmlFor={inputId} className="sr-only">
          匹配内容
        </label>
        <input
          id={inputId}
          className={
            // 手机上输入框独占一行，否则「走」会被挤到行尾、和下拉框分开
            IS_ANDROID
              ? [INPUT, 'h-11 font-mono text-xs'].join(' ')
              : [INPUT, 'h-9 min-w-48 flex-1 font-mono text-xs'].join(' ')
          }
          placeholder="openai.com"
          spellCheck={false}
          autoFocus={prefill !== null}
          aria-invalid={invalid}
          aria-describedby={`${inputId}-hint`}
          value={text}
          disabled={busy}
          onChange={(e) => {
            setText(e.target.value);
            setTouched(false);
          }}
        />
        <label htmlFor={targetId} className="text-sm text-fg-muted">
          走
        </label>
        <select
          id={targetId}
          className={[CONTROL, IS_ANDROID ? 'h-11 max-w-48' : 'h-9 max-w-48'].join(' ')}
          value={targetKey(target)}
          disabled={busy}
          onChange={(e) => {
            const next = targets.find((t) => targetKey(t) === e.target.value);
            if (next) setTarget(next);
          }}
        >
          {baseGroups.length > 0 && (
            <optgroup label="代理组">
              {baseGroups.map((g) => (
                <option key={g.name} value={`g:${g.name}`}>
                  {g.name}
                </option>
              ))}
            </optgroup>
          )}
          {smartGroups.length > 0 && (
            <optgroup label="智能组">
              {smartGroups.map((sg) => (
                <option key={sg.id} value={`s:${String(sg.id)}`}>
                  {sg.name}
                </option>
              ))}
            </optgroup>
          )}
          <optgroup label="出站">
            <option value="direct">直连</option>
            <option value="reject">拒绝</option>
          </optgroup>
        </select>
        <button
          type="submit"
          className={IS_ANDROID ? PRIMARY_BUTTON_TALL : [PRIMARY_BUTTON, 'h-9'].join(' ')}
          disabled={busy}
        >
          <Plus aria-hidden size={15} />
          添加
        </button>
      </form>
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        <span
          id={`${inputId}-hint`}
          className={invalid ? 'text-danger' : 'text-fg-muted'}
          role={invalid ? 'alert' : undefined}
        >
          {hint}
        </span>
        <button
          type="button"
          onClick={onService}
          className="flex items-center gap-1 rounded text-accent-text outline-none hover:underline focus-visible:ring-2 focus-visible:ring-accent"
        >
          <Zap aria-hidden size={13} />
          按服务添加（Netflix、OpenAI…）
        </button>
      </p>
    </section>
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
    <Collapsible title={title} summary={`${String(rules.length)} 条 · 只读，排在我的规则之后`}>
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
    </Collapsible>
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
    <Collapsible title="规则集" summary={`${String(providers.length)} 个 · 覆盖规则只能引用这里的规则集`}>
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
    </Collapsible>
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

/** 机场规则、规则集只读又很长，平时用不上：默认收起，只露出标题和数量 */
function Collapsible({
  title,
  summary,
  children,
}: {
  title: string;
  summary: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <section aria-labelledby={id} className="rounded-xl bg-surface shadow-sm">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 p-2">
        <h2 id={id} className="text-base font-semibold">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={`${id}-body`}
            onClick={() => {
              setOpen((v) => !v);
            }}
            className="flex items-center gap-1.5 rounded-md px-1.5 py-0.5 outline-none hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-accent"
          >
            <ChevronRight
              aria-hidden
              size={15}
              className={['text-fg-muted motion-safe:transition-transform', open ? 'rotate-90' : ''].join(' ')}
            />
            {title}
          </button>
        </h2>
        <span className="text-xs text-fg-muted">{summary}</span>
      </div>
      {open && (
        <div id={`${id}-body`} className="px-4 pb-4">
          {children}
        </div>
      )}
    </section>
  );
}
