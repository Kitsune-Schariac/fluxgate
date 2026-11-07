//! 内核崩溃后的退避拉起策略（父任务 design.md §3）：1s、2s、4s……封顶 30s；
//! 60 秒窗口内连续失败 5 次就放弃，进入故障状态，等用户手动启动。纯状态机，时间由调用方传入。

use std::collections::VecDeque;
use std::time::{Duration, Instant};

pub const WINDOW: Duration = Duration::from_secs(60);
pub const MAX_FAILURES_IN_WINDOW: usize = 5;
// 按现在的阈值（窗口内最多失败 4 次仍重试），实际最长等待是 8s；封顶留作阈值调整后的保险
const MAX_DELAY: Duration = Duration::from_secs(30);

#[derive(Debug, PartialEq, Eq)]
pub enum Decision {
    Retry { attempt: u32, delay: Duration },
    GiveUp { failures: usize },
}

#[derive(Debug, Default)]
pub struct Backoff {
    failures: VecDeque<Instant>,
}

impl Backoff {
    /// 记录一次异常退出。`uptime` 是这次进程存活的时长：活过一个窗口说明此前是稳定的，旧的失败记录清零。
    pub fn on_failure(&mut self, now: Instant, uptime: Duration) -> Decision {
        if uptime >= WINDOW {
            self.failures.clear();
        }
        self.failures.push_back(now);
        while let Some(first) = self.failures.front() {
            if now.duration_since(*first) > WINDOW {
                self.failures.pop_front();
            } else {
                break;
            }
        }

        let count = self.failures.len();
        if count >= MAX_FAILURES_IN_WINDOW {
            return Decision::GiveUp { failures: count };
        }
        // count 从 1 开始：第 1 次等 1s，第 2 次 2s，第 3 次 4s……
        let exp = u32::try_from(count - 1).unwrap_or(u32::MAX).min(16);
        let delay = Duration::from_secs(1u64 << exp).min(MAX_DELAY);
        Decision::Retry {
            attempt: u32::try_from(count).unwrap_or(u32::MAX),
            delay,
        }
    }

    /// 用户手动启动 / 重启时清零。
    pub fn reset(&mut self) {
        self.failures.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const QUICK: Duration = Duration::from_millis(200);

    #[test]
    fn delays_double_and_gives_up_after_five_fast_failures() {
        let mut b = Backoff::default();
        let t0 = Instant::now();
        let mut now = t0;
        let mut delays = Vec::new();
        for _ in 0..4 {
            match b.on_failure(now, QUICK) {
                Decision::Retry { delay, .. } => {
                    delays.push(delay.as_secs());
                    now += delay + QUICK;
                }
                Decision::GiveUp { .. } => panic!("gave up too early"),
            }
        }
        assert_eq!(delays, [1, 2, 4, 8]);
        assert_eq!(b.on_failure(now, QUICK), Decision::GiveUp { failures: 5 });
    }

    #[test]
    fn attempt_counts_from_one() {
        let mut b = Backoff::default();
        assert_eq!(
            b.on_failure(Instant::now(), QUICK),
            Decision::Retry {
                attempt: 1,
                delay: Duration::from_secs(1)
            }
        );
    }

    #[test]
    fn failures_older_than_window_are_forgotten() {
        let mut b = Backoff::default();
        let t0 = Instant::now();
        for i in 0..4 {
            let _ = b.on_failure(t0 + Duration::from_secs(i), QUICK);
        }
        // 第 5 次失败发生在第一次的 61 秒之后：窗口里只剩 4 次，继续重试
        let decision = b.on_failure(t0 + Duration::from_secs(61), QUICK);
        assert!(
            matches!(decision, Decision::Retry { attempt: 4, .. }),
            "{decision:?}"
        );
    }

    #[test]
    fn stable_run_resets_history() {
        let mut b = Backoff::default();
        let t0 = Instant::now();
        for i in 0..4 {
            let _ = b.on_failure(t0 + Duration::from_secs(i), QUICK);
        }
        let decision = b.on_failure(t0 + Duration::from_secs(10), WINDOW);
        assert_eq!(
            decision,
            Decision::Retry {
                attempt: 1,
                delay: Duration::from_secs(1)
            }
        );
    }

    #[test]
    fn reset_clears_failures() {
        let mut b = Backoff::default();
        let t0 = Instant::now();
        for i in 0..4 {
            let _ = b.on_failure(t0 + Duration::from_secs(i), QUICK);
        }
        b.reset();
        assert!(matches!(
            b.on_failure(t0 + Duration::from_secs(5), QUICK),
            Decision::Retry { attempt: 1, .. }
        ));
    }
}
