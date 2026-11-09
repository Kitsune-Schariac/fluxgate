import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createRule,
  getCompileStatus,
  getOrchestration,
  listNodes,
  listSubscriptions,
  moveRule,
  type Orchestration,
} from '../lib/ipc';
import { RulesPage } from './RulesPage';

const model: Orchestration = {
  groups: [{ id: 2, name: '代理', definition: { kind: 'manual', members: ['DIRECT'] } }],
  providers: [
    {
      id: 5,
      name: '广告',
      url: 'https://example.com/ads.yaml',
      behavior: 'domain',
      format: 'yaml',
      intervalSec: 86400,
      via: null,
    },
  ],
  rules: [
    { id: 1, ruleType: 'RULE-SET', payload: '5', target: 'REJECT', noResolve: false, enabled: true },
    { id: 2, ruleType: 'DOMAIN-SUFFIX', payload: 'google.com', target: 'group:2', noResolve: false, enabled: true },
  ],
  settings: {
    finalTarget: 'group:2',
    ipv6: false,
    dnsMode: 'fake-ip',
    overrideYaml: '',
    probeUrl: 'https://www.gstatic.com/generate_204',
    findProcess: true,
  },
};

vi.mock('../lib/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/ipc')>()),
  getOrchestration: vi.fn(),
  listNodes: vi.fn(),
  listSubscriptions: vi.fn(),
  onSubscriptionsChanged: vi.fn(() => Promise.resolve(() => undefined)),
  getCompileStatus: vi.fn(),
  onCompileStatus: vi.fn(() => Promise.resolve(() => undefined)),
  createRule: vi.fn(),
  moveRule: vi.fn(() => Promise.resolve()),
}));

describe('RulesPage', () => {
  beforeEach(() => {
    vi.mocked(getOrchestration).mockResolvedValue(model);
    vi.mocked(listNodes).mockResolvedValue([]);
    vi.mocked(listSubscriptions).mockResolvedValue([]);
    vi.mocked(getCompileStatus).mockResolvedValue({
      state: 'ok',
      issues: [],
      warnings: [],
      appliedAt: null,
      pending: false,
    });
  });

  it('lists rules in order with resolved names', async () => {
    render(<RulesPage summary="s" focus={null} onLocate={vi.fn()} />);
    const list = await screen.findByRole('list', { name: '规则列表' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows[0]?.textContent).toContain('广告');
    expect(rows[0]?.textContent).toContain('拒绝');
    expect(rows[1]?.textContent).toContain('google.com');
    expect(rows[1]?.textContent).toContain('代理');
    expect(screen.getByLabelText('没有命中任何规则的流量走')).toHaveProperty('value', 'group:2');
  });

  it('moves a rule down', async () => {
    const user = userEvent.setup();
    render(<RulesPage summary="s" focus={null} onLocate={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: '下移第 1 条规则' }));
    expect(vi.mocked(moveRule)).toHaveBeenCalledWith(1, 1);
  });

  it('adds a rule from the dialog', async () => {
    const user = userEvent.setup();
    vi.mocked(createRule).mockResolvedValue({
      id: 3,
      ruleType: 'DOMAIN-SUFFIX',
      payload: 'example.com',
      target: 'REJECT',
      noResolve: false,
      enabled: true,
    });
    render(<RulesPage summary="s" focus={null} onLocate={vi.fn()} />);

    await user.click(await screen.findByRole('button', { name: '新增规则' }));
    const dialog = screen.getByRole('dialog', { name: '新增规则' });
    await user.type(within(dialog).getByLabelText('匹配内容'), 'example.com');
    await user.selectOptions(within(dialog).getByLabelText('命中后走'), 'REJECT');
    await user.click(within(dialog).getByRole('button', { name: '保存' }));

    expect(vi.mocked(createRule)).toHaveBeenCalledWith({
      ruleType: 'DOMAIN-SUFFIX',
      payload: 'example.com',
      target: 'REJECT',
      noResolve: false,
      enabled: true,
    });
  });
});
