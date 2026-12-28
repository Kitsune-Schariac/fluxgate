import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import type { DelaysController } from '../hooks/useDelays';
import type { MainExitController } from '../hooks/useMainExit';
import type { GroupView, Node, Routing } from '../lib/ipc';
import type { MainExit } from '../lib/mainExit';
import { CommandPalette } from './CommandPalette';

const nodes: Node[] = [
  { id: 1, name: '东京 01', type: 'vless', region: 'JP', subscriptionId: 1, subscriptionName: '机场' },
  { id: 2, name: '新加坡 02', type: 'trojan', region: 'SG', subscriptionId: 1, subscriptionName: '机场' },
  { id: 3, name: '新加坡 04', type: 'vless', region: 'SG', subscriptionId: 1, subscriptionName: '机场' },
];

function group(name: string, members: string[]): GroupView {
  return {
    name,
    type: 'select',
    members: members.map((m) => ({ name: m, kind: 'node' as const })),
    dynamic: false,
    takenOver: false,
    smartId: null,
  };
}

// 主出口组里没有「新加坡 04」：命令面板不该给出一个切过去只会失败的选项
const routing = {
  groups: [group('节点选择', ['东京 01', '新加坡 02']), group('流媒体', ['新加坡 04'])],
} as unknown as Routing;

const delays: DelaysController = {
  delays: { '新加坡 02': 88 },
  testing: new Set(),
  test: vi.fn(() => Promise.resolve()),
};

function mainOf(exit: MainExit): MainExitController {
  return {
    exit,
    current: '东京 01',
    globalMembers: [],
    selections: { 节点选择: '东京 01' },
    pinned: null,
    pin: vi.fn(),
    select: vi.fn(() => Promise.resolve()),
    selectIn: vi.fn(() => Promise.resolve()),
  };
}

const matchExit: MainExit = { kind: 'group', name: '节点选择', pinned: false, pinBroken: false };

function renderPalette(main: MainExitController = mainOf(matchExit)) {
  const props = { onClose: vi.fn(), onGo: vi.fn(), onOpenGroup: vi.fn() };
  render(<CommandPalette routing={routing} nodes={nodes} delays={delays} main={main} {...props} />);
  return { ...props, main };
}

describe('CommandPalette', () => {
  it('lists pages when empty and moves through them with the arrow keys', async () => {
    const user = userEvent.setup();
    const { onGo, onClose } = renderPalette();

    const box = screen.getByRole('combobox', { name: '搜索页面、代理组和节点' });
    expect(document.activeElement).toBe(box);
    expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(10);

    await user.keyboard('{ArrowDown}{Enter}');
    expect(onClose).toHaveBeenCalled();
    expect(onGo).toHaveBeenCalledWith('proxy');
  });

  it('switches the main exit to a node found by region name', async () => {
    const user = userEvent.setup();
    const { main } = renderPalette();

    await user.type(screen.getByRole('combobox'), '新加坡');
    const options = within(screen.getByRole('listbox')).getAllByRole('option');
    // 只有主出口组里的新加坡节点；带着延迟
    expect(options).toHaveLength(1);
    expect(options[0]?.textContent).toContain('新加坡 02');
    expect(options[0]?.textContent).toContain('88 ms');

    await user.keyboard('{Enter}');
    expect(main.select).toHaveBeenCalledWith('新加坡 02');
  });

  it('opens a group on the proxy page', async () => {
    const user = userEvent.setup();
    const { onOpenGroup } = renderPalette();

    await user.type(screen.getByRole('combobox'), '流媒');
    await user.click(screen.getByRole('option', { name: /流媒体/ }));
    expect(onOpenGroup).toHaveBeenCalledWith('流媒体');
  });

  it('does not offer switching when unmatched traffic goes direct', async () => {
    const user = userEvent.setup();
    const { main } = renderPalette(mainOf({ kind: 'direct', pinBroken: false }));

    await user.type(screen.getByRole('combobox'), '东京');
    const option = screen.getByRole('option', { name: /东京 01/ });
    expect(option.getAttribute('aria-disabled')).toBe('true');
    expect(option.textContent).toContain('主出口是直连');
    await user.keyboard('{Enter}');
    expect(main.select).not.toHaveBeenCalled();
  });

  it('says when nothing matches', async () => {
    const user = userEvent.setup();
    renderPalette();
    await user.type(screen.getByRole('combobox'), '火星');
    expect(screen.getByText('没有找到「火星」。')).toBeTruthy();
  });

  it('gives focus back to where it was when closed', () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    const { unmount } = render(
      <CommandPalette
        routing={routing}
        nodes={nodes}
        delays={delays}
        main={mainOf(matchExit)}
        onClose={vi.fn()}
        onGo={vi.fn()}
        onOpenGroup={vi.fn()}
      />,
    );
    expect(document.activeElement).not.toBe(opener);

    unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
});
