import { Search } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';

import type { DelaysController } from '../hooks/useDelays';
import type { MainExitController } from '../hooks/useMainExit';
import { useToast } from '../hooks/useToast';
import type { Node, Routing } from '../lib/ipc';
import { latencyText } from '../lib/latency';
import { regionName } from '../lib/subscription';
import { NAV_ITEMS, type PageId } from '../navigation';

interface CommandPaletteProps {
  routing: Routing | null;
  nodes: readonly Node[];
  delays: DelaysController;
  main: MainExitController;
  onClose: () => void;
  onGo: (page: PageId) => void;
  onOpenGroup: (name: string) => void;
}

interface Command {
  id: string;
  kind: '页面' | '代理组' | '节点';
  title: string;
  detail: string;
  /** 不能执行时的原因，例如主出口是直连 */
  disabledReason: string | null;
  run: () => void;
}

/** 一次最多列多少条：再多也看不过来，继续输入缩小范围更快 */
const LIMIT = 30;

/**
 * Ctrl+K 命令面板：搜页面、代理组、节点。选节点就把主出口组切到它（全局模式下是 GLOBAL），
 * 选组就到代理页打开它，选页面就跳过去。原生 <dialog> 提供焦点约束、Esc 和遮罩。
 */
export function CommandPalette({
  routing,
  nodes,
  delays,
  main,
  onClose,
  onGo,
  onOpenGroup,
}: CommandPaletteProps) {
  const toast = useToast();
  const ref = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);

  useEffect(() => {
    const dialog = ref.current;
    // 关闭后焦点回到打开前的位置：组件卸载时 <dialog> 直接被移除，浏览器不会替我们还原
    const previous = document.activeElement;
    if (dialog && !dialog.open) dialog.showModal();
    inputRef.current?.focus();
    return () => {
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);

  const commands = buildCommands({ query, routing, nodes, delays, main, onGo, onOpenGroup, onClose, toast });
  const current = Math.min(active, Math.max(commands.length - 1, 0));
  const optionId = (i: number) => `${listId}-${String(i)}`;

  const run = (command: Command | undefined) => {
    if (command === undefined || command.disabledReason !== null) return;
    command.run();
  };

  return (
    <dialog
      ref={ref}
      aria-label="命令面板"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      // 点遮罩关闭：点击落在 <dialog> 自身（而不是里面的内容）上就是点了遮罩
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="mx-auto mt-[12vh] w-[min(36rem,calc(100vw-2rem))] overflow-hidden rounded-2xl border border-line bg-surface p-0 text-fg shadow-2xl backdrop:bg-scrim"
    >
      <div className="flex items-center gap-2.5 border-b border-line px-4">
        <Search aria-hidden size={17} className="shrink-0 text-fg-muted" />
        <input
          role="combobox"
          aria-label="搜索页面、代理组和节点"
          aria-expanded
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={commands.length > 0 ? optionId(current) : undefined}
          ref={inputRef}
          spellCheck={false}
          placeholder="输入节点、代理组或页面，例如 新加坡"
          className="h-13 min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-fg-muted"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              if (commands.length === 0) return;
              const step = e.key === 'ArrowDown' ? 1 : -1;
              setActive((current + step + commands.length) % commands.length);
            } else if (e.key === 'Enter') {
              e.preventDefault();
              run(commands[current]);
            }
          }}
        />
        <kbd className="shrink-0 rounded-md bg-surface-2 px-1.5 font-mono text-xs text-fg-muted">Esc</kbd>
      </div>

      <ul id={listId} role="listbox" aria-label="搜索结果" className="max-h-[50vh] overflow-y-auto p-1.5">
        {commands.map((command, i) => (
          // 选项只用鼠标点；键盘焦点始终留在输入框，靠 aria-activedescendant 告诉读屏当前项
          <li
            key={command.id}
            id={optionId(i)}
            role="option"
            aria-selected={i === current}
            aria-disabled={command.disabledReason !== null}
            onMouseMove={() => {
              if (i !== current) setActive(i);
            }}
            onClick={() => {
              run(command);
            }}
            className={[
              'flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-sm',
              i === current ? 'bg-accent-soft' : '',
              command.disabledReason !== null ? 'cursor-not-allowed opacity-60' : '',
            ].join(' ')}
          >
            <span className="w-10 shrink-0 text-xs text-fg-muted">{command.kind}</span>
            <span className="min-w-0 flex-1 truncate font-medium">{command.title}</span>
            <span className="shrink-0 truncate text-xs text-fg-muted">
              {command.disabledReason ?? command.detail}
            </span>
          </li>
        ))}
        {commands.length === 0 && (
          <li role="presentation" className="px-3 py-4 text-sm text-fg-muted">
            没有找到「{query.trim()}」。
          </li>
        )}
      </ul>

      <p className="flex flex-wrap gap-x-4 border-t border-line px-4 py-2 text-xs text-fg-muted">
        <span>↑↓ 选择 · 回车执行</span>
        <span>选节点会把主出口切过去</span>
      </p>
    </dialog>
  );
}

