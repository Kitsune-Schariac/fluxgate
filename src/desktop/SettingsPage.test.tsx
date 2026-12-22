import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ToastProvider } from '../components/Toast';
import { useCoreStatus } from '../hooks/useCoreStatus';
import { useRouting } from '../hooks/useRouting';
import type { ThemeController } from '../hooks/useTheme';
import { useUpdate } from '../hooks/useUpdate';
import {
  configBackupDir,
  exportConfig,
  getCoreStatus,
  getRouting,
  importConfig,
  listNetworkInterfaces,
  pickExportPath,
  pickImportPath,
  updateCompilerSettings,
  updateCoreSettings,
  validateScore,
  type CompilerSettings,
  type CoreStatus,
  type NetworkInterfacesView,
  type Routing,
} from '../lib/ipc';
import { SettingsPage } from './SettingsPage';

const status: CoreStatus = {
  backend: 'user',
  core: { state: 'running', pid: 4242 },
  settings: { mode: 'rule', tun: false, allowLan: false, mixedPort: 17890, systemProxy: false },
  tunAvailable: false,
  error: null,
};

const theme: ThemeController = {
  preference: 'system',
  resolved: 'light',
  setPreference: vi.fn(),
  accent: { kind: 'preset', id: 'sea' },
  setAccent: vi.fn(),
};

const compilerSettings: CompilerSettings = {
  mainSubscriptionId: 1,
  ipv6: false,
  dnsMode: 'fake-ip',
  overrideYaml: '',
  probeUrl: 'https://www.gstatic.com/generate_204',
  findProcess: true,
  outboundInterface: null,
  engine: {
    takeover: true,
    score: 'fail_rate_1h * 1000 + latency_p50',
    intervalSec: 60,
    timeoutMs: 5000,
    select: { cooldownSec: 300, minImprovePct: 20, failSwitchAfter: 3, disconnectOnFailover: true },
  },
};

const routing: Routing = {
  source: { kind: 'airport', subscriptionId: 1, subscriptionName: '机场A', providesDns: false },
  groups: [],
  smartGroups: [],
  providers: [],
  baseRules: [],
  overrideRules: [],
  chains: [],
  settings: compilerSettings,
};

const networkInterfaces: NetworkInterfacesView = {
  detected: '以太网',
  interfaces: [
    { name: '以太网', description: 'Realtek PCIe GbE', up: true, hasDefaultRoute: true },
    { name: 'WLAN', description: 'WiFi 6', up: false, hasDefaultRoute: true },
  ],
};

vi.mock('../lib/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/ipc')>()),
  getCoreStatus: vi.fn(),
  onCoreStatus: vi.fn(() => Promise.resolve(() => undefined)),
  updateCoreSettings: vi.fn(),
  getRouting: vi.fn(),
  listNetworkInterfaces: vi.fn(() => Promise.resolve(networkInterfaces)),
  listNodes: vi.fn(() => Promise.resolve([])),
  listSubscriptions: vi.fn(() => Promise.resolve([])),
  onSubscriptionsChanged: vi.fn(() => Promise.resolve(() => undefined)),
  getCompileStatus: vi.fn(() =>
    Promise.resolve({ state: 'ok', issues: [], warnings: [], appliedAt: null, pending: false }),
  ),
  onCompileStatus: vi.fn(() => Promise.resolve(() => undefined)),
  updateCompilerSettings: vi.fn(),
  validateScore: vi.fn(() => Promise.resolve()),
  getAppInfo: vi.fn(() =>
    Promise.resolve({ version: '0.1.0', dataDir: 'D:/data', dbPath: 'D:/data/db', schemaVersion: 7, platform: 'windows' }),
  ),
  pickExportPath: vi.fn(),
  pickImportPath: vi.fn(),
  exportConfig: vi.fn(),
  importConfig: vi.fn(),
  configBackupDir: vi.fn(),
}));

// 对话框插件在 jsdom 里没有实现，页面只通过 ipc 层的封装调用它
vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn(),
  save: vi.fn(),
}));

// 设置页的核心状态由 App 顶层传入；测试里用真实的 hook 接上被 mock 的 ipc。
// 导入导出的成功 / 失败提示走 toast，所以一起挂上 Provider
function Harness() {
  const core = useCoreStatus();
  const update = useUpdate();
  const routing = useRouting();
  return (
    <ToastProvider>
      <SettingsPage theme={theme} core={core} update={update} routing={routing} focus={null} />
    </ToastProvider>
  );
}

