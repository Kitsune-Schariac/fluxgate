import { ArrowLeftRight, Zap } from 'lucide-react';
import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
  type Ref,
} from 'react';

import type { ConnectionView, Node } from '../lib/ipc';
import type { Delays } from '../lib/latency';
import { buildFlow, DIRECT, flowLimits, layoutFlow, OTHER, roadPath, type PlacedLink } from '../lib/flow';
import { formatSpeed } from '../lib/stats';
import type { ExitView } from './exit';
import { Flip } from './Flip';
import { reducedMotion } from './motion';
import { Delay, Region } from './ui';

const DIRECT_REASON = {
  mode: '出站模式选了直连，所有流量都不走代理。',
  match: '没命中规则的流量不走代理。',
  empty: '还没有启用任何订阅，所有流量都直连。',
} as const;

const TONE_CLASS = { main: 'road-main', direct: 'road-direct', other: '' } as const;
/** 全图最多几辆车：再多看不出区别，只是多占合成器 */
const MAX_CARS = 40;
/** 这么宽的路才画得下路面中间的车道线，窄路上是一辆辆小车 */
const WIDE_ROAD = 8;

/** 首页的路网：谁在联网 → 被哪个组接走 → 从哪个出口出去。路越宽流量越大 */
export function FlowMap({
  history,
  view,
  nodes,
  delays,
  testing,
  empty,
  signRef,
  onTest,
  onSwitch,
  onOpenGroup,
}: {
  /** 最近几次连接推送，新的在后 */
  history: readonly (readonly ConnectionView[])[];
  view: ExitView;
  nodes: readonly Node[];
  delays: Delays;
  testing: ReadonlySet<string>;
  /** 没有流量时显示什么 */
  empty: ReactNode;
  signRef: Ref<HTMLButtonElement>;
  onTest: () => void;
  onSwitch: () => void;
  onOpenGroup: (name: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const size = useSize(ref);
  const [hover, setHover] = useState<string | null>(null);
  const mainExit = view.kind === 'proxy' ? view.name : view.kind === 'direct' ? DIRECT : null;
  const flow = useMemo(() => {
    const graph = buildFlow(history, { mainExit, limits: flowLimits(size.height, mainExit !== null) });
    return layoutFlow(graph, size.width, size.height, mainExit);
  }, [history, mainExit, size]);
  const regions = useMemo(() => new Map(nodes.map((n) => [n.name, n.region])), [nodes]);

  const lit = (keys: readonly string[]) => hover === null || keys.includes(hover);
  const block = (key: string, item: { y: number; h: number }, style: CSSProperties) => ({
    style: { top: item.y, height: item.h, ...style },
    onMouseEnter: () => {
      setHover(key);
    },
    onMouseLeave: () => {
      setHover(null);
    },
  });
  const toneOf = (group: string) => {
    const tones = new Set(flow.links.filter((l) => l.from === group && l.x0 > flow.groupX).map((l) => l.tone));
    return tones.size === 1 ? ([...tones][0] ?? 'other') : 'other';
  };

  return (
    <div ref={ref} role="group" aria-label="此刻的流向" className="net">
      <svg aria-hidden>
        {flow.links.map((l) => {
          const d = roadPath(l);
          return (
            <g
              key={`${l.from}>${l.to}>${String(l.x0 > flow.groupX)}`}
              className={['road', TONE_CLASS[l.tone], lit(l.keys) ? '' : 'net-dim'].join(' ')}
            >
              <path className="halo" d={d} strokeWidth={l.width + 4} />
              <path d={d} strokeWidth={l.width} />
            </g>
          );
        })}
      </svg>
      <Cars links={flow.links} lit={lit} groupX={flow.groupX} />

      {flow.apps.length > 0 ? (
        <>
          <span className="net-head left-0">应用</span>
          <span className="net-head" style={{ left: flow.groupX }}>
            代理组
          </span>
        </>
      ) : (
        <div className="absolute top-1/2 left-0 max-w-80 -translate-y-1/2">{empty}</div>
      )}
      {flow.exits.length > 0 && (
        <span className="net-head" style={{ left: size.width - flow.exitWidth }}>
          出口
        </span>
      )}

      {flow.apps.map((app) => (
        <div key={app.id} className="net-app" {...block(`app:${app.id}`, app, { width: flow.appWidth })}>
          <span className="min-w-0 truncate" title={app.merged > 0 ? undefined : app.id}>
            {app.merged > 0 ? `其他 ${String(app.merged)} 个` : app.id.replace(/\.exe$/i, '')}
          </span>
          <span className="ml-auto text-xs whitespace-nowrap text-fg-muted">{formatSpeed(app.rate)}</span>
        </div>
      ))}
      {flow.groups.map((group) => {
        const tone = toneOf(group.id);
        const props = {
          className: [
            'net-group',
            tone === 'main' ? 'net-group-main' : tone === 'direct' ? 'net-group-direct' : '',
          ].join(' '),
          ...block(`group:${group.id}`, group, { left: flow.groupX, width: flow.groupWidth }),
        };
        return group.id === DIRECT || group.id === OTHER ? (
          <div key={group.id} {...props}>
            <span className="truncate">{group.id === DIRECT ? '直连' : `其他 ${String(group.merged)} 组`}</span>
          </div>
        ) : (
          <button
            key={group.id}
            type="button"
            {...props}
            title={`在代理页打开「${group.id}」`}
            onClick={() => {
              onOpenGroup(group.id);
            }}
          >
            <span className="truncate">{group.id === 'GLOBAL' ? '全局' : group.id}</span>
          </button>
        );
      })}

      {flow.exits.map((exit) => {
        const props = block(`exit:${exit.id}`, exit, { width: flow.exitWidth });
        if (exit.id === mainExit) {
          return (
            <section
              key={exit.id}
              aria-label="当前出口"
              className={['sign hero', exit.id === DIRECT ? 'sign-direct' : ''].join(' ')}
              {...props}
            >
              <Flip id="plate" className="sign-plate" duration={340} fadeSiblings />
              <span className="hero-tab">当前出口</span>
              <div className="hero-body">
                {view.kind === 'proxy' ? (
                  <>
                    <div>
                      <p className="flex items-center gap-2">
                        <Region code={view.node?.region} />
                        <span className="truncate text-xl font-semibold select-text max-[1000px]:text-base">
                          {exit.id}
                        </span>
                      </p>
                      <p className="mt-0.5 truncate text-xs">
                        {[
                          view.group === 'GLOBAL' ? '全局模式' : view.group,
                          view.via === null ? null : `经由 ${view.via}`,
                          view.node?.type,
                        ]
                          .filter((x) => x !== null && x !== undefined)
                          .join(' · ')}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <HeroDelay value={delays[exit.id]} testing={testing.has(exit.id)} />
                      <span className="flex-1" />
                      <button type="button" className="icon-btn" aria-label="测速" title="测速" onClick={onTest}>
                        <Zap aria-hidden size={16} />
                      </button>
                      <button
                        ref={signRef}
                        type="button"
                        className="hero-go"
                        aria-haspopup="dialog"
                        onClick={onSwitch}
                      >
                        换出口
                      </button>
                    </div>
                  </>
                ) : (
                  view.kind === 'direct' && (
                    <>
                      <p className="text-xl font-semibold">直连</p>
                      <div className="flex items-end gap-2">
                        <p className="min-w-0 flex-1">{DIRECT_REASON[view.reason]}</p>
                        {view.reason === 'match' && (
                          <button
                            ref={signRef}
                            type="button"
                            className="icon-btn"
                            aria-label="换主出口"
                            title="换主出口"
                            aria-haspopup="dialog"
                            onClick={onSwitch}
                          >
                            <ArrowLeftRight aria-hidden size={16} />
                          </button>
                        )}
                      </div>
                    </>
                  )
                )}
              </div>
            </section>
          );
        }
        if (exit.id === DIRECT) {
          return (
            <div key={exit.id} className="net-exit sign sign-direct" {...props}>
              <i aria-hidden className="sign-plate" />
              <span className="flex-1">直连</span>
              <span className="text-xs">{formatSpeed(exit.rate)}</span>
            </div>
          );
        }
        return (
          <div key={exit.id} className="net-exit" {...props}>
            {exit.merged > 0 ? (
              <span className="min-w-0 flex-1 truncate">其他 {exit.merged} 个出口</span>
            ) : (
              <>
                <Region code={regions.get(exit.id)} />
                <span className="min-w-0 flex-1 truncate">{exit.id}</span>
                <span className="text-xs text-fg-muted">
                  <Delay value={delays[exit.id]} testing={testing.has(exit.id)} />
                </span>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

function HeroDelay({ value, testing }: { value: number | null | undefined; testing: boolean }) {
  if (testing) return <span className="text-xl font-semibold">测速中</span>;
  if (value === undefined) return <span className="text-xl font-semibold">没测过</span>;
  if (value === null) return <span className="text-xl font-semibold">超时</span>;
  return (
    <span className="hero-ms">
      {value}
      <small>ms</small>
    </span>
  );
}

// ---- 车流 ----

function Cars({
  links,
  lit,
  groupX,
}: {
  links: readonly PlacedLink[];
  lit: (keys: readonly string[]) => boolean;
  groupX: number;
}) {
  // 窗口看不见或不在前台时停下：没人看的动画不该占着合成器
  const active = useSyncExternalStore(subscribeActive, isActive);
  const lanes = links.map((link) => {
    const length = Math.hypot(link.x1 - link.x0, link.y1 - link.y0);
    const wide = link.width >= WIDE_ROAD;
    return { link, wide, count: Math.max(1, Math.round(length / (wide ? 30 : 110))) };
  });
  const total = lanes.reduce((sum, l) => sum + l.count, 0);
  const share = Math.min(1, MAX_CARS / Math.max(1, total));
  return (
    <div aria-hidden className="cars">
      {lanes.map(({ link, wide, count }) => (
        <Lane
          key={`${link.from}>${link.to}>${String(link.x0 > groupX)}>${String(wide)}`}
          d={roadPath(link)}
          wide={wide}
          count={Math.max(1, Math.floor(count * share))}
          active={active}
          className={[TONE_CLASS[link.tone], lit(link.keys) ? '' : 'net-dim'].join(' ')}
        />
      ))}
    </div>
  );
}

/** 一条路上的车。位置沿曲线采样成关键帧交给合成器跑，每秒重排版时只换关键帧，车接着往前开 */
function Lane({
  d,
  wide,
  count,
  active,
  className,
}: {
  d: string;
  wide: boolean;
  count: number;
  active: boolean;
  className: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const running = useRef<Animation[]>([]);

  useLayoutEffect(() => {
    const layer = ref.current;
    if (layer === null || typeof layer.animate !== 'function') return;
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    const length = path.getTotalLength();
    const duration = (length / (wide ? 44 : 32)) * 1000;
    const frames = Array.from({ length: 21 }, (_, i): Keyframe => {
      const at = (length * i) / 20;
      const here = path.getPointAtLength(at);
      const before = path.getPointAtLength(Math.max(0, at - 1));
      const after = path.getPointAtLength(Math.min(length, at + 1));
      const angle = Math.atan2(after.y - before.y, after.x - before.x);
      return {
        transform: `translate(${here.x.toFixed(1)}px,${here.y.toFixed(1)}px) rotate(${angle.toFixed(3)}rad)`,
        opacity: i === 0 || i === 20 ? 0 : 1,
      };
    });
    if (running.current.length === count) {
      for (const car of running.current) {
        const effect = car.effect as KeyframeEffect;
        const progress = effect.getComputedTiming().progress ?? 0;
        effect.setKeyframes(frames);
        effect.updateTiming({ duration });
        car.currentTime = progress * duration;
      }
      return;
    }
    layer.replaceChildren();
    running.current = Array.from({ length: count }, (_, i) => {
      const car = document.createElement('div');
      car.className = wide ? 'car' : 'car car-small';
      layer.append(car);
      const animation = car.animate(frames, { duration, iterations: Infinity });
      animation.currentTime = (duration * (i + 0.5)) / count;
      return animation;
    });
  }, [d, wide, count]);

  useLayoutEffect(() => {
    for (const car of running.current) {
      if (active) car.play();
      else car.pause();
    }
  }, [active, count]);

  return <div ref={ref} className={className} />;
}

function isActive(): boolean {
  return document.visibilityState === 'visible' && document.hasFocus() && !reducedMotion();
}

function subscribeActive(onChange: () => void): () => void {
  document.addEventListener('visibilitychange', onChange);
  window.addEventListener('focus', onChange);
  window.addEventListener('blur', onChange);
  return () => {
    document.removeEventListener('visibilitychange', onChange);
    window.removeEventListener('focus', onChange);
    window.removeEventListener('blur', onChange);
  };
}

/** 画布大小。jsdom 没有排版，用默认值也能排出内容 */
function useSize(ref: React.RefObject<HTMLElement | null>): { width: number; height: number } {
  const [size, setSize] = useState({ width: 840, height: 360 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = el;
      if (width > 0 && height > 0) {
        setSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [ref]);
  return size;
}
