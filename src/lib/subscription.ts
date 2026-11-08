// 订阅页用到的纯展示逻辑：流量、到期、相对时间、地区名、更新间隔。不引用 React，配有单测。

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const;

/** 1024 进制，保留到最多一位小数：1536 → "1.5 KB"，0 → "0 B" */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const rounded = value >= 100 || unit === 0 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${String(rounded)} ${UNITS[unit] ?? 'B'}`;
}

export interface Usage {
  used: number;
  total: number;
  /** 0–1，总量未知或为 0 时为 null */
  ratio: number | null;
}

/** userinfo 里上传、下载、总量都可能缺；一个都没有就不显示流量 */
export function usageOf(sub: {
  upload: number | null;
  download: number | null;
  total: number | null;
}): Usage | null {
  if (sub.upload === null && sub.download === null && sub.total === null) return null;
  const used = (sub.upload ?? 0) + (sub.download ?? 0);
  const total = sub.total ?? 0;
  return { used, total, ratio: total > 0 ? Math.min(used / total, 1) : null };
}

const DAY = 24 * 60 * 60;
const DAY_MIN = 24 * 60;

/** 到期描述。`now` 为 Unix 秒，按本地时区显示日期 */
export function expireText(expireAt: number, now: number): string {
  const date = new Date(expireAt * 1000);
  const ymd = [
    String(date.getFullYear()),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
  if (expireAt <= now) return `${ymd} 已过期`;
  const days = Math.floor((expireAt - now) / DAY);
  return days === 0 ? `${ymd} 到期（不足 1 天）` : `${ymd} 到期（剩 ${String(days)} 天）`;
}

/** 「刚刚」「5 分钟前」「3 小时前」「2 天前」 */
export function relativeTime(at: number, now: number): string {
  const diff = Math.max(0, now - at);
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${String(Math.floor(diff / 60))} 分钟前`;
  if (diff < DAY) return `${String(Math.floor(diff / 3600))} 小时前`;
  return `${String(Math.floor(diff / DAY))} 天前`;
}

/** 自动更新的可选间隔（分钟）。0 = 不自动更新 */
export const INTERVAL_OPTIONS: readonly number[] = [0, 360, 720, 1440, 2880, 10080];

export function intervalText(minutes: number): string {
  if (minutes <= 0) return '不自动更新';
  if (minutes % DAY_MIN === 0) {
    const days = minutes / DAY_MIN;
    return days === 7 ? '每周' : `每 ${String(days)} 天`;
  }
  if (minutes % 60 === 0) return `每 ${String(minutes / 60)} 小时`;
  return `每 ${String(minutes)} 分钟`;
}

// 与 src-tauri/src/subscription/region.rs 能识别出的代码对应；识别结果不在表里时直接显示代码
const REGION_NAMES: Readonly<Record<string, string>> = {
  HK: '香港',
  TW: '台湾',
  JP: '日本',
  SG: '新加坡',
  US: '美国',
  KR: '韩国',
  GB: '英国',
  DE: '德国',
  FR: '法国',
  NL: '荷兰',
  CA: '加拿大',
  AU: '澳大利亚',
  RU: '俄罗斯',
  IN: '印度',
  TR: '土耳其',
  MY: '马来西亚',
  TH: '泰国',
  VN: '越南',
  PH: '菲律宾',
  ID: '印度尼西亚',
  MO: '澳门',
  BR: '巴西',
  AR: '阿根廷',
  CL: '智利',
  MX: '墨西哥',
  AE: '阿联酋',
  IL: '以色列',
  IT: '意大利',
  ES: '西班牙',
  CH: '瑞士',
  SE: '瑞典',
  FI: '芬兰',
  NO: '挪威',
  DK: '丹麦',
  PL: '波兰',
  IE: '爱尔兰',
  UA: '乌克兰',
  KZ: '哈萨克斯坦',
  NZ: '新西兰',
  ZA: '南非',
  NG: '尼日利亚',
  EG: '埃及',
  SA: '沙特阿拉伯',
  PK: '巴基斯坦',
  BD: '孟加拉国',
  KH: '柬埔寨',
  MN: '蒙古',
  AT: '奥地利',
  BE: '比利时',
  PT: '葡萄牙',
  CZ: '捷克',
  HU: '匈牙利',
  RO: '罗马尼亚',
  GR: '希腊',
  IS: '冰岛',
  PE: '秘鲁',
  CO: '哥伦比亚',
  CN: '中国大陆',
};

export function regionName(code: string | null): string {
  if (code === null) return '未识别';
  return REGION_NAMES[code] ?? code;
}

/** 订阅卡片上只显示主机名：完整 URL 里通常带 token，不在界面上铺开 */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
