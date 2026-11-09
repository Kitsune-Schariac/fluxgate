//! 探测单位的样本缓冲区与指标计算（本任务 design.md §3.3）。纯函数，时间一律由调用方传入（Unix 秒）。

use std::collections::VecDeque;

use serde::Serialize;

/// 缓冲区与大部分指标的窗口。
pub const WINDOW_SECS: i64 = 3600;
const RECENT_SECS: i64 = 600;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Sample {
    pub at: i64,
    /// 毫秒；None = 失败
    pub delay: Option<u32>,
}

/// 一个探测单位最近 1 小时的样本。按时间弹出而不是固定条数：间隔可变时，按条数会让窗口时长漂移。
#[derive(Debug, Default)]
pub struct Ring {
    samples: VecDeque<Sample>,
    /// 连续失败数单独计：它不受窗口限制，样本被弹出后也不能丢
    consecutive_fails: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Metrics {
    pub latency_last: f64,
    pub latency_p50: f64,
    pub latency_avg: f64,
    pub jitter: f64,
    pub fail_rate_10m: f64,
    pub fail_rate_1h: f64,
    pub samples_1h: u32,
    pub consecutive_fails: u32,
}

impl Metrics {
    /// 与 `compiler::score::VARIABLES` 同序，直接喂给打分作用域。
    pub fn values(&self) -> [f64; 8] {
        [
            self.latency_last,
            self.latency_p50,
            self.latency_avg,
            self.jitter,
            self.fail_rate_10m,
            self.fail_rate_1h,
            f64::from(self.samples_1h),
            f64::from(self.consecutive_fails),
        ]
    }
}

impl Ring {
    /// 用库里读回的样本（按时间升序）重建缓冲区。
    pub fn restore(samples: impl IntoIterator<Item = Sample>, now: i64) -> Self {
        let mut ring = Self::default();
        for s in samples {
            ring.push(s, now);
        }
        ring
    }

    pub fn push(&mut self, sample: Sample, now: i64) {
        self.consecutive_fails = match sample.delay {
            Some(_) => 0,
            None => self.consecutive_fails.saturating_add(1),
        };
        self.samples.push_back(sample);
        self.prune(now);
    }

    pub fn prune(&mut self, now: i64) {
        while self
            .samples
            .front()
            .is_some_and(|s| now - s.at >= WINDOW_SECS)
        {
            self.samples.pop_front();
        }
    }

    pub fn last_at(&self) -> Option<i64> {
        self.samples.back().map(|s| s.at)
    }

