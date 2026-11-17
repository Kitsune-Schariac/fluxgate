import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  getSmartGroupStatus,
  listSwitchEvents,
  onEngineGroupUpdated,
  type NodeEval,
  type SmartGroupStatus,
  type SwitchEvent,
} from '../../lib/ipc';
import { SmartRuntimePanel } from './SmartRuntimePanel';

vi.mock('../../lib/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/ipc')>()),
  getSmartGroupStatus: vi.fn(),
  listSwitchEvents: vi.fn(),
  onEngineGroupUpdated: vi.fn(),
}));

function node(nodeId: number, name: string, status: NodeEval['status'], score: number | null): NodeEval {
  return {
    nodeId,
    name,
    status,
    score,
    metrics: {
      latencyLast: 120,
      latencyP50: 110,
      latencyAvg: 115,
      jitter: 8,
      failRate10m: 0,
      failRate1h: 0.05,
      samples1h: status === 'noData' ? 0 : 60,
      consecutiveFails: status === 'down' ? 3 : 0,
    },
  };
}

const running: SmartGroupStatus = {
  state: 'running',
  current: '日本 01',
  lastDecisionAt: null,
  error: null,
  nodes: [node(1, '新加坡 01', 'down', 900), node(2, '日本 01', 'ok', 160), node(3, '日本 02', 'noData', null)],
};

const events: SwitchEvent[] = [
  {
    id: 1,
    switchedAt: 1_700_000_000,
    fromNode: '新加坡 01',
    toNode: '日本 01',
    reason: 'failover',
    snapshot: {
      score: 'fail_rate_1h * 1000 + latency_p50',
      select: { cooldownSec: 300, minImprovePct: 20, failSwitchAfter: 3, disconnectOnFailover: true },
      nodes: [node(1, '新加坡 01', 'down', 900), node(2, '日本 01', 'ok', 160)],
    },
  },
];

describe('SmartRuntimePanel', () => {
  let pushUpdate: (groupName: string) => void = () => undefined;

  beforeEach(() => {
    vi.mocked(getSmartGroupStatus).mockResolvedValue(running);
    vi.mocked(listSwitchEvents).mockResolvedValue(events);
    vi.mocked(onEngineGroupUpdated).mockImplementation((handler) => {
      pushUpdate = handler;
      return Promise.resolve(() => undefined);
    });
  });

  it('shows the current node first-class and ranks available nodes before failed ones', async () => {
    render(<SmartRuntimePanel groupName="自动选择" />);

    const table = await screen.findByRole('table');
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((r) => within(r).getAllByRole('cell')[0]?.textContent)).toEqual([
      '当前日本 01',
      '新加坡 01',
      '日本 02',
    ]);
    expect(rows[0]?.getAttribute('aria-current')).toBe('true');
    expect(within(rows[1] as HTMLElement).getByText('故障')).toBeTruthy();
    expect(within(rows[2] as HTMLElement).getByText('无数据')).toBeTruthy();
    expect(vi.mocked(listSwitchEvents)).toHaveBeenCalledWith('自动选择', 50);
    expect(vi.mocked(getSmartGroupStatus)).toHaveBeenCalledWith('自动选择');
  });

  it('expands a switch record into its score snapshot', async () => {
    const user = userEvent.setup();
    render(<SmartRuntimePanel groupName="自动选择" />);

    const history = await screen.findByRole('region', { name: '切换历史' });
    const toggle = within(history).getByRole('button', { name: /故障切换/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await user.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(within(history).getByText('fail_rate_1h * 1000 + latency_p50')).toBeTruthy();
    expect(within(history).getByRole('table')).toBeTruthy();
  });

  it('flags all-down state and reloads when the engine reports this group', async () => {
    render(<SmartRuntimePanel groupName="自动选择" />);
    await screen.findByRole('table');

    vi.mocked(getSmartGroupStatus).mockResolvedValue({ ...running, state: 'allDown' });
    // 别的组的更新不触发重读
    pushUpdate('节点选择');
    pushUpdate('自动选择');

    expect(await screen.findByText('全部不可用，暂不切换')).toBeTruthy();
    expect(vi.mocked(getSmartGroupStatus)).toHaveBeenCalledTimes(2);
  });
});
