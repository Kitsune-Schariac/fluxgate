//! 打分与切换决策（本任务 design.md §4）。纯函数：输入当前选择、各节点指标、策略和时间，输出「不动 / 切到谁、为什么」。

use rhai::{AST, Dynamic, Engine};
use serde::Serialize;

use super::metrics::Metrics;
use crate::compiler::Select;
use crate::compiler::score;

/// 预编译好的打分表达式。每次计划变化编译一次，之后对每个节点只求值。
pub struct Scorer {
    engine: Engine,
    ast: AST,
}

impl Scorer {
    pub fn new(expr: &str) -> Result<Self, String> {
        let engine = score::engine();
        // 作用域只用来让严格变量模式认识这 8 个名字，值无所谓
        let scope = score::scope(&[0.0; 8]);
        let ast = engine
            .compile_expression_with_scope(&scope, expr)
            .map_err(|e| format!("打分表达式有误：{e}"))?;
        Ok(Self { engine, ast })
    }

    /// 结果不是有限数字（报错、非数字、NaN、±inf）一律返回 None，节点按「计算出错」处理。
    pub fn score(&self, metrics: &Metrics) -> Option<f64> {
        let mut scope = score::scope(&metrics.values());
        let value: Dynamic = self
            .engine
            .eval_ast_with_scope(&mut scope, &self.ast)
            .ok()?;
        let value = if value.is_float() {
            value.as_float().ok()?
        } else if value.is_int() {
            value.as_int().ok()? as f64
        } else {
            return None;
        };
        value.is_finite().then_some(value)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum NodeStatus {
    Ok,
    Down,
    NoData,
    ScoreError,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeEval {
    pub node_id: i64,
    pub name: String,
    pub status: NodeStatus,
    /// 越小越好；无数据或计算出错时为 None
    pub score: Option<f64>,
    pub metrics: Metrics,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum GroupState {
    Running,
    ColdStart,
    AllDown,
    ScoreError,
    CoreStopped,
    /// 不在当前计划里：编排还没成功下发过
    Inactive,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Reason {
    Initial,
    Failover,
    Unavailable,
    Better,
}

impl Reason {
    pub fn as_str(self) -> &'static str {
        match self {
            Reason::Initial => "initial",
            Reason::Failover => "failover",
            Reason::Unavailable => "unavailable",
            Reason::Better => "better",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "initial" => Reason::Initial,
            "failover" => Reason::Failover,
            "unavailable" => Reason::Unavailable,
            "better" => Reason::Better,
            _ => return None,
        })
    }
}

/// 给池里每个节点定状态和分数。`nodes` 按池内顺序，决策里分数并列时靠它取靠前的。
pub fn evaluate(
    scorer: &Scorer,
    nodes: Vec<(i64, String, Metrics)>,
    fail_switch_after: u32,
) -> Vec<NodeEval> {
    nodes
        .into_iter()
        .map(|(node_id, name, metrics)| {
            if metrics.samples_1h == 0 {
                return NodeEval {
                    node_id,
                    name,
                    status: NodeStatus::NoData,
                    score: None,
                    metrics,
                };
            }
            // 故障节点也算分，只为界面上能看到；它不会被选为候选
            let score = scorer.score(&metrics);
            let status = if metrics.consecutive_fails >= fail_switch_after {
                NodeStatus::Down
            } else if score.is_none() {
                NodeStatus::ScoreError
            } else {
                NodeStatus::Ok
            };
            NodeEval {
                node_id,
                name,
                status,
                score,
                metrics,
            }
        })
        .collect()
}

pub struct Input<'a> {
    pub now: i64,
    /// 该组在引擎里出现的时间（引擎启动或组新建）
    pub since: i64,
    pub interval_sec: u32,
    /// 内核当前选中的成员名
    pub current: Option<&'a str>,
    pub nodes: &'a [NodeEval],
    pub select: &'a Select,
    /// 该组上一次切换的时间；None = 从未切换过
    pub last_switch_at: Option<i64>,
    /// 只在当前节点故障或不可用时切换（智能组的每组参数）
    pub failover_only: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    Stay(GroupState),
    /// `to` 是 `nodes` 里的下标
    Switch {
        to: usize,
        reason: Reason,
    },
}

pub fn decide(input: &Input<'_>) -> Decision {
    let nodes = input.nodes;

    // 冷启动：还有节点没探测过，且等待未满一个间隔。满了就不再等，没数据的按「无数据」处理
    if input.now - input.since < i64::from(input.interval_sec)
        && nodes.iter().any(|n| n.status == NodeStatus::NoData)
    {
        return Decision::Stay(GroupState::ColdStart);
    }

    // 最优候选：可用节点里分数最小的；并列取池内靠前的（结果确定，测试可复现）
    let best = nodes
        .iter()
        .enumerate()
        .filter(|(_, n)| n.status == NodeStatus::Ok)
        .filter_map(|(i, n)| n.score.map(|s| (i, s)))
        .fold(None::<(usize, f64)>, |acc, (i, s)| match acc {
            Some((_, best)) if best <= s => acc,
            _ => Some((i, s)),
        });
    let Some((best, best_score)) = best else {
        // 没有候选时绝不切换：全部失败多半是本机断网或测速地址挂了，在坏节点之间切来切去没有意义
        let state = if nodes.iter().any(|n| n.status == NodeStatus::ScoreError) {
            GroupState::ScoreError
        } else {
            GroupState::AllDown
        };
        return Decision::Stay(state);
    };

    let current = input
        .current
        .and_then(|c| nodes.iter().position(|n| n.name == c));
    let Some(current) = current else {
        // 内核加载配置时默认选池里第一个，那只是排列顺序；从未切换过就算首次选择
        let reason = if input.last_switch_at.is_none() {
            Reason::Initial
        } else {
            Reason::Unavailable
        };
        return Decision::Switch { to: best, reason };
    };
    if current == best {
        return Decision::Stay(GroupState::Running);
    }

    let cur = &nodes[current];
    let reason = match cur.status {
        // 故障与说不清好坏的情况都不受冷却限制：留着它没有依据
        NodeStatus::Down => Some(Reason::Failover),
        NodeStatus::NoData | NodeStatus::ScoreError => Some(Reason::Unavailable),
        NodeStatus::Ok => match (input.last_switch_at, cur.score) {
            (None, _) => Some(Reason::Initial),
            // 当前节点好好的就不动：换出口本身有代价（AI 一类服务会因为出口 IP 变了触发风控）。
            // 故障切走后原节点恢复了也不切回去，否则又是一次没必要的换出口
            (Some(_), Some(_)) if input.failover_only => None,
            (Some(last), Some(cur_score)) => {
                let cooled = input.now.saturating_sub(last) >= i64::from(input.select.cooldown_sec);
                // 以 |当前分| 为基准：用户写出负分时，「变差」不会被算成「改善」
                let margin = cur_score.abs() * f64::from(input.select.min_improve_pct) / 100.0;
                (cooled && cur_score - best_score > margin).then_some(Reason::Better)
            }
            (Some(_), None) => Some(Reason::Unavailable),
        },
    };
    match reason {
        Some(reason) => Decision::Switch { to: best, reason },
        None => Decision::Stay(GroupState::Running),
    }
}

#[cfg(test)]
mod tests {
    use super::super::metrics::{Ring, Sample};
    use super::*;

    const TIMEOUT: u32 = 5000;

    fn select(cooldown_sec: u32, min_improve_pct: u32, fail_switch_after: u32) -> Select {
        Select {
            cooldown_sec,
            min_improve_pct,
            fail_switch_after,
            disconnect_on_failover: true,
        }
    }

    fn eval(name: &str, status: NodeStatus, score: Option<f64>) -> NodeEval {
        NodeEval {
            node_id: 0,
            name: name.into(),
            status,
            score,
            metrics: Ring::default().metrics(0, TIMEOUT),
        }
    }

    fn input<'a>(
        current: Option<&'a str>,
        nodes: &'a [NodeEval],
        select: &'a Select,
        last_switch_at: Option<i64>,
    ) -> Input<'a> {
        Input {
            now: 10_000,
            since: 0,
            interval_sec: 60,
            current,
            nodes,
            select,
            last_switch_at,
            failover_only: false,
        }
    }

