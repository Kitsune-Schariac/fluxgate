//! 覆盖规则与配置编译（fg-airport-base-override-rules，本任务 design.md）。
//! 智能组（fg-smart-pool-groups）是底之外唯一由用户定义的组：只有节点池，交给切换引擎选优。
//!
//! 流程：覆盖规则变更（单事务写库）→ `schedule()` → 防抖 300ms → `CoreManager::reapply()`
//! → 读库、锁外选底编译 → 成功才下发给服务 → 结果记进 `CompileStatus` 并推 `compile-status`。
//! 订阅更新完成、内核设置变更也走同一条路：`CoreManager::push_config` 统一向这里要编译结果。

mod chain;
mod compile;
mod mesh;
// 配置导出导入要按名称重映射模型里的节点、智能组目标，直接复用这里的类型与校验
pub(crate) mod model;
mod preset;
// 切换引擎复用同一套引擎构造与变量表
pub(crate) mod score;
pub(crate) mod store;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use tokio::sync::{Notify, watch};

pub use chain::ChainView;
pub use compile::{
    Compiled, GroupView, Issue, LocationKind, ProviderView, SmartGroupView, SmartPlan, TUN_DEVICE,
    TargetOs, fallback,
};
pub use mesh::{
    Device, FAST_HOSTNAME, FAST_NAME, FAST_PORT, GUARD_NAME, MeshPlan, NODE_NAME, ProxyAuth,
    proxy_auth_for,
};
pub use model::{
    CompilerSettings, NodeFront, Rule, RuleInput, RuleType, Select, SmartGroup, SmartGroupInput,
    Target,
};

use crate::core::{CoreSettings, api};
use crate::error::{AppError, AppResult};
use crate::mesh::{Guard, MeshSettings, known_devices};
use crate::subscription::store::{self as subscription_store, MainSubscription};
use crate::{Core, runtime};

