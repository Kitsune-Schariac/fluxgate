import { regionName } from './subscription';

// 内核配置里的协议名全是小写，界面上按各自的惯用写法
const PROTOCOL_NAMES: Readonly<Record<string, string>> = {
  ss: 'SS',
  ssr: 'SSR',
  vmess: 'VMess',
  vless: 'VLESS',
  trojan: 'Trojan',
  hysteria: 'Hysteria',
  hysteria2: 'Hysteria2',
  tuic: 'TUIC',
  anytls: 'AnyTLS',
  wireguard: 'WireGuard',
  snell: 'Snell',
  http: 'HTTP',
  socks5: 'SOCKS5',
  ssh: 'SSH',
};

export function protocolName(type: string): string {
  return PROTOCOL_NAMES[type] ?? type;
}

/** 按名称、地区中文名或地区码找节点；空关键字全都匹配。地区码要整个写对，免得「s」把 US、SG 全带出来 */
export function matchNode(query: string, name: string, region: string | null): boolean {
  const q = query.trim().toLowerCase();
  if (q === '' || name.toLowerCase().includes(q)) return true;
  return region !== null && (region.toLowerCase() === q || regionName(region).includes(q));
}