    // ---- 打分 ----

    #[test]
    fn scorer_rejects_non_finite_and_errors() {
        let m = Ring::restore(
            [Sample {
                at: 0,
                delay: Some(100),
            }],
            0,
        )
        .metrics(0, TIMEOUT);
        assert_eq!(
            Scorer::new("latency_p50 + 1").expect("ok").score(&m),
            Some(101.0)
        );
        // 整数结果也接受
        assert_eq!(Scorer::new("3").expect("ok").score(&m), Some(3.0));
        assert_eq!(
            Scorer::new("latency_p50 / 0.0").expect("ok").score(&m),
            None
        );
        assert_eq!(Scorer::new("0.0 / 0.0").expect("ok").score(&m), None);
        assert_eq!(Scorer::new("1 / 0").expect("ok").score(&m), None);
        assert_eq!(
            Scorer::new("latency_p50 > 1.0").expect("ok").score(&m),
            None
        );
        assert!(Scorer::new("latency_p05").is_err());
    }

    #[test]
    fn evaluate_assigns_status_by_data_failures_and_score() {
        let scorer =
            Scorer::new("if latency_p50 > 1000.0 { 1 / 0 } else { latency_p50 }").expect("ok");
        let metrics = |delays: &[Option<u32>]| {
            Ring::restore(
                delays.iter().enumerate().map(|(i, d)| Sample {
                    at: i as i64,
                    delay: *d,
                }),
                10,
            )
            .metrics(10, TIMEOUT)
        };
        let out = evaluate(
            &scorer,
            vec![
                (1, "ok".into(), metrics(&[Some(100)])),
                (2, "down".into(), metrics(&[Some(100), None, None, None])),
                (3, "none".into(), metrics(&[])),
                (4, "err".into(), metrics(&[Some(2000)])),
            ],
            3,
        );
        let statuses: Vec<_> = out.iter().map(|n| n.status).collect();
        assert_eq!(
            statuses,
            [
                NodeStatus::Ok,
                NodeStatus::Down,
                NodeStatus::NoData,
                NodeStatus::ScoreError
            ]
        );
        assert_eq!(out[1].score, Some(100.0), "down nodes still show a score");
        assert_eq!(out[2].score, None);
    }

