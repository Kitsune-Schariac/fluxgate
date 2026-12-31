//! 配置导出导入（fg-config-transfer）。只收发字符串，不碰文件路径以外的平台能力，Android 直接复用。
//!
//! 文件里只有用户自己配的东西：订阅、覆盖规则、智能组、链式代理和可移植的设置。节点表、探测样本、切换记录、
//! 流量统计和桌面专属设置一概不带——它们换台机器就能重建，也含着本机隐私。
//!
//! 节点引用一律按最终名导出。导入时先写负数占位 id，编译期走现成的「先按 id、再按名称快照」找回，
//! 所以导入一结束配置就能用；所有启用的订阅都加载成功后，才按名称接回成真实 id（`reattach`），
//! 之后订阅改名、或者多出一个同名节点，引用都不会指错。

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use futures_util::stream::{self, StreamExt};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::compiler::model::{
    self, CompilerSettings, NodeFront, Pool, PoolNode, RuleInput, RuleType, SmartGroupInput, Target,
};
use crate::compiler::store as compiler_store;
use crate::core::{CoreSettings, Mode, SETTINGS_KEY, SettingsPatch};
use crate::db;
use crate::error::{AppError, AppResult};
use crate::mesh::{self, MeshSettings};
use crate::subscription::DEFAULT_USER_AGENT;
use crate::subscription::fetch;
use crate::subscription::parse::{self, Parsed};
use crate::subscription::store::{self as subscription_store, Kind, NewSubscription};
use crate::{Core, runtime};

/// 文件格式标识。只认这一种，别的 JSON 一律当「不是 FluxGate 配置文件」。
pub const FORMAT: &str = "fluxgate-config";
/// 本程序认识的文件格式版本。只在加字段也不能兼容的改动时递增。
pub const FORMAT_VERSION: u32 = 1;

const BACKUP_DIR: &str = "backups";
/// 备份只留最新的这些个：再往前的用不上，还会占用户磁盘
const BACKUP_KEEP: usize = 10;
/// 刷新订阅的并发数，和列表页手动批量更新的手感差不多
const REFRESH_CONCURRENCY: usize = 4;
const SUBSCRIPTIONS_CHANGED: &str = "subscriptions-changed";

