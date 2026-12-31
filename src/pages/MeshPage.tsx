import { Eye, EyeOff } from 'lucide-react';
import { useId, useState } from 'react';

import { Field } from '../components/Field';
import { Panel } from '../components/Panel';
import { Switch } from '../components/Switch';
import type { CoreStatusController } from '../hooks/useCoreStatus';
import { useMesh } from '../hooks/useMesh';
import type { MeshSettings, MeshStatus } from '../lib/ipc';
import { IS_ANDROID } from '../lib/platform';
import { ICON_BUTTON, INPUT, PRIMARY_BUTTON } from '../lib/styles';

const STATUS: Record<MeshStatus['state'], { text: string; tone: string }> = {
  disabled: { text: '未启用', tone: 'tag' },
  offline: { text: IS_ANDROID ? '等待 VPN 连接' : '内核未运行', tone: 'tag' },
  connecting: { text: '连接中', tone: 'tag tag-main' },
  connected: { text: '已连接', tone: 'tag tag-ok' },
  failed: { text: '连接失败', tone: 'tag tag-bad' },
};

type NetworkFields = Pick<MeshSettings, 'server' | 'networkName' | 'networkSecret' | 'virtualIp'>;

const fieldsOf = ({ server, networkName, networkSecret, virtualIp }: MeshSettings): NetworkFields => ({
  server,
  networkName,
  networkSecret,
  virtualIp,
});

/**
 * 给没填过地址的设备挑一个。每台设备不能相同，又没连上、问不到别的设备用了哪些，只能随机；
 * 前面几个留给服务器和手填的设备，254 之后是广播地址。
 */
const randomIp = () => `100.100.77.${String(10 + Math.floor(Math.random() * 245))}`;

