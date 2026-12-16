import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearNodeFront,
  setNodeFront,
  type ChainView,
  type GroupView,
  type Node,
} from '../../lib/ipc';
import { ChainPanel } from './ChainPanel';

vi.mock('../../lib/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/ipc')>()),
  setNodeFront: vi.fn(() => Promise.resolve()),
  clearNodeFront: vi.fn(() => Promise.resolve()),
}));

const nodes: Node[] = [
  { id: 1, name: '香港 HKT 01', type: 'vless', region: 'HK', subscriptionId: 1, subscriptionName: '机场A' },
  { id: 2, name: '东京 IEPL 01', type: 'vless', region: 'JP', subscriptionId: 1, subscriptionName: '机场A' },
  { id: 3, name: '美国 洛杉矶 03', type: 'hysteria2', region: 'US', subscriptionId: 2, subscriptionName: '机场B' },
  { id: 4, name: '新加坡 02', type: 'vless', region: 'SG', subscriptionId: 1, subscriptionName: '机场A' },
];

const groups: GroupView[] = [
  { name: '自动选择', type: 'select', members: [], dynamic: false, takenOver: false, smartId: null },
  { name: '美国出口', type: 'select', members: [], dynamic: false, takenOver: true, smartId: 7 },
];

const active: ChainView = {
  nodeId: 3,
  nodeName: '美国 洛杉矶 03',
  nodeMissing: false,
  target: { kind: 'node', id: 1, name: '香港 HKT 01' },
  subscriptionFront: null,
  front: '香港 HKT 01',
  blocked: null,
  excludedFrom: [],
  directInFront: false,
};

const fromSubscription: ChainView = {
  nodeId: 2,
  nodeName: '东京 IEPL 01',
  nodeMissing: false,
  target: null,
  subscriptionFront: '香港 HKT 01',
  front: '香港 HKT 01',
  blocked: null,
  excludedFrom: ['自动选择'],
  directInFront: false,
};

const blocked: ChainView = {
  nodeId: 4,
  nodeName: '新加坡 02',
  nodeMissing: false,
  target: { kind: 'group', name: '已经删掉的组' },
  subscriptionFront: null,
  front: null,
  blocked: '前置代理组「已经删掉的组」不存在',
  excludedFrom: [],
  directInFront: false,
};

const withDirect: ChainView = {
  nodeId: 1,
  nodeName: '香港 HKT 01',
  nodeMissing: false,
  target: { kind: 'smart', id: 7, name: '美国出口' },
  subscriptionFront: null,
  front: '美国出口',
  blocked: null,
  excludedFrom: ['美国出口'],
  directInFront: true,
};

const renderPanel = (chains: ChainView[], onChanged = vi.fn()) =>
  render(<ChainPanel chains={chains} nodes={nodes} groups={groups} onChanged={onChanged} />);

describe('ChainPanel', () => {
  beforeEach(() => {
    vi.mocked(setNodeFront).mockClear();
    vi.mocked(clearNodeFront).mockClear();
  });

  it('shows the four states of a chain', () => {
    renderPanel([active, fromSubscription, blocked, withDirect]);

    expect(screen.getAllByText('生效')).toHaveLength(3);
    expect(screen.getByText('已拦截')).toBeTruthy();
    expect(screen.getByText(/已从「自动选择」剔除/)).toBeTruthy();
    expect(screen.getByText(/前置组里有 DIRECT/)).toBeTruthy();
    expect(screen.getByText('前置代理组「已经删掉的组」不存在')).toBeTruthy();
  });

  it('marks where a subscription front comes from and offers no clear on it', () => {
    renderPanel([fromSubscription]);
    expect(screen.getByText(/自己设置|订阅自带/)).toBeTruthy();
    const row = screen.getByText('东京 IEPL 01').closest('li') as HTMLElement;
    expect(within(row).getByRole('button', { name: /修改/ })).toBeTruthy();
    expect(within(row).queryByRole('button', { name: /清除/ })).toBeNull();
    expect(screen.getByText('订阅自带')).toBeTruthy();
  });

  it('clears a user front and reloads', async () => {
    const user = userEvent.setup();
    const onChanged = vi.fn();
    renderPanel([active], onChanged);

    await user.click(screen.getByRole('button', { name: /清除/ }));
    expect(vi.mocked(clearNodeFront)).toHaveBeenCalledWith(3);
    await vi.waitFor(() => {
      expect(onChanged).toHaveBeenCalled();
    });
  });

  it('explains an empty panel', () => {
    renderPanel([]);
    expect(screen.getByText(/给自建或住宅 IP 节点设一个前置/)).toBeTruthy();
  });

  it('limits each picker to its own target kinds and hides the landing itself', async () => {
    const user = userEvent.setup();
    renderPanel([]);

    await user.click(screen.getByRole('button', { name: /新增/ }));
    const dialog = screen.getByRole('dialog', { name: '新增链式代理' });

    const landingOptions = within(dialog).getByRole('listbox', { name: '落地节点选项' });
    expect(within(landingOptions).queryByRole('group', { name: '智能组' })).toBeNull();
    expect(within(landingOptions).queryByRole('group', { name: '代理组' })).toBeNull();
    expect(within(landingOptions).queryByRole('group', { name: '出站' })).toBeNull();

    const frontOptions = within(dialog).getByRole('listbox', { name: '前置选项' });
    expect(within(frontOptions).getByRole('group', { name: '智能组' })).toBeTruthy();
    expect(within(frontOptions).getByRole('group', { name: '代理组' })).toBeTruthy();
    // 前置不收直连 / 拒绝
    expect(within(frontOptions).queryByRole('group', { name: '出站' })).toBeNull();

    const landing = within(dialog).getByRole('listbox', { name: '落地节点选项' });
    await user.click(within(landing).getByRole('option', { name: '美国 洛杉矶 03' }));
    // 落地自己不出现在前置选项里
    expect(
      within(within(dialog).getByRole('listbox', { name: '前置选项' })).queryByRole('option', {
        name: '美国 洛杉矶 03',
      }),
    ).toBeNull();
  });

  it('saves the landing and the front', async () => {
    const user = userEvent.setup();
    const onChanged = vi.fn();
    renderPanel([], onChanged);

    await user.click(screen.getByRole('button', { name: /新增/ }));
    const dialog = screen.getByRole('dialog', { name: '新增链式代理' });
    await user.click(
      within(within(dialog).getByRole('listbox', { name: '落地节点选项' })).getByRole('option', {
        name: '美国 洛杉矶 03',
      }),
    );
    await user.click(
      within(within(dialog).getByRole('listbox', { name: '前置选项' })).getByRole('option', {
        name: '香港 HKT 01',
      }),
    );
    await user.click(within(dialog).getByRole('button', { name: '保存' }));

    expect(vi.mocked(setNodeFront)).toHaveBeenCalledWith(3, '美国 洛杉矶 03', {
      kind: 'node',
      id: 1,
      name: '香港 HKT 01',
    });
    await vi.waitFor(() => {
      expect(onChanged).toHaveBeenCalled();
    });
  });

  it('opens the dialog with the existing front when editing', async () => {
    const user = userEvent.setup();
    renderPanel([active]);

    await user.click(screen.getByRole('button', { name: /修改/ }));
    const dialog = screen.getByRole('dialog', { name: '修改链式代理' });
    expect(within(dialog).getByText('美国 洛杉矶 03')).toBeTruthy();
    expect(within(dialog).getByText(/当前：/).textContent).toContain('香港 HKT 01');
  });
});