    // ---- 规则（表驱动）----

    #[test]
    fn cold_start_waits_for_one_interval() {
        let nodes = [
            eval("a", NodeStatus::Ok, Some(1.0)),
            eval("b", NodeStatus::NoData, None),
        ];
        let s = select(300, 20, 3);
        let mut i = input(None, &nodes, &s, None);
        i.since = i.now - 30;
        assert_eq!(decide(&i), Decision::Stay(GroupState::ColdStart));
        i.since = i.now - 60;
        assert_eq!(
            decide(&i),
            Decision::Switch {
                to: 0,
                reason: Reason::Initial
            }
        );
    }

    #[test]
    fn no_candidate_never_switches() {
        let s = select(0, 0, 3);
        let down = [
            eval("a", NodeStatus::Down, Some(1.0)),
            eval("b", NodeStatus::Down, Some(2.0)),
        ];
        assert_eq!(
            decide(&input(Some("a"), &down, &s, Some(0))),
            Decision::Stay(GroupState::AllDown)
        );
        let err = [
            eval("a", NodeStatus::Down, None),
            eval("b", NodeStatus::ScoreError, None),
        ];
        assert_eq!(
            decide(&input(Some("a"), &err, &s, Some(0))),
            Decision::Stay(GroupState::ScoreError)
        );
    }