function buildCommands({
  query,
  routing,
  nodes,
  delays,
  main,
  onGo,
  onOpenGroup,
  onClose,
  toast,
}: {
  query: string;
  routing: Routing | null;
  nodes: readonly Node[];
  delays: DelaysController;
  main: MainExitController;
  onGo: (page: PageId) => void;
  onOpenGroup: (name: string) => void;
  onClose: () => void;
  toast: ReturnType<typeof useToast>;
}): Command[] {
  const q = query.trim().toLowerCase();
  const pages: Command[] = NAV_ITEMS.filter((p) => q === '' || p.label.includes(q)).map((p) => ({
    id: `page:${p.id}`,
    kind: '页面',
    title: p.label,
    detail: `Ctrl+${String(NAV_ITEMS.indexOf(p) + 1)}`,
    disabledReason: null,
    run: () => {
      onClose();
      onGo(p.id);
    },
  }));
  // 没输入时只列页面，当作一个更快的导航
  if (q === '') return pages;

  const groups: Command[] = (routing?.groups ?? [])
    .filter((g) => g.name.toLowerCase().includes(q))
    .map((g) => ({
      id: `group:${g.name}`,
      kind: '代理组',
      title: g.name,
      detail: main.selections[g.name] ?? '打开',
      disabledReason: null,
      run: () => {
        onClose();
        onOpenGroup(g.name);
      },
    }));

  // 节点的候选只取主出口组里真有的成员：切一个组里没有的节点，内核只会回 400
  const exit = main.exit;
  const exitGroup = exit?.kind === 'group' ? routing?.groups.find((g) => g.name === exit.name) : undefined;
  const candidates =
    exit?.kind === 'global'
      ? main.globalMembers
      : exitGroup !== undefined && !exitGroup.dynamic
        ? exitGroup.members.filter((m) => m.kind === 'node').map((m) => m.name)
        : nodes.map((n) => n.name);
  const exitLabel = exit?.kind === 'global' ? 'GLOBAL' : exit?.kind === 'group' ? exit.name : null;
  const byName = new Map(nodes.map((n) => [n.name, n]));
  const nodeCommands: Command[] = candidates
    .filter((name) => {
      const region = byName.get(name)?.region ?? null;
      return (
        name.toLowerCase().includes(q) ||
        (region !== null && (region.toLowerCase() === q || regionName(region).includes(q)))
      );
    })
    .map((name) => ({
      id: `node:${name}`,
      kind: '节点',
      title: name,
      detail:
        name === main.current
          ? `「${exitLabel ?? ''}」当前在用`
          : `${latencyText(delays.delays[name])} · 切换「${exitLabel ?? ''}」`,
      disabledReason:
        exitLabel === null
          ? '主出口是直连，没有可切换的组'
          : name === main.current
            ? '已在使用'
            : null,
      run: () => {
        onClose();
        main
          .select(name)
          .then(() => {
            toast.show(`「${exitLabel ?? ''}」已切换到 ${name}`);
          })
          .catch((e: unknown) => {
            toast.show(e instanceof Error ? e.message : String(e), { tone: 'error' });
          });
      },
    }));

  return [...nodeCommands, ...groups, ...pages].slice(0, LIMIT);
}
