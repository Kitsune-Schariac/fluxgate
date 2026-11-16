//! 探测与智能切换引擎（fg-switch-engine，本任务 design.md）。
//!
//! 数据流：编译器成功下发 → `SmartPlan` 经 watch 通道到这里 → 重建探测单位与组运行态 → 每秒调度一次：
//! 到期的单位并发探测（上限 8），到期的组做决策 → 需要切换时 `PUT /proxies/{组}` 并写切换记录。
//! 样本先进内存缓冲区，每 60 秒批量落库；启动时从库里读回最近 1 小时，所以重启后指标是连续的。
//! 当前选中的节点以内核为准（`store-selected`），引擎不另存一份。

mod decide;
mod metrics;
mod store;

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::Semaphore;

pub use decide::{GroupState, NodeEval};
pub use store::SwitchEvent;

use decide::{Decision, NodeStatus, Reason, Scorer};
use metrics::{Metrics, Ring, Sample, WINDOW_SECS};
use store::{NewEvent, PendingSample};

use crate::compiler::{CompilerManager, SmartPlan};
use crate::core::{CoreManager, api, with_db};
use crate::error::{AppError, AppResult};

const MAX_CONCURRENT_PROBES: usize = 8;
const TICK: Duration = Duration::from_secs(1);
const FLUSH_EVERY_SECS: i64 = 60;
const PURGE_EVERY_SECS: i64 = 3600;
/// 控制接口不可达时单位的重试间隔：内核重启通常要几秒，别每秒对着关着的端口打几百个请求
const UNREACHABLE_RETRY_SECS: i64 = 5;
const MAX_EVENTS: u32 = 500;
const UPDATED_EVENT: &str = "engine-group-updated";

/// 探测单位 = (node_id, 生效测速地址)。多个组共享同一节点和地址时只探测一次。
type UnitKey = (i64, String);

struct Unit {
    name: String,
    ring: Ring,
    interval_sec: u32,
    timeout_ms: u32,
    next_due: i64,
    in_flight: bool,
}

struct GroupRun {
    plan: SmartPlan,
    scorer: Result<Arc<Scorer>, String>,
    since: i64,
    next_decision: i64,
    deciding: bool,
    current: Option<String>,
    last_switch_at: Option<i64>,
    last_decision_at: Option<i64>,
    state: GroupState,
}

#[derive(Default)]
struct State {
    units: HashMap<UnitKey, Unit>,
    /// 按组名索引：组不再有本地 id，机场给组改名等于换了一个组
    groups: HashMap<String, GroupRun>,
    pending: Vec<PendingSample>,
}

struct GroupSnapshot {
    plan: SmartPlan,
    scorer: Result<Arc<Scorer>, String>,
    since: i64,
    last_switch_at: Option<i64>,
    nodes: Vec<(i64, String, Metrics)>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartGroupStatus {
    pub state: GroupState,
    pub current: Option<String>,
    pub last_decision_at: Option<i64>,
    /// 表达式编译失败时的原因
    pub error: Option<String>,
    /// 池内顺序
    pub nodes: Vec<NodeEval>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdatedPayload {
    group_name: String,
}

#[derive(Serialize)]
struct Snapshot<'a> {
    score: &'a str,
    select: &'a crate::compiler::Select,
    nodes: &'a [NodeEval],
}

pub struct EngineManager {
    app: AppHandle,
    state: Mutex<State>,
    client: reqwest::Client,
    probes: Arc<Semaphore>,
}

impl EngineManager {
    pub fn new(app: AppHandle) -> AppResult<Arc<Self>> {
        Ok(Arc::new(Self {
            app,
            state: Mutex::new(State::default()),
            client: api::controller_client().map_err(AppError::Internal)?,
            probes: Arc::new(Semaphore::new(MAX_CONCURRENT_PROBES)),
        }))
    }

