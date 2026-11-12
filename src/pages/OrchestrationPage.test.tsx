import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CompileStatusBar } from '../components/CompileStatusBar';
import {
  applyDefaultTemplate,
  createGroup,
  getCompileStatus,
  getGroupSelections,
  getOrchestration,
  listNodes,
  listSubscriptions,
  previewPool,
  selectGroupMember,
  type CompileStatus,
  type Node,
  type Orchestration,
} from '../lib/ipc';
import { defaultSmartDef, emptyPool } from '../lib/orchestration';
import { OrchestrationPage } from './OrchestrationPage';

const nodes: Node[] = [
  { id: 1, name: '日本 东京 01', type: 'vmess', region: 'JP', subscriptionId: 1, subscriptionName: '机场A' },
  { id: 2, name: '新加坡 01', type: 'ss', region: 'SG', subscriptionId: 1, subscriptionName: '机场A' },
  { id: 3, name: '香港 01', type: 'ss', region: 'HK', subscriptionId: 1, subscriptionName: '机场A' },
];

const smartDef = defaultSmartDef();
const model: Orchestration = {
  groups: [
    {
      id: 7,
      name: '日本新加坡',
      definition: { ...smartDef, pool: { ...smartDef.pool, regions: ['JP', 'SG'] } },
    },
  ],
  providers: [],
  rules: [],
  settings: {
    routingMode: 'custom',
    managedSubscriptionId: null,
    finalTarget: 'DIRECT',
    ipv6: false,
    dnsMode: 'fake-ip',
    overrideYaml: '',
    probeUrl: 'https://www.gstatic.com/generate_204',
    findProcess: true,
  },
};

const okStatus: CompileStatus = { state: 'ok', issues: [], warnings: [], appliedAt: null, pending: false };

vi.mock('../lib/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/ipc')>()),
  getOrchestration: vi.fn(),
  listNodes: vi.fn(),
  listSubscriptions: vi.fn(),
  onSubscriptionsChanged: vi.fn(() => Promise.resolve(() => undefined)),
  getCompileStatus: vi.fn(),
  onCompileStatus: vi.fn(() => Promise.resolve(() => undefined)),
  previewPool: vi.fn(),
  createGroup: vi.fn(),
  applyDefaultTemplate: vi.fn(),
  getGroupSelections: vi.fn(),
  selectGroupMember: vi.fn(() => Promise.resolve()),
  getSmartGroupStatus: vi.fn(() =>
    Promise.resolve({ state: 'inactive', current: null, lastDecisionAt: null, error: null, nodes: [] }),
  ),
  listSwitchEvents: vi.fn(() => Promise.resolve([])),
  onEngineGroupUpdated: vi.fn(() => Promise.resolve(() => undefined)),
}));