/** 组网：桌面和手机共用一页，外层的标题和滚动由各自的外壳给 */
export function MeshPage({ core }: { core: CoreStatusController }) {
  const { view, loadError, busy, saveError, save } = useMesh();
  // 没改过就是 null，跟着后端走；保存成功后清掉，显示规整过的值
  const [draft, setDraft] = useState<NetworkFields | null>(null);
  const [suggestedIp] = useState(randomIp);
  const [revealed, setRevealed] = useState(false);
  const secretId = useId();

  if (view === null) {
    return loadError === null ? (
      <p className="text-fg-muted">正在读取…</p>
    ) : (
      <p role="alert" className="text-danger">
        读取组网设置失败：{loadError}
      </p>
    );
  }

  const { settings, status } = view;
  const saved = fieldsOf(settings);
  const initial = saved.virtualIp === '' ? { ...saved, virtualIp: suggestedIp } : saved;
  const fields = draft ?? initial;
  const dirty = JSON.stringify(fields) !== JSON.stringify(initial);
  const edit = (patch: Partial<NetworkFields>) => {
    setDraft({ ...fields, ...patch });
  };
  const saveFields = async (enabled: boolean) => {
    if (await save({ ...settings, ...fields, enabled })) setDraft(null);
  };
  const { text, tone } = STATUS[status.state];
  // 后端只接受私有地址和共享地址。Windows 系统代理会绕过前者，按已生效的地址判断。
  const shared = settings.virtualIp.startsWith('100.');
  const viaProxy = shared && core.status?.settings.systemProxy;

  return (
    <div className="flex flex-col gap-3">
      <section className="card flex flex-col gap-3">
        <div className="flex items-center gap-3">
          <h2 className="font-semibold">组网</h2>
          <span role="status" className={tone}>
            {text}
          </span>
          <span className="flex-1" />
          <Switch
            label="组网"
            checked={settings.enabled}
            disabled={busy}
            onChange={(enabled) => {
              // 填完直接开：没保存的内容一起存。关的时候不动草稿，免得填错的内容挡着关不掉
              if (enabled) void saveFields(true);
              else void save({ ...settings, enabled: false });
            }}
          />
        </div>
        {status.state === 'failed' && (
          <p role="alert" className="break-words text-danger select-text">
            {status.reason}
          </p>
        )}
        {settings.virtualIp !== '' && (
          <dl className="flex items-baseline justify-between gap-3 border-t border-rule pt-3">
            <dt className="text-fg-muted">本机虚拟 IP</dt>
            <dd className="font-semibold select-text">{settings.virtualIp.split('/')[0]}</dd>
          </dl>
        )}
        {!IS_ANDROID && status.state === 'connected' && core.status?.settings.tun === false && (
          <div className="flex items-center gap-3 border-t border-rule pt-3">
            <p className={`min-w-0 flex-1 ${viaProxy ? 'text-fg-muted' : 'text-warn'}`}>
              {viaProxy
                ? '浏览器等跟随系统代理的应用可访问组网设备，其他应用需开启 TUN'
                : shared
                  ? '开启系统代理后，浏览器等应用可访问组网设备。其他应用需开启 TUN'
                  : '系统代理会绕过此网段，请开启 TUN 访问组网设备'}
            </p>
            {core.status.tunAvailable && (
              <button
                type="button"
                className="btn"
                disabled={core.busy}
                onClick={() => {
                  core.update({ tun: true });
                }}
              >
                打开 TUN
              </button>
            )}
          </div>
        )}
      </section>

      <section className="card flex items-center gap-4">
        <div className="min-w-0 flex-1">
          <h2 className="font-semibold">允许被其他设备访问</h2>
          <p className="mt-1 text-xs text-fg-muted">
            {IS_ANDROID
              ? '打开后，组网里的设备能连到这台手机的所有端口，包括只对本机开放的。熄屏后保持在线，更费电'
              : '打开后，组网里的设备能连到这台电脑的所有端口，包括只对本机开放的'}
          </p>
        </div>
        <Switch
          label="允许被其他设备访问"
          checked={settings.allowAccess}
          disabled={busy}
          onChange={(allowAccess) => {
            void save({ ...settings, allowAccess });
          }}
        />
      </section>

      <Panel title="网络">
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void saveFields(settings.enabled);
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="服务器">
              <input
                className={INPUT}
                placeholder="tcp://example.com:11010"
                inputMode="url"
                autoCapitalize="none"
                spellCheck={false}
                value={fields.server}
                onChange={(e) => {
                  edit({ server: e.target.value });
                }}
              />
            </Field>
            <Field label="本机虚拟 IP（每台设备不能相同）">
              <input
                className={INPUT}
                placeholder="100.100.77.3"
                autoCapitalize="none"
                spellCheck={false}
                value={fields.virtualIp}
                onChange={(e) => {
                  edit({ virtualIp: e.target.value });
                }}
              />
            </Field>
            <Field label="网络名">
              <input
                className={INPUT}
                autoCapitalize="none"
                spellCheck={false}
                value={fields.networkName}
                onChange={(e) => {
                  edit({ networkName: e.target.value });
                }}
              />
            </Field>
            {/* 不用 Field：整块是 <label> 的话，点「显示」会被当成点输入框 */}
            <div className="flex flex-col gap-1">
              <label htmlFor={secretId}>网络密钥</label>
              <div className="flex gap-1">
                <input
                  id={secretId}
                  className={INPUT}
                  type={revealed ? 'text' : 'password'}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={fields.networkSecret}
                  onChange={(e) => {
                    edit({ networkSecret: e.target.value });
                  }}
                />
                <button
                  type="button"
                  className={ICON_BUTTON}
                  aria-label={revealed ? '隐藏网络密钥' : '显示网络密钥'}
                  onClick={() => {
                    setRevealed(!revealed);
                  }}
                >
                  {revealed ? <EyeOff aria-hidden size={16} /> : <Eye aria-hidden size={16} />}
                </button>
              </div>
            </div>
          </div>
          {saveError !== null && (
            <p role="alert" className="text-danger">
              {saveError}
            </p>
          )}
          <button type="submit" className={`${PRIMARY_BUTTON} self-end`} disabled={!dirty || busy}>
            保存
          </button>
        </form>
      </Panel>
    </div>
  );
}