    #[test]
    fn current_outside_pool_switches_immediately() {
        let nodes = [
            eval("a", NodeStatus::Ok, Some(2.0)),
            eval("b", NodeStatus::Ok, Some(1.0)),
        ];
        let s = select(300, 20, 3);
        let now = 10_000;
        assert_eq!(
            decide(&input(Some("gone"), &nodes, &s, None)),
            Decision::Switch {
                to: 1,
                reason: Reason::Initial
            }
        );
        // 刚切过也立即切：当前选择已不在池里
        assert_eq!(
            decide(&input(None, &nodes, &s, Some(now - 1))),
            Decision::Switch {
                to: 1,
                reason: Reason::Unavailable
            }
        );
    }

    #[test]
    fn first_decision_ignores_cooldown_and_improvement() {
        let nodes = [
            eval("a", NodeStatus::Ok, Some(100.0)),
            eval("b", NodeStatus::Ok, Some(99.0)),
        ];
        let s = select(300, 20, 3);
        assert_eq!(
            decide(&input(Some("a"), &nodes, &s, None)),
            Decision::Switch {
                to: 1,
                reason: Reason::Initial
            }
        );
    }

    #[test]
    fn failover_and_unknown_current_ignore_cooldown() {
        let s = select(300, 20, 3);
        let just_now = Some(10_000 - 1);
        for (status, reason) in [
            (NodeStatus::Down, Reason::Failover),
            (NodeStatus::NoData, Reason::Unavailable),
            (NodeStatus::ScoreError, Reason::Unavailable),
        ] {
            let nodes = [
                eval("a", status, Some(1.0)),
                eval("b", NodeStatus::Ok, Some(50.0)),
            ];
            assert_eq!(
                decide(&input(Some("a"), &nodes, &s, just_now)),
                Decision::Switch { to: 1, reason },
                "{status:?}"
            );
        }
    }

    #[test]
    fn better_needs_cooldown_and_min_improvement() {
        let s = select(300, 20, 3);
        let now = 10_000;
        let nodes = [
            eval("a", NodeStatus::Ok, Some(100.0)),
            eval("b", NodeStatus::Ok, Some(70.0)),
        ];
        // 冷却未过
        assert_eq!(
            decide(&input(Some("a"), &nodes, &s, Some(now - 299))),
            Decision::Stay(GroupState::Running)
        );
        // 冷却已过，改善 30% > 20%
        assert_eq!(
            decide(&input(Some("a"), &nodes, &s, Some(now - 300))),
            Decision::Switch {
                to: 1,
                reason: Reason::Better
            }
        );
        // 改善正好 20% 不够（要求「超过」）
        let edge = [
            eval("a", NodeStatus::Ok, Some(100.0)),
            eval("b", NodeStatus::Ok, Some(80.0)),
        ];
        assert_eq!(
            decide(&input(Some("a"), &edge, &s, Some(0))),
            Decision::Stay(GroupState::Running)
        );
    }

