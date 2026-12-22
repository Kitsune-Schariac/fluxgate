// 订阅的三个对话框：添加、编辑、删除。桌面和手机的订阅页共用
import { useId, useState, type SyntheticEvent } from 'react';

import { Field } from '../../components/Field';
import { DialogActions, Modal } from '../../components/Modal';
import { SegmentedControl, type SegmentOption } from '../../components/SegmentedControl';
import {
  addLocalSubscription,
  addRemoteSubscription,
  deleteSubscription,
  editSubscription,
  errorMessage,
  replaceLocalContent,
  type Subscription,
  type SubscriptionPatch,
} from '../../lib/ipc';
import { CONTROL, INPUT } from '../../lib/styles';
import { INTERVAL_OPTIONS, intervalText } from '../../lib/subscription';

const DEFAULT_INTERVAL_MIN = 1440;

interface RemoteFormValue {
  url: string;
  name: string;
  userAgent: string;
  viaProxy: boolean;
  intervalMin: number;
}

const FETCH_OPTIONS: readonly SegmentOption<'direct' | 'proxy'>[] = [
  { value: 'direct', label: '直连' },
  { value: 'proxy', label: '经代理' },
];

function RemoteFields({
  value,
  onChange,
  disabled,
  nameHint,
}: {
  value: RemoteFormValue;
  onChange: (patch: Partial<RemoteFormValue>) => void;
  disabled: boolean;
  nameHint?: string;
}) {
  const fetchLabelId = useId();
  // 已保存的间隔不在预设里时（旧版本或手改），也要能显示出来
  const intervals = INTERVAL_OPTIONS.includes(value.intervalMin)
    ? INTERVAL_OPTIONS
    : [...INTERVAL_OPTIONS, value.intervalMin].sort((a, b) => a - b);

  return (
    <>
      <Field label="订阅链接">
        <input
          required
          type="url"
          className={INPUT}
          placeholder="https://"
          value={value.url}
          disabled={disabled}
          onChange={(e) => {
            onChange({ url: e.target.value });
          }}
        />
      </Field>
      <Field label="名称" hint={nameHint}>
        <input
          className={INPUT}
          value={value.name}
          disabled={disabled}
          onChange={(e) => {
            onChange({ name: e.target.value });
          }}
        />
      </Field>
      <div className="flex flex-wrap items-end gap-4">
        <div className="flex flex-col gap-1">
          <span id={fetchLabelId} className="text-sm">
            拉取方式
          </span>
          <SegmentedControl
            labelledBy={fetchLabelId}
            options={FETCH_OPTIONS}
            value={value.viaProxy ? 'proxy' : 'direct'}
            disabled={disabled}
            onChange={(next) => {
              onChange({ viaProxy: next === 'proxy' });
            }}
          />
        </div>
        <Field label="自动更新">
          <select
            className={CONTROL}
            value={value.intervalMin}
            disabled={disabled}
            onChange={(e) => {
              onChange({ intervalMin: Number(e.target.value) });
            }}
          >
            {intervals.map((minutes) => (
              <option key={minutes} value={minutes}>
                {intervalText(minutes)}
              </option>
            ))}
          </select>
        </Field>
      </div>
      {value.viaProxy && (
        <p className="text-xs text-fg-muted">
          经 FluxGate 自己的混合端口拉取，需要内核正在运行；直连拉不到订阅时再选它。
        </p>
      )}
      <Field label="User-Agent" hint="部分机场按 UA 返回不同格式，一般保持默认即可">
        <input
          className={[INPUT, 'font-mono text-xs'].join(' ')}
          placeholder="clash.meta"
          value={value.userAgent}
          disabled={disabled}
          onChange={(e) => {
            onChange({ userAgent: e.target.value });
          }}
        />
      </Field>
    </>
  );
}

const ADD_MODES: readonly SegmentOption<'remote' | 'local'>[] = [
  { value: 'remote', label: '订阅链接' },
  { value: 'local', label: '粘贴内容' },
];

const CONTENT_HINT = '支持 Clash/mihomo YAML，或每行一条 ss / vmess / vless / trojan / hysteria2 / tuic 分享链接（可整体 Base64）';