/// 同一时刻只允许一个导入：两次导入交错会把刚写进去的配置替换掉一半。
static IMPORTING: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    pub subscriptions: usize,
    pub override_rules: usize,
    pub smart_groups: usize,
    pub node_fronts: usize,
    /// 刷新失败的订阅：名称 + 原因
    pub refresh_failed: Vec<RefreshFailure>,
    /// reattach 之后仍接不回的节点引用
    pub unresolved: Vec<UnresolvedRef>,
    pub warnings: Vec<String>,
    /// 这次自动备份写到哪
    pub backup_path: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshFailure {
    pub name: String,
    pub reason: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum UnresolvedSource {
    /// 覆盖规则的目标节点
    Rule,
    /// 智能组手选池里的节点
    SmartGroup,
    /// 链式代理的落地节点，或前置目标节点
    Front,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnresolvedRef {
    pub source: UnresolvedSource,
    /// 界面上的出处，例如「规则 #3 DOMAIN-SUFFIX example.com」
    pub owner: String,
    /// 接不回的节点名
    pub node: String,
}

/// 文件的根对象。`exportedAt` / `appVersion` 只做展示，导入时既不校验也不使用。
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConfigFile {
    format: String,
    version: u32,
    #[serde(default)]
    exported_at: i64,
    #[serde(default)]
    app_version: String,
    #[serde(default)]
    data: Data,
}

/// 文件里带的全部内容。缺字段按默认值补：同一个版本内往后加字段不算不兼容。
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Data {
    subscriptions: Vec<SubscriptionEntry>,
    override_rules: Vec<RuleEntry>,
    smart_groups: Vec<SmartGroupEntry>,
    node_fronts: Vec<FrontEntry>,
    compiler_settings: CompilerSettings,
    core_settings: CoreSelection,
    /// 没配过组网就不写。导入没有这一段的文件时不动本机的组网设置
    #[serde(skip_serializing_if = "Option::is_none")]
    mesh: Option<MeshEntry>,
}

/// 可移植的组网设置。虚拟 IP 每台设备必须不同，不导出；密钥要带上，否则换设备还得重填。
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MeshEntry {
    server: String,
    network_name: String,
    network_secret: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SubscriptionEntry {
    name: String,
    kind: Kind,
    /// 远程订阅带链接，本地订阅带内容，两者不会同时出现
    #[serde(default, skip_serializing_if = "Option::is_none")]
    url: Option<String>,
    #[serde(default)]
    user_agent: String,
    #[serde(default)]
    via_proxy: bool,
    #[serde(default)]
    interval_min: i64,
    #[serde(default = "enabled_default")]
    enabled: bool,
    /// 是否作为编译的底。最多一条为 true
    #[serde(default)]
    main: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    content: Option<String>,
}

fn enabled_default() -> bool {
    true
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuleEntry {
    rule_type: RuleType,
    payload: String,
    target: TargetRef,
    #[serde(default)]
    no_resolve: bool,
    #[serde(default = "enabled_default")]
    enabled: bool,
}

/// 文件里的目标引用：节点和智能组只按名字走，id 是本地自增值，换台设备就没有意义。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum TargetRef {
    Direct,
    Reject,
    Group { name: String },
    Node { name: String },
    Smart { name: String },
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SmartGroupEntry {
    name: String,
    pool: PoolRef,
    #[serde(default)]
    probe_url: Option<String>,
    #[serde(default)]
    failover_only: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum PoolRef {
    Region { code: String },
    Nodes { nodes: Vec<String> },
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FrontEntry {
    /// 落地节点的最终名
    node: String,
    target: TargetRef,
}

/// 可移植的内核设置。TUN 和系统代理是桌面专属（Android 上 VPN 永远是 TUN），不导出也不导入。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct CoreSelection {
    mode: Mode,
    allow_lan: bool,
    mixed_port: u16,
}

impl Default for CoreSelection {
    fn default() -> Self {
        let defaults = CoreSettings::default();
        Self {
            mode: defaults.mode,
            allow_lan: defaults.allow_lan,
            mixed_port: defaults.mixed_port,
        }
    }
}

/// 校验通过、可以直接写库的一份导入内容。节点 id 已经是占位值，智能组目标的 id 还是文件内的序号。
struct Prepared {
    subscriptions: Vec<PreparedSubscription>,
    rules: Vec<RuleInput>,
    smart_groups: Vec<SmartGroupInput>,
    /// (落地占位 id, 落地名称, 前置目标)
    fronts: Vec<(i64, String, Target)>,
    settings: CompilerSettings,
    core: CoreSelection,
    mesh: Option<MeshEntry>,
}

struct PreparedSubscription {
    name: String,
    kind: Kind,
    url: Option<String>,
    user_agent: String,
    via_proxy: bool,
    interval_min: i64,
    enabled: bool,
    main: bool,
    /// 本地订阅在这一步就解析好，插进库时直接喂给 save_success
    parsed: Option<Parsed>,
}

/// 导入过程的占位 id 分配器：-1、-2、-3……
///
/// 每个引用都要一个不同的值，`smart_group_nodes` 的主键是 `(group_id, node_id)`、`node_fronts` 的主键是
/// `node_id`，撞上就违反主键；负数则保证「按 id 一定找不到」，编译期走名称快照。
struct Placeholder(i64);

impl Placeholder {
    fn next(&mut self) -> i64 {
        self.0 += 1;
        -self.0
    }
}

/// 导入期间独占标记，离开作用域（含中途出错）自动复位。
struct Importing;

impl Drop for Importing {
    fn drop(&mut self) {
        IMPORTING.store(false, Ordering::SeqCst);
    }
}

fn begin_import() -> AppResult<Importing> {
    if IMPORTING.swap(true, Ordering::SeqCst) {
        return Err(AppError::Transfer("正在导入，请稍候".into()));
    }
    Ok(Importing)
}

/// 备份目录。导入确认框里要告诉用户备份放在哪，所以单独暴露。
pub fn backup_dir(ctx: &Core) -> PathBuf {
    ctx.data_dir.join(BACKUP_DIR)
}

/// 导出当前配置。持 DB 锁读一遍，锁内不做 IO。
pub fn export(ctx: &Core) -> AppResult<String> {
    ctx.with_db(export_text)
}

pub async fn import(ctx: &Arc<Core>, text: &str) -> AppResult<ImportReport> {
    let _importing = begin_import()?;
    let prepared = prepare(parse_file(text)?).await?;

    // 备份在替换之前：写不出来就不导入，用户的现配置一条都不动
    let backup_path = backup(ctx)?;
    let outbound_interface =
        ctx.with_db(|conn| Ok(compiler_store::settings(conn)?.outbound_interface))?;
    ctx.with_db(|conn| {
        let tx = conn.unchecked_transaction()?;
        apply_import(&tx, &prepared, outbound_interface, now())?;
        tx.commit()?;
        Ok(())
    })?;

    ctx.emit(SUBSCRIPTIONS_CHANGED, &());
    ctx.compiler().schedule();
    if let Some(settings) =
        ctx.with_db(|conn| db::get_setting::<MeshSettings>(conn, mesh::SETTINGS_KEY))?
    {
        ctx.mesh().use_settings(settings);
    }

    let refresh_failed = refresh_remote(ctx).await;

    // 内核设置排在刷新之后、事务之外：远程节点还没到时编译多半无效，`update_settings` 连带的重新下发会失败并回滚设置；
    // 端口被占这类失败也不该把已经导入的配置回滚掉
    let mut warnings = Vec::new();
    if let Err(e) = ctx
        .core()
        .update_settings(SettingsPatch {
            mode: Some(prepared.core.mode),
            allow_lan: Some(prepared.core.allow_lan),
            mixed_port: Some(prepared.core.mixed_port),
            ..SettingsPatch::default()
        })
        .await
    {
        warnings.push(format!(
            "出站模式 / 端口没有应用：{e}，可以在设置页手动调整"
        ));
    }

    // 远程订阅到齐后全局重名后缀才定下来，本地订阅的节点名可能跟着变：再按名称接一次
    let unresolved = ctx.with_db(|conn| {
        let tx = conn.unchecked_transaction()?;
        reattach(&tx)?;
        let unresolved = collect_unresolved(&tx)?;
        tx.commit()?;
        Ok(unresolved)
    })?;
    ctx.compiler().schedule();

    tracing::info!(
        subscriptions = prepared.subscriptions.len(),
        rules = prepared.rules.len(),
        smart_groups = prepared.smart_groups.len(),
        failed = refresh_failed.len(),
        unresolved = unresolved.len(),
        backup = %backup_path,
        "配置已导入"
    );

    Ok(ImportReport {
        subscriptions: prepared.subscriptions.len(),
        override_rules: prepared.rules.len(),
        smart_groups: prepared.smart_groups.len(),
        node_fronts: prepared.fronts.len(),
        refresh_failed,
        unresolved,
        warnings,
        backup_path,
    })
}

// ---- 导出 ----

/// 导出时读出来的一行订阅。`source_config` 只有本地订阅会用上。
struct SubscriptionRow {
    id: i64,
    name: String,
    kind: Kind,
    url: Option<String>,
    user_agent: String,
    via_proxy: bool,
    interval_min: i64,
    enabled: bool,
    source_config: Option<String>,
}

fn export_text(conn: &Connection) -> AppResult<String> {
    let settings = compiler_store::settings(conn)?;
    let core: CoreSettings = db::get_setting(conn, SETTINGS_KEY)?.unwrap_or_default();
    let names = node_names(conn)?;

    let subscriptions = export_subscriptions(conn, settings.main_subscription_id)?;

    let override_rules = compiler_store::rules(conn)?
        .into_iter()
        .map(|rule| RuleEntry {
            rule_type: rule.input.rule_type,
            payload: rule.input.payload,
            target: export_target(&rule.input.target, &names),
            no_resolve: rule.input.no_resolve,
            enabled: rule.input.enabled,
        })
        .collect();

    let smart_groups = compiler_store::smart_groups(conn)?
        .into_iter()
        .map(|group| SmartGroupEntry {
            name: group.input.name,
            pool: match group.input.pool {
                Pool::Region { code } => PoolRef::Region { code },
                Pool::Nodes { nodes } => PoolRef::Nodes {
                    nodes: nodes
                        .iter()
                        .map(|node| node_name(&names, node.id, &node.name))
                        .collect(),
                },
            },
            probe_url: group.input.probe_url,
            failover_only: group.input.failover_only,
        })
        .collect();

    // 按落地名排序，导出顺序不随本机节点 id 变：换台设备导入再导出，内容才逐字段一致
    let mut node_fronts: Vec<FrontEntry> = compiler_store::node_fronts(conn)?
        .into_iter()
        .map(|front| FrontEntry {
            node: node_name(&names, front.node_id, &front.node_name),
            target: export_target(&front.target, &names),
        })
        .collect();
    node_fronts.sort_by(|a, b| a.node.cmp(&b.node));

    // 主订阅由订阅的 main 标记表达，出站网卡是本机网卡名：这两个字段不进文件
    let mut portable = settings;
    portable.main_subscription_id = None;
    portable.outbound_interface = None;

    let mesh = db::get_setting::<MeshSettings>(conn, mesh::SETTINGS_KEY)?
        .filter(|mesh| !mesh.server.is_empty() || !mesh.network_name.is_empty())
        .map(|mesh| MeshEntry {
            server: mesh.server,
            network_name: mesh.network_name,
            network_secret: mesh.network_secret,
        });

    let file = ConfigFile {
        format: FORMAT.to_owned(),
        version: FORMAT_VERSION,
        exported_at: now(),
        app_version: env!("CARGO_PKG_VERSION").to_owned(),
        data: Data {
            subscriptions,
            override_rules,
            smart_groups,
            node_fronts,
            compiler_settings: portable,
            core_settings: CoreSelection {
                mode: core.mode,
                allow_lan: core.allow_lan,
                mixed_port: core.mixed_port,
            },
            mesh,
        },
    };
    serde_json::to_string_pretty(&file).map_err(|e| AppError::Internal(e.to_string()))
}

/// 节点 id → 最终名。包含停用订阅的节点：引用的目标只可能暂时不在启用订阅里，导出它存的名称快照。
fn node_names(conn: &Connection) -> AppResult<HashMap<i64, String>> {
    let mut stmt = conn.prepare("SELECT id, name FROM nodes")?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

fn node_name(names: &HashMap<i64, String>, id: i64, snapshot: &str) -> String {
    names
        .get(&id)
        .cloned()
        .unwrap_or_else(|| snapshot.to_owned())
}

fn export_target(target: &Target, names: &HashMap<i64, String>) -> TargetRef {
    match target {
        Target::Direct => TargetRef::Direct,
        Target::Reject => TargetRef::Reject,
        Target::Group { name } => TargetRef::Group { name: name.clone() },
        Target::Node { id, name } => TargetRef::Node {
            name: node_name(names, *id, name),
        },
        // 智能组名 UNIQUE，改名时规则里的名称快照也会同步，直接用它
        Target::Smart { name, .. } => TargetRef::Smart { name: name.clone() },
    }
}

fn export_subscriptions(
    conn: &Connection,
    main_subscription_id: Option<i64>,
) -> AppResult<Vec<SubscriptionEntry>> {
    // 按 id 升序：导入时按数组顺序插入，订阅顺序一致，全局重名后的最终节点名才和导出时一致
    let rows: Vec<SubscriptionRow> = {
        let mut stmt = conn.prepare(
            "SELECT id, name, kind, url, user_agent, via_proxy, interval_min, enabled, source_config
             FROM subscriptions ORDER BY id",
        )?;
        let rows = stmt.query_map([], |row| {
            let kind: String = row.get(2)?;
            Ok(SubscriptionRow {
                id: row.get(0)?,
                name: row.get(1)?,
                kind: if kind == "local" {
                    Kind::Local
                } else {
                    Kind::Remote
                },
                url: row.get(3)?,
                user_agent: row.get(4)?,
                via_proxy: row.get(5)?,
                interval_min: row.get(6)?,
                enabled: row.get(7)?,
                source_config: row.get(8)?,
            })
        })?;
        rows.collect::<Result<_, _>>()?
    };

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let content = match row.kind {
            Kind::Remote => None,
            Kind::Local => Some(local_content(conn, row.id, row.source_config.as_deref())?),
        };
        out.push(SubscriptionEntry {
            name: row.name,
            kind: row.kind,
            url: row.url,
            user_agent: row.user_agent,
            via_proxy: row.via_proxy,
            interval_min: row.interval_min,
            enabled: row.enabled,
            main: Some(row.id) == main_subscription_id,
            content,
        });
    }
    Ok(out)
}

/// 本地订阅的内容重建（design §2）：有完整配置就用它，它的 `proxies` 已经是过滤后的原始名；
/// 没有就按位置取节点，把 `raw` 里的名字换回 `origin_name`。
///
/// 输出 JSON 文本而不是 YAML：仓库里没有 YAML 序列化依赖（编译器下发的配置也是 JSON），JSON 是合法 YAML。
fn local_content(conn: &Connection, id: i64, source_config: Option<&str>) -> AppResult<String> {
    if let Some(raw) = source_config {
        let value: Value = serde_json::from_str(raw)
            .map_err(|e| AppError::Internal(format!("订阅完整配置损坏：{e}")))?;
        return serde_json::to_string_pretty(&value).map_err(|e| AppError::Internal(e.to_string()));
    }

    let nodes: Vec<(String, String)> = {
        let mut stmt = conn.prepare(
            "SELECT origin_name, raw FROM nodes WHERE subscription_id = ?1 ORDER BY position",
        )?;
        let rows = stmt.query_map([id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.collect::<Result<_, _>>()?
    };
    let mut proxies = Vec::with_capacity(nodes.len());
    for (origin_name, raw) in nodes {
        let mut proxy: Map<String, Value> = serde_json::from_str(&raw)
            .map_err(|e| AppError::Internal(format!("节点 raw 字段损坏：{e}")))?;
        // 库里 raw 的 name 是加过重名后缀的最终名，必须换回订阅里的原名，否则再导入时 origin_name 会漂移
        proxy.insert("name".into(), Value::String(origin_name));
        proxies.push(Value::Object(proxy));
    }
    let mut config = Map::new();
    config.insert("proxies".into(), Value::Array(proxies));
    serde_json::to_string_pretty(&Value::Object(config))
        .map_err(|e| AppError::Internal(e.to_string()))
}

// ---- 解析与校验 ----

/// 「不是 FluxGate 配置文件」：编码、JSON 语法、format 字段、版本号不对时都说这一句，
/// 用户不需要分辨细节，只知道这个文件不能用就够了。
fn invalid_file() -> AppError {
    AppError::Transfer("不是 FluxGate 配置文件".into())
}

fn parse_file(text: &str) -> AppResult<ConfigFile> {
    let value: Value = serde_json::from_str(text).map_err(|_| invalid_file())?;
    let object = value.as_object().ok_or_else(invalid_file)?;
    if object.get("format").and_then(Value::as_str) != Some(FORMAT) {
        return Err(invalid_file());
    }
    let version = object
        .get("version")
        .and_then(Value::as_u64)
        .ok_or_else(invalid_file)?;
    if version > u64::from(FORMAT_VERSION) {
        return Err(AppError::Transfer(format!(
            "这个文件来自更新版本的 FluxGate（格式版本 {version}），请先升级 FluxGate"
        )));
    }
    if version < 1 {
        return Err(invalid_file());
    }
    // 结构合法之后字段类型才对得上；结构都不对时报 serde 的原话，用户能看出是哪一项坏了
    serde_json::from_value(value).map_err(|e| AppError::Transfer(format!("配置文件已损坏：{e}")))
}

/// 业务校验 + 占位 id 分配。任何一条不过就整体拒绝，报出第一条的原因。
async fn prepare(file: ConfigFile) -> AppResult<Prepared> {
    let Data {
        subscriptions,
        override_rules,
        smart_groups,
        node_fronts,
        compiler_settings,
        core_settings,
        mut mesh,
    } = file.data;

    let mut main_count = 0;
    let mut prepared_subs = Vec::with_capacity(subscriptions.len());
    for entry in subscriptions {
        let name = entry.name.trim().to_owned();
        if name.is_empty() {
            return Err(AppError::Transfer(
                "配置文件已损坏：订阅名称不能为空".into(),
            ));
        }
        if entry.main {
            main_count += 1;
        }
        let (url, parsed) = match entry.kind {
            Kind::Remote => {
                let url = entry.url.as_deref().map(str::trim).unwrap_or_default();
                fetch::validate_url(url).map_err(AppError::Transfer)?;
                (Some(url.to_owned()), None)
            }
            Kind::Local => (
                None,
                Some(parse_local(&name, entry.content.as_deref()).await?),
            ),
        };
        prepared_subs.push(PreparedSubscription {
            name,
            kind: entry.kind,
            url,
            user_agent: user_agent(&entry.user_agent),
            via_proxy: entry.via_proxy,
            interval_min: entry.interval_min,
            enabled: entry.enabled,
            main: entry.main,
            parsed,
        });
    }
    // 多于一条时无法判断谁的配置当底，直接拒绝，不替用户挑一个
    if main_count > 1 {
        return Err(AppError::Transfer(
            "配置文件已损坏：最多只能把一条订阅标为主订阅".into(),
        ));
    }

    let mut placeholders = Placeholder(0);
    let mut smart_ids: HashMap<String, i64> = HashMap::new();
    let mut smart = Vec::with_capacity(smart_groups.len());
    for (index, entry) in smart_groups.into_iter().enumerate() {
        // 校验要求手选节点的 id 是正数：先用临时序号过校验，通过的再换成导入用的占位 id
        let pool = match entry.pool {
            PoolRef::Region { code } => Pool::Region { code },
            PoolRef::Nodes { nodes } => Pool::Nodes {
                nodes: nodes
                    .into_iter()
                    .enumerate()
                    .map(|(i, name)| PoolNode {
                        id: i as i64 + 1,
                        name,
                    })
                    .collect(),
            },
        };
        let mut input = model::validate_smart_group(&SmartGroupInput {
            name: entry.name,
            pool,
            probe_url: entry.probe_url,
            failover_only: entry.failover_only,
        })
        .map_err(AppError::Transfer)?;
        if smart_ids.contains_key(&input.name) {
            return Err(AppError::Transfer(format!(
                "配置文件已损坏：已经有一个叫「{}」的智能组",
                input.name
            )));
        }
        if let Pool::Nodes { nodes } = &mut input.pool {
            for node in nodes {
                node.id = placeholders.next();
            }
        }
        smart_ids.insert(input.name.clone(), index as i64 + 1);
        smart.push(input);
    }

    let mut rules = Vec::with_capacity(override_rules.len());
    for entry in override_rules {
        // 保存规则时的校验要求节点目标是正数 id：先用临时 id 过校验，通过后换成导入用的占位 id
        let target = match entry.target {
            TargetRef::Direct => Target::Direct,
            TargetRef::Reject => Target::Reject,
            TargetRef::Group { name } => Target::Group { name },
            TargetRef::Node { name } => Target::Node { id: 1, name },
            TargetRef::Smart { name } => Target::Smart {
                id: smart_id_of(&smart_ids, &name)?,
                name,
            },
        };
        let mut input = model::validate_rule(&RuleInput {
            rule_type: entry.rule_type,
            payload: entry.payload,
            target,
            no_resolve: entry.no_resolve,
            enabled: entry.enabled,
        })
        .map_err(AppError::Transfer)?;
        if let Target::Node { id, .. } = &mut input.target {
            *id = placeholders.next();
        }
        rules.push(input);
    }

    let mut fronts = Vec::with_capacity(node_fronts.len());
    for entry in node_fronts {
        let node = entry.node.trim().to_owned();
        if node.is_empty() {
            return Err(AppError::Transfer(
                "配置文件已损坏：链式代理的落地节点没有名称".into(),
            ));
        }
        let target = match entry.target {
            // 内置出站不能当前置目标，表上的 CHECK 也会拦
            TargetRef::Direct | TargetRef::Reject => {
                return Err(AppError::Transfer(format!(
                    "配置文件已损坏：落地节点「{node}」的前置只能是节点、智能组或代理组"
                )));
            }
            TargetRef::Group { name } => Target::Group {
                name: checked_name(name)?,
            },
            TargetRef::Node { name } => {
                let name = checked_name(name)?;
                // 节点指向自己时内核会拒载整份配置（chain.rs 的「前置不能是节点自己」）
                if name == node {
                    return Err(AppError::Transfer(format!(
                        "配置文件已损坏：落地节点「{node}」的前置不能是它自己"
                    )));
                }
                Target::Node {
                    id: placeholders.next(),
                    name,
                }
            }
            TargetRef::Smart { name } => Target::Smart {
                id: smart_id_of(&smart_ids, &name)?,
                name,
            },
        };
        fronts.push((placeholders.next(), node, target));
    }

    // 主订阅由订阅的 main 标记表达，出站网卡是本机网卡名：文件里的这两个字段一律忽略
    let mut settings = compiler_settings;
    settings.main_subscription_id = None;
    settings.outbound_interface = None;
    let settings = model::validate_settings(&settings).map_err(AppError::Transfer)?;

    if let Some(entry) = &mut mesh {
        let checked = MeshSettings {
            server: entry.server.clone(),
            network_name: entry.network_name.clone(),
            network_secret: entry.network_secret.clone(),
            ..MeshSettings::default()
        }
        .normalized()
        .map_err(|e| AppError::Transfer(format!("配置文件已损坏：{e}")))?;
        entry.server = checked.server;
        entry.network_name = checked.network_name;
        entry.network_secret = checked.network_secret;
    }

    Ok(Prepared {
        subscriptions: prepared_subs,
        rules,
        smart_groups: smart,
        fronts,
        settings,
        core: core_settings,
        mesh,
    })
}

fn smart_id_of(ids: &HashMap<String, i64>, name: &str) -> AppResult<i64> {
    ids.get(name)
        .copied()
        .ok_or_else(|| AppError::Transfer(format!("配置文件已损坏：智能组「{name}」不在文件里")))
}

fn checked_name(name: String) -> AppResult<String> {
    if name.trim().is_empty() {
        return Err(AppError::Transfer(
            "配置文件已损坏：前置目标缺少名称".into(),
        ));
    }
    Ok(name)
}

fn user_agent(raw: &str) -> String {
    match raw.trim() {
        "" => DEFAULT_USER_AGENT.to_owned(),
        ua => ua.to_owned(),
    }
}

/// 解析本地订阅的内容。几 MiB 的 YAML 要几十毫秒，放到阻塞线程池，不占 async 工作线程。
async fn parse_local(name: &str, content: Option<&str>) -> AppResult<Parsed> {
    let content = content.unwrap_or_default().to_owned();
    if content.trim().is_empty() {
        return Err(AppError::Transfer(format!("本地订阅「{name}」没有内容")));
    }
    runtime()
        .spawn_blocking(move || parse::parse(content.as_bytes()))
        .await
        .map_err(|e| AppError::Internal(format!("解析任务异常退出：{e}")))?
        .map_err(|e| AppError::Transfer(format!("本地订阅「{name}」的内容无法解析：{e}")))
}

// ---- 写库 ----

/// 一个事务里整体替换（design §4.3）。锁内只做本地读写，调用方负责备份与后续的刷新、下发。
fn apply_import(
    tx: &Transaction<'_>,
    prepared: &Prepared,
    outbound_interface: Option<String>,
    now: i64,
) -> AppResult<()> {
    // 切换记录是按组名的历史，留着无害；流量统计属于本机；settings 里其余键（尤其 android.per_app、
    // sysproxy.backup）不是配置的一部分，一律不动
    tx.execute_batch(
        "DELETE FROM node_fronts;
         DELETE FROM override_rules;
         DELETE FROM smart_groups;
         DELETE FROM subscriptions;",
    )?;

    let mut main_id = None;
    for sub in &prepared.subscriptions {
        let id = subscription_store::insert(
            tx,
            &NewSubscription {
                name: &sub.name,
                kind: sub.kind,
                url: sub.url.as_deref(),
                user_agent: &sub.user_agent,
                via_proxy: sub.via_proxy,
                interval_min: sub.interval_min,
            },
        )?;
        // insert 只写建档字段，enabled 走列默认值 1
        if !sub.enabled {
            tx.execute("UPDATE subscriptions SET enabled = 0 WHERE id = ?1", [id])?;
        }
        if sub.main {
            main_id = Some(id);
        }
        // 本地订阅的节点此刻就落库，事务提交后配置已经能编译；远程订阅等下面刷新
        if let Some(parsed) = &sub.parsed {
            subscription_store::save_success(tx, id, parsed, None, now)?;
        }
    }

    let mut smart_ids = HashMap::with_capacity(prepared.smart_groups.len());
    for group in &prepared.smart_groups {
        let id = compiler_store::insert_smart_group(tx, group)?;
        smart_ids.insert(group.name.clone(), id);
    }

    for rule in &prepared.rules {
        let target = with_smart_id(&rule.target, &smart_ids);
        compiler_store::insert_rule(
            tx,
            &RuleInput {
                target,
                ..rule.clone()
            },
        )?;
    }

    for (node_id, node_name, target) in &prepared.fronts {
        compiler_store::set_node_front(
            tx,
            &NodeFront {
                node_id: *node_id,
                node_name: node_name.clone(),
                target: with_smart_id(target, &smart_ids),
            },
        )?;
    }

    // 本机的出站网卡名不被导入覆盖；主订阅记成标了 main 的那条的新 id（没有就是 None）
    let mut settings = prepared.settings.clone();
    settings.main_subscription_id = main_id;
    settings.outbound_interface = outbound_interface;
    compiler_store::save_settings(tx, &settings)?;

    if let Some(entry) = &prepared.mesh {
        // 开关、访问权限和虚拟 IP 都是这台设备自己的选择，只换网络信息
        let mut mesh = db::get_setting::<MeshSettings>(tx, mesh::SETTINGS_KEY)?.unwrap_or_default();
        mesh.server = entry.server.clone();
        mesh.network_name = entry.network_name.clone();
        mesh.network_secret = entry.network_secret.clone();
        // 网络信息不全就开不了，留着「开」会让配置每次都注入失败
        mesh.enabled = mesh.enabled && mesh.normalized().is_ok();
        db::set_setting(tx, mesh::SETTINGS_KEY, &mesh)?;
    }

    // 本地订阅的节点已经在库里：全部是本地订阅时 reattach 的前置条件就满足，这里能立刻接上；
    // 还有远程订阅没加载时会自己跳过，等它们全部到齐再一次性接
    reattach(tx)?;
    Ok(())
}

/// 文件里的智能组序号 → 刚插入的真实 id。导入时按名字查，之后 id 就是引用键。
fn with_smart_id(target: &Target, smart_ids: &HashMap<String, i64>) -> Target {
    match target {
        Target::Smart { id, name } => Target::Smart {
            // prepare 已确认名字在文件里，这里走到 fallback 只可能是内部出错，留给编译期报「不存在」
            id: smart_ids.get(name).copied().unwrap_or(*id),
            name: name.clone(),
        },
        other => other.clone(),
    }
}

/// 把占位 id（< 0）按名称快照接回真实节点 id（design §3）。
///
/// 名称快照本来就是整个编译器认的找回键（`compile.rs` 的覆盖规则与智能组池、`chain.rs` 的前置），
/// 这里只是把它持久化成 id：之后订阅改名、多出同名节点都不会指错。接不回的保持负数，等下一次刷新。
///
/// 前置条件：所有启用的订阅都至少成功加载过一次（`updated_at` 非空），否则一行都不改。
/// 全局重名后缀（`subscription/store.rs::rename_all`）要等所有订阅的节点到齐才定下来，而导入后订阅是一个个
/// 刷新回来的，中途算出来的最终名只是临时值：排后的订阅先到，它的同名节点会暂时占用不带后缀的名字，
/// 这时候按名字接回就会永久指到错的节点上——等排前的订阅到齐、名字改回去也拉不回来。
/// 所以宁可先不接：编译期照样按名称快照找回（`compile.rs`、`chain.rs` 都是「先按 id、再按名称」），
/// 配置立刻可用；最后一个订阅加载成功时，那次 `save_success` 末尾的调用条件满足，一次性接回。
pub(crate) fn reattach(tx: &Transaction<'_>) -> AppResult<()> {
    let waiting: bool = tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM subscriptions WHERE enabled = 1 AND updated_at IS NULL)",
        [],
        |row| row.get(0),
    )?;
    if waiting {
        return Ok(());
    }

    let rules: Vec<(i64, String)> = {
        let mut stmt = tx.prepare(
            "SELECT target_node_id, target_name FROM override_rules
             WHERE target_kind = 'node' AND target_node_id < 0",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.collect::<Result<_, _>>()?
    };
    for (placeholder, name) in rules {
        if let Some(id) = attached(tx, &name)? {
            tx.execute(
                "UPDATE override_rules SET target_node_id = ?2 WHERE target_node_id = ?1",
                params![placeholder, id],
            )?;
        }
    }

    let picked: Vec<(i64, i64, String)> = {
        let mut stmt = tx.prepare(
            "SELECT group_id, node_id, node_name FROM smart_group_nodes
             WHERE node_id < 0 ORDER BY group_id, rowid",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        rows.collect::<Result<_, _>>()?
    };
    for (group, placeholder, name) in picked {
        let Some(id) = attached(tx, &name)? else {
            continue;
        };
        // 同组里已经选过这个节点（另一条占位接回了同一个 id）时只留一行，主键 (group_id, node_id) 不能重复
        let taken: bool = tx.query_row(
            "SELECT EXISTS (SELECT 1 FROM smart_group_nodes WHERE group_id = ?1 AND node_id = ?2)",
            params![group, id],
            |row| row.get(0),
        )?;
        if taken {
            tx.execute(
                "DELETE FROM smart_group_nodes WHERE group_id = ?1 AND node_id = ?2",
                params![group, placeholder],
            )?;
        } else {
            tx.execute(
                "UPDATE smart_group_nodes SET node_id = ?3 WHERE group_id = ?1 AND node_id = ?2",
                params![group, placeholder, id],
            )?;
        }
    }

    let landings: Vec<(i64, String)> = {
        let mut stmt =
            tx.prepare("SELECT node_id, node_name FROM node_fronts WHERE node_id < 0")?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.collect::<Result<_, _>>()?
    };
    for (placeholder, name) in landings {
        let Some(id) = attached(tx, &name)? else {
            continue;
        };
        // 真实 id 已经有一行时按 id 的优先（与 chain.rs「按 id 有设置的优先」一致），删掉占位这行
        let taken: bool = tx.query_row(
            "SELECT EXISTS (SELECT 1 FROM node_fronts WHERE node_id = ?1)",
            [id],
            |row| row.get(0),
        )?;
        if taken {
            tx.execute("DELETE FROM node_fronts WHERE node_id = ?1", [placeholder])?;
        } else {
            tx.execute(
                "UPDATE node_fronts SET node_id = ?2 WHERE node_id = ?1",
                params![placeholder, id],
            )?;
        }
    }

    let targets: Vec<(i64, String)> = {
        let mut stmt = tx.prepare(
            "SELECT target_node_id, target_name FROM node_fronts
             WHERE target_kind = 'node' AND target_node_id < 0",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.collect::<Result<_, _>>()?
    };
    for (placeholder, name) in targets {
        if let Some(id) = attached(tx, &name)? {
            tx.execute(
                "UPDATE node_fronts SET target_node_id = ?2 WHERE target_node_id = ?1",
                params![placeholder, id],
            )?;
        }
    }
    Ok(())
}

/// 启用订阅里的节点按最终名查 id。名称全局唯一（`nodes.name` UNIQUE），最多一条。
fn attached(tx: &Transaction<'_>, name: &str) -> AppResult<Option<i64>> {
    Ok(tx
        .query_row(
            "SELECT n.id FROM nodes n JOIN subscriptions s ON s.id = n.subscription_id
             WHERE s.enabled = 1 AND n.name = ?1 LIMIT 1",
            [name],
            |row| row.get(0),
        )
        .optional()?)
}

/// reattach 之后仍为负数的引用，按来源列出来给用户看。
fn collect_unresolved(tx: &Transaction<'_>) -> AppResult<Vec<UnresolvedRef>> {
    let mut out = Vec::new();

    let rules: Vec<RuleRow> = {
        let mut stmt = tx.prepare(
            "SELECT type, payload, target_kind, target_name, target_node_id
             FROM override_rules ORDER BY position, id",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(RuleRow {
                rule_type: row.get(0)?,
                payload: row.get(1)?,
                kind: row.get(2)?,
                name: row.get(3)?,
                node_id: row.get(4)?,
            })
        })?;
        rows.collect::<Result<_, _>>()?
    };
    for (index, rule) in rules.into_iter().enumerate() {
        if rule.kind != "node" || !rule.node_id.is_some_and(|id| id < 0) {
            continue;
        }
        out.push(UnresolvedRef {
            source: UnresolvedSource::Rule,
            // 序号按界面上的顺序（1 起），和规则页对得上
            owner: format!("规则 #{} {} {}", index + 1, rule.rule_type, rule.payload),
            node: rule.name.unwrap_or_default(),
        });
    }

    let picked: Vec<(String, String)> = {
        let mut stmt = tx.prepare(
            "SELECT g.name, n.node_name FROM smart_group_nodes n
             JOIN smart_groups g ON g.id = n.group_id
             WHERE n.node_id < 0 ORDER BY g.id, n.rowid",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.collect::<Result<_, _>>()?
    };
    for (group, node) in picked {
        out.push(UnresolvedRef {
            source: UnresolvedSource::SmartGroup,
            owner: format!("智能组 {group}"),
            node,
        });
    }

    // 落地自己都接不回（落地行的主键就是占位）时，这条链也摆不出来
    let landings: Vec<String> = {
        let mut stmt = tx.prepare("SELECT node_name FROM node_fronts WHERE node_id < 0")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        rows.collect::<Result<_, _>>()?
    };
    for landing in landings {
        out.push(UnresolvedRef {
            source: UnresolvedSource::Front,
            owner: format!("链式代理 {landing}"),
            node: landing,
        });
    }

    let targets: Vec<(String, String)> = {
        let mut stmt = tx.prepare(
            "SELECT node_name, target_name FROM node_fronts
             WHERE target_kind = 'node' AND target_node_id < 0",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.collect::<Result<_, _>>()?
    };
    for (landing, node) in targets {
        out.push(UnresolvedRef {
            source: UnresolvedSource::Front,
            owner: format!("链式代理 {landing}"),
            node,
        });
    }
    Ok(out)
}

/// 覆盖规则的一行，`collect_unresolved` 只关心目标是不是接不回的节点引用。
struct RuleRow {
    rule_type: String,
    payload: String,
    kind: String,
    name: Option<String>,
    node_id: Option<i64>,
}

// ---- 备份与刷新 ----

/// 备份当前配置到 `<数据目录>/backups/config-<Unix 毫秒>.json`。核心没有日期库依赖，不为文件名引入；
/// 文件里的 `exportedAt` 和界面展示的路径足够用户辨认。
///
/// 时间戳用毫秒而不是秒：同一秒内连做两次导入时，秒级文件名会撞在一起，第二次的备份把第一次的覆盖掉，
/// 而第一次里才是用户导入前的配置。
fn backup(ctx: &Core) -> AppResult<String> {
    let dir = backup_dir(ctx);
    fs::create_dir_all(&dir)?;
    let text = export(ctx)?;
    let path = dir.join(format!("config-{}.json", now_millis()));
    // create_new 而不是 write：万一还是撞名（同一毫秒内两次导入），宁可报错也不导入，
    // 已有备份是用户回滚的唯一依据，覆盖了就找不回来
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::AlreadyExists => AppError::Transfer(format!(
                "备份文件 {} 已存在，为免覆盖已有备份，这次导入没有执行",
                path.display()
            )),
            _ => AppError::Io(e),
        })?;
    file.write_all(text.as_bytes())?;
    prune_backups(&dir);
    Ok(path.display().to_string())
}

/// 只留最新的 [`BACKUP_KEEP`] 个。旧版本写过秒级（10 位）文件名，现在写毫秒级（13 位），两种都要认；
/// 按文件名里的数字排，按字符串排的话位数一变顺序就不代表时间了。删不掉只记日志，备份本身已经写成。
fn prune_backups(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut backups: Vec<(i64, String)> = entries
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            Some((backup_stamp(&name)?, name))
        })
        .collect();
    if backups.len() <= BACKUP_KEEP {
        return;
    }
    backups.sort_by_key(|(stamp, _)| *stamp);
    for (_, name) in backups.iter().take(backups.len() - BACKUP_KEEP) {
        if let Err(e) = fs::remove_file(dir.join(name)) {
            tracing::warn!(file = %name, error = %e, "清理旧备份失败");
        }
    }
}

/// 备份文件名里的时间戳。不是 `config-<数字>.json` 的文件（用户自己放的、手改过名的）不算备份，不参与清理。
fn backup_stamp(name: &str) -> Option<i64> {
    name.strip_prefix("config-")?
        .strip_suffix(".json")?
        .parse()
        .ok()
}

/// 刷新全部启用的远程订阅，最多 [`REFRESH_CONCURRENCY`] 个并发。单个失败不影响其他，
/// 订阅名和原因回给界面。每次刷新成功时 `save_success` 末尾都会跑一遍 reattach，
/// 要等最后一个订阅到齐那次才真的接回（见 `reattach` 的前置条件）。
async fn refresh_remote(ctx: &Arc<Core>) -> Vec<RefreshFailure> {
    let subs = match ctx.with_db(remote_subscriptions) {
        Ok(subs) => subs,
        Err(e) => {
            tracing::warn!(error = %e, "读取要刷新的订阅失败");
            return Vec::new();
        }
    };
    let mut failures = Vec::new();
    let mut pending = stream::iter(subs)
        .map(|(id, name)| {
            let ctx = Arc::clone(ctx);
            async move {
                match ctx.subscriptions().refresh(id).await {
                    Ok(_) => None,
                    Err(e) => Some(RefreshFailure {
                        name,
                        reason: e.to_string(),
                    }),
                }
            }
        })
        .buffer_unordered(REFRESH_CONCURRENCY);
    while let Some(failure) = pending.next().await {
        if let Some(failure) = failure {
            failures.push(failure);
        }
    }
    failures
}

fn remote_subscriptions(conn: &Connection) -> AppResult<Vec<(i64, String)>> {
    let mut stmt = conn.prepare(
        "SELECT id, name FROM subscriptions
         WHERE enabled = 1 AND kind = 'remote' AND url IS NOT NULL ORDER BY id",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or_default()
}

/// 备份文件名用的毫秒时间戳，13 位，字典序也还是时间序。
fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compiler::model::DnsMode;
    use serde_json::json;

    fn conn() -> Connection {
        let mut conn = Connection::open_in_memory().expect("memory db");
        conn.pragma_update(None, "foreign_keys", "ON").expect("fk");
        db::migrate(&mut conn).expect("migrate");
        conn
    }

    fn parsed(names: &[&str]) -> Parsed {
        Parsed {
            proxies: names
                .iter()
                .map(|n| {
                    let Value::Object(m) = json!({
                        "name": n, "type": "ss", "server": "e.com", "port": 443,
                        "cipher": "aes-128-gcm", "password": "p"
                    }) else {
                        unreachable!()
                    };
                    m
                })
                .collect(),
            source_config: None,
            skipped: 0,
            filtered: 0,
        }
    }

    fn add_sub(
        conn: &mut Connection,
        name: &str,
        kind: Kind,
        url: Option<&str>,
        interval_min: i64,
    ) -> i64 {
        let tx = conn.transaction().expect("tx");
        let id = subscription_store::insert(
            &tx,
            &NewSubscription {
                name,
                kind,
                url,
                user_agent: "clash.meta",
                via_proxy: false,
                interval_min,
            },
        )
        .expect("insert");
        tx.commit().expect("commit");
        id
    }

    fn save(conn: &mut Connection, id: i64, names: &[&str]) {
        let tx = conn.transaction().expect("tx");
        subscription_store::save_success(&tx, id, &parsed(names), None, 100).expect("save");
        tx.commit().expect("commit");
    }

    fn node_id(conn: &Connection, name: &str) -> i64 {
        conn.query_row("SELECT id FROM nodes WHERE name = ?1", [name], |row| {
            row.get(0)
        })
        .expect("node id")
    }

    fn subscription_id(conn: &Connection, name: &str) -> i64 {
        conn.query_row(
            "SELECT id FROM subscriptions WHERE name = ?1",
            [name],
            |r| r.get(0),
        )
        .expect("subscription id")
    }

    /// 表里还是占位值（< 0）的节点引用条数：规则目标、智能组池、前置落地、前置节点目标。
    fn placeholder_count(conn: &Connection) -> i64 {
        conn.query_row(
            "SELECT (SELECT count(*) FROM override_rules WHERE target_kind = 'node' AND target_node_id < 0)
                  + (SELECT count(*) FROM smart_group_nodes WHERE node_id < 0)
                  + (SELECT count(*) FROM node_fronts WHERE node_id < 0)
                  + (SELECT count(*) FROM node_fronts WHERE target_kind = 'node' AND target_node_id < 0)",
            [],
            |row| row.get(0),
        )
        .expect("placeholder count")
    }

    fn with_tx<T>(
        conn: &Connection,
        f: impl FnOnce(&Transaction<'_>) -> AppResult<T>,
    ) -> AppResult<T> {
        let tx = conn.unchecked_transaction().expect("tx");
        let out = f(&tx)?;
        tx.commit().expect("commit");
        Ok(out)
    }

    /// 全部业务表的逐行取值，用来断言「拒绝导入时库一行都没变」。
    fn fingerprint(conn: &Connection) -> String {
        let mut out = String::new();
        for sql in [
            "SELECT id, name, kind, url, user_agent, via_proxy, interval_min, enabled, source_config FROM subscriptions ORDER BY id",
            "SELECT id, subscription_id, origin_name, origin_seq, position, name, type, server, port, raw FROM nodes ORDER BY id",
            "SELECT id, position, type, payload, target_kind, target_name, target_node_id, target_smart_id, no_resolve, enabled FROM override_rules ORDER BY id",
            "SELECT id, name, pool_kind, region, probe_url, failover_only FROM smart_groups ORDER BY id",
            "SELECT group_id, node_id, node_name FROM smart_group_nodes ORDER BY group_id, node_id",
            "SELECT node_id, node_name, target_kind, target_name, target_node_id, target_smart_id FROM node_fronts ORDER BY node_id",
            "SELECT key, value FROM settings ORDER BY key",
        ] {
            let mut stmt = conn.prepare(sql).expect("prepare");
            let columns = stmt.column_count();
            let mut rows = stmt.query([]).expect("query");
            while let Some(row) = rows.next().expect("row") {
                for index in 0..columns {
                    out.push_str(&format!("{:?}|", row.get_ref(index).expect("cell")));
                }
                out.push('\n');
            }
            out.push_str("--\n");
        }
        out
    }

    /// 走一遍导入的核心步骤。备份、内核设置、刷新订阅带副作用，测试里不跑。
    async fn import_into(conn: &mut Connection, text: &str) -> Vec<UnresolvedRef> {
        let prepared = prepare(parse_file(text).expect("config file"))
            .await
            .expect("prepare");
        let outbound = compiler_store::settings(conn)
            .expect("settings")
            .outbound_interface;
        let tx = conn.transaction().expect("tx");
        apply_import(&tx, &prepared, outbound, 100).expect("apply");
        let unresolved = collect_unresolved(&tx).expect("unresolved");
        tx.commit().expect("commit");
        unresolved
    }

    async fn try_import(conn: &mut Connection, text: &str) -> AppResult<()> {
        let prepared = prepare(parse_file(text)?).await?;
        let outbound = compiler_store::settings(conn)?.outbound_interface;
        let tx = conn.transaction()?;
        apply_import(&tx, &prepared, outbound, 100)?;
        tx.commit()?;
        Ok(())
    }

    /// 两个订阅（一远程一本地，远程是主订阅）、手选与地区两种智能组、各种目标形态的规则、
    /// 两条前置，以及改过的编译器和内核设置。
    fn seed_scene(conn: &mut Connection) {
        let remote = add_sub(
            conn,
            "机场A",
            Kind::Remote,
            Some("https://example.com/sub"),
            720,
        );
        let local = add_sub(conn, "自建", Kind::Local, None, 0);
        save(conn, remote, &["日本 01", "新加坡 02"]);
        // 本地订阅也带一个「日本 01」：远程订阅排前面，本地这个的最终名是「日本 01 · 自建」。
        // 导入后本地先落库、远程还没刷新，它会临时占住不带后缀的名字，正是 reattach 必须等的场景
        save(conn, local, &["香港 03", "日本 01"]);

        let jp = node_id(conn, "日本 01");
        let sg = node_id(conn, "新加坡 02");
        let hk = node_id(conn, "香港 03");

        let picked = with_tx(conn, |tx| {
            compiler_store::insert_smart_group(
                tx,
                &SmartGroupInput {
                    name: "手选".into(),
                    pool: Pool::Nodes {
                        nodes: vec![
                            PoolNode {
                                id: jp,
                                name: "日本 01".into(),
                            },
                            PoolNode {
                                id: hk,
                                name: "香港 03".into(),
                            },
                        ],
                    },
                    probe_url: None,
                    failover_only: false,
                },
            )
        })
        .expect("smart group");
        with_tx(conn, |tx| {
            compiler_store::insert_smart_group(
                tx,
                &SmartGroupInput {
                    name: "低延迟".into(),
                    pool: Pool::Region { code: "JP".into() },
                    probe_url: Some("https://example.com/204".into()),
                    failover_only: true,
                },
            )
        })
        .expect("smart group");

        for rule in [
            RuleInput {
                rule_type: RuleType::DomainSuffix,
                payload: "example.com".into(),
                target: Target::Node {
                    id: jp,
                    name: "日本 01".into(),
                },
                no_resolve: false,
                enabled: true,
            },
            RuleInput {
                rule_type: RuleType::Domain,
                payload: "smart.example".into(),
                target: Target::Smart {
                    id: picked,
                    name: "手选".into(),
                },
                no_resolve: false,
                enabled: true,
            },
            RuleInput {
                rule_type: RuleType::Geosite,
                payload: "cn".into(),
                target: Target::Group {
                    name: "PROXY".into(),
                },
                no_resolve: false,
                enabled: true,
            },
        ] {
            with_tx(conn, |tx| compiler_store::insert_rule(tx, &rule)).expect("rule");
        }

        with_tx(conn, |tx| {
            compiler_store::set_node_front(
                tx,
                &NodeFront {
                    node_id: hk,
                    node_name: "香港 03".into(),
                    target: Target::Node {
                        id: jp,
                        name: "日本 01".into(),
                    },
                },
            )
        })
        .expect("front");
        with_tx(conn, |tx| {
            compiler_store::set_node_front(
                tx,
                &NodeFront {
                    node_id: sg,
                    node_name: "新加坡 02".into(),
                    target: Target::Smart {
                        id: picked,
                        name: "手选".into(),
                    },
                },
            )
        })
        .expect("front");

        let mut settings = CompilerSettings {
            main_subscription_id: Some(remote),
            ipv6: true,
            dns_mode: DnsMode::RedirHost,
            probe_url: "http://cp.cloudflare.com".into(),
            find_process: false,
            outbound_interface: Some("以太网".into()),
            ..CompilerSettings::default()
        };
        settings.engine.interval_sec = 120;
        settings.engine.select.cooldown_sec = 30;
        compiler_store::save_settings(conn, &settings).expect("compiler settings");
        db::set_setting(
            conn,
            SETTINGS_KEY,
            &CoreSettings {
                mode: Mode::Global,
                tun: true,
                allow_lan: true,
                mixed_port: 17890,
                system_proxy: true,
            },
        )
        .expect("core settings");
    }

    /// 导入不会走 CoreManager，测试里手工把内核设置的可移植部分落库来模拟它的副作用。
    fn apply_core_selection(conn: &Connection, text: &str) {
        let core = parse_file(text).expect("file").data.core_settings;
        let mut current: CoreSettings = db::get_setting(conn, SETTINGS_KEY)
            .expect("read")
            .unwrap_or_default();
        current.mode = core.mode;
        current.allow_lan = core.allow_lan;
        current.mixed_port = core.mixed_port;
        db::set_setting(conn, SETTINGS_KEY, &current).expect("write");
    }

    #[test]
    fn pruning_keeps_the_newest_backups_across_second_and_millisecond_names() {
        let dir = tempfile::tempdir().expect("tempdir");
        // 旧版本写的秒级文件名（10 位）和现在的毫秒级（13 位）混在一个目录里，两种都要能识别和清理
        for offset in 0..3 {
            let name = format!("config-{}.json", 1_700_000_000 + offset as i64);
            fs::write(dir.path().join(name), "{}").expect("write");
        }
        for offset in 0..BACKUP_KEEP {
            let name = format!("config-{}.json", 1_700_000_000_000 + offset as i64 * 1000);
            fs::write(dir.path().join(name), "{}").expect("write");
        }
        // 目录里别的文件不属于备份，不能动
        fs::write(dir.path().join("notes.txt"), "x").expect("write");
        fs::write(dir.path().join("config-manual.json"), "x").expect("write");

        prune_backups(dir.path());

        let mut left: Vec<String> = fs::read_dir(dir.path())
            .expect("read")
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        left.sort();
        // 秒级那 3 个数字上最小，就算名字位数不同也得按数字排在最前面被清掉
        for offset in 0..3 {
            assert!(
                !left.contains(&format!("config-{}.json", 1_700_000_000 + offset as i64)),
                "旧版本的秒级备份也要能被清理：{left:?}"
            );
        }
        assert!(left.contains(&format!("config-{}.json", 1_700_000_000_000i64)));
        assert!(left.contains(&format!(
            "config-{}.json",
            1_700_000_000_000 + (BACKUP_KEEP as i64 - 1) * 1000
        )));
        assert!(left.contains(&"notes.txt".to_owned()));
        assert!(left.contains(&"config-manual.json".to_owned()));
    }

    #[tokio::test]
    async fn round_trip_restores_the_same_config() {
        let mut source = conn();
        seed_scene(&mut source);
        let text = export_text(&source).expect("export");
        let exported: Value = serde_json::from_str(&text).expect("json");
        assert_eq!(exported["format"], FORMAT);
        assert_eq!(exported["version"], 1);

        let mut target = conn();
        let unresolved = import_into(&mut target, &text).await;
        // 远程订阅还没加载，全局重名后缀还没定下来，reattach 一行都不接：引用全是占位值。
        // 本地订阅的「香港 03」此刻名字是对的，但「日本 01」还被它临时占着，这时候接就会接到错的节点
        assert!(unresolved.contains(&UnresolvedRef {
            source: UnresolvedSource::Rule,
            owner: "规则 #1 DOMAIN-SUFFIX example.com".into(),
            node: "日本 01".into(),
        }));
        assert!(
            unresolved
                .iter()
                .any(|r| r.source == UnresolvedSource::SmartGroup && r.node == "日本 01")
        );
        assert!(
            unresolved
                .iter()
                .any(|r| r.source == UnresolvedSource::Front
                    && r.owner == "链式代理 新加坡 02"
                    && r.node == "新加坡 02")
        );
        assert!(
            unresolved.iter().any(|r| r.node == "香港 03"),
            "本地订阅的引用也得等所有订阅到齐：{unresolved:?}"
        );

        // 模拟远程订阅刷新成功：同样的节点、同样的顺序
        let remote = subscription_id(&target, "机场A");
        save(&mut target, remote, &["日本 01", "新加坡 02"]);
        // 到齐之后本地那个改回「日本 01 · 自建」，规则引用接到远程订阅的「日本 01」
        let rule_node: i64 = target
            .query_row(
                "SELECT target_node_id FROM override_rules WHERE target_kind = 'node'",
                [],
                |row| row.get(0),
            )
            .expect("rule");
        let rule_sub: i64 = target
            .query_row(
                "SELECT subscription_id FROM nodes WHERE id = ?1",
                [rule_node],
                |row| row.get(0),
            )
            .expect("node");
        assert_eq!(
            rule_sub, remote,
            "接的是远程订阅那个「日本 01」，不是本地临时占过名的那个"
        );

        apply_core_selection(&target, &text);

        let again: Value =
            serde_json::from_str(&export_text(&target).expect("re-export")).expect("json");
        assert_eq!(again["data"], exported["data"]);
    }

    #[tokio::test]
    async fn unresolved_refs_attach_after_the_next_successful_refresh() {
        let mut source = conn();
        seed_scene(&mut source);
        let text = export_text(&source).expect("export");
        let mut target = conn();
        let unresolved = import_into(&mut target, &text).await;
        assert!(!unresolved.is_empty());

        let remote = subscription_id(&target, "机场A");
        save(&mut target, remote, &["日本 01", "新加坡 02"]);

        let tx = target.transaction().expect("tx");
        let left = collect_unresolved(&tx).expect("unresolved");
        tx.commit().expect("commit");
        assert!(left.is_empty(), "{left:?}");

        // 引用现在都是真实的正数 id，名称快照也对得上真实名字
        let saved: Vec<(String, i64)> = {
            let mut stmt = target
                .prepare("SELECT target_name, target_node_id FROM override_rules WHERE target_kind = 'node'")
                .expect("prepare");
            let rows = stmt
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
                .expect("query");
            rows.collect::<Result<_, _>>().expect("rows")
        };
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].0, "日本 01");
        assert_eq!(
            saved[0].1,
            node_id(&target, "日本 01"),
            "按名字接到了远程订阅的那个节点"
        );
    }

    #[tokio::test]
    async fn duplicate_names_attach_only_after_the_earlier_subscription_loads() {
        let mut source = conn();
        let a = add_sub(&mut source, "A", Kind::Remote, Some("https://e.com/a"), 0);
        let b = add_sub(&mut source, "B", Kind::Remote, Some("https://e.com/b"), 0);
        save(&mut source, a, &["X"]);
        save(&mut source, b, &["X"]);
        // 导出时 A 的节点叫「X」、B 的叫「X · B」，规则引用的是 A 那个
        let first = node_id(&source, "X");
        with_tx(&source, |tx| {
            compiler_store::insert_rule(
                tx,
                &RuleInput {
                    rule_type: RuleType::Domain,
                    payload: "x.example".into(),
                    target: Target::Node {
                        id: first,
                        name: "X".into(),
                    },
                    no_resolve: false,
                    enabled: true,
                },
            )
        })
        .expect("rule");

        let text = export_text(&source).expect("export");
        let mut target = conn();
        import_into(&mut target, &text).await;
        let a2 = subscription_id(&target, "A");
        let b2 = subscription_id(&target, "B");

        // B 先刷新完：它的节点此刻还顶着不带后缀的「X」（A 的节点还没来，重名后缀算不出来），
        // 这时候按名字接回就会永久指到 B 上
        save(&mut target, b2, &["X"]);
        let held: i64 = target
            .query_row(
                "SELECT target_node_id FROM override_rules WHERE target_kind = 'node'",
                [],
                |row| row.get(0),
            )
            .expect("rule");
        assert!(held < 0, "还有订阅没加载，占位 id 不能接：{held}");

        // A 到齐后名字定下来：B 的改成「X · B」，A 的仍是「X」
        save(&mut target, a2, &["X"]);
        let (node, name): (i64, String) = target
            .query_row(
                "SELECT n.id, n.name FROM override_rules r JOIN nodes n ON n.id = r.target_node_id",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("attached");
        assert_eq!(name, "X");
        let owner: i64 = target
            .query_row(
                "SELECT subscription_id FROM nodes WHERE id = ?1",
                [node],
                |row| row.get(0),
            )
            .expect("node");
        assert_eq!(owner, a2, "接回排前那个订阅的节点");
    }

    #[tokio::test]
    async fn reattach_waits_while_an_enabled_subscription_has_never_loaded() {
        let mut source = conn();
        seed_scene(&mut source);
        let text = export_text(&source).expect("export");
        let mut target = conn();
        import_into(&mut target, &text).await;

        // 远程订阅从来没有加载成功过：本地订阅的节点已经在库里，但名字随时会被后来的重名节点挤掉。
        // 导入事务里那次 reattach 已经跳过了，这里把一条引用改回占位，模拟「有东西等着接」的状态
        let rule_id: i64 = target
            .query_row(
                "SELECT id FROM override_rules WHERE target_kind = 'node'",
                [],
                |row| row.get(0),
            )
            .expect("rule");
        target
            .execute(
                "UPDATE override_rules SET target_node_id = -1 WHERE id = ?1",
                [rule_id],
            )
            .expect("reset placeholder");
        with_tx(&target, reattach).expect("reattach");
        let still: i64 = target
            .query_row(
                "SELECT target_node_id FROM override_rules WHERE id = ?1",
                [rule_id],
                |row| row.get(0),
            )
            .expect("rule");
        assert_eq!(still, -1, "还有启用的订阅没加载，一个占位都不能接");

        // 订阅到齐后同一个调用就接得上了，说明上面的「没动」是前置条件挡住的
        let remote = subscription_id(&target, "机场A");
        save(&mut target, remote, &["日本 01", "新加坡 02"]);
        assert_eq!(placeholder_count(&target), 0, "全部加载后应当一次接回");
        let attached: i64 = target
            .query_row(
                "SELECT target_node_id FROM override_rules WHERE id = ?1",
                [rule_id],
                |row| row.get(0),
            )
            .expect("rule");
        let owner: i64 = target
            .query_row(
                "SELECT subscription_id FROM nodes WHERE id = ?1",
                [attached],
                |row| row.get(0),
            )
            .expect("node");
        assert_eq!(owner, remote, "订阅到齐后接回的是远程订阅的节点");
    }

    #[tokio::test]
    async fn export_leaves_out_machine_specific_and_derived_data() {
        let mut conn = conn();
        seed_scene(&mut conn);
        db::set_setting(&conn, "sysproxy.backup", &json!({"proxy": "x"})).expect("backup");
        db::set_setting(&conn, "android.per_app", &json!({"apps": ["com.a"]})).expect("per app");
        conn.execute_batch(
            "INSERT INTO probe_samples (node_id, url, probed_at, delay)
                 SELECT id, 'https://probe.example', 100, 42 FROM nodes LIMIT 1;
             INSERT INTO switch_events (group_name, switched_at, to_node, reason, snapshot)
                 VALUES ('手选', 100, '日本 01', 'initial', '{}');
             INSERT INTO traffic_hourly (hour, host, process, node, rule, upload, download)
                 VALUES (100, 'h', 'p', 'n', 'r', 1, 2);",
        )
        .expect("derived rows");

        let text = export_text(&conn).expect("export");
        for forbidden in [
            "origin_seq",
            "probe_samples",
            "switch_events",
            "traffic",
            "sysproxy.backup",
            "android.per_app",
            "以太网",
            "\"systemProxy\"",
            "\"tun\"",
        ] {
            assert!(
                !text.contains(forbidden),
                "「{forbidden}」不该出现在导出文件里：\n{text}"
            );
        }
        // 配置本身要带上：订阅链接、本地内容、规则、智能组、前置
        assert!(text.contains("https://example.com/sub"));
        // 本地订阅的内容是嵌在 JSON 里的字符串，引号被转义
        assert!(text.contains("proxies"), "{text}");
        assert!(text.contains("DOMAIN-SUFFIX"));
        assert!(text.contains("手选"));
        assert!(text.contains("nodeFronts"));
    }

    fn mesh(conn: &Connection) -> MeshSettings {
        db::get_setting(conn, mesh::SETTINGS_KEY)
            .expect("read")
            .unwrap_or_default()
    }

    fn mesh_settings(server: &str, ip: &str) -> MeshSettings {
        MeshSettings {
            enabled: true,
            server: server.into(),
            network_name: "home".into(),
            network_secret: "test-secret".into(),
            virtual_ip: ip.into(),
            allow_access: true,
        }
    }

    #[tokio::test]
    async fn mesh_moves_the_network_but_not_this_device() {
        let source = conn();
        let sent = mesh_settings("tcp://new.example:1", "10.144.77.2/24");
        db::set_setting(&source, mesh::SETTINGS_KEY, &sent).expect("save");
        let text = export_text(&source).expect("export");
        assert!(!text.contains("10.144.77.2"), "虚拟 IP 不能进文件");

        // 没配过组网的设备：带上网络信息，但不会自己打开
        let mut fresh = conn();
        import_into(&mut fresh, &text).await;
        let got = mesh(&fresh);
        assert_eq!(got.server, "tcp://new.example:1");
        assert_eq!(got.network_secret, "test-secret");
        assert!(!got.enabled && !got.allow_access && got.virtual_ip.is_empty());

        // 已经在用的设备：开关、访问权限和虚拟 IP 保持自己的
        let mut used = conn();
        let own = MeshSettings {
            allow_access: false,
            ..mesh_settings("tcp://old.example:1", "10.144.77.3/24")
        };
        db::set_setting(&used, mesh::SETTINGS_KEY, &own).expect("save");
        import_into(&mut used, &text).await;
        let got = mesh(&used);
        assert_eq!(got.server, "tcp://new.example:1");
        assert_eq!(got.virtual_ip, "10.144.77.3/24");
        assert!(got.enabled && !got.allow_access);
    }

    #[tokio::test]
    async fn files_without_mesh_leave_it_alone_and_bad_ones_are_rejected() {
        let text = export_text(&conn()).expect("export");
        assert!(!text.contains("\"mesh\""));
        let mut target = conn();
        let own = mesh_settings("tcp://old.example:1", "10.144.77.3/24");
        db::set_setting(&target, mesh::SETTINGS_KEY, &own).expect("save");
        import_into(&mut target, &text).await;
        assert_eq!(mesh(&target), own);

        let bad = export_text(&target)
            .expect("export")
            .replace("tcp://old.example:1", "udp://old.example:1");
        assert!(try_import(&mut target, &bad).await.is_err());
        assert_eq!(mesh(&target), own);
    }

    #[tokio::test]
    async fn import_keeps_machine_settings_and_local_values() {
        let mut source = conn();
        seed_scene(&mut source);
        let text = export_text(&source).expect("export");

        let mut target = conn();
        db::set_setting(&target, "android.per_app", &json!({"apps": ["com.a"]})).expect("per app");
        db::set_setting(
            &target,
            "sysproxy.backup",
            &json!({"server": "127.0.0.1:7890"}),
        )
        .expect("backup");
        compiler_store::save_settings(
            &target,
            &CompilerSettings {
                outbound_interface: Some("本机网卡".into()),
                ..CompilerSettings::default()
            },
        )
        .expect("compiler settings");

        import_into(&mut target, &text).await;

        assert_eq!(
            db::get_setting::<Value>(&target, "android.per_app").expect("read"),
            Some(json!({"apps": ["com.a"]}))
        );
        assert_eq!(
            db::get_setting::<Value>(&target, "sysproxy.backup").expect("read"),
            Some(json!({"server": "127.0.0.1:7890"}))
        );
        let settings = compiler_store::settings(&target).expect("settings");
        assert_eq!(settings.outbound_interface.as_deref(), Some("本机网卡"));
        assert!(settings.ipv6, "文件里的其它编译器设置照常导入");
        assert_eq!(settings.main_subscription_id, Some(1));
    }

    #[tokio::test]
    async fn invalid_files_are_rejected_without_touching_the_database() {
        let mut conn = conn();
        seed_scene(&mut conn);
        let before = fingerprint(&conn);

        let bad_main = r#"{"format":"fluxgate-config","version":1,"data":{"subscriptions":[
            {"name":"a","kind":"remote","url":"https://e.com/a","main":true},
            {"name":"b","kind":"remote","url":"https://e.com/b","main":true}]}}"#;
        let cases = [
            // 不是 JSON、格式标识不对、版本过新、字段类型错
            ("不是 JSON", "这不是 JSON".to_owned()),
            ("格式标识", r#"{"format":"other","version":1,"data":{}}"#.to_owned()),
            ("版本过新", r#"{"format":"fluxgate-config","version":2,"data":{}}"#.to_owned()),
            (
                "字段类型",
                r#"{"format":"fluxgate-config","version":1,"data":{"subscriptions":[{"name":"a","kind":"remote","url":"https://e.com","intervalMin":"很多"}]}}"#.to_owned(),
            ),
            ("两条主订阅", bad_main.to_owned()),
            (
                "规则指向不存在的智能组",
                r#"{"format":"fluxgate-config","version":1,"data":{"overrideRules":[{"ruleType":"DOMAIN","payload":"a.com","target":{"kind":"smart","name":"不存在"},"noResolve":false,"enabled":true}]}}"#.to_owned(),
            ),
            (
                "本地内容无法解析",
                r#"{"format":"fluxgate-config","version":1,"data":{"subscriptions":[{"name":"本地","kind":"local","content":"完全不是订阅内容"}]}}"#.to_owned(),
            ),
        ];
        for (label, text) in cases {
            let err = try_import(&mut conn, &text).await.expect_err(label);
            assert_eq!(fingerprint(&conn), before, "{label} 失败后库不能变：{err}");
        }

        // 版本过新的提示写清楚下一步
        let err = try_import(
            &mut conn,
            r#"{"format":"fluxgate-config","version":9,"data":{}}"#,
        )
        .await
        .expect_err("版本过新");
        assert!(err.to_string().contains("请先升级 FluxGate"), "{err}");
    }

    #[tokio::test]
    async fn apply_without_commit_leaves_the_database_untouched() {
        let mut conn = conn();
        seed_scene(&mut conn);
        let before = fingerprint(&conn);
        let text = export_text(&conn).expect("export");
        let prepared = prepare(parse_file(&text).expect("file"))
            .await
            .expect("prepare");
        {
            let tx = conn.transaction().expect("tx");
            apply_import(&tx, &prepared, None, 100).expect("apply");
            // 不提交：模拟事务中途失败时的回滚
        }
        assert_eq!(fingerprint(&conn), before);
    }

    #[tokio::test]
    async fn missing_optional_fields_fall_back_to_defaults() {
        let text = r#"{"format":"fluxgate-config","version":1,"data":{"subscriptions":[
            {"name":"本地","kind":"local","content":"proxies:\n- {name: a, type: ss, server: e.com, port: 443, cipher: aes-128-gcm, password: p}"}]}}"#;
        let mut conn = conn();
        import_into(&mut conn, text).await;

        let view = subscription_store::get(&conn, 1).expect("subscription");
        assert_eq!(view.kind, Kind::Local);
        assert_eq!(view.user_agent, "clash.meta");
        assert_eq!(view.interval_min, 0);
        assert!(view.enabled);
        assert!(!view.has_config, "只带 proxies 的 YAML 仍是纯节点订阅");
        assert_eq!(
            compiler_store::settings(&conn).expect("settings"),
            CompilerSettings::default()
        );
    }

    #[tokio::test]
    async fn local_subscription_content_round_trips_node_names_and_order() {
        let mut source = conn();
        let id = add_sub(&mut source, "本地", Kind::Local, None, 0);
        save(&mut source, id, &["日本 01", "香港 03"]);
        let text = export_text(&source).expect("export");
        let content = parse_file(&text).expect("file").data.subscriptions[0]
            .content
            .clone()
            .expect("content");
        assert!(content.contains("\"proxies\""), "{content}");
        // 名字是订阅里的原名，不是加过后缀的最终名
        assert!(content.contains("\"日本 01\""), "{content}");

        let mut target = conn();
        import_into(&mut target, &text).await;
        let rows: Vec<(String, String, i64)> = {
            let mut stmt = target
                .prepare("SELECT origin_name, name, position FROM nodes ORDER BY position")
                .expect("prepare");
            let rows = stmt
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
                .expect("query");
            rows.collect::<Result<_, _>>().expect("rows")
        };
        assert_eq!(
            rows,
            [
                ("日本 01".to_owned(), "日本 01".to_owned(), 0),
                ("香港 03".to_owned(), "香港 03".to_owned(), 1),
            ]
        );
    }

    #[tokio::test]
    async fn local_subscription_with_full_config_is_exported_verbatim() {
        let mut source = conn();
        let id = add_sub(&mut source, "本地", Kind::Local, None, 0);
        let mut parsed = parsed(&["日本 01"]);
        parsed.source_config = Some(
            serde_json::from_value(json!({
                "proxies": [{ "name": "日本 01", "type": "ss", "server": "e.com", "port": 443 }],
                "proxy-groups": [{ "name": "PROXY", "type": "select", "proxies": ["日本 01"] }],
                "rules": ["MATCH,PROXY"]
            }))
            .expect("config map"),
        );
        let tx = source.transaction().expect("tx");
        subscription_store::save_success(&tx, id, &parsed, None, 100).expect("save");
        tx.commit().expect("commit");

        let text = export_text(&source).expect("export");
        assert!(text.contains("MATCH,PROXY"));

        let mut target = conn();
        import_into(&mut target, &text).await;
        let raw: String = target
            .query_row("SELECT source_config FROM subscriptions", [], |row| {
                row.get(0)
            })
            .expect("source config");
        let config: Value = serde_json::from_str(&raw).expect("json");
        assert_eq!(config["rules"][0], "MATCH,PROXY");
        assert_eq!(config["proxy-groups"][0]["name"], "PROXY");
        assert_eq!(config["proxies"][0]["name"], "日本 01");
    }

    #[tokio::test]
    async fn subscription_order_restores_the_same_final_names() {
        let mut source = conn();
        let a = add_sub(&mut source, "A", Kind::Remote, Some("https://e.com/a"), 0);
        let b = add_sub(&mut source, "B", Kind::Remote, Some("https://e.com/b"), 0);
        save(&mut source, a, &["JP"]);
        save(&mut source, b, &["JP"]);
        let named_b = node_id(&source, "JP · B");
        with_tx(&source, |tx| {
            compiler_store::insert_rule(
                tx,
                &RuleInput {
                    rule_type: RuleType::Domain,
                    payload: "b.example".into(),
                    target: Target::Node {
                        id: named_b,
                        name: "JP · B".into(),
                    },
                    no_resolve: false,
                    enabled: true,
                },
            )
        })
        .expect("rule");

        let text = export_text(&source).expect("export");
        assert!(text.contains("JP · B"), "引用按最终名导出");

        let mut target = conn();
        import_into(&mut target, &text).await;
        // 按导出时的订阅顺序喂回去，同名节点的最终后缀才和原来一致
        let a2 = subscription_id(&target, "A");
        let b2 = subscription_id(&target, "B");
        save(&mut target, a2, &["JP"]);
        save(&mut target, b2, &["JP"]);

        let (name, node_id): (String, i64) = target
            .query_row(
                "SELECT target_name, target_node_id FROM override_rules",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("rule");
        assert_eq!(name, "JP · B");
        let attached_name: String = target
            .query_row("SELECT name FROM nodes WHERE id = ?1", [node_id], |row| {
                row.get(0)
            })
            .expect("node");
        assert_eq!(attached_name, "JP · B", "接到了第二个订阅的那个节点");
    }

    #[tokio::test]
    async fn duplicate_pool_entries_attach_to_a_single_row() {
        let mut source = conn();
        let id = add_sub(&mut source, "A", Kind::Remote, Some("https://e.com/a"), 0);
        save(&mut source, id, &["JP"]);
        let jp = node_id(&source, "JP");
        with_tx(&source, |tx| {
            compiler_store::insert_smart_group(
                tx,
                &SmartGroupInput {
                    name: "手选".into(),
                    pool: Pool::Nodes {
                        nodes: vec![PoolNode {
                            id: jp,
                            name: "JP".into(),
                        }],
                    },
                    probe_url: None,
                    failover_only: false,
                },
            )
        })
        .expect("smart group");

        // 文件里同一个名字出现两次：两个占位 id 最终接回同一个真实节点，主键 (group_id, node_id) 不能重复
        let mut file: Value =
            serde_json::from_str(&export_text(&source).expect("export")).expect("json");
        file["data"]["smartGroups"][0]["pool"]["nodes"] = json!(["JP", "JP"]);
        let text = serde_json::to_string(&file).expect("json");

        let mut target = conn();
        import_into(&mut target, &text).await;
        let a = subscription_id(&target, "A");
        save(&mut target, a, &["JP"]);

        let picked: Vec<(i64, String)> = {
            let mut stmt = target
                .prepare("SELECT node_id, node_name FROM smart_group_nodes")
                .expect("prepare");
            let rows = stmt
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
                .expect("query");
            rows.collect::<Result<_, _>>().expect("rows")
        };
        assert_eq!(picked, [(node_id(&target, "JP"), "JP".to_owned())]);
    }
}
