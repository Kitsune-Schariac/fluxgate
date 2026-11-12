//! 编排模型与配置编译（fg-compiler，本任务 design.md）。
//!
//! 流程：模型变更命令（单事务写库）→ `schedule()` → 防抖 300ms → `CoreManager::reapply()`
//! → 读库、锁外编译 → 成功才下发给服务 → 结果记进 `CompileStatus` 并推 `compile-status`。
//! 订阅更新完成、内核设置变更也走同一条路：`CoreManager::push_config` 统一向这里要编译结果。

mod compile;
mod model;
mod preset;
// 切换引擎复用同一套引擎构造与变量表
pub(crate) mod score;
mod store;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{Notify, watch};

pub use compile::{Compiled, Issue, SmartPlan, fallback};
pub use model::{
    CompilerSettings, Group, GroupDef, Pool, Provider, ProviderInput, RoutingMode, Rule, RuleInput,
    Select,
};
pub use preset::{QuickRuleInput, TemplateSummary};

use crate::core::{CoreManager, CoreSettings, api, with_db};
use crate::db;
use crate::error::{AppError, AppResult};
use crate::subscription::store as subscription_store;

/// 合并连续写入：一次拖拽排序、几个订阅先后更新完，只下发一次；又短到用户不会觉得「改了没生效」。
const DEBOUNCE: Duration = Duration::from_millis(300);
const STATUS_EVENT: &str = "compile-status";
/// 添加订阅时自动生成了默认模板。订阅页据此提示用户生成了什么
const TEMPLATE_EVENT: &str = "default-template-applied";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CompileState {
    /// 最近一次编译通过（并已下发，或内核未连接时等待下发）
    Ok,
    /// 模型有问题，没有下发，内核继续用上一份配置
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

/// 编排页、规则页一次读全的模型。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Orchestration {
    pub groups: Vec<Group>,
    pub providers: Vec<Provider>,
    pub rules: Vec<Rule>,
    pub settings: CompilerSettings,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupInput {
    pub name: String,
    pub definition: GroupDef,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutingModeInput {
    pub mode: RoutingMode,
    pub managed_subscription_id: Option<i64>,
}

enum AutoConfigureResult {
    Managed,
    Template(TemplateSummary),
}

pub struct CompilerManager {
    app: AppHandle,
    dirty: AtomicBool,
    notify: Notify,
    status: StdMutex<CompileStatus>,
    plans: watch::Sender<Arc<Vec<SmartPlan>>>,
}

impl CompilerManager {
    pub fn new(app: AppHandle) -> Arc<Self> {
        Arc::new(Self {
            app,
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
        tauri::async_runtime::spawn(async move {
            loop {
                me.notify.notified().await;
                tokio::time::sleep(DEBOUNCE).await;
                if !me.dirty.swap(false, Ordering::SeqCst) {
                    continue;
                }
                me.app.state::<Arc<CoreManager>>().reapply().await;
            }
        });
    }

    /// 模型或节点变了，安排一次重新编译下发。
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

    /// 读库（锁内只读）后在锁外编译当前模型。
    pub fn compile_current(
        &self,
        core: &CoreSettings,
        tun_allowed: bool,
    ) -> AppResult<Result<Compiled, Vec<Issue>>> {
        let (settings, groups, providers, rules, nodes, managed) = with_db(&self.app, |conn| {
            let settings = store::settings(conn)?;
            let managed = if settings.routing_mode == model::RoutingMode::Managed {
                settings
                    .managed_subscription_id
                    .map(|id| subscription_store::managed_source(conn, id))
                    .transpose()?
                    .flatten()
            } else {
                None
            };
            Ok((
                settings,
                store::groups(conn)?,
                store::providers(conn)?,
                store::rules(conn)?,
                store::nodes(conn)?,
                managed,
            ))
        })?;
        if settings.routing_mode == model::RoutingMode::Managed {
            let Some(id) = settings.managed_subscription_id else {
                return Ok(Err(vec![Issue {
                    location: compile::Location {
                        kind: compile::LocationKind::Settings,
                        id: None,
                    },
                    message: "机场托管模式没有选择主订阅".into(),
                }]));
            };
            let Some((name, enabled, Some(source))) = managed else {
                return Ok(Err(vec![Issue {
                    location: compile::Location {
                        kind: compile::LocationKind::Settings,
                        id: Some(id),
                    },
                    message: "主订阅不存在或没有可托管的完整配置".into(),
                }]));
            };
            if !enabled {
                return Ok(Err(vec![Issue {
                    location: compile::Location {
                        kind: compile::LocationKind::Settings,
                        id: Some(id),
                    },
                    message: format!("主订阅「{name}」已停用，无法使用机场托管配置"),
                }]));
            }
            return Ok(compile::compile_managed(
                core,
                tun_allowed,
                &settings,
                &source,
            ));
        }
        Ok(compile::compile(&compile::Input {
            core,
            tun_allowed,
            settings: &settings,
            groups: &groups,
            providers: &providers,
            rules: &rules,
            nodes: &nodes,
        }))
    }

    pub fn record_invalid(&self, issues: Vec<Issue>) {
        tracing::warn!(count = issues.len(), first = ?issues.first().map(|i| &i.message), "编排配置有问题，未下发");
        self.update_status(|s| {
            s.state = CompileState::Invalid;
            s.issues = issues;
            s.warnings = Vec::new();
            s.pending = false;
        });
    }

    /// 编译通过。`applied` 为 false 表示内核未连接，只是确认模型没问题，等连上后由内核管理器下发。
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
            s.issues = vec![Issue {
                location: compile::Location {
                    kind: compile::LocationKind::Override,
                    id: None,
                },
                message: message.to_owned(),
            }];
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
        let _ = self.app.emit(STATUS_EVENT, &snapshot);
    }

    // ---- 模型读写 ----

    pub fn orchestration(&self) -> AppResult<Orchestration> {
        with_db(&self.app, |conn| {
            Ok(Orchestration {
                groups: store::groups(conn)?,
                providers: store::providers(conn)?,
                rules: store::rules(conn)?,
                settings: store::settings(conn)?,
            })
        })
    }

    /// 在一个事务里写库，成功后安排下发。
    fn mutate<T>(
        &self,
        f: impl FnOnce(&rusqlite::Transaction<'_>) -> AppResult<T>,
    ) -> AppResult<T> {
        let out = with_db(&self.app, |conn| {
            let tx = conn.unchecked_transaction()?;
            let out = f(&tx)?;
            tx.commit()?;
            Ok(out)
        })?;
        self.schedule();
        Ok(out)
    }

    fn checked_group(input: GroupInput) -> AppResult<(String, GroupDef)> {
        let name = model::validate_group_name(&input.name).map_err(AppError::Compiler)?;
        let mut def = input.definition;
        model::validate_group(&def).map_err(AppError::Compiler)?;
        if let GroupDef::Smart(s) = &mut def {
            s.score = s.score.trim().to_owned();
            s.probe.url = s
                .probe
                .url
                .take()
                .map(|u| u.trim().to_owned())
                .filter(|u| !u.is_empty());
        }
        Ok((name, def))
    }

    pub fn create_group(&self, input: GroupInput) -> AppResult<Group> {
        let (name, definition) = Self::checked_group(input)?;
        let id = self.mutate(|tx| store::insert_group(tx, &name, &definition))?;
        tracing::info!(id, kind = definition.kind(), "组已创建");
        Ok(Group {
            id,
            name,
            definition,
        })
    }

    pub fn update_group(&self, id: i64, input: GroupInput) -> AppResult<Group> {
        let (name, definition) = Self::checked_group(input)?;
        self.mutate(|tx| store::update_group(tx, id, &name, &definition))?;
        Ok(Group {
            id,
            name,
            definition,
        })
    }

    pub fn delete_group(&self, id: i64) -> AppResult<()> {
        self.mutate(|tx| store::delete_group(tx, id))?;
        tracing::info!(id, "组已删除");
        Ok(())
    }

    pub fn move_group(&self, id: i64, delta: i64) -> AppResult<()> {
        self.mutate(|tx| store::move_group(tx, id, delta.signum()))
    }

    pub fn create_provider(&self, input: ProviderInput) -> AppResult<Provider> {
        let input = model::validate_provider(&input).map_err(AppError::Compiler)?;
        let id = self.mutate(|tx| store::insert_provider(tx, &input))?;
        Ok(Provider { id, input })
    }

    pub fn update_provider(&self, id: i64, input: ProviderInput) -> AppResult<Provider> {
        let input = model::validate_provider(&input).map_err(AppError::Compiler)?;
        self.mutate(|tx| store::update_provider(tx, id, &input))?;
        Ok(Provider { id, input })
    }

    pub fn delete_provider(&self, id: i64) -> AppResult<()> {
        self.mutate(|tx| store::delete_provider(tx, id))
    }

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

    /// 快速规则：目标可以是地区（需要时自动建地区组），规则插到最前面。
    pub fn create_quick_rule(&self, input: QuickRuleInput) -> AppResult<Rule> {
        self.mutate(|tx| preset::quick_rule(tx, &input, &store::nodes(tx)?))
    }

    /// 界面上的「应用默认模板」：只在编排为空时可用。
    pub fn apply_default_template(&self) -> AppResult<TemplateSummary> {
        let summary = self.mutate(|tx| {
            let summary = preset::apply_default(tx, &store::nodes(tx)?)?;
            let mut settings = store::settings(tx)?;
            settings.routing_mode = model::RoutingMode::Custom;
            settings.managed_subscription_id = None;
            store::save_settings(tx, &settings)?;
            Ok(summary)
        })?;
        tracing::info!(
            groups = summary.groups,
            rules = summary.rules,
            "已应用默认模板"
        );
        Ok(summary)
    }

    /// 添加订阅成功后：完整配置默认进入机场托管；纯节点订阅沿用一次性的默认模板。
    /// 配置和订阅分开提交，自动配置失败不影响订阅本身。
    pub fn auto_configure_subscription(&self, subscription_id: i64) {
        let result = with_db(&self.app, |conn| {
            let tx = conn.unchecked_transaction()?;
            if db::get_setting::<bool>(&tx, preset::APPLIED_KEY)?.unwrap_or(false)
                || !store::is_blank(&tx)?
            {
                return Ok(None);
            }
            if subscription_store::source_config(&tx, subscription_id)?.is_some() {
                let mut settings = store::settings(&tx)?;
                settings.routing_mode = model::RoutingMode::Managed;
                settings.managed_subscription_id = Some(subscription_id);
                store::save_settings(&tx, &settings)?;
                tx.commit()?;
                return Ok(Some(AutoConfigureResult::Managed));
            }
            let summary = preset::apply_default(&tx, &store::nodes(&tx)?)?;
            let mut settings = store::settings(&tx)?;
            settings.routing_mode = model::RoutingMode::Custom;
            settings.managed_subscription_id = None;
            store::save_settings(&tx, &settings)?;
            tx.commit()?;
            Ok(Some(AutoConfigureResult::Template(summary)))
        });
        match result {
            Ok(Some(AutoConfigureResult::Managed)) => {
                tracing::info!(subscription_id, "首次添加完整订阅，已启用机场托管配置");
                self.schedule();
            }
            Ok(Some(AutoConfigureResult::Template(summary))) => {
                tracing::info!(subscription_id, "首次添加订阅，已自动生成默认模板");
                self.schedule();
                let _ = self.app.emit(TEMPLATE_EVENT, summary);
            }
            Ok(None) => {}
            Err(e) => tracing::warn!(subscription_id, error = %e, "自动配置订阅失败"),
        }
    }

    pub fn update_settings(&self, settings: CompilerSettings) -> AppResult<CompilerSettings> {
        let settings = model::validate_settings(&settings).map_err(AppError::Compiler)?;
        self.mutate(|tx| store::save_settings(tx, &settings))?;
        Ok(settings)
    }

    pub fn set_routing_mode(&self, input: RoutingModeInput) -> AppResult<CompilerSettings> {
        let settings = with_db(&self.app, |conn| {
            let tx = conn.unchecked_transaction()?;
            let mut settings = store::settings(&tx)?;
            match input.mode {
                RoutingMode::Managed => {
                    let id = input.managed_subscription_id.ok_or_else(|| {
                        AppError::Compiler("机场托管模式需要选择一个完整订阅".into())
                    })?;
                    let Some((name, enabled, Some(_))) =
                        subscription_store::managed_source(&tx, id)?
                    else {
                        return Err(AppError::Compiler("选择的订阅不存在或没有完整配置".into()));
                    };
                    if !enabled {
                        return Err(AppError::Compiler(format!(
                            "订阅「{name}」已停用，不能作为主配置"
                        )));
                    }
                    settings.routing_mode = RoutingMode::Managed;
                    settings.managed_subscription_id = Some(id);
                }
                RoutingMode::Custom => {
                    settings.routing_mode = RoutingMode::Custom;
                    settings.managed_subscription_id = None;
                }
            }
            store::save_settings(&tx, &settings)?;
            tx.commit()?;
            Ok(settings)
        })?;
        self.schedule();
        Ok(settings)
    }

    /// 主订阅被删除或停用时回到自定义模式，避免内核继续尝试一份不存在的机场配置。
    pub fn disable_managed_subscription(&self, subscription_id: i64) {
        let result = with_db(&self.app, |conn| {
            let tx = conn.unchecked_transaction()?;
            let mut settings = store::settings(&tx)?;
            if settings.routing_mode != RoutingMode::Managed
                || settings.managed_subscription_id != Some(subscription_id)
            {
                return Ok(false);
            }
            settings.routing_mode = RoutingMode::Custom;
            settings.managed_subscription_id = None;
            store::save_settings(&tx, &settings)?;
            tx.commit()?;
            Ok(true)
        });
        match result {
            Ok(true) => {
                tracing::info!(subscription_id, "主订阅不可用，已切回 FluxGate 自定义配置");
                self.schedule();
            }
            Ok(false) => {}
            Err(error) => tracing::warn!(subscription_id, %error, "切回 FluxGate 自定义配置失败"),
        }
    }

    /// 节点池实时预览：返回命中的节点 id，顺序与编译结果一致。
    pub fn preview_pool(&self, pool: &Pool) -> AppResult<Vec<i64>> {
        let nodes = with_db(&self.app, store::nodes)?;
        let hits = compile::filter_pool(pool, &nodes).map_err(AppError::Compiler)?;
        Ok(hits.iter().map(|n| n.id).collect())
    }

    // ---- 手动选择（内核运行时） ----

    pub async fn selections(&self) -> AppResult<std::collections::HashMap<String, String>> {
        let Some(ep) = self.app.state::<Arc<CoreManager>>().endpoint().await else {
            return Ok(Default::default());
        };
        api::group_selections(&ep).await.map_err(AppError::Core)
    }

    /// 只允许手动组：智能组由切换引擎接管，手动改了下一轮就会被引擎改回来，只会让人困惑。
    pub async fn select(&self, group_id: i64, member: &str) -> AppResult<()> {
        let group = with_db(&self.app, |conn| store::group(conn, group_id))?;
        if !matches!(group.definition, GroupDef::Manual(_)) {
            return Err(AppError::Compiler(
                "智能组由切换引擎自动选择，不能手动切换".into(),
            ));
        }
        let ep = self
            .app
            .state::<Arc<CoreManager>>()
            .endpoint()
            .await
            .ok_or_else(|| AppError::Core("内核未运行，无法切换".into()))?;
        api::select_proxy(&ep, &group.name, member)
            .await
            .map_err(AppError::Core)?;
        tracing::info!(group = group.name, "手动组已切换");
        Ok(())
    }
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
