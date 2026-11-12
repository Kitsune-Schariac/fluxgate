import type { CompilerSettings } from '../lib/ipc';

interface RoutingModeNoticeProps {
  settings: CompilerSettings;
}

export function RoutingModeNotice({ settings }: RoutingModeNoticeProps) {
  if (settings.routingMode !== 'managed') return null;

  return (
    <div
      role="status"
      className="mb-4 rounded-lg border border-accent/40 bg-accent-soft px-4 py-2.5 text-sm text-accent-fg"
    >
      当前使用机场托管配置，机场提供的规则、规则集和代理组正在生效。本页的 FluxGate 自定义内容会在切换回自定义模式后生效。
    </div>
  );
}