    /// 计算指标。`timeout_ms` 是 1 小时内没有成功样本时延迟类指标的取值：
    /// 用有限的超时值而不是无穷大，避免 `inf * 0` 在用户公式里算出 NaN，又天然排在正常节点后面。
    pub fn metrics(&self, now: i64, timeout_ms: u32) -> Metrics {
        let window: Vec<&Sample> = self
            .samples
            .iter()
            .filter(|s| now - s.at < WINDOW_SECS)
            .collect();
        let delays: Vec<f64> = window
            .iter()
            .filter_map(|s| s.delay.map(f64::from))
            .collect();
        let timeout = f64::from(timeout_ms);

        let latency_last = delays.last().copied().unwrap_or(timeout);
        let latency_avg = if delays.is_empty() {
            timeout
        } else {
            delays.iter().sum::<f64>() / delays.len() as f64
        };
        let latency_p50 = {
            let mut sorted = delays.clone();
            sorted.sort_by(f64::total_cmp);
            let n = sorted.len();
            match n {
                0 => timeout,
                _ if n % 2 == 1 => sorted[n / 2],
                _ => (sorted[n / 2 - 1] + sorted[n / 2]) / 2.0,
            }
        };
        let jitter = if delays.len() < 2 {
            0.0
        } else {
            delays.windows(2).map(|w| (w[1] - w[0]).abs()).sum::<f64>() / (delays.len() - 1) as f64
        };

        let fail_rate = |samples: &[&&Sample]| -> Option<f64> {
            if samples.is_empty() {
                return None;
            }
            let fails = samples.iter().filter(|s| s.delay.is_none()).count();
            Some(fails as f64 / samples.len() as f64)
        };
        let all: Vec<&&Sample> = window.iter().collect();
        let recent: Vec<&&Sample> = window.iter().filter(|s| now - s.at < RECENT_SECS).collect();
        let fail_rate_1h = fail_rate(&all).unwrap_or(0.0);
        // 10 分钟内没有样本（长间隔的组）时退回 1 小时的失败率，而不是假装 0% 失败
        let fail_rate_10m = fail_rate(&recent).unwrap_or(fail_rate_1h);

        Metrics {
            latency_last,
            latency_p50,
            latency_avg,
            jitter,
            fail_rate_10m,
            fail_rate_1h,
            samples_1h: u32::try_from(window.len()).unwrap_or(u32::MAX),
            consecutive_fails: self.consecutive_fails,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok(at: i64, delay: u32) -> Sample {
        Sample {
            at,
            delay: Some(delay),
        }
    }

    fn fail(at: i64) -> Sample {
        Sample { at, delay: None }
    }

    #[test]
    fn window_keeps_samples_younger_than_one_hour() {
        let now = 10_000;
        let ring = Ring::restore([ok(now - 3600, 999), ok(now - 3599, 100)], now);
        let m = ring.metrics(now, 5000);
        assert_eq!(m.samples_1h, 1);
        assert_eq!(m.latency_p50, 100.0);
    }

    #[test]
    fn median_handles_odd_and_even_counts() {
        let now = 1000;
        let odd = Ring::restore([ok(1, 300), ok(2, 100), ok(3, 200)], now);
        assert_eq!(odd.metrics(now, 5000).latency_p50, 200.0);
        let even = Ring::restore([ok(1, 100), ok(2, 400), ok(3, 200), ok(4, 300)], now);
        assert_eq!(even.metrics(now, 5000).latency_p50, 250.0);
    }

    #[test]
    fn latency_falls_back_to_timeout_without_successes() {
        let now = 1000;
        let ring = Ring::restore([fail(990), fail(995)], now);
        let m = ring.metrics(now, 4000);
        assert_eq!(m.latency_last, 4000.0);
        assert_eq!(m.latency_p50, 4000.0);
        assert_eq!(m.latency_avg, 4000.0);
        assert_eq!(m.jitter, 0.0);
        assert_eq!(m.fail_rate_1h, 1.0);
        assert_eq!(m.consecutive_fails, 2);
    }

    #[test]
    fn computes_average_jitter_and_last_success() {
        let now = 1000;
        let ring = Ring::restore([ok(900, 100), ok(910, 140), fail(920), ok(930, 120)], now);
        let m = ring.metrics(now, 5000);
        assert_eq!(m.latency_last, 120.0);
        assert_eq!(m.latency_avg, 120.0);
        // |140-100| 与 |120-140| 的平均；失败样本不参与
        assert_eq!(m.jitter, 30.0);
        assert_eq!(m.fail_rate_1h, 0.25);
        assert_eq!(m.consecutive_fails, 0);
    }

    #[test]
    fn fail_rate_10m_only_counts_recent_samples_and_falls_back_to_1h() {
        let now = 10_000;
        let ring = Ring::restore([fail(now - 1800), fail(now - 1200), ok(now - 60, 100)], now);
        let m = ring.metrics(now, 5000);
        assert_eq!(m.fail_rate_10m, 0.0);
        assert!((m.fail_rate_1h - 2.0 / 3.0).abs() < 1e-9);

        let sparse = Ring::restore([fail(now - 1800), ok(now - 1200, 100)], now);
        assert_eq!(sparse.metrics(now, 5000).fail_rate_10m, 0.5);
    }

    #[test]
    fn consecutive_fails_survive_pruning() {
        let mut ring = Ring::default();
        ring.push(fail(0), 0);
        ring.push(fail(1800), 1800);
        // 第一条失败已出窗口，但连续失败数仍是 3
        ring.push(fail(3700), 3700);
        let m = ring.metrics(3700, 5000);
        assert_eq!(m.samples_1h, 2);
        assert_eq!(m.consecutive_fails, 3);
        ring.push(ok(3710, 80), 3710);
        assert_eq!(ring.metrics(3710, 5000).consecutive_fails, 0);
    }

    #[test]
    fn values_follow_score_variable_order() {
        let m = Metrics {
            latency_last: 1.0,
            latency_p50: 2.0,
            latency_avg: 3.0,
            jitter: 4.0,
            fail_rate_10m: 5.0,
            fail_rate_1h: 6.0,
            samples_1h: 7,
            consecutive_fails: 8,
        };
        assert_eq!(m.values(), [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0]);
        assert_eq!(crate::compiler::score::VARIABLES.len(), 8);
    }
}
