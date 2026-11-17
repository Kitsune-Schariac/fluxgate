import type { NavItem, PageId } from '../navigation';

interface SidebarProps {
  items: readonly NavItem[];
  current: PageId;
  onSelect: (id: PageId) => void;
}

export function Sidebar({ items, current, onSelect }: SidebarProps) {
  return (
    <aside className="flex w-48 shrink-0 flex-col border-r border-line bg-surface">
      <div className="flex h-14 items-center gap-2 px-4">
        <BrandMark />
        <span className="text-base font-semibold tracking-tight">FluxGate</span>
      </div>
      <nav aria-label="主导航" className="flex flex-col gap-0.5 px-2 py-2">
        {items.map(({ id, label, icon: Icon }) => {
          const active = id === current;
          return (
            <button
              key={id}
              type="button"
              aria-current={active ? 'page' : undefined}
              onClick={() => {
                onSelect(id);
              }}
              className={[
                'flex h-9 items-center gap-3 rounded-md px-3 text-left text-sm',
                'outline-none focus-visible:ring-2 focus-visible:ring-accent motion-safe:transition-colors',
                active
                  ? 'bg-accent-soft font-medium text-accent-text'
                  : 'text-fg-muted hover:bg-surface-2 hover:text-fg',
              ].join(' ')}
            >
              <Icon aria-hidden size={18} strokeWidth={active ? 2.2 : 1.8} />
              {label}
            </button>
          );
        })}
      </nav>
    </aside>
  );
}

/** 与 src-tauri/icons/source.svg 同一图形的简化版：门框 + 穿过的流线。 */
function BrandMark() {
  return (
    <svg aria-hidden viewBox="0 0 1024 1024" className="size-6">
      <rect width="1024" height="1024" rx="224" className="fill-accent" />
      <path
        d="M232 300h560v96H232zM296 396h96v380h-96zM632 396h96v380h-96z"
        className="fill-accent-fg"
      />
      <path
        d="M168 620c120-110 240-110 344 0s224 110 344 0"
        fill="none"
        strokeWidth="64"
        strokeLinecap="round"
        className="stroke-accent-fg opacity-70"
      />
    </svg>
  );
}