    #[test]
    fn failover_only_never_switches_for_a_better_score() {
        // 冷却 0、改善门槛 0：不开「只在故障时切换」的话一定会换
        let s = select(0, 0, 3);
        let nodes = [
            eval("a", NodeStatus::Ok, Some(100.0)),
            eval("b", NodeStatus::Ok, Some(10.0)),
        ];
        fn failover_only<'a>(
            current: Option<&'a str>,
            nodes: &'a [NodeEval],
            select: &'a Select,
            last_switch_at: Option<i64>,
        ) -> Input<'a> {
            Input {
                failover_only: true,
                ..input(current, nodes, select, last_switch_at)
            }
        }
        assert_eq!(
            decide(&input(Some("a"), &nodes, &s, Some(0))),
            Decision::Switch {
                to: 1,
                reason: Reason::Better
            }
        );
        assert_eq!(
            decide(&failover_only(Some("a"), &nodes, &s, Some(0))),
            Decision::Stay(GroupState::Running)
        );
        // 首次选择照常选最优：内核默认选的只是排列上的第一个
        assert_eq!(
            decide(&failover_only(Some("a"), &nodes, &s, None)),
            Decision::Switch {
                to: 1,
                reason: Reason::Initial
            }
        );
        // 当前节点不在池里、故障、说不清好坏，都照常切
        assert_eq!(
            decide(&failover_only(Some("x"), &nodes, &s, Some(0))),
            Decision::Switch {
                to: 1,
                reason: Reason::Unavailable
            }
        );
        for (status, reason) in [
            (NodeStatus::Down, Reason::Failover),
            (NodeStatus::NoData, Reason::Unavailable),
            (NodeStatus::ScoreError, Reason::Unavailable),
        ] {
            let nodes = [
                eval("a", status, Some(1.0)),
                eval("b", NodeStatus::Ok, Some(50.0)),
            ];
            assert_eq!(
                decide(&failover_only(Some("a"), &nodes, &s, Some(9_999))),
                Decision::Switch { to: 1, reason },
                "{status:?}"
            );
        }
    }

    #[test]
    fn negative_and_zero_scores_use_absolute_baseline() {
        let s = select(0, 20, 3);
        // -100 → -110 只改善了 10%，不切
        let small = [
            eval("a", NodeStatus::Ok, Some(-100.0)),
            eval("b", NodeStatus::Ok, Some(-110.0)),
        ];
        assert_eq!(
            decide(&input(Some("a"), &small, &s, Some(0))),
            Decision::Stay(GroupState::Running)
        );
        let big = [
            eval("a", NodeStatus::Ok, Some(-100.0)),
            eval("b", NodeStatus::Ok, Some(-130.0)),
        ];
        assert!(matches!(
            decide(&input(Some("a"), &big, &s, Some(0))),
            Decision::Switch {
                to: 1,
                reason: Reason::Better
            }
        ));
        let zero = [
            eval("a", NodeStatus::Ok, Some(0.0)),
            eval("b", NodeStatus::Ok, Some(-0.5)),
        ];
        assert!(matches!(
            decide(&input(Some("a"), &zero, &s, Some(0))),
            Decision::Switch { to: 1, .. }
        ));
    }

    #[test]
    fn ties_pick_earlier_node_and_do_not_switch() {
        let s = select(0, 0, 3);
        let nodes = [
            eval("a", NodeStatus::Ok, Some(5.0)),
            eval("b", NodeStatus::Ok, Some(5.0)),
        ];
        assert_eq!(
            decide(&input(None, &nodes, &s, None)),
            Decision::Switch {
                to: 0,
                reason: Reason::Initial
            }
        );
        assert_eq!(
            decide(&input(Some("b"), &nodes, &s, Some(0))),
            Decision::Stay(GroupState::Running),
            "equal score is not an improvement"
        );
    }

    // ---- 模拟序列：假时钟逐个间隔推进，喂探测结果，记录切换 ----

    struct Sim {
        names: Vec<&'static str>,
        rings: Vec<Ring>,
        scorer: Scorer,
        select: Select,
        interval: u32,
        current: Option<usize>,
        last_switch: Option<i64>,
        failover_only: bool,
        switches: Vec<(i64, &'static str, Reason)>,
        states: Vec<GroupState>,
    }

    impl Sim {
        fn new(names: &[&'static str], expr: &str, select: Select, interval: u32) -> Self {
            Self {
                names: names.to_vec(),
                rings: names.iter().map(|_| Ring::default()).collect(),
                scorer: Scorer::new(expr).expect("expr"),
                select,
                interval,
                current: None,
                last_switch: None,
                failover_only: false,
                switches: Vec::new(),
                states: Vec::new(),
            }
        }

        /// 在 `now` 时刻各节点给出一个探测结果，然后决策一次。
        fn step(&mut self, now: i64, results: &[Option<u32>]) {
            for (ring, delay) in self.rings.iter_mut().zip(results) {
                ring.push(
                    Sample {
                        at: now,
                        delay: *delay,
                    },
                    now,
                );
            }
            let nodes = evaluate(
                &self.scorer,
                self.names
                    .iter()
                    .zip(&self.rings)
                    .map(|(n, r)| (0, (*n).to_owned(), r.metrics(now, TIMEOUT)))
                    .collect(),
                self.select.fail_switch_after,
            );
            let decision = decide(&Input {
                now,
                since: 0,
                interval_sec: self.interval,
                current: self.current.map(|i| self.names[i]),
                nodes: &nodes,
                select: &self.select,
                last_switch_at: self.last_switch,
                failover_only: self.failover_only,
            });
            match decision {
                Decision::Stay(state) => self.states.push(state),
                Decision::Switch { to, reason } => {
                    self.current = Some(to);
                    self.last_switch = Some(now);
                    self.switches.push((now, self.names[to], reason));
                    self.states.push(GroupState::Running);
                }
            }
        }

        fn run(&mut self, from: i64, to: i64, f: impl Fn(i64) -> Vec<Option<u32>>) {
            let mut t = from;
            while t < to {
                let results = f(t);
                self.step(t, &results);
                t += i64::from(self.interval);
            }
        }
    }

    #[test]
    fn sim_close_latencies_do_not_flap() {
        // 两个节点轮流领先 10%，阈值 20%，冷却 0：两小时里只有首次选择
        let mut sim = Sim::new(&["a", "b"], "latency_last", select(0, 20, 3), 10);
        sim.run(0, 7200, |t| {
            if (t / 10) % 2 == 0 {
                vec![Some(100), Some(110)]
            } else {
                vec![Some(110), Some(100)]
            }
        });
        assert_eq!(sim.switches.len(), 1, "{:?}", sim.switches);
        assert_eq!(sim.switches[0].2, Reason::Initial);
    }

    #[test]
    fn sim_cooldown_delays_better_switch() {
        // a 一开始最好；t=60 起 a 变慢到 300，b 保持 100。首次选择在 t=0，冷却 300 秒
        let mut sim = Sim::new(&["a", "b"], "latency_last", select(300, 20, 3), 10);
        sim.run(0, 600, |t| {
            if t < 60 {
                vec![Some(50), Some(100)]
            } else {
                vec![Some(300), Some(100)]
            }
        });
        assert_eq!(
            sim.switches,
            [(0, "a", Reason::Initial), (300, "b", Reason::Better)]
        );
    }

    #[test]
    fn sim_failover_ignores_recent_switch() {
        // 首次选 a（t=0），t=10 起 a 全部失败；阈值 3 → t=30 第三次失败时切到 b，冷却 300 不拦
        let mut sim = Sim::new(&["a", "b"], "latency_p50", select(300, 20, 3), 10);
        sim.run(0, 120, |t| {
            if t < 10 {
                vec![Some(50), Some(100)]
            } else {
                vec![None, Some(100)]
            }
        });
        assert_eq!(
            sim.switches,
            [(0, "a", Reason::Initial), (30, "b", Reason::Failover)]
        );
    }

    #[test]
    fn sim_failover_only_stays_after_the_old_node_recovers() {
        // 冷却 0、门槛 0。a 一直比 b 快；10–50 之间 a 故障，之后恢复
        let mut sim = Sim::new(&["a", "b"], "latency_p50", select(0, 0, 3), 10);
        sim.failover_only = true;
        sim.run(0, 600, |t| {
            if (10..60).contains(&t) {
                vec![None, Some(100)]
            } else {
                vec![Some(50), Some(100)]
            }
        });
        // 只有首次选择和一次故障切换；a 恢复后分数更好也不切回去
        assert_eq!(
            sim.switches,
            [(0, "a", Reason::Initial), (30, "b", Reason::Failover)]
        );
        assert_eq!(sim.states.last(), Some(&GroupState::Running));
    }

    #[test]
    fn sim_all_down_holds_then_recovers_without_extra_switches() {
        let mut sim = Sim::new(
            &["a", "b"],
            "fail_rate_1h * 1000 + latency_p50",
            select(0, 20, 3),
            10,
        );
        // 0–50 正常；60–200 全部失败（断网）；210 起恢复
        sim.run(0, 400, |t| {
            if (60..210).contains(&t) {
                vec![None, None]
            } else {
                vec![Some(50), Some(100)]
            }
        });
        assert_eq!(sim.switches, [(0, "a", Reason::Initial)]);
        assert!(sim.states.contains(&GroupState::AllDown));
        assert_eq!(sim.states.last(), Some(&GroupState::Running));
    }
}
