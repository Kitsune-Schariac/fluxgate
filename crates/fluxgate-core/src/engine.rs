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
use tokio::sync::Semaphore;

pub use decide::{GroupState, NodeEval};
pub use store::SwitchEvent;

use decide::{Decision, NodeStatus, Reason, Scorer};
use metrics::{Metrics, Ring, Sample, WINDOW_SECS};
use store::{NewEvent, PendingSample};

use crate::compiler::SmartPlan;
use crate::core::api;
use crate::error::{AppError, AppResult};
use crate::{Core, runtime};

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

/// 屏幕状态与它带来的调度变化（M9）。单独拆出来是为了能把整块逻辑当纯函数测。
struct Screen {
    on: bool,
    /// 熄屏时「当前节点刚探测失败」的组：下一轮要把它们的全部节点都探一遍
    full_probe: HashSet<String>,
}

impl Default for Screen {
    fn default() -> Self {
        // 默认亮屏：桌面上没人调 `set_screen`，行为与以前完全一致
        Self {
            on: true,
            full_probe: HashSet::new(),
        }
    }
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
    ctx: Arc<Core>,
    state: Mutex<State>,
    screen: Mutex<Screen>,
    client: reqwest::Client,
    probes: Arc<Semaphore>,
}

impl EngineManager {
    pub fn new(ctx: Arc<Core>) -> AppResult<Arc<Self>> {
        Ok(Arc::new(Self {
            ctx,
            state: Mutex::new(State::default()),
            screen: Mutex::new(Screen::default()),
            client: api::controller_client().map_err(AppError::Internal)?,
            probes: Arc::new(Semaphore::new(MAX_CONCURRENT_PROBES)),
        }))
    }