/// 合并连续写入：一次拖拽排序、几个订阅先后更新完，只下发一次；又短到用户不会觉得「改了没生效」。
const DEBOUNCE: Duration = Duration::from_millis(300);
const STATUS_EVENT: &str = "compile-status";
/// 界面测速每测完一个节点推一条
const DELAY_EVENT: &str = "delay-result";
/// 界面测速的并发数：「全部节点」可能有几百个，全并发会把内核和本机网络一起打满
const TEST_CONCURRENCY: usize = 16;
const GLOBAL_GROUP: &str = "GLOBAL";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DelayResult {
    name: String,
    /// `None`：内核回应了失败（超时等）
    delay: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CompileState {
    /// 最近一次编译通过（并已下发，或内核未连接时等待下发）
    Ok,
    /// 配置有问题，没有下发，内核继续用上一份配置
    Invalid,
    /// 编译通过，但服务净化或内核热重载拒绝了，内核继续用上一份配置
    Rejected,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompileStatus {
    pub state: CompileState,
    pub issues: Vec<Issue>,
    pub warnings: Vec<Issue>,
    /// 最近一次成功下发的时间（Unix 秒）
    pub applied_at: Option<i64>,
    /// 有变更在防抖或下发途中
    pub pending: bool,
}

/// 底的来源。none 只在没有任何启用订阅时出现。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SourceKind {
    Airport,
    Template,
    None,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutingSource {
    pub kind: SourceKind,
    pub subscription_id: Option<i64>,
    pub subscription_name: Option<String>,
    /// 底自带 dns 段：编译时整段沿用，FluxGate 的 DNS 模式设置不生效（界面据此提示）
    pub provides_dns: bool,
}

/// 覆盖规则的视图：`invalid` 是编译期解析失败的原因，规则本身仍保留在库里。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverrideRuleView {
    #[serde(flatten)]
    pub rule: Rule,
    pub invalid: Option<String>,
}

/// 代理组页、规则页一次读全的视图。和下发配置用同一套中间结果，保证「看到的就是下发的」。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Routing {
    pub source: RoutingSource,
    /// 底的组在前，智能组追加在后
    pub groups: Vec<GroupView>,
    /// 智能组的定义与本次解析结果，编辑表单读它
    pub smart_groups: Vec<SmartGroupView>,
    pub providers: Vec<ProviderView>,
    /// 底规则的原文，按原顺序
    pub base_rules: Vec<String>,
    pub override_rules: Vec<OverrideRuleView>,
    /// 链式代理：用户设置的、订阅自带的、落地已不在订阅里的，都在这里
    pub chains: Vec<ChainView>,
    pub settings: CompilerSettings,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickRuleInput {
    pub rule_type: RuleType,
    pub payload: String,
    #[serde(default)]
    pub no_resolve: bool,
    pub target: Target,
}

/// 一次编译要读的全部数据库输入。
struct Inputs {
    settings: CompilerSettings,
    rules: Vec<Rule>,
    nodes: Vec<compile::NodeRow>,
    smart: Vec<SmartGroup>,
    fronts: Vec<NodeFront>,
    main: Option<MainSubscription>,
}

pub struct CompilerManager {
    ctx: Arc<Core>,
    dirty: AtomicBool,
    notify: Notify,
    status: StdMutex<CompileStatus>,
    plans: watch::Sender<Arc<Vec<SmartPlan>>>,
}

impl CompilerManager {
    pub fn new(ctx: Arc<Core>) -> Arc<Self> {
        Arc::new(Self {
            ctx,
            dirty: AtomicBool::new(false),
            notify: Notify::new(),
            status: StdMutex::new(CompileStatus {
                state: CompileState::Ok,
                issues: Vec::new(),
                warnings: Vec::new(),
                applied_at: None,
                pending: false,
            }),
            plans: watch::Sender::new(Arc::new(Vec::new())),
        })
    }

    /// 防抖下发任务。dirty 标记保证防抖期间的多次 schedule 只触发一次下发：
    /// Notify 在睡眠期间攒下的唤醒会让循环再转一圈，但那时 dirty 已清零，直接跳过。
    pub fn spawn(self: &Arc<Self>) {
        let me = Arc::clone(self);
        runtime().spawn(async move {
            loop {
                me.notify.notified().await;
                tokio::time::sleep(DEBOUNCE).await;
                if !me.dirty.swap(false, Ordering::SeqCst) {
                    continue;
                }
                me.ctx.core().reapply().await;
            }
        });
    }

    /// 覆盖规则或节点变了，安排一次重新编译下发。
    pub fn schedule(&self) {
        self.dirty.store(true, Ordering::SeqCst);
        self.update_status(|s| s.pending = true);
        self.notify.notify_one();
    }

    pub fn status(&self) -> CompileStatus {
        self.status
            .lock()
            .map(|s| s.clone())
            .unwrap_or_else(|p| p.into_inner().clone())
    }

    /// 给 fg-switch-engine：每次成功下发后更新的智能组计划。
    pub fn subscribe_plans(&self) -> watch::Receiver<Arc<Vec<SmartPlan>>> {
        self.plans.subscribe()
    }

    fn read_inputs(&self) -> AppResult<Inputs> {
        self.ctx.with_db(|conn| {
            let settings = store::settings(conn)?;
            let main = subscription_store::main_subscription(conn, settings.main_subscription_id)?;
            Ok(Inputs {
                rules: store::rules(conn)?,
                nodes: store::nodes(conn)?,
                smart: store::smart_groups(conn)?,
                fronts: store::node_fronts(conn)?,
                settings,
                main,
            })
        })
    }

    /// 当前设置是否手动指定了 TUN 出站网卡（为 false 表示自动探测并跟随网络切换）。
    pub fn has_manual_outbound_interface(&self) -> bool {
        self.ctx
            .with_db(store::settings)
            .ok()
            .and_then(|s| s.outbound_interface)
            .is_some_and(|s| !s.trim().is_empty())
    }

    /// 读库（锁内只读）后在锁外编译当前配置。
    pub fn compile_current(
        &self,
        core: &CoreSettings,
        tun_allowed: bool,
        detected_outbound_interface: Option<&str>,
        mesh: Option<(&MeshSettings, &Guard)>,
    ) -> AppResult<Result<Compiled, Vec<Issue>>> {
        let mut compiled = self.compile_base(core, tun_allowed, detected_outbound_interface)?;
        if let (Ok(compiled), Some((settings, guard))) = (&mut compiled, mesh) {
            let plan = mesh::inject(
                &mut compiled.yaml,
                settings,
                &known_devices(&self.ctx, settings),
                guard,
                core.mode,
                TargetOs::current(),
            );
            if let Err(reason) = &plan {
                compiled.warnings.push(Issue::new(
                    LocationKind::Settings,
                    None,
                    format!("组网没有生效：{reason}"),
                ));
            }
            compiled.mesh = Some(plan);
        }
        Ok(compiled)
    }

    fn compile_base(
        &self,
        core: &CoreSettings,
        tun_allowed: bool,
        detected_outbound_interface: Option<&str>,
    ) -> AppResult<Result<Compiled, Vec<Issue>>> {
        let inputs = self.read_inputs()?;
        // 桌面和 Android 共用这一份编译，只有 TUN 模板按编译目标分叉
        let target = TargetOs::current();
        let Some(main) = &inputs.main else {
            let outbound = inputs
                .settings
                .outbound_interface
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or(detected_outbound_interface);
            // 没有任何启用订阅：下发最小配置（全直连），而不是让内核继续用可能已经失效的旧节点
            return Ok(Ok(Compiled {
                yaml: fallback(core, tun_allowed, outbound, target),
                warnings: vec![Issue::new(
                    LocationKind::Settings,
                    None,
                    "还没有启用任何订阅，当前配置全部直连",
                )],
                smart_groups: Vec::new(),
                outbound_interface: (target == TargetOs::Desktop && core.tun && tun_allowed)
                    .then(|| outbound.map(str::to_owned))
                    .flatten(),
                mesh: None,
            }));
        };
        let base = match &main.config {
            Some(config) => compile::Base::from_source_config(config.clone()),
            None => preset::template_base(&inputs.nodes, &inputs.settings.probe_url),
        };
        Ok(compile::compile(&compile::Input {
            core,
            tun_allowed,
            settings: &inputs.settings,
            base: &base,
            main_subscription_id: main.id,
            rules: &inputs.rules,
            nodes: &inputs.nodes,
            smart: &inputs.smart,
            fronts: &inputs.fronts,
            detected_outbound_interface,
            target,
        }))
    }

    /// 代理组页和规则页的完整视图。跑的是与下发相同的规范化、接管和规则解析。
    pub fn routing(&self) -> AppResult<Routing> {
        let inputs = self.read_inputs()?;
        let Some(main) = &inputs.main else {
            return Ok(Routing {
                source: RoutingSource {
                    kind: SourceKind::None,
                    subscription_id: None,
                    subscription_name: None,
                    provides_dns: false,
                },
                groups: Vec::new(),
                // 没有底就没有配置可进，定义照样列出来，用户还能编辑和删除
                smart_groups: inputs
                    .smart
                    .iter()
                    .map(|group| SmartGroupView {
                        group: group.clone(),
                        pool_size: 0,
                        in_config: false,
                        issue: None,
                    })
                    .collect(),
                providers: Vec::new(),
                base_rules: Vec::new(),
                override_rules: inputs
                    .rules
                    .iter()
                    .map(|rule| OverrideRuleView {
                        rule: rule.clone(),
                        invalid: None,
                    })
                    .collect(),
                chains: Vec::new(),
                settings: inputs.settings,
            });
        };
        let (base, kind) = match &main.config {
            Some(config) => (
                compile::Base::from_source_config(config.clone()),
                SourceKind::Airport,
            ),
            None => (
                preset::template_base(&inputs.nodes, &inputs.settings.probe_url),
                SourceKind::Template,
            ),
        };
        // 视图不渲染配置，内核设置只影响运行时字段，这里用默认值即可
        let core = CoreSettings::default();
        let prepared = compile::prepare(&compile::Input {
            core: &core,
            tun_allowed: false,
            settings: &inputs.settings,
            base: &base,
            main_subscription_id: main.id,
            rules: &inputs.rules,
            nodes: &inputs.nodes,
            smart: &inputs.smart,
            fronts: &inputs.fronts,
            detected_outbound_interface: None,
            target: TargetOs::Desktop,
        });
        Ok(Routing {
            source: RoutingSource {
                kind,
                subscription_id: Some(main.id),
                subscription_name: Some(main.name.clone()),
                // 与 compile::render 的判断一致：有 dns 键就整段沿用，不看内容
                provides_dns: base.fields.contains_key("dns"),
            },
            groups: prepared.groups,
            smart_groups: prepared.smart,
            providers: prepared.providers,
            base_rules: prepared.base_rules,
            override_rules: prepared
                .rules
                .into_iter()
                .map(|r| OverrideRuleView {
                    rule: r.rule,
                    invalid: r.invalid,
                })
                .collect(),
            chains: prepared.chains,
            settings: inputs.settings,
        })
    }

    pub fn record_invalid(&self, issues: Vec<Issue>) {
        tracing::warn!(count = issues.len(), first = ?issues.first().map(|i| &i.message), "配置有问题，未下发");
        self.update_status(|s| {
            s.state = CompileState::Invalid;
            s.issues = issues;
            s.warnings = Vec::new();
            s.pending = false;
        });
    }

    /// 编译通过。`applied` 为 false 表示内核未连接，只是确认配置没问题，等连上后由内核管理器下发。
    pub fn record_compiled(&self, compiled: Compiled, applied: bool) {
        let warnings = compiled.warnings;
        if applied {
            self.plans.send_replace(Arc::new(compiled.smart_groups));
        }
        self.update_status(|s| {
            s.state = CompileState::Ok;
            s.issues = Vec::new();
            s.warnings = warnings;
            if applied {
                s.applied_at = Some(now());
            }
            s.pending = false;
        });
    }

    pub fn record_rejected(&self, message: &str) {
        self.update_status(|s| {
            s.state = CompileState::Rejected;
            // 能编译通过却被拒绝，绝大多数来自覆写或内核才知道的内容（geo 分类名），归到覆写上
            s.issues = vec![Issue::new(LocationKind::Override, None, message.to_owned())];
            s.warnings = Vec::new();
            s.pending = false;
        });
    }

    fn update_status(&self, f: impl FnOnce(&mut CompileStatus)) {
        let snapshot = {
            let Ok(mut s) = self.status.lock() else {
                return;
            };
            f(&mut s);
            s.clone()
        };
        self.ctx.emit(STATUS_EVENT, &snapshot);
    }

    /// 在一个事务里写库，成功后安排下发。
    fn mutate<T>(
        &self,
        f: impl FnOnce(&rusqlite::Transaction<'_>) -> AppResult<T>,
    ) -> AppResult<T> {
        let out = self.ctx.with_db(|conn| {
            let tx = conn.unchecked_transaction()?;
            let out = f(&tx)?;
            tx.commit()?;
            Ok(out)
        })?;
        self.schedule();
        Ok(out)
    }

    // ---- 覆盖规则 ----

    pub fn create_rule(&self, input: RuleInput) -> AppResult<Rule> {
        let input = model::validate_rule(&input).map_err(AppError::Compiler)?;
        let id = self.mutate(|tx| store::insert_rule(tx, &input))?;
        Ok(Rule { id, input })
    }

    pub fn update_rule(&self, id: i64, input: RuleInput) -> AppResult<Rule> {
        let input = model::validate_rule(&input).map_err(AppError::Compiler)?;
        self.mutate(|tx| store::update_rule(tx, id, &input))?;
        Ok(Rule { id, input })
    }

    pub fn delete_rule(&self, id: i64) -> AppResult<()> {
        self.mutate(|tx| store::delete_rule(tx, id))
    }

    pub fn move_rule(&self, id: i64, delta: i64) -> AppResult<()> {
        self.mutate(|tx| store::move_rule(tx, id, delta.signum()))
    }

    pub fn move_rule_to(&self, id: i64, index: usize) -> AppResult<()> {
        self.mutate(|tx| store::move_rule_to(tx, id, index))
    }

    /// 快速规则：直接指定组或节点，插到最前面（用户点名要的分流不能被通用规则抢先命中）。
    pub fn create_quick_rule(&self, input: QuickRuleInput) -> AppResult<Rule> {
        let input = model::validate_rule(&RuleInput {
            rule_type: input.rule_type,
            payload: input.payload,
            target: input.target,
            no_resolve: input.no_resolve,
            enabled: true,
        })
        .map_err(AppError::Compiler)?;
        let id = self.mutate(|tx| store::insert_rule_first(tx, &input))?;
        Ok(Rule { id, input })
    }

    pub fn update_settings(&self, settings: CompilerSettings) -> AppResult<CompilerSettings> {
        let settings = model::validate_settings(&settings).map_err(AppError::Compiler)?;
        self.mutate(|tx| store::save_settings(tx, &settings))?;
        Ok(settings)
    }

    // ---- 智能组 ----

    /// 保存前检查名字有没有和当前底里的组、节点撞上。编译期还会再查一遍（机场更新后才撞名的情况），
    /// 这里先拦住是为了让用户在保存时就知道，而不是存完才看到「没有加入配置」。
    fn ensure_smart_name_free(&self, name: &str) -> AppResult<()> {
        let inputs = self.read_inputs()?;
        if inputs.nodes.iter().any(|n| n.name == name) {
            return Err(AppError::Compiler(format!(
                "已经有一个叫「{name}」的节点，换一个名字"
            )));
        }
        // 没有启用的订阅就没有底，无从撞名
        let Some(main) = &inputs.main else {
            return Ok(());
        };
        let base = match &main.config {
            Some(config) => compile::Base::from_source_config(config.clone()),
            None => preset::template_base(&inputs.nodes, &inputs.settings.probe_url),
        };
        let taken = base
            .groups
            .iter()
            .any(|g| g.get("name").and_then(serde_json::Value::as_str) == Some(name));
        if taken {
            return Err(AppError::Compiler(format!(
                "当前配置里已经有一个叫「{name}」的代理组，换一个名字"
            )));
        }
        Ok(())
    }

    pub fn create_smart_group(&self, input: SmartGroupInput) -> AppResult<SmartGroup> {
        let input = model::validate_smart_group(&input).map_err(AppError::Compiler)?;
        self.ensure_smart_name_free(&input.name)?;
        let id = self.mutate(|tx| store::insert_smart_group(tx, &input))?;
        tracing::info!(id, name = input.name, "智能组已创建");
        Ok(SmartGroup { id, input })
    }

    pub fn update_smart_group(&self, id: i64, input: SmartGroupInput) -> AppResult<SmartGroup> {
        let input = model::validate_smart_group(&input).map_err(AppError::Compiler)?;
        self.ensure_smart_name_free(&input.name)?;
        self.mutate(|tx| store::update_smart_group(tx, id, &input))?;
        Ok(SmartGroup { id, input })
    }

    pub fn delete_smart_group(&self, id: i64) -> AppResult<()> {
        self.mutate(|tx| store::delete_smart_group(tx, id))?;
        tracing::info!(id, "智能组已删除");
        Ok(())
    }

    // ---- 链式代理 ----

    /// 给落地节点设一个前置（本任务 design.md §4）。成环不在保存时拦：组成员会随机场更新变化，
    /// 编译期按整张图处理（D5、D7）。这里只拒绝改不回来的输入：目标种类、指向自己、落地不存在。
    pub fn set_node_front(&self, node_id: i64, node_name: &str, target: Target) -> AppResult<()> {
        let front = self
            .ctx
            .with_db(|conn| resolve_front(conn, node_id, node_name, target))?;
        self.mutate(|tx| store::set_node_front(tx, &front))?;
        tracing::info!(node_id, "链式代理前置已设置");
        Ok(())
    }

    /// 清掉用户设置。节点有订阅自带的前置时，下一次编译恢复成它（D4）。
    pub fn clear_node_front(&self, node_id: i64) -> AppResult<()> {
        self.mutate(|tx| store::delete_node_front(tx, node_id))?;
        tracing::info!(node_id, "链式代理前置已清除");
        Ok(())
    }

    // ---- 手动选择（内核运行时） ----

    pub async fn selections(&self) -> AppResult<std::collections::HashMap<String, String>> {
        let Some(ep) = self.ctx.core().endpoint().await else {
            return Ok(Default::default());
        };
        api::group_selections(&ep).await.map_err(AppError::Core)
    }

    // ---- 测速（内核运行时） ----

    /// 各节点最近一次测速，取自内核的测速历史。内核没在运行时返回空表。
    pub async fn delays(&self) -> AppResult<std::collections::HashMap<String, Option<u32>>> {
        let Some(ep) = self.ctx.core().endpoint().await else {
            return Ok(Default::default());
        };
        api::proxy_delays(&ep).await.map_err(AppError::Core)
    }

    /// 用全局测速地址和超时测一批节点，每测完一个推一条 `delay-result`，全部测完才返回。
    /// 控制接口不可达时整批报错，不把节点记成失败（与引擎探测的约定一致）。
    pub async fn test_delays(&self, names: Vec<String>) -> AppResult<()> {
        let ep = self
            .ctx
            .core()
            .endpoint()
            .await
            .ok_or_else(|| AppError::Core("内核未运行，无法测速".into()))?;
        let settings = self.ctx.with_db(store::settings)?;
        let client = api::controller_client().map_err(AppError::Core)?;
        let permits = Arc::new(tokio::sync::Semaphore::new(TEST_CONCURRENCY));
        let mut names = names;
        names.sort();
        names.dedup();

        let mut tasks = Vec::with_capacity(names.len());
        for name in names {
            let (client, ep, permits) = (client.clone(), ep.clone(), Arc::clone(&permits));
            let (url, timeout_ms) = (settings.probe_url.clone(), settings.engine.timeout_ms);
            let ctx = Arc::clone(&self.ctx);
            tasks.push(runtime().spawn(async move {
                let Ok(_permit) = permits.acquire_owned().await else {
                    return Ok(());
                };
                let delay = api::proxy_delay(&client, &ep, &name, &url, timeout_ms).await?;
                ctx.emit(DELAY_EVENT, &DelayResult { name, delay });
                Ok::<_, String>(())
            }));
        }
        let mut unreachable = None;
        for task in tasks {
            if let Ok(Err(e)) = task.await {
                unreachable = Some(e);
            }
        }
        unreachable.map_or(Ok(()), |e| Err(AppError::Core(e)))
    }

    /// 内核内置的 `GLOBAL` 组：全局模式下所有流量走它。内核没在运行时返回 `None`。
    pub async fn global_group(&self) -> AppResult<Option<api::GroupMembers>> {
        let Some(ep) = self.ctx.core().endpoint().await else {
            return Ok(None);
        };
        api::proxy_group(&ep, GLOBAL_GROUP)
            .await
            .map(Some)
            .map_err(AppError::Core)
    }

    /// 只允许底里的 select 组：被引擎接管的组下一轮就会改回来，手动切换只会让人困惑；
    /// 自动组和动态组由内核自己选成员。`GLOBAL` 例外，见函数开头。
    pub async fn select(&self, group_name: &str, member: &str) -> AppResult<()> {
        // GLOBAL 是内核内置组，不在底里，全局模式下只能靠它选出口；成员不合法时内核回 400
        if group_name == GLOBAL_GROUP {
            let ep = self
                .ctx
                .core()
                .endpoint()
                .await
                .ok_or_else(|| AppError::Core("内核未运行，无法切换".into()))?;
            api::select_proxy(&ep, group_name, member)
                .await
                .map_err(AppError::Core)?;
            tracing::info!(member, "GLOBAL 已切换");
            return Ok(());
        }
        let inputs = self.read_inputs()?;
        let Some(main) = &inputs.main else {
            return Err(AppError::Compiler("还没有启用任何订阅".into()));
        };
        let base = match &main.config {
            Some(config) => compile::Base::from_source_config(config.clone()),
            None => preset::template_base(&inputs.nodes, &inputs.settings.probe_url),
        };
        let core = CoreSettings::default();
        let prepared = compile::prepare(&compile::Input {
            core: &core,
            tun_allowed: false,
            settings: &inputs.settings,
            base: &base,
            main_subscription_id: main.id,
            rules: &inputs.rules,
            nodes: &inputs.nodes,
            smart: &inputs.smart,
            fronts: &inputs.fronts,
            detected_outbound_interface: None,
            target: TargetOs::Desktop,
        });
        let group = prepared
            .groups
            .iter()
            .find(|g| g.name == group_name)
            .ok_or_else(|| {
                AppError::Compiler("这个代理组不在当前配置里，可能已被机场更新删除".into())
            })?;
        // 池为空的智能组不在引擎计划里（taken_over 为 false），但它的成员同样不该手动改
        if group.taken_over || group.smart_id.is_some() {
            return Err(AppError::Compiler(
                "这个组由 FluxGate 引擎自动选择，不能手动切换".into(),
            ));
        }
        if group.kind != "select" {
            return Err(AppError::Compiler(
                "只有 select 类型的代理组可以手动切换节点".into(),
            ));
        }
        let ep = self
            .ctx
            .core()
            .endpoint()
            .await
            .ok_or_else(|| AppError::Core("内核未运行，无法切换".into()))?;
        api::select_proxy(&ep, group_name, member)
            .await
            .map_err(AppError::Core)?;
        tracing::info!(group = group_name, member, "代理组已切换");
        Ok(())
    }
}

/// 链式代理写库前的校验：目标种类、落地点、是否指向自己。
/// 落地点先按 id 找，再按名称快照找（节点被删后重新出现会换 id），写回库里真实的名称。
fn resolve_front(
    conn: &rusqlite::Connection,
    node_id: i64,
    node_name: &str,
    target: Target,
) -> AppResult<NodeFront> {
    match &target {
        Target::Node { .. } | Target::Smart { .. } | Target::Group { .. } => {}
        Target::Direct | Target::Reject => {
            return Err(AppError::Compiler("前置只能是节点、智能组或代理组".into()));
        }
    }
    let found = conn
        .query_row(
            "SELECT id, name FROM nodes WHERE id = ?1 OR name = ?2 ORDER BY id = ?1 DESC LIMIT 1",
            rusqlite::params![node_id, node_name],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?
        .ok_or_else(|| AppError::Compiler("落地节点不存在，可能已被订阅更新删除".into()))?;
    if let Target::Node { id, name } = &target
        && (*id == found.0 || *name == found.1)
    {
        return Err(AppError::Compiler("前置不能是节点自己".into()));
    }
    Ok(NodeFront {
        node_id: found.0,
        node_name: found.1,
        target,
    })
}

/// 保存前校验打分表达式，给编辑框失焦时即时提示用。
pub fn validate_score(expr: &str) -> AppResult<()> {
    score::validate(expr).map_err(AppError::Compiler)
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;
    use rusqlite::Connection;

    fn conn() -> Connection {
        let mut conn = Connection::open_in_memory().expect("memory db");
        conn.pragma_update(None, "foreign_keys", "ON").expect("fk");
        db::migrate(&mut conn).expect("migrate");
        conn.execute_batch(
            "INSERT INTO subscriptions (id, name, kind, user_agent, interval_min, enabled)
                 VALUES (1, '本地', 'local', 'x', 0, 1);
             INSERT INTO nodes (id, subscription_id, origin_name, origin_seq, position, name, type, server, port, raw) VALUES
                 (7, 1, 'F', 1, 0, 'F', 'ss', 'h', 1, '{\"name\":\"F\"}'),
                 (8, 1, 'L', 1, 1, 'L', 'ss', 'h', 1, '{\"name\":\"L\"}');",
        )
        .expect("seed");
        conn
    }

    fn node_target(id: i64, name: &str) -> Target {
        Target::Node {
            id,
            name: name.into(),
        }
    }

    #[test]
    fn front_target_kind_is_checked_before_writing() {
        let c = conn();
        for target in [Target::Direct, Target::Reject] {
            assert!(matches!(
                resolve_front(&c, 8, "L", target),
                Err(AppError::Compiler(message)) if message.contains("只能是节点、智能组或代理组")
            ));
        }
    }

    #[test]
    fn front_cannot_point_at_the_landing_itself() {
        let c = conn();
        // 按 id 命中
        assert!(matches!(
            resolve_front(&c, 8, "L", node_target(8, "别的名字")),
            Err(AppError::Compiler(message)) if message.contains("不能是节点自己")
        ));
        // 按名称快照命中
        assert!(matches!(
            resolve_front(&c, 8, "L", node_target(999, "L")),
            Err(AppError::Compiler(message)) if message.contains("不能是节点自己")
        ));
    }

    #[test]
    fn missing_landing_is_a_readable_error() {
        let c = conn();
        assert!(matches!(
            resolve_front(&c, 404, "已删的节点", node_target(7, "F")),
            Err(AppError::Compiler(message)) if message.contains("落地节点不存在")
        ));
    }

    #[test]
    fn landing_is_found_by_name_snapshot_and_written_with_the_current_name() {
        let c = conn();
        // 节点换了 id：按名称快照找回，快照刷新成库里的当前名称
        let front = resolve_front(&c, 999, "L", node_target(7, "F")).expect("front");
        assert_eq!(front.node_id, 8);
        assert_eq!(front.node_name, "L");
        assert_eq!(front.target, node_target(7, "F"));
    }
}