vi.mock('@tauri-apps/plugin-autostart', () => ({
  isEnabled: vi.fn(() => Promise.resolve(false)),
  enable: vi.fn(() => Promise.resolve()),
  disable: vi.fn(() => Promise.resolve()),
}));

/** 端口输入框和它所在的表单（页面上还有别的保存按钮）。改过才有「保存」 */
async function portForm() {
  const input = await screen.findByRole('spinbutton', { name: '混合端口' });
  const form = input.closest('form');
  if (form === null) throw new Error('port input is not inside a form');
  return { input, save: () => within(form).queryByRole('button', { name: '保存' }) };
}

/** 智能切换表单：探测间隔与它所在表单里的「保存」 */
async function engineForm() {
  const interval = await screen.findByRole('spinbutton', { name: /探测间隔/ });
  const form = interval.closest('form');
  if (form === null) throw new Error('engine input is not inside a form');
  return { interval, save: within(form).getByRole('button', { name: '保存' }) };
}

describe('SettingsPage mixed port', () => {
  beforeEach(() => {
    vi.mocked(getCoreStatus).mockResolvedValue(status);
    vi.mocked(getRouting).mockResolvedValue(routing);
    vi.mocked(updateCoreSettings).mockReset();
  });

  it('saves a new port and shows what the backend applied', async () => {
    const user = userEvent.setup();
    vi.mocked(updateCoreSettings).mockResolvedValue({
      ...status,
      settings: { ...status.settings, mixedPort: 17891 },
    });
    render(<Harness />);

    const { input, save } = await portForm();
    expect(input).toHaveProperty('value', '17890');
    expect(save()).toBeNull();

    await user.clear(input);
    await user.type(input, '17891');
    await user.click(save() as HTMLElement);

    expect(vi.mocked(updateCoreSettings)).toHaveBeenCalledWith({ mixedPort: 17891 });
    const after = await portForm();
    expect(after.input).toHaveProperty('value', '17891');
    expect(after.save()).toBeNull();
  });

  it('keeps the draft when a port is rejected', async () => {
    const user = userEvent.setup();
    vi.mocked(updateCoreSettings).mockRejectedValue('端口 17892 已被其他程序占用，请换一个');
    render(<Harness />);

    const { input, save } = await portForm();
    await user.clear(input);
    await user.type(input, '17892');
    await user.click(save() as HTMLElement);

    // 原因由外壳弹提示（App.test.tsx）；草稿留着方便改，按钮可以再点
    expect(input).toHaveProperty('value', '17892');
    expect(save()).toHaveProperty('disabled', false);
  });

  it('does not submit a port outside the allowed range', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    const { input, save } = await portForm();
    await user.clear(input);
    await user.type(input, '80');
    await user.click(save() as HTMLElement);

    expect(vi.mocked(updateCoreSettings)).not.toHaveBeenCalled();
  });
});

describe('SettingsPage DNS mode', () => {
  beforeEach(() => {
    vi.mocked(getCoreStatus).mockResolvedValue(status);
    vi.mocked(updateCompilerSettings).mockReset();
    vi.mocked(updateCompilerSettings).mockImplementation((next) => Promise.resolve(next));
  });

  it('can be changed when the base has no DNS of its own', async () => {
    const user = userEvent.setup();
    vi.mocked(getRouting).mockResolvedValue(routing);
    render(<Harness />);

    const option = await screen.findByRole('radio', { name: 'redir-host' });
    expect(screen.getByText('只在 TUN 模式下生效')).toBeTruthy();
    await user.click(option);

    expect(vi.mocked(updateCompilerSettings)).toHaveBeenCalledWith({
      ...compilerSettings,
      dnsMode: 'redir-host',
    });
  });

  it('is disabled and says why when the airport provides DNS', async () => {
    vi.mocked(getRouting).mockResolvedValue({
      ...routing,
      source: { ...routing.source, providesDns: true },
    });
    render(<Harness />);

    const option = await screen.findByRole('radio', { name: 'redir-host' });
    expect(option).toHaveProperty('disabled', true);
    expect(screen.getByText(/主订阅「机场A」自带 DNS 配置/)).toBeTruthy();
  });
});