    /// 两个后台任务：监听编译计划、每秒调度。要在 CompilerManager 和 CoreManager 都注册之后调用。
    pub fn spawn(self: &Arc<Self>) {
        let me = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let mut rx = me.app.state::<Arc<CompilerManager>>().subscribe_plans();
            loop {
                let plans = rx.borrow_and_update().clone();
                me.reconcile(&plans);
                if rx.changed().await.is_err() {
                    break;
                }
            }
        });

        let me = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let mut last_flush = now();
            // 0：启动后第一轮就清理一次过期数据
            let mut last_purge = 0;
            loop {
                let now = now();
                if now - last_flush >= FLUSH_EVERY_SECS {
                    me.flush();
                    last_flush = now;
                }
                if now - last_purge >= PURGE_EVERY_SECS {
                    me.purge(now);
                    last_purge = now;
                }
                me.tick().await;
                tokio::time::sleep(TICK).await;
            }
        });
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        // 锁内只有内存操作，中毒只可能来自某次 panic；继续用里面的数据比让引擎停摆好
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// 按新计划重建单位表和组运行态。已有单位保留缓冲区，新单位从库里恢复最近 1 小时。
    fn reconcile(&self, plans: &[SmartPlan]) {
        let now = now();
        // 间隔取所属组的最小值；超时取最大值：同一个样本服务几个组，用最宽的超时，免得短超时组把节点误判为失败
        let mut desired: HashMap<UnitKey, (String, u32, u32)> = HashMap::new();
        for p in plans {
            for (id, name) in &p.nodes {
                let e = desired
                    .entry((*id, p.probe_url.clone()))
                    .or_insert_with(|| (name.clone(), p.interval_sec, p.timeout_ms));
                e.1 = e.1.min(p.interval_sec);
                e.2 = e.2.max(p.timeout_ms);
            }
        }

        let (new_units, new_groups) = {
            let st = self.lock();
            let units: Vec<UnitKey> = desired
                .keys()
                .filter(|k| !st.units.contains_key(*k))
                .cloned()
                .collect();
            let groups = plans.iter().any(|p| !st.groups.contains_key(&p.name));
            (units, groups)
        };
        // 锁外读库：单位多时恢复要几十毫秒，不能卡住调度和界面查询
        let restored = with_db(&self.app, |conn| {
            let mut samples = HashMap::new();
            for key in &new_units {
                samples.insert(
                    key.clone(),
                    store::samples_since(conn, key.0, &key.1, now - WINDOW_SECS)?,
                );
            }
            let last = if new_groups {
                store::last_switches(conn)?
            } else {
                HashMap::new()
            };
            Ok((samples, last))
        });
        let (mut samples, last_switches) = restored.unwrap_or_else(|e| {
            tracing::warn!(error = %e, "读取探测历史失败，按无历史处理");
            Default::default()
        });

        let mut st = self.lock();
        st.units.retain(|k, _| desired.contains_key(k));
        for (key, (name, interval_sec, timeout_ms)) in desired {
            let restored = samples.remove(&key).unwrap_or_default();
            let unit = st.units.entry(key).or_insert_with(|| {
                let ring = Ring::restore(restored, now);
                Unit {
                    name: String::new(),
                    // 有历史的单位按上次探测时间自然错开，不会一启动就全部挤在同一秒
                    next_due: ring
                        .last_at()
                        .map_or(now, |at| at + i64::from(interval_sec)),
                    ring,
                    interval_sec,
                    timeout_ms,
                    in_flight: false,
                }
            });
            unit.name = name;
            unit.timeout_ms = timeout_ms;
            if interval_sec < unit.interval_sec {
                unit.next_due = unit.next_due.min(
                    unit.ring
                        .last_at()
                        .map_or(now, |at| at + i64::from(interval_sec)),
                );
            }
            unit.interval_sec = interval_sec;
        }

        let names: HashSet<&str> = plans.iter().map(|p| p.name.as_str()).collect();
        st.groups.retain(|name, _| names.contains(name.as_str()));
        for p in plans {
            match st.groups.get_mut(&p.name) {
                Some(g) if g.plan == *p => {}
                Some(g) => {
                    if g.plan.score != p.score {
                        g.scorer = Scorer::new(&p.score).map(Arc::new);
                    }
                    g.plan = p.clone();
                    // 池、表达式或策略变了，马上按新规则判一次
                    g.next_decision = now;
                }
                None => {
                    st.groups.insert(
                        p.name.clone(),
                        GroupRun {
                            plan: p.clone(),
                            scorer: Scorer::new(&p.score).map(Arc::new),
                            since: now,
                            next_decision: now,
                            deciding: false,
                            current: None,
                            last_switch_at: last_switches.get(&p.name).copied(),
                            last_decision_at: None,
                            state: GroupState::ColdStart,
                        },
                    );
                }
            }
        }
        tracing::debug!(
            groups = st.groups.len(),
            units = st.units.len(),
            "切换引擎计划已更新"
        );
    }

    async fn tick(self: &Arc<Self>) {
        let core = Arc::clone(&self.app.state::<Arc<CoreManager>>());
        let Some(ep) = core.endpoint().await else {
            // 内核没在跑：不探测（否则所有节点都会被记成失败），界面显示「内核未运行」
            let changed: Vec<String> = {
                let mut st = self.lock();
                st.groups
                    .iter_mut()
                    .filter(|(_, g)| g.state != GroupState::CoreStopped)
                    .map(|(name, g)| {
                        g.state = GroupState::CoreStopped;
                        name.clone()
                    })
                    .collect()
            };
            for name in changed {
                self.emit_updated(&name);
            }
            return;
        };

        let now = now();
        let (units, groups) = {
            let mut st = self.lock();
            let units: Vec<(UnitKey, String, u32)> = st
                .units
                .iter_mut()
                .filter(|(_, u)| !u.in_flight && u.next_due <= now)
                .map(|(k, u)| {
                    u.in_flight = true;
                    (k.clone(), u.name.clone(), u.timeout_ms)
                })
                .collect();
            let groups: Vec<String> = st
                .groups
                .iter_mut()
                .filter(|(_, g)| !g.deciding && g.next_decision <= now)
                .map(|(name, g)| {
                    g.deciding = true;
                    g.next_decision = now + i64::from(g.plan.interval_sec);
                    name.clone()
                })
                .collect();
            (units, groups)
        };

        for (key, name, timeout_ms) in units {
            let me = Arc::clone(self);
            let ep = ep.clone();
            tauri::async_runtime::spawn(async move {
                let Ok(_permit) = Arc::clone(&me.probes).acquire_owned().await else {
                    return;
                };
                let result = api::proxy_delay(&me.client, &ep, &name, &key.1, timeout_ms).await;
                me.record(key, result);
            });
        }
        for name in groups {
            let me = Arc::clone(self);
            let ep = ep.clone();
            tauri::async_runtime::spawn(async move { me.decide_group(&name, &ep).await });
        }
    }

    fn record(&self, key: UnitKey, result: Result<Option<u32>, String>) {
        let now = now();
        let mut guard = self.lock();
        let State {
            units,
            groups,
            pending,
        } = &mut *guard;
        // 探测途中计划变了、单位被移除：结果丢弃
        let Some(unit) = units.get_mut(&key) else {
            return;
        };
        unit.in_flight = false;
        let delay = match result {
            Ok(delay) => delay,
            Err(e) => {
                unit.next_due = now + UNREACHABLE_RETRY_SECS;
                tracing::debug!(error = %e, "控制接口不可达，本次探测不记样本");
                return;
            }
        };
        unit.next_due = now + i64::from(unit.interval_sec);
        let sample = Sample { at: now, delay };
        unit.ring.push(sample, now);
        pending.push(PendingSample {
            node_id: key.0,
            url: key.1.clone(),
            sample,
        });
        tracing::debug!(node_id = key.0, delay = ?delay, "探测完成");
        if delay.is_none() {
            // 故障快速通道：以它为当前节点的组下一秒就决策，故障切换的延迟不再叠加一个决策周期
            for g in groups.values_mut() {
                if g.plan.probe_url == key.1
                    && g.current.as_deref() == Some(unit.name.as_str())
                    && g.plan.nodes.iter().any(|(id, _)| *id == key.0)
                {
                    g.next_decision = now;
                }
            }
        }
    }

    /// 锁内拷出决策需要的一切。组已不存在时返回 None。
    fn snapshot(&self, group_name: &str, now: i64) -> Option<GroupSnapshot> {
        let st = self.lock();
        let g = st.groups.get(group_name)?;
        let nodes = g
            .plan
            .nodes
            .iter()
            .map(|(id, name)| {
                let metrics = st.units.get(&(*id, g.plan.probe_url.clone())).map_or_else(
                    || Ring::default().metrics(now, g.plan.timeout_ms),
                    |u| u.ring.metrics(now, u.timeout_ms),
                );
                (*id, name.clone(), metrics)
            })
            .collect();
        Some(GroupSnapshot {
            plan: g.plan.clone(),
            scorer: g.scorer.clone(),
            since: g.since,
            last_switch_at: g.last_switch_at,
            nodes,
        })
    }

    async fn decide_group(&self, group_name: &str, ep: &api::Endpoint) {
        let name = group_name.to_owned();
        let current = match api::proxy_now(&self.client, ep, &name).await {
            Ok(current) => current,
            Err(e) => {
                tracing::debug!(group = name, error = %e, "读取当前选择失败，跳过本次决策");
                self.finish(group_name, None, None, None);
                return;
            }
        };
        let now = now();
        let Some(GroupSnapshot {
            plan,
            scorer,
            since,
            last_switch_at,
            nodes: inputs,
        }) = self.snapshot(group_name, now)
        else {
            self.finish(group_name, None, None, None);
            return;
        };
        let scorer = match scorer {
            Ok(s) => s,
            Err(_) => {
                self.finish(
                    group_name,
                    Some(GroupState::ScoreError),
                    Some(current),
                    None,
                );
                return;
            }
        };
        // 求值在锁外：几百个节点也只是几毫秒，但不该让界面查询等它
        let nodes = decide::evaluate(&scorer, inputs, plan.select.fail_switch_after);
        let decision = decide::decide(&decide::Input {
            now,
            since,
            interval_sec: plan.interval_sec,
            current: current.as_deref(),
            nodes: &nodes,
            select: &plan.select,
            last_switch_at,
            failover_only: plan.failover_only,
        });

        let (to, reason) = match decision {
            Decision::Stay(state) => {
                self.finish(group_name, Some(state), Some(current), None);
                return;
            }
            Decision::Switch { to, reason } => (to, reason),
        };
        let target = nodes[to].name.clone();
        if let Err(e) = api::select_proxy(ep, &plan.name, &target).await {
            // 多半是计划刚变、内核里还是旧的组；下一次决策重试，不写记录
            tracing::warn!(group = plan.name, error = %e, "切换失败");
            self.finish(group_name, Some(GroupState::Running), Some(current), None);
            return;
        }
        tracing::info!(
            group = plan.name,
            from = current.as_deref().unwrap_or("-"),
            to = target,
            reason = reason.as_str(),
            "智能组已切换"
        );
        let snapshot = serde_json::to_string(&Snapshot {
            score: &plan.score,
            select: &plan.select,
            nodes: &nodes,
        })
        .unwrap_or_else(|_| "null".into());
        // 旧节点已坏，经它的连接只会挂着直到超时；「更优」切换不断，旧节点还能用，断了会打断下载
        if reason == Reason::Failover
            && plan.select.disconnect_on_failover
            && let Some(old) = current.as_deref()
        {
            match api::close_connections_via(&self.client, ep, &plan.name, old).await {
                Ok(n) => tracing::info!(
                    group = plan.name,
                    requested = n,
                    "已请求断开经故障节点的连接"
                ),
                Err(e) => tracing::warn!(group = plan.name, error = %e, "断开旧连接失败"),
            }
        }
        if let Err(e) = with_db(&self.app, |conn| {
            store::insert_event(
                conn,
                &NewEvent {
                    group_name: &plan.name,
                    switched_at: now,
                    from_node: current.as_deref(),
                    to_node: &target,
                    reason,
                    snapshot: &snapshot,
                },
            )
        }) {
            tracing::error!(group = plan.name, error = %e, "写切换记录失败");
        }
        self.finish(
            group_name,
            Some(GroupState::Running),
            Some(Some(target)),
            Some(now),
        );
    }

    /// 决策结束：解除 deciding、更新运行态并通知界面。`None` 表示该项不变。
    fn finish(
        &self,
        group_name: &str,
        state: Option<GroupState>,
        current: Option<Option<String>>,
        switched_at: Option<i64>,
    ) {
        {
            let mut st = self.lock();
            let Some(g) = st.groups.get_mut(group_name) else {
                return;
            };
            g.deciding = false;
            if let Some(state) = state {
                g.state = state;
                g.last_decision_at = Some(now());
            }
            if let Some(current) = current {
                g.current = current;
            }
            if switched_at.is_some() {
                g.last_switch_at = switched_at;
            }
        }
        self.emit_updated(group_name);
    }

    fn emit_updated(&self, group_name: &str) {
        let _ = self.app.emit(
            UPDATED_EVENT,
            UpdatedPayload {
                group_name: group_name.to_owned(),
            },
        );
    }

    /// 把待落库的样本写进 `probe_samples`。60 秒一次；退出时（`RunEvent::Exit`）再调一次。
    pub fn flush(&self) {
        let pending = std::mem::take(&mut self.lock().pending);
        if pending.is_empty() {
            return;
        }
        // 写失败就丢掉这一批：内存里的缓冲区还在，只影响重启后的恢复，不值得为它无限堆积内存
        if let Err(e) = with_db(&self.app, |conn| store::insert_samples(conn, &pending)) {
            tracing::warn!(error = %e, count = pending.len(), "探测样本落库失败");
        }
    }

    fn purge(&self, now: i64) {
        match with_db(&self.app, |conn| store::purge(conn, now)) {
            Ok((samples, events)) => {
                tracing::debug!(samples, events, "已清理过期的探测样本与切换记录");
            }
            Err(e) => tracing::warn!(error = %e, "清理过期探测数据失败"),
        }
    }

    // ---- 给界面 ----

    pub fn group_status(&self, group_name: &str) -> SmartGroupStatus {
        let now = now();
        let Some(GroupSnapshot {
            plan,
            scorer,
            nodes: inputs,
            ..
        }) = self.snapshot(group_name, now)
        else {
            // 不在计划里：配置还没下发成功，或者不是被接管的组
            return SmartGroupStatus {
                state: GroupState::Inactive,
                current: None,
                last_decision_at: None,
                error: None,
                nodes: Vec::new(),
            };
        };
        let (nodes, error) = match &scorer {
            Ok(s) => (
                decide::evaluate(s, inputs, plan.select.fail_switch_after),
                None,
            ),
            Err(e) => (
                inputs
                    .into_iter()
                    .map(|(node_id, name, metrics)| NodeEval {
                        node_id,
                        name,
                        status: if metrics.samples_1h == 0 {
                            NodeStatus::NoData
                        } else {
                            NodeStatus::ScoreError
                        },
                        score: None,
                        metrics,
                    })
                    .collect(),
                Some(e.clone()),
            ),
        };
        let st = self.lock();
        let g = st.groups.get(group_name);
        SmartGroupStatus {
            state: g.map_or(GroupState::Inactive, |g| g.state),
            current: g.and_then(|g| g.current.clone()),
            last_decision_at: g.and_then(|g| g.last_decision_at),
            error,
            nodes,
        }
    }

    pub fn events(&self, group_name: &str, limit: u32) -> AppResult<Vec<SwitchEvent>> {
        with_db(&self.app, |conn| {
            store::events(conn, group_name, limit.clamp(1, MAX_EVENTS))
        })
    }
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or_default()
}
