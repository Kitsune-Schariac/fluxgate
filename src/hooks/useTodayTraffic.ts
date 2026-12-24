import { useEffect, useState } from 'react';

import { getTrafficTrend } from '../lib/ipc';
import { rangeOf } from '../lib/stats';

/** 今天 0 点到现在的总流量（上下行合计）。读不到就不显示，不打扰首页 */
export function useTodayTraffic(): number | null {
  const [total, setTotal] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    const { from } = rangeOf('today', new Date());
    getTrafficTrend(from, Math.floor(Date.now() / 1000), 'hour')
      .then((points) => {
        if (!cancelled) setTotal(points.reduce((sum, p) => sum + p.upload + p.download, 0));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  return total;
}