describe('SettingsPage engine', () => {
  beforeEach(() => {
    vi.mocked(getCoreStatus).mockResolvedValue(status);
    vi.mocked(getRouting).mockResolvedValue(routing);
    vi.mocked(updateCompilerSettings).mockReset();
    vi.mocked(updateCompilerSettings).mockImplementation((next) => Promise.resolve(next));
    vi.mocked(validateScore).mockReset();
    vi.mocked(validateScore).mockResolvedValue(undefined);
  });

  it('shows the current engine settings and saves a changed interval', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    const { interval, save } = await engineForm();
    expect(interval).toHaveProperty('value', '60');
    expect(screen.getByRole('textbox', { name: /打分表达式/ })).toHaveProperty(
      'value',
      'fail_rate_1h * 1000 + latency_p50',
    );
    expect(save).toHaveProperty('disabled', true);

    await user.clear(interval);
    await user.type(interval, '120');
    expect(save).toHaveProperty('disabled', false);
    await user.click(save);

    expect(vi.mocked(updateCompilerSettings)).toHaveBeenCalledWith({
      ...compilerSettings,
      engine: { ...compilerSettings.engine, intervalSec: 120 },
    });
  });

  it('saves the takeover switch and failover options', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await screen.findByRole('spinbutton', { name: /探测间隔/ });
    await user.click(screen.getByRole('switch', { name: '接管自动选择组' }));
    await user.click(screen.getByRole('switch', { name: '故障切换时断开旧连接' }));
    const { save } = await engineForm();
    await user.click(save);

    expect(vi.mocked(updateCompilerSettings)).toHaveBeenCalledWith({
      ...compilerSettings,
      engine: {
        ...compilerSettings.engine,
        takeover: false,
        select: { ...compilerSettings.engine.select, disconnectOnFailover: false },
      },
    });
  });

  it('validates the score expression on blur and keeps the form open', async () => {
    const user = userEvent.setup();
    vi.mocked(validateScore).mockRejectedValue('未知变量：latency_p99');
    render(<Harness />);

    const score = await screen.findByRole('textbox', { name: /打分表达式/ });
    await user.clear(score);
    await user.type(score, 'latency_p99');
    await user.tab();

    expect(vi.mocked(validateScore)).toHaveBeenCalledWith('latency_p99');
    expect((await screen.findByRole('alert')).textContent).toContain('未知变量：latency_p99');
    expect(vi.mocked(updateCompilerSettings)).not.toHaveBeenCalled();
  });

  it('shows why the backend rejected the engine settings', async () => {
    const user = userEvent.setup();
    vi.mocked(updateCompilerSettings).mockRejectedValue('探测间隔（秒）必须在 10 到 3600 之间');
    render(<Harness />);

    const { interval, save } = await engineForm();
    await user.clear(interval);
    await user.type(interval, '120');
    await user.click(save);

    expect((await screen.findByRole('alert')).textContent).toContain('必须在 10 到 3600 之间');
  });
});

describe('SettingsPage accent color', () => {
  beforeEach(() => {
    vi.mocked(getCoreStatus).mockResolvedValue(status);
    vi.mocked(getRouting).mockResolvedValue(routing);
    vi.mocked(theme.setAccent).mockReset();
  });

  it('marks the current preset and switches to another one', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    const group = screen.getByRole('radiogroup', { name: '强调色' });
    expect(within(group).getByRole('radio', { name: '海蓝' }).getAttribute('aria-checked')).toBe('true');
    await user.click(within(group).getByRole('radio', { name: '玫红' }));

    expect(theme.setAccent).toHaveBeenCalledWith({ kind: 'preset', id: 'rose' });
  });
});

describe('SettingsPage outbound interface', () => {
  beforeEach(() => {
    vi.mocked(getCoreStatus).mockResolvedValue(status);
    vi.mocked(getRouting).mockResolvedValue(routing);
    vi.mocked(listNetworkInterfaces).mockResolvedValue(networkInterfaces);
    vi.mocked(updateCompilerSettings).mockReset();
    vi.mocked(updateCompilerSettings).mockImplementation((next) => Promise.resolve(next));
  });

  it('shows auto-detected interface and saves manual selection', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    const select = await screen.findByRole('combobox', { name: 'TUN 出站网卡' });
    expect(select).toHaveProperty('value', '');
    expect(await screen.findByRole('option', { name: '自动（当前：以太网）' })).toBeTruthy();

    await user.selectOptions(select, '以太网');
    expect(vi.mocked(updateCompilerSettings)).toHaveBeenCalledWith({
      ...compilerSettings,
      outboundInterface: '以太网',
    });
  });

  it('keeps an unavailable saved interface option visible', async () => {
    vi.mocked(getRouting).mockResolvedValue({
      ...routing,
      settings: { ...compilerSettings, outboundInterface: 'USB 有线网卡' },
    });
    render(<Harness />);

    const select = await screen.findByRole('combobox', { name: 'TUN 出站网卡' });
    expect(select).toHaveProperty('value', 'USB 有线网卡');
    expect(screen.getByRole('option', { name: 'USB 有线网卡（当前不可用）' })).toBeTruthy();
  });
});

