import { NAV_SECTION_LABEL, type NavItem, type NavSection, type PageId } from '../navigation';

interface SidebarProps {
  items: readonly NavItem[];
  current: PageId;
  onSelect: (id: PageId) => void;
}

const SECTIONS: readonly NavSection[] = ['use', 'config', 'observe'];

export function Sidebar({ items, current, onSelect }: SidebarProps) {
  const renderItem = ({ id, label, icon: Icon }: NavItem) => {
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
          'flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-sm',
          'outline-none focus-visible:ring-2 focus-visible:ring-accent motion-safe:transition-colors',
          active ? 'bg-accent-soft font-semibold text-fg' : 'text-fg hover:bg-surface-2',
        ].join(' ')}
      >
        <Icon
          aria-hidden
          size={16}
          strokeWidth={active ? 2.2 : 1.8}
          className={active ? 'text-accent-text' : 'text-fg-muted'}
        />
        {label}
      </button>
    );
  };

  return (
    <aside className="flex w-48 shrink-0 flex-col border-r border-line bg-sidebar px-2.5 py-3">
      <div className="flex items-center gap-2 px-2.5 pt-0.5 pb-4">
        <BrandMark />
        <span className="text-base font-semibold tracking-tight">FluxGate</span>
      </div>
      <nav aria-label="主导航" className="flex min-h-0 flex-1 flex-col">
        {SECTIONS.map((section) => {
          const title = NAV_SECTION_LABEL[section];
          return (
            <div key={section} className="flex flex-col gap-0.5">
              {title !== null && (
                <p className="px-2.5 pt-4 pb-1 text-xs font-semibold text-fg-muted">{title}</p>
              )}
              {items.filter((item) => item.section === section).map(renderItem)}
            </div>
          );
        })}
        <div className="mt-auto flex flex-col gap-0.5 pt-4">
          {items.filter((item) => item.section === 'bottom').map(renderItem)}
        </div>
      </nav>
    </aside>
  );
}

/** 与 src-tauri/icons/source.svg 同一图形的简化版：门框 + 穿过的流线。用前景色，跟随主题明暗 */
function BrandMark() {
  return (
    <svg aria-hidden viewBox="0 0 1024 1024" className="size-[22px]">
      <rect width="1024" height="1024" rx="230" className="fill-fg" />
      <path
        d="M232 300h560v96H232zM296 396h96v380h-96zM632 396h96v380h-96z"
        className="fill-canvas"
      />
      <path
        d="M168 620c120-110 240-110 344 0s224 110 344 0"
        fill="none"
        strokeWidth="64"
        strokeLinecap="round"
        className="stroke-canvas opacity-70"
      />
    </svg>
  );
}
