import { Fragment } from 'react';

import type { NavItem, NavSection, PageId } from '../navigation';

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
          'flex w-full flex-col items-center gap-1 rounded-lg py-1 text-xs',
          'outline-none focus-visible:ring-2 focus-visible:ring-accent motion-safe:transition-colors',
          active
            ? 'bg-accent-soft font-semibold text-fg'
            : 'text-fg-muted hover:bg-surface-2 hover:text-fg',
        ].join(' ')}
      >
        <Icon
          aria-hidden
          size={20}
          strokeWidth={active ? 2.2 : 1.8}
          className={active ? 'text-accent-text' : ''}
        />
        <span className="w-full truncate text-center">{label}</span>
      </button>
    );
  };

  return (
    // 极窄窗口（最小 840×560）下九项要全放下：内容超了就地滚动，别把「设置」裁掉
    <aside className="flex w-18 shrink-0 flex-col border-r border-line bg-sidebar px-2 py-3">
      <div className="flex justify-center pt-0.5 pb-2">
        <BrandMark />
      </div>
      <nav aria-label="主导航" className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {SECTIONS.map((section, index) => (
          <Fragment key={section}>
            {index > 0 && (
              <div aria-hidden className="my-1 h-px w-8 shrink-0 self-center bg-line" />
            )}
            <div className="flex flex-col gap-0.5">
              {items.filter((item) => item.section === section).map(renderItem)}
            </div>
          </Fragment>
        ))}
        <div className="mt-auto flex flex-col gap-0.5 pt-3">
          <div aria-hidden className="mb-1 h-px w-8 shrink-0 self-center bg-line" />
          {items.filter((item) => item.section === 'bottom').map(renderItem)}
        </div>
      </nav>
    </aside>
  );
}

/** 与 src-tauri/icons/source.svg 同一图形的简化版：门框 + 穿过的流线。用前景色，跟随主题明暗 */
function BrandMark() {
  return (
    <svg aria-hidden viewBox="0 0 1024 1024" className="size-6">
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
