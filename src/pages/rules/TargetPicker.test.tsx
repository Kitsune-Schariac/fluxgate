import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import type { GroupView, Node } from '../../lib/ipc';
import { TargetPicker } from './TargetPicker';

const nodes: Node[] = [
  { id: 1, name: '香港 HKT 01', type: 'vless', region: 'HK', subscriptionId: 1, subscriptionName: '机场A' },
];

const groups: GroupView[] = [
  { name: '自动选择', type: 'select', members: [], dynamic: false, takenOver: false, smartId: null },
];

describe('TargetPicker', () => {
  it('says nothing matched even though the outbound options stay listed', async () => {
    const user = userEvent.setup();
    render(
      <TargetPicker groups={groups} nodes={nodes} value={{ kind: 'direct' }} onChange={vi.fn()} />,
    );

    await user.type(screen.getByRole('searchbox', { name: '搜索目标' }), '不存在的名字');
    expect(screen.getByRole('option', { name: /直连（DIRECT）/ })).toBeTruthy();
    expect(screen.getByText('没有匹配的代理组或节点。')).toBeTruthy();
  });

  it('words the empty result by the kinds it shows', async () => {
    const user = userEvent.setup();
    render(
      <TargetPicker
        groups={groups}
        nodes={nodes}
        value={null}
        kinds={['node']}
        label="落地节点"
        onChange={vi.fn()}
      />,
    );

    await user.type(screen.getByRole('searchbox', { name: '搜索落地节点' }), '不存在的名字');
    expect(screen.getByText('没有匹配的节点。')).toBeTruthy();
  });
});
