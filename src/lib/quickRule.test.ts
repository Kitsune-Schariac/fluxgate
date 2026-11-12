// 这个测试要读仓库里的 geo 数据文件，是 src/ 下唯一用到 Node API 的地方
/// <reference types="node" />
import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import type { Node, Subscription } from './ipc';
import { parseMatch, regionOptions, SERVICES } from './quickRule';

// 相对 vitest 的工作目录（仓库根）。这个文件由 `pnpm fetch-resources` 拉取，不进 git
const GEOSITE = 'resources/geosite.dat';

/** geosite.dat 是 protobuf：GeoSiteList { repeated GeoSite entry = 1 }，GeoSite 的第一个字段是分类名（string country_code = 1）。
 *  只扫出每个 entry 的分类名，域名列表整段跳过 */
function geositeCategories(data: Uint8Array): Set<string> {
  const names = new Set<string>();
  const decoder = new TextDecoder();
  let pos = 0;
  const varint = (): number => {
    let value = 0;
    for (let shift = 0; ; shift += 7) {
      const byte = data[pos];
      if (byte === undefined) throw new Error('geosite.dat 被截断');
      pos += 1;
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return value;
    }
  };
  while (pos < data.length) {
    if (varint() !== 0x0a) throw new Error('geosite.dat 顶层出现了不认识的字段');
    const size = varint();
    const end = pos + size;
    if (varint() !== 0x0a) throw new Error('geosite.dat 的条目不是以分类名开头');
    const length = varint();
    names.add(decoder.decode(data.subarray(pos, pos + length)).toLowerCase());
    pos = end;
  }
  return names;
}

describe('parseMatch', () => {
  it('extracts the host from a pasted url and drops the leading www', () => {
    expect(parseMatch('https://www.example.com/path?q=1#top')).toEqual({
      ok: true,
      ruleType: 'DOMAIN-SUFFIX',
      payload: 'example.com',
      noResolve: false,
    });
    expect(parseMatch('https://user:pw@Api.Example.com:8443/v1')).toMatchObject({ payload: 'api.example.com' });
  });

  it('accepts a bare domain with optional port or path', () => {
    expect(parseMatch('  Example.COM  ')).toMatchObject({ ok: true, payload: 'example.com' });
    expect(parseMatch('www.example.com')).toMatchObject({ payload: 'example.com' });
    expect(parseMatch('example.com:8080/a/b')).toMatchObject({ payload: 'example.com' });
    expect(parseMatch('example.com.')).toMatchObject({ payload: 'example.com' });
    // 只去掉 www，其他子域名原样保留
    expect(parseMatch('chat.openai.com')).toMatchObject({ payload: 'chat.openai.com' });
    expect(parseMatch('xn--fsqu00a.xn--0zwm56d')).toMatchObject({ ok: true });
  });

  it('turns an ipv4 address into a single-address rule that skips dns', () => {
    expect(parseMatch('8.8.8.8')).toEqual({ ok: true, ruleType: 'IP-CIDR', payload: '8.8.8.8/32', noResolve: true });
    expect(parseMatch('http://1.2.3.4:8080/')).toMatchObject({ ruleType: 'IP-CIDR', payload: '1.2.3.4/32' });
  });

  it('rejects input it cannot read as a domain or ipv4 address', () => {
    for (const input of ['', '   ', 'google', 'not a domain', '256.1.1.1', '1.2.3', 'http://[::1]/', 'exa_mple..com', '例子.com']) {
      expect(parseMatch(input).ok, input).toBe(false);
    }
  });
});

describe('regionOptions', () => {
  const sub = (id: number, enabled: boolean) => ({ id, enabled }) as Subscription;
  const node = (id: number, region: string | null, subscriptionId: number): Node => ({
    id,
    name: `n${id}`,
    type: 'ss',
    region,
    subscriptionId,
    subscriptionName: 's',
  });

  it('counts regions of enabled subscriptions, most nodes first', () => {
    const nodes = [
      node(1, 'US', 1),
      node(2, 'JP', 1),
      node(3, 'JP', 1),
      node(4, 'HK', 1),
      node(5, null, 1),
      // 停用订阅的节点不进内核，不能拿来当目标
      node(6, 'SG', 2),
      node(7, 'ZZ', 1),
    ];
    expect(regionOptions(nodes, [sub(1, true), sub(2, false)])).toEqual([
      { code: 'JP', name: '日本', count: 2 },
      { code: 'HK', name: '香港', count: 1 },
      { code: 'US', name: '美国', count: 1 },
      // 没有中文名的地区显示代码
      { code: 'ZZ', name: 'ZZ', count: 1 },
    ]);
  });

  it('is empty without nodes', () => {
    expect(regionOptions([], [])).toEqual([]);
  });
});

describe('SERVICES', () => {
  const categories = SERVICES.flatMap((group) => group.services.map((s) => s.geosite));

  it('has no duplicate or malformed category names', () => {
    expect(new Set(categories).size).toBe(categories.length);
    for (const name of categories) {
      // 与 Rust validate_rule 对 GEOSITE 的要求一致
      expect(name, name).toMatch(/^[a-z0-9_!@-]+$/);
    }
  });

  const missing = !existsSync(GEOSITE);
  if (missing) {
    console.warn(`${GEOSITE} 不存在，跳过服务清单与 geo 数据的对照；先运行 pnpm fetch-resources`);
  }

  // 分类名在数据里不存在时，内核会拒绝整份配置
  it.skipIf(missing)('only lists categories that exist in the bundled geosite.dat', () => {
    const known = geositeCategories(readFileSync(GEOSITE));
    expect(known.size).toBeGreaterThan(1000);
    expect(known.has('cn')).toBe(true);
    expect(categories.filter((name) => !known.has(name))).toEqual([]);
  });
});