describe('SettingsPage config transfer', () => {
  beforeEach(() => {
    vi.mocked(getCoreStatus).mockResolvedValue(status);
    vi.mocked(getRouting).mockResolvedValue(routing);
    vi.mocked(pickExportPath).mockReset();
    vi.mocked(pickImportPath).mockReset();
    vi.mocked(exportConfig).mockReset();
    vi.mocked(importConfig).mockReset();
    vi.mocked(configBackupDir).mockReset();
    vi.mocked(configBackupDir).mockResolvedValue('D:/data/backups');
  });

  it('warns that the exported file contains tokens', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(await screen.findByRole('button', { name: '导出配置' }));
    const dialog = await screen.findByRole('dialog', { name: '导出配置' });
    expect(within(dialog).getByText(/等同于密码/)).toBeTruthy();

    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(vi.mocked(pickExportPath)).not.toHaveBeenCalled();
  });

  it('exports to the path chosen in the save dialog', async () => {
    const user = userEvent.setup();
    vi.mocked(pickExportPath).mockResolvedValue('D:/out.json');
    vi.mocked(exportConfig).mockResolvedValue(undefined);
    render(<Harness />);

    await user.click(await screen.findByRole('button', { name: '导出配置' }));
    const dialog = await screen.findByRole('dialog', { name: '导出配置' });
    await user.click(within(dialog).getByRole('button', { name: '选择保存位置' }));

    expect(vi.mocked(exportConfig)).toHaveBeenCalledWith('D:/out.json');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('says what import replaces and where the backup goes', async () => {
    const user = userEvent.setup();
    vi.mocked(pickImportPath).mockResolvedValue('D:/in.json');
    render(<Harness />);

    await user.click(await screen.findByRole('button', { name: '导入配置' }));
    const dialog = await screen.findByRole('dialog', { name: '导入配置' });
    expect(within(dialog).getByText(/整体替换/)).toBeTruthy();
    expect(within(dialog).getByText('D:/data/backups')).toBeTruthy();
    // 点了确认才真正导入
    expect(vi.mocked(importConfig)).not.toHaveBeenCalled();
  });

  it('lists failed refreshes and unresolved refs after import', async () => {
    const user = userEvent.setup();
    vi.mocked(pickImportPath).mockResolvedValue('D:/in.json');
    vi.mocked(importConfig).mockResolvedValue({
      subscriptions: 2,
      overrideRules: 3,
      smartGroups: 1,
      nodeFronts: 1,
      refreshFailed: [{ name: '机场A', reason: '连接失败：请求超时' }],
      unresolved: [{ source: 'rule', owner: '规则 #1 DOMAIN-SUFFIX example.com', node: '日本 01' }],
      warnings: [],
      backupPath: 'D:/data/backups/config-1797665131.json',
    });
    render(<Harness />);

    await user.click(await screen.findByRole('button', { name: '导入配置' }));
    const confirm = await screen.findByRole('dialog', { name: '导入配置' });
    await user.click(within(confirm).getByRole('button', { name: '导入' }));

    const report = await screen.findByRole('dialog', { name: '导入完成' });
    expect(within(report).getByText(/已导入 2 个订阅/)).toBeTruthy();
    expect(within(report).getByText(/这些节点暂时没找到/)).toBeTruthy();
    expect(within(report).getByText('日本 01')).toBeTruthy();
    expect(within(report).getByText(/机场A/)).toBeTruthy();
    expect(within(report).getByText(/请求超时/)).toBeTruthy();
    expect(within(report).getByText(/config-1797665131\.json/)).toBeTruthy();
  });

  it('closes the confirm dialog and toasts the backend error when import fails', async () => {
    const user = userEvent.setup();
    vi.mocked(pickImportPath).mockResolvedValue('D:/in.json');
    vi.mocked(importConfig).mockRejectedValue('不是 FluxGate 配置文件');
    render(<Harness />);

    await user.click(await screen.findByRole('button', { name: '导入配置' }));
    const confirm = await screen.findByRole('dialog', { name: '导入配置' });
    await user.click(within(confirm).getByRole('button', { name: '导入' }));

    expect((await screen.findByRole('alert')).textContent).toContain('不是 FluxGate 配置文件');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });
});