    /// 两个后台任务：监听编译计划、每秒调度。要在 CompilerManager 和 CoreManager 都注册之后调用。
    pub fn spawn(self: &Arc<Self>) {
        let me = Arc::clone(self);
        runtime().spawn(async move {
            let mut rx = me.ctx.compiler().subscribe_plans();
            loop {
                let plans = rx.borrow_and_update().clone();
                me.reconcile(&plans);
                if rx.changed().await.is_err() {
                    break;
                }
            }
        });

        let me = Arc::clone(self);
        runtime().spawn(async move {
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

    fn screen(&self) -> MutexGuard<'_, Screen> {
        self.screen.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Kotlin 的熄屏 / 亮屏广播（M9）。桌面不调它，`on` 一直是 true。
    pub fn set_screen(&self, on: bool) {
        // 锁顺序固定为「单位表 → 屏幕状态」，与 tick / record 一致，避免彼此等锁
        let mut st = self.lock();
        let mut screen = self.screen();
        if screen.on == on {
            return;
        }
        let now = now();
        apply_screen_state(&mut st, &mut screen, on, now);
        tracing::info!(screen_on = on, "屏幕状态变化");
    }

    /// 调试页要看当前是不是熄屏模式。
    pub fn screen_on(&self) -> bool {
        self.screen().on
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
        let restored = self.ctx.with_db(|conn| {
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
        let core = Arc::clone(self.ctx.core());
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
            let mut screen = self.screen();
            // 熄屏时只探各组的当前节点（以及「当前节点刚失败」的组的全量）
            let wanted = (!screen.on).then(|| screen_off_targets(&mut st, &mut screen));
            let units: Vec<(UnitKey, String, u32)> = st
                .units
                .iter_mut()
                .filter(|(key, u)| {
                    !u.in_flight
                        && u.next_due <= now
                        && wanted.as_ref().is_none_or(|wanted| wanted.contains(*key))
                })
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
            runtime().spawn(async move {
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
            runtime().spawn(async move { me.decide_group(&name, &ep).await });
        }
    }

    fn record(&self, key: UnitKey, result: Result<Option<u32>, String>) {
        let now = now();
        let mut guard = self.lock();
        let mut screen = self.screen();
        let screen_on = screen.on;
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
        unit.next_due = now + i64::from(interval_for(screen_on, unit.interval_sec));
        let name = unit.name.clone();
        let sample = Sample { at: now, delay };
        unit.ring.push(sample, now);
        pending.push(PendingSample {
            node_id: key.0,
            url: key.1.clone(),
            sample,
        });
        tracing::debug!(node_id = key.0, delay = ?delay, "探测完成");
        if delay.is_some() {
            return;
        }
        // 故障快速通道：以它为当前节点的组下一秒就决策，故障切换的延迟不再叠加一个决策周期
        mark_after_failure(
            units,
            groups,
            &mut screen.full_probe,
            &key,
            &name,
            now,
            !screen_on,
        );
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
        if let Err(e) = self.ctx.with_db(|conn| {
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
        self.ctx.emit(
            UPDATED_EVENT,
            &UpdatedPayload {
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
        if let Err(e) = self
            .ctx
            .with_db(|conn| store::insert_samples(conn, &pending))
        {
            tracing::warn!(error = %e, count = pending.len(), "探测样本落库失败");
        }
    }

    fn purge(&self, now: i64) {
        match self.ctx.with_db(|conn| store::purge(conn, now)) {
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
        self.ctx
            .with_db(|conn| store::events(conn, group_name, limit.clamp(1, MAX_EVENTS)))
    }
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or_default()
}

/// 熄屏时的探测间隔：放大 6 倍且不低于 5 分钟（父任务 design §6 / M9）。
/// 熄屏后 CPU 也会休眠，定时器本来就停，真正决定耗电的是「有流量把 CPU 唤醒」时探得多勤。
fn screen_off_interval(interval_sec: u32) -> u32 {
    interval_sec.saturating_mul(6).max(300)
}

fn interval_for(screen_on: bool, interval_sec: u32) -> u32 {
    if screen_on {
        interval_sec
    } else {
        screen_off_interval(interval_sec)
    }
}

/// 熄屏时这一轮只能探这些单位：各组的当前节点，加上「当前节点刚失败」的组的全部节点。
fn screen_off_targets(st: &mut State, screen: &mut Screen) -> HashSet<UnitKey> {
    let mut wanted = HashSet::new();
    for g in st.groups.values() {
        let Some(current) = g.current.as_deref() else {
            continue;
        };
        if let Some((id, _)) = g.plan.nodes.iter().find(|(_, name)| name == current) {
            wanted.insert((*id, g.plan.probe_url.clone()));
        }
    }
    // tick 取走标记：一轮全量就够，下一轮回到只探当前节点
    let full: Vec<String> = screen.full_probe.drain().collect();
    for name in full {
        let Some(g) = st.groups.get(&name) else {
            continue;
        };
        for (id, _) in &g.plan.nodes {
            wanted.insert((*id, g.plan.probe_url.clone()));
        }
    }
    wanted
}

/// 探测失败：以它为当前节点的组马上决策（故障快速通道）。
/// 熄屏时还要把该组的全部节点标成立刻到期，因为平时只探当前节点，不拉全量就看不出还有哪个能用（M9）。
fn mark_after_failure(
    units: &mut HashMap<UnitKey, Unit>,
    groups: &mut HashMap<String, GroupRun>,
    full_probe: &mut HashSet<String>,
    key: &UnitKey,
    name: &str,
    now: i64,
    screen_off: bool,
) {
    for (group_name, g) in groups.iter_mut() {
        let hit = g.plan.probe_url == key.1
            && g.current.as_deref() == Some(name)
            && g.plan.nodes.iter().any(|(id, _)| *id == key.0);
        if !hit {
            continue;
        }
        if !screen_off {
            g.next_decision = now;
            continue;
        }
        let mut settle_ms = 0;
        for (id, _) in &g.plan.nodes {
            if let Some(unit) = units.get_mut(&(*id, key.1.clone())) {
                unit.next_due = now;
                settle_ms = settle_ms.max(unit.timeout_ms);
            }
        }
        full_probe.insert(group_name.clone());
        // 熄屏时其他节点的样本可能是很久以前的：等这一轮全量探测出结果（最长超时 + 1 秒）再决策，
        // 不拿旧数据挑节点。亮屏时样本一直是新的，照旧立刻决策
        g.next_decision = now + i64::from(settle_ms.div_ceil(1000)) + 1;
    }
}

/// 亮屏：所有单位立刻到期，下一次 tick 就是一轮全量探测（M9）。
/// 熄屏不用做别的：tick 按 `screen_off_targets` 只放行当前节点。
fn apply_screen_state(st: &mut State, screen: &mut Screen, on: bool, now: i64) {
    screen.on = on;
    if on {
        for unit in st.units.values_mut() {
            unit.next_due = now;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compiler::Select;

    fn plan(name: &str, probe_url: &str, nodes: &[(i64, &str)]) -> SmartPlan {
        SmartPlan {
            name: name.into(),
            nodes: nodes.iter().map(|(id, n)| (*id, (*n).to_owned())).collect(),
            probe_url: probe_url.into(),
            interval_sec: 60,
            timeout_ms: 5000,
            score: "latency_p50".into(),
            select: Select::default(),
            failover_only: false,
        }
    }

    fn group(plan: SmartPlan, current: Option<&str>) -> GroupRun {
        GroupRun {
            scorer: Scorer::new(&plan.score).map(Arc::new),
            plan,
            since: 0,
            next_decision: 0,
            deciding: false,
            current: current.map(str::to_owned),
            last_switch_at: None,
            last_decision_at: None,
            state: GroupState::Running,
        }
    }

    fn unit(name: &str, interval_sec: u32) -> Unit {
        Unit {
            name: name.into(),
            ring: Ring::default(),
            interval_sec,
            timeout_ms: 5000,
            next_due: 0,
            in_flight: false,
        }
    }

    fn key(node_id: i64, url: &str) -> UnitKey {
        (node_id, url.to_owned())
    }

    /// 一个两份名单都一样的切换引擎：A 组两个节点、当前是第二个，B 组一个节点、还没有当前选择。
    fn state() -> State {
        let mut st = State::default();
        st.groups.insert(
            "A".into(),
            group(plan("A", "u", &[(1, "n1"), (2, "n2")]), Some("n2")),
        );
        st.groups
            .insert("B".into(), group(plan("B", "u", &[(3, "n3")]), None));
        st.units.insert(key(1, "u"), unit("n1", 60));
        st.units.insert(key(2, "u"), unit("n2", 60));
        st.units.insert(key(3, "u"), unit("n3", 60));
        st
    }

    #[test]
    fn screen_off_interval_is_six_times_with_a_five_minute_floor() {
        assert_eq!(screen_off_interval(10), 300);
        assert_eq!(screen_off_interval(0), 300);
        assert_eq!(screen_off_interval(60), 360);
        assert_eq!(screen_off_interval(300), 1800);
        // 机场把间隔设得很大时不能溢出
        assert_eq!(screen_off_interval(u32::MAX), u32::MAX);
        assert_eq!(interval_for(true, 10), 10, "亮屏照旧");
        assert_eq!(interval_for(false, 10), 300);
    }

    #[test]
    fn screen_off_only_probes_the_current_node_of_each_group() {
        let mut st = state();
        let mut screen = Screen {
            on: false,
            full_probe: HashSet::new(),
        };
        let wanted = screen_off_targets(&mut st, &mut screen);
        // A 组只探当前节点 n2；B 组还没有当前选择，什么都不探
        assert_eq!(wanted, HashSet::from([key(2, "u")]));
    }

    #[test]
    fn a_failing_current_node_pulls_the_whole_group_and_decides_after_it() {
        let mut st = state();
        let mut screen = Screen {
            on: false,
            full_probe: HashSet::new(),
        };
        // 不受关注的节点先推到很远的将来，证明它是被这次失败拉起来的
        st.units.get_mut(&key(1, "u")).expect("unit").next_due = 10_000;
        mark_after_failure(
            &mut st.units,
            &mut st.groups,
            &mut screen.full_probe,
            &key(2, "u"),
            "n2",
            500,
            true,
        );
        assert_eq!(st.units[&key(1, "u")].next_due, 500);
        assert!(screen.full_probe.contains("A"));
        assert!(
            st.groups["A"].next_decision > 500,
            "熄屏时要等全量探测出结果再决策，不能拿旧样本立刻切"
        );
        // 下一轮 tick 把该组所有节点都放行，标记随即清掉
        let wanted = screen_off_targets(&mut st, &mut screen);
        assert_eq!(wanted, HashSet::from([key(1, "u"), key(2, "u")]));
        assert!(screen.full_probe.is_empty());
    }

    #[test]
    fn a_failure_on_another_node_changes_nothing() {
        let mut st = state();
        let mut screen = Screen {
            on: false,
            full_probe: HashSet::new(),
        };
        st.units.get_mut(&key(1, "u")).expect("unit").next_due = 10_000;
        // n1 不是任何组的当前节点：只按它自己的间隔重排，不拉全量
        mark_after_failure(
            &mut st.units,
            &mut st.groups,
            &mut screen.full_probe,
            &key(1, "u"),
            "n1",
            500,
            true,
        );
        assert_eq!(st.units[&key(1, "u")].next_due, 10_000);
        assert!(screen.full_probe.is_empty());
        assert_eq!(st.groups["A"].next_decision, 0);
    }

    #[test]
    fn turning_the_screen_on_makes_every_unit_due_again() {
        let mut st = state();
        let mut screen = Screen {
            on: false,
            full_probe: HashSet::new(),
        };
        st.units.get_mut(&key(1, "u")).expect("unit").next_due = 10_000;
        apply_screen_state(&mut st, &mut screen, true, 42);
        assert!(screen.on);
        for k in [key(1, "u"), key(2, "u"), key(3, "u")] {
            assert_eq!(st.units[&k].next_due, 42, "亮屏后下一轮就全量探测");
        }

        // 熄屏本身不改单位：由 tick 按 screen_off_targets 过滤
        st.units.get_mut(&key(1, "u")).expect("unit").next_due = 7;
        apply_screen_state(&mut st, &mut screen, false, 100);
        assert!(!screen.on);
        assert_eq!(st.units[&key(1, "u")].next_due, 7);
    }

    #[test]
    fn screen_defaults_to_on_so_desktop_keeps_the_old_schedule() {
        let st = State::default();
        assert!(Screen::default().on);
        assert!(Screen::default().full_probe.is_empty());
        assert!(st.units.is_empty());
    }
}