describe('OrchestrationPage', () => {
  beforeEach(() => {
    vi.mocked(getOrchestration).mockResolvedValue(model);
    vi.mocked(listNodes).mockResolvedValue(nodes);
    vi.mocked(listSubscriptions).mockResolvedValue([]);
    vi.mocked(getCompileStatus).mockResolvedValue(okStatus);
    vi.mocked(previewPool).mockResolvedValue([1, 2]);
    vi.mocked(getGroupSelections).mockResolvedValue({});
    vi.mocked(applyDefaultTemplate).mockReset();
    vi.mocked(createGroup).mockReset();
  });

  it('previews the nodes matched by a smart group pool', async () => {
    const user = userEvent.setup();
    render(<OrchestrationPage summary="s" focus={null} onLocate={vi.fn()} />);

    await user.click(await screen.findByRole('button', { name: '日本新加坡' }));

    expect(await screen.findByText('命中 2 个节点')).toBeTruthy();
    const list = screen.getByRole('list', { name: '命中的节点' });
    expect(within(list).getByText('日本 东京 01')).toBeTruthy();
    expect(within(list).queryByText('香港 01')).toBeNull();
    expect(vi.mocked(previewPool)).toHaveBeenCalledWith(
      expect.objectContaining({ regions: ['JP', 'SG'] }),
    );
  });

  it('selects the group a status-bar issue points to', async () => {
    render(<OrchestrationPage summary="s" focus={{ kind: 'group', id: 7 }} onLocate={vi.fn()} />);
    expect(await screen.findByRole('heading', { name: '智能组「日本新加坡」' })).toBeTruthy();
  });

  it('creates a manual group with chosen members', async () => {
    const user = userEvent.setup();
    vi.mocked(createGroup).mockResolvedValue({
      id: 8,
      name: '节点选择',
      definition: { kind: 'manual', members: ['group:7', 'DIRECT'], pool: null },
    });
    render(<OrchestrationPage summary="s" focus={null} onLocate={vi.fn()} />);

    await user.click(await screen.findByRole('button', { name: '手动组' }));
    await user.type(screen.getByLabelText('名称'), '节点选择');
    await user.selectOptions(screen.getByLabelText('添加成员'), 'group:7');
    await user.click(screen.getByRole('button', { name: '添加' }));
    await user.selectOptions(screen.getByLabelText('添加成员'), 'DIRECT');
    await user.click(screen.getByRole('button', { name: '添加' }));
    await user.click(screen.getByRole('button', { name: '保存' }));

    expect(vi.mocked(createGroup)).toHaveBeenCalledWith({
      name: '节点选择',
      definition: { kind: 'manual', members: ['group:7', 'DIRECT'], pool: null },
    });
  });

  it('saves a manual group that auto-includes a node pool', async () => {
    const user = userEvent.setup();
    // 保存失败时表单留在「新建」状态，可以接着改了再存
    vi.mocked(createGroup).mockRejectedValue('测试里不落库');
    render(<OrchestrationPage summary="s" focus={null} onLocate={vi.fn()} />);

    await user.click(await screen.findByRole('button', { name: '手动组' }));
    await user.type(screen.getByLabelText('名称'), '日本手选');
    // 关着的时候不显示节点池条件
    expect(screen.queryByRole('checkbox', { name: '日本 JP' })).toBeNull();
    await user.click(screen.getByRole('switch', { name: '自动包含节点' }));
    await user.click(screen.getByRole('checkbox', { name: '日本 JP' }));
    expect(await screen.findByText('命中 2 个节点')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '保存' }));

    expect(vi.mocked(createGroup)).toHaveBeenLastCalledWith({
      name: '日本手选',
      definition: { kind: 'manual', members: [], pool: { ...emptyPool(), regions: ['JP'] } },
    });

    // 再关掉：pool 回到 null，而不是留一个空条件（那表示「全部节点」）
    await user.click(screen.getByRole('switch', { name: '自动包含节点' }));
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(vi.mocked(createGroup)).toHaveBeenLastCalledWith({
      name: '日本手选',
      definition: { kind: 'manual', members: [], pool: null },
    });
  });

  it('lists pool nodes after the fixed members and hides skipped empty groups', async () => {
    const user = userEvent.setup();
    vi.mocked(getOrchestration).mockResolvedValue({
      ...model,
      groups: [
        ...model.groups,
        { id: 9, name: '火星', definition: { ...smartDef, pool: { ...smartDef.pool, regions: ['MARS'] } } },
        {
          id: 8,
          name: '节点选择',
          definition: {
            kind: 'manual',
            members: ['group:7', 'group:9', 'node:1', 'DIRECT'],
            pool: emptyPool(),
          },
        },
      ],
    });
    vi.mocked(getCompileStatus).mockResolvedValue({
      ...okStatus,
      appliedAt: 1,
      warnings: [{ location: { kind: 'group', id: 9 }, message: '智能组「火星」的节点池为空：地区 MARS，已跳过' }],
    });
    vi.mocked(previewPool).mockResolvedValue([1, 2, 3]);
    vi.mocked(getGroupSelections).mockResolvedValue({ 节点选择: '日本新加坡' });
    render(<OrchestrationPage summary="s" focus={{ kind: 'group', id: 8 }} onLocate={vi.fn()} />);

    const choices = await screen.findByRole('radiogroup', { name: '节点选择 当前使用的成员' });
    await within(choices).findByRole('radio', { name: '香港 01' });
    // 固定成员在前；「日本 东京 01」既是固定成员又命中节点池，只出现一次；空的「火星」不列出
    await waitFor(() => {
      expect(within(choices).getAllByRole('radio').map((r) => r.textContent)).toEqual([
        '日本新加坡',
        '日本 东京 01',
        '直连',
        '新加坡 01',
        '香港 01',
      ]);
    });
    expect(within(choices).getByRole('radio', { name: '日本新加坡' }).getAttribute('aria-checked')).toBe('true');

    await user.click(within(choices).getByRole('radio', { name: '香港 01' }));
    expect(vi.mocked(selectGroupMember)).toHaveBeenCalledWith(8, '香港 01');
  });

  it('offers the default template only while there are no groups and no rules', async () => {
    const user = userEvent.setup();
    vi.mocked(getOrchestration).mockResolvedValue({ ...model, groups: [] });
    vi.mocked(applyDefaultTemplate).mockResolvedValue({ groups: 5, rules: 5 });
    render(<OrchestrationPage summary="s" focus={null} onLocate={vi.fn()} />);

    const apply = await screen.findByRole('button', { name: '应用默认模板' });
    // 应用后回读到的编排不再为空
    vi.mocked(getOrchestration).mockResolvedValue(model);
    await user.click(apply);

    expect(vi.mocked(applyDefaultTemplate)).toHaveBeenCalledOnce();
    expect(await screen.findByRole('list', { name: '组列表' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '应用默认模板' })).toBeNull();
  });

  it('does not offer the default template when rules already exist', async () => {
    vi.mocked(getOrchestration).mockResolvedValue({
      ...model,
      groups: [],
      rules: [{ id: 1, ruleType: 'GEOSITE', payload: 'cn', target: 'DIRECT', noResolve: false, enabled: true }],
    });
    render(<OrchestrationPage summary="s" focus={null} onLocate={vi.fn()} />);

    expect(await screen.findByText(/还没有组/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '应用默认模板' })).toBeNull();
  });
});

