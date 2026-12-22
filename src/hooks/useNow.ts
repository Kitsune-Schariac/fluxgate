import { useEffect, useState } from 'react';

/** 当前 Unix 秒，每分钟刷新一次，让「5 分钟前」「剩 N 天」跟着走。 */
export function useNow(): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const timer = window.setInterval(() => {
      setNow(Math.floor(Date.now() / 1000));
    }, 60_000);
    return () => {
      window.clearInterval(timer);
    };
  }, []);
  return now;
}
