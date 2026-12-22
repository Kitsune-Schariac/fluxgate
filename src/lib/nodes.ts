import { regionName } from './subscription';

/** 按名称、地区中文名或地区码找节点；空关键字全都匹配。地区码要整个写对，免得「s」把 US、SG 全带出来 */
export function matchNode(query: string, name: string, region: string | null): boolean {
  const q = query.trim().toLowerCase();
  if (q === '' || name.toLowerCase().includes(q)) return true;
  return region !== null && (region.toLowerCase() === q || regionName(region).includes(q));
}