describe('CompileStatusBar', () => {
  it('lists issues and locates them', async () => {
    const user = userEvent.setup();
    const onLocate = vi.fn();
    render(
      <CompileStatusBar
        status={{
          state: 'invalid',
          issues: [
            { location: { kind: 'group', id: 7 }, message: '智能组「火星」的节点池为空' },
            { location: { kind: 'rule', id: 3 }, message: '第 1 条规则指向的组已不存在' },
          ],
          warnings: [],
          appliedAt: null,
          pending: false,
        }}
        onLocate={onLocate}
      />,
    );

    const alert = screen.getByRole('alert');
    expect(within(alert).getByText(/2 个问题/)).toBeTruthy();
    await user.click(within(alert).getAllByRole('button', { name: '定位' })[1] as HTMLElement);
    expect(onLocate).toHaveBeenCalledWith({ kind: 'rule', id: 3 });
  });

  it('shows rejected message from the kernel', () => {
    render(
      <CompileStatusBar
        status={{
          state: 'rejected',
          issues: [{ location: { kind: 'override', id: null }, message: '内核拒绝了新配置：HTTP 400' }],
          warnings: [],
          appliedAt: null,
          pending: false,
        }}
        onLocate={vi.fn()}
      />,
    );
    expect(screen.getByRole('alert').textContent).toContain('内核拒绝了新配置：HTTP 400');
  });

  it('renders nothing before status is known', () => {
    const { container } = render(<CompileStatusBar status={null} onLocate={vi.fn()} />);
    expect(container.textContent).toBe('');
  });
});