export function AddDialog({
  initialUrl,
  onClose,
  onDone,
}: {
  /** 在订阅页粘贴链接打开时带进来 */
  initialUrl: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const [mode, setMode] = useState<'remote' | 'local'>('remote');
  const [remote, setRemote] = useState<RemoteFormValue>({
    url: initialUrl,
    name: '',
    userAgent: '',
    viaProxy: false,
    intervalMin: DEFAULT_INTERVAL_MIN,
  });
  const [localName, setLocalName] = useState('');
  const [content, setContent] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const modeLabelId = useId();

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const request =
      mode === 'remote'
        ? addRemoteSubscription({
            url: remote.url.trim(),
            name: remote.name.trim() || undefined,
            userAgent: remote.userAgent.trim() || undefined,
            viaProxy: remote.viaProxy,
            intervalMin: remote.intervalMin,
          })
        : addLocalSubscription({ name: localName.trim() || undefined, content });
    request.then(onDone, (err: unknown) => {
      setError(errorMessage(err));
      setBusy(false);
    });
  };

  return (
    <Modal title="添加订阅" busy={busy} onClose={onClose}>
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <div className="flex items-center gap-3">
          <span id={modeLabelId} className="sr-only">
            来源
          </span>
          <SegmentedControl
            labelledBy={modeLabelId}
            options={ADD_MODES}
            value={mode}
            disabled={busy}
            onChange={(next) => {
              setMode(next);
              setError(null);
            }}
          />
        </div>
        {mode === 'remote' ? (
          <RemoteFields
            value={remote}
            disabled={busy}
            nameHint="留空则使用订阅提供的名称"
            onChange={(patch) => {
              setRemote((prev) => ({ ...prev, ...patch }));
            }}
          />
        ) : (
          <>
            <Field label="名称">
              <input
                className={INPUT}
                placeholder="本地订阅"
                value={localName}
                disabled={busy}
                onChange={(e) => {
                  setLocalName(e.target.value);
                }}
              />
            </Field>
            <Field label="内容" hint={CONTENT_HINT}>
              <textarea
                required
                rows={8}
                className={[INPUT, 'h-auto py-2 font-mono text-xs'].join(' ')}
                value={content}
                disabled={busy}
                onChange={(e) => {
                  setContent(e.target.value);
                }}
              />
            </Field>
          </>
        )}
        <DialogActions
          busy={busy}
          busyText={mode === 'remote' ? '正在拉取…' : '正在解析…'}
          submitText="添加"
          error={error}
          onClose={onClose}
        />
      </form>
    </Modal>
  );
}

export function EditDialog({
  sub,
  onClose,
  onDone,
}: {
  sub: Subscription;
  onClose: () => void;
  onDone: () => void;
}) {
  const [remote, setRemote] = useState<RemoteFormValue>({
    url: sub.url ?? '',
    name: sub.name,
    userAgent: sub.userAgent,
    viaProxy: sub.viaProxy,
    intervalMin: sub.intervalMin,
  });
  const [localName, setLocalName] = useState(sub.name);
  const [content, setContent] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    // 只提交改过的字段
    const patch: SubscriptionPatch = {};
    if (sub.kind === 'remote') {
      if (remote.name.trim() !== sub.name) patch.name = remote.name.trim();
      if (remote.url.trim() !== sub.url) patch.url = remote.url.trim();
      if (remote.userAgent.trim() !== sub.userAgent) patch.userAgent = remote.userAgent.trim();
      if (remote.viaProxy !== sub.viaProxy) patch.viaProxy = remote.viaProxy;
      if (remote.intervalMin !== sub.intervalMin) patch.intervalMin = remote.intervalMin;
    } else if (localName.trim() !== sub.name) {
      patch.name = localName.trim();
    }
    const replace = sub.kind === 'local' && content.trim() !== '';
    editSubscription(sub.id, patch)
      .then(() => (replace ? replaceLocalContent(sub.id, content) : undefined))
      .then(onDone, (err: unknown) => {
        setError(errorMessage(err));
        setBusy(false);
      });
  };

  return (
    <Modal title={`编辑「${sub.name}」`} busy={busy} onClose={onClose}>
      <form className="flex flex-col gap-3" onSubmit={submit}>
        {sub.kind === 'remote' ? (
          <RemoteFields
            value={remote}
            disabled={busy}
            onChange={(patch) => {
              setRemote((prev) => ({ ...prev, ...patch }));
            }}
          />
        ) : (
          <>
            <Field label="名称">
              <input
                required
                className={INPUT}
                value={localName}
                disabled={busy}
                onChange={(e) => {
                  setLocalName(e.target.value);
                }}
              />
            </Field>
            <Field label="替换内容" hint={`留空则保留现有节点。${CONTENT_HINT}`}>
              <textarea
                rows={8}
                className={[INPUT, 'h-auto py-2 font-mono text-xs'].join(' ')}
                value={content}
                disabled={busy}
                onChange={(e) => {
                  setContent(e.target.value);
                }}
              />
            </Field>
          </>
        )}
        <DialogActions
          busy={busy}
          busyText="正在保存…"
          submitText="保存"
          error={error}
          onClose={onClose}
        />
      </form>
    </Modal>
  );
}

export function DeleteDialog({
  sub,
  onClose,
  onDone,
}: {
  sub: Subscription;
  onClose: () => void;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    deleteSubscription(sub.id).then(onDone, (err: unknown) => {
      setError(errorMessage(err));
      setBusy(false);
    });
  };

  return (
    <Modal title="删除订阅" busy={busy} onClose={onClose}>
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <p className="text-sm">
          确定删除「{sub.name}」吗？它的 {sub.nodeCount} 个节点会一起删除，此操作无法撤销。
        </p>
        <DialogActions
          busy={busy}
          busyText="正在删除…"
          submitText="删除"
          error={error}
          onClose={onClose}
          danger
        />
      </form>
    </Modal>
  );
}
