//! 配置编译（本任务 design.md §1–§4）：底 + 覆盖规则进，mihomo 配置文本出，纯函数。
//!
//! 只有一条编译路径：选底（由调用方决定）→ 规范化 → 追加其他订阅节点 → 引擎接管 → 覆盖规则 → 运行时设置与覆写。
//! 同一套中间结果（`Prepared`）同时供下发和界面展示，保证「看到的」和「下发的」是同一份。
//!
//! 输出是 JSON 文本：JSON 是合法的 YAML，服务端按 YAML 解析即可，App 不需要 YAML 序列化库。

use std::collections::{HashMap, HashSet};

use serde::Serialize;
use serde_json::{Map, Value, json};

use super::chain::{self, ChainView};
use super::model::{
    self, CompilerSettings, DnsMode, NodeFront, Pool, RESERVED_NAMES, Rule, RuleType, Select,
    SmartGroup, Target,
};
use crate::core::CoreSettings;

/// TUN 网卡名与 FlClash 等其他客户端区分开，避免两个 TUN 争用同一张网卡。
/// Android 不使用这个网卡名（TUN 由 VpnService 创建），保留常量是为了桌面网卡探测。
pub const TUN_DEVICE: &str = "FluxGate";

/// 编译目标平台。Android 的 TUN 由 VpnService 提供，配置里的 tun 段和桌面完全不同（父任务 design §4）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetOs {
    Desktop,
    Android,
}

impl TargetOs {
    /// 按当前编译目标选：核心在两端共用，只有 TUN 模板需要分叉。
    pub fn current() -> Self {
        if cfg!(target_os = "android") {
            Self::Android
        } else {
            Self::Desktop
        }
    }
}

/// 内核内置出站，可以出现在代理组的成员里。
pub(crate) const BUILTIN_OUTBOUNDS: &[&str] =
    &["DIRECT", "REJECT", "REJECT-DROP", "PASS", "COMPATIBLE"];

/// 用了这些字段的组由内核动态展开成员：成员清理碰不到展开后的名字，引擎也不能接管。
const DYNAMIC_KEYS: &[&str] = &[
    "use",
    "include-all",
    "include-all-proxies",
    "include-all-providers",
];

/// 接管后要删掉的自动组专有字段（design §3）。
const AUTO_GROUP_KEYS: &[&str] = &["url", "interval", "tolerance", "lazy", "timeout"];

/// 编译用的节点。只包含启用订阅的节点，按订阅 id、订阅内位置排好序。
#[derive(Debug, Clone)]
pub struct NodeRow {
    pub id: i64,
    pub subscription_id: i64,
    /// 订阅里的原始名称；机场代理组成员引用的是它
    pub origin_name: String,
    pub origin_seq: i64,
    /// 库里的最终名称（跨订阅重名时带后缀）
    pub name: String,
    pub region: Option<String>,
    /// mihomo proxy 映射，其中 name 等于 `name`（订阅模块保证）
    pub raw: Map<String, Value>,
}

/// 一份底：机场完整配置里与分流有关的部分，或默认模板生成的同形状配置。
#[derive(Debug, Clone, Default, Serialize)]
pub struct Base {
    /// 其余根字段（DNS、TUN、proxy-providers 等），编译时原样带出
    pub fields: Map<String, Value>,
    pub groups: Vec<Value>,
    pub providers: Map<String, Value>,
    pub rules: Vec<Value>,
}

impl Base {
    /// 从订阅保存的完整配置里拆出底。控制接口字段属于本机服务，必须在进入配置之前去掉，
    /// 否则热重载前会短暂指向机场提供的外部控制端口。
    pub fn from_source_config(config: Map<String, Value>) -> Base {
        let mut fields = config;
        let groups = take_array(&mut fields, "proxy-groups");
        let providers = take_object(&mut fields, "rule-providers");
        let rules = take_array(&mut fields, "rules");
        // proxies 整段换成库里的节点（design §2.4），机场的原始列表不再使用
        fields.shift_remove("proxies");
        // 服务会重新注入本机控制接口和 secret
        fields.shift_remove("external-controller");
        fields.shift_remove("secret");
        Base {
            fields,
            groups,
            providers,
            rules,
        }
    }
}

/// 取数组字段；字段不存在或不是数组时留在 `fields` 里原样透传。
fn take_array(fields: &mut Map<String, Value>, key: &str) -> Vec<Value> {
    if !fields.get(key).is_some_and(Value::is_array) {
        return Vec::new();
    }
    match fields.shift_remove(key) {
        Some(Value::Array(items)) => items,
        _ => Vec::new(),
    }
}

fn take_object(fields: &mut Map<String, Value>, key: &str) -> Map<String, Value> {
    if !fields.get(key).is_some_and(Value::is_object) {
        return Map::new();
    }
    match fields.shift_remove(key) {
        Some(Value::Object(map)) => map,
        _ => Map::new(),
    }
}

pub struct Input<'a> {
    pub core: &'a CoreSettings,
    pub tun_allowed: bool,
    pub settings: &'a CompilerSettings,
    pub base: &'a Base,
    /// 作为底的主订阅 id：决定哪些节点算「主订阅的节点」，其他订阅的节点追加到末尾
    pub main_subscription_id: i64,
    pub rules: &'a [Rule],
    pub nodes: &'a [NodeRow],
    /// 用户自建的智能组，按 id 排序
    pub smart: &'a [SmartGroup],
    /// 用户给落地节点设的链式代理前置
    pub fronts: &'a [NodeFront],
    /// 自动模式下由系统探测出的最优在线出站网卡（仅在 TUN 开启且用户未手动指定时生效）
    pub detected_outbound_interface: Option<&'a str>,
    /// 目标平台：Android 的 tun 段固定为 gvisor + file-descriptor，不看 `core.tun`
    pub target: TargetOs,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LocationKind {
    Group,
    Rule,
    Settings,
    Override,
    /// 链式代理：id 是落地节点 id
    Chain,
}

/// 问题出在哪里，界面据此跳转并高亮。底里的组没有本地 id，组相关提示只能靠消息里的名字定位。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Location {
    pub kind: LocationKind,
    pub id: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    pub location: Location,
    pub message: String,
}

impl Issue {
    pub(crate) fn new(kind: LocationKind, id: Option<i64>, message: impl Into<String>) -> Self {
        Self {
            location: Location { kind, id },
            message: message.into(),
        }
    }
}

/// 给切换引擎的计划：节点与内核里改写后的 select 组一字不差。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SmartPlan {
    pub name: String,
    /// (node_id, 节点名)，顺序与 select 组的 proxies 一致
    pub nodes: Vec<(i64, String)>,
    /// 生效的测速地址：组自己的 url 优先，否则全局设置。引擎不用再关心「留空是什么意思」
    pub probe_url: String,
    pub interval_sec: u32,
    pub timeout_ms: u32,
    pub score: String,
    pub select: Select,
    /// 只在当前节点故障或不可用时切换。只有智能组能开，底里被接管的组恒为 false
    pub failover_only: bool,
}

/// 智能组的定义加上本次编译的解析结果，供界面展示和编辑。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartGroupView {
    #[serde(flatten)]
    pub group: SmartGroup,
    /// 本次解析出的池内节点数
    pub pool_size: usize,
    /// 是否进了配置。与底里的组或节点重名时不进
    pub in_config: bool,
    /// 没生效或池为空的原因
    pub issue: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupView {
    pub name: String,
    /// 底的原始类型（接管改写成 select 之前）
    #[serde(rename = "type")]
    pub kind: String,
    pub members: Vec<MemberView>,
    /// 成员由内核按 use / include-all* 展开
    pub dynamic: bool,
    pub taken_over: bool,
    /// 用户自建的智能组的 id；底里的组为 None
    pub smart_id: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberView {
    pub name: String,
    pub kind: MemberKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MemberKind {
    Node,
    Group,
    Builtin,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderView {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub behavior: String,
    pub format: Option<String>,
    pub url: Option<String>,
    pub interval_sec: Option<i64>,
}

/// 一条覆盖规则的解析结果。`invalid` 为 Some 表示目标暂时不存在，规则不写进配置但保留在库里。
#[derive(Debug, Clone)]
pub struct ResolvedRule {
    pub rule: Rule,
    pub invalid: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Prepared {
    /// 规范化后的底：组已映射成员、接管改写，规则和规则集保持原样
    pub base: Base,
    /// 下发的节点：主订阅的节点在前，其他订阅的节点追加在后
    pub proxies: Vec<Value>,
    pub groups: Vec<GroupView>,
    pub smart: Vec<SmartGroupView>,
    pub providers: Vec<ProviderView>,
    /// 底规则的原文，供界面只读展示
    pub base_rules: Vec<String>,
    pub rules: Vec<ResolvedRule>,
    /// 有效覆盖规则的行，按顺序排到底规则之前
    pub rule_lines: Vec<Value>,
    pub smart_groups: Vec<SmartPlan>,
    /// 链式代理：用户设置的、订阅自带的、落地已不在订阅里的，都在这里
    pub chains: Vec<ChainView>,
    pub warnings: Vec<Issue>,
}

#[derive(Debug, Clone)]
pub struct Compiled {
    pub yaml: String,
    /// 不阻塞下发的提示，例如覆盖规则的目标暂时不存在
    pub warnings: Vec<Issue>,
    pub smart_groups: Vec<SmartPlan>,
    /// 本次编译在 TUN 模式下实际绑定的出站网卡名（`None` 表示未开 TUN 或交由内核自动检测）
    pub outbound_interface: Option<String>,
}

/// 组是不是靠内核动态展开成员。值为 false / null / 空数组时视为没开。
pub(crate) fn is_dynamic(obj: &Map<String, Value>) -> bool {
    DYNAMIC_KEYS.iter().any(|key| {
        obj.get(*key).is_some_and(|value| match value {
            Value::Null | Value::Bool(false) => false,
            Value::Array(items) => !items.is_empty(),
            _ => true,
        })
    })
}

pub(crate) fn name_of(group: &Value) -> Option<&str> {
    group.get("name").and_then(Value::as_str)
}

/// 规范化组：成员从机场原始节点名映射到库里的最终名，认不出的成员丢弃。
///
/// 机场给的信息节点在解析时被过滤掉了，但代理组里还引用着它们；留着会让内核拒绝加载整份配置。
/// 清理后既没有成员、也没有动态成员的组补一个 DIRECT，同样是为了内核能加载。
fn normalize_groups(
    base: &Base,
    origin_to_final: &HashMap<&str, &str>,
    node_names: &HashSet<&str>,
    extra_nodes: bool,
    warnings: &mut Vec<Issue>,
) -> Vec<Value> {
    let group_names: HashSet<&str> = base.groups.iter().filter_map(name_of).collect();
    let mut groups = base.groups.clone();
    let mut dynamic_groups = Vec::new();

    for group in &mut groups {
        let Some(obj) = group.as_object_mut() else {
            // 认不出的组原样透传
            continue;
        };
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let dynamic = is_dynamic(obj);
        if dynamic && extra_nodes {
            dynamic_groups.push(name.clone());
        }
        if !obj.contains_key("proxies") {
            // 没有 proxies 字段的组也算空组；动态组靠 use / include-all* 展开，不算
            if !dynamic {
                obj.insert("proxies".into(), json!(["DIRECT"]));
                warnings.push(Issue::new(
                    LocationKind::Group,
                    None,
                    format!("代理组「{name}」没有可用的成员，已补一个 DIRECT 成员"),
                ));
            }
            continue;
        }
        // 存在但不是数组：认不出的形状原样透传
        let Some(Value::Array(members)) = obj.get_mut("proxies") else {
            continue;
        };
        let mut normalized = Vec::with_capacity(members.len());
        for member in members.drain(..) {
            let Some(member) = member.as_str() else {
                continue;
            };
            let resolved = origin_to_final
                .get(member)
                .copied()
                // 机场配置里也可能直接写了最终名（例如手工改过的配置）
                .or_else(|| node_names.contains(member).then_some(member))
                .or_else(|| group_names.contains(member).then_some(member))
                .or_else(|| {
                    BUILTIN_OUTBOUNDS
                        .iter()
                        .find(|b| b.eq_ignore_ascii_case(member))
                        .copied()
                });
            if let Some(resolved) = resolved {
                normalized.push(Value::String(resolved.to_owned()));
            }
        }
        if normalized.is_empty() && !dynamic {
            normalized.push(Value::String("DIRECT".into()));
            warnings.push(Issue::new(
                LocationKind::Group,
                None,
                format!("代理组「{name}」没有可用的成员，已补一个 DIRECT 成员"),
            ));
        }
        *members = normalized;
    }

    if !dynamic_groups.is_empty() {
        let names: Vec<String> = dynamic_groups.iter().map(|n| format!("「{n}」")).collect();
        warnings.push(Issue::new(
            LocationKind::Group,
            None,
            format!(
                "代理组 {} 由内核动态展开成员，其他订阅的节点也会进入这些组",
                names.join("、")
            ),
        ));
    }
    groups
}

/// 引擎接管：把成员全是节点的 url-test / fallback 组改写成 select，交由 FluxGate 引擎选节点。
///
/// 接管后 `fallback` 从「按顺序取第一个可用」变成按打分选，这是有意的行为变化；
/// 关闭全局开关即退回 mihomo 原生行为。
fn takeover(
    groups: &mut [Value],
    settings: &CompilerSettings,
    node_ids: &HashMap<&str, i64>,
) -> Vec<SmartPlan> {
    if !settings.engine.takeover {
        return Vec::new();
    }
    let mut plans = Vec::new();
    for group in groups.iter_mut() {
        let Some(obj) = group.as_object_mut() else {
            continue;
        };
        let Some(name) = obj.get("name").and_then(Value::as_str) else {
            continue;
        };
        if !matches!(
            obj.get("type").and_then(Value::as_str),
            Some("url-test" | "fallback")
        ) || is_dynamic(obj)
        {
            continue;
        }
        let Some(members) = obj.get("proxies").and_then(Value::as_array) else {
            continue;
        };
        let mut nodes = Vec::with_capacity(members.len());
        for member in members {
            let Some(member) = member.as_str() else {
                nodes.clear();
                break;
            };
            match node_ids.get(member) {
                Some(id) => nodes.push((*id, member.to_owned())),
                None => {
                    nodes.clear();
                    break;
                }
            }
        }
        if nodes.is_empty() || nodes.len() != members.len() {
            continue;
        }
        let probe_url = obj
            .get("url")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| settings.probe_url.clone());
        plans.push(SmartPlan {
            name: name.to_owned(),
            nodes,
            probe_url,
            interval_sec: settings.engine.interval_sec,
            timeout_ms: settings.engine.timeout_ms,
            score: settings.engine.score.clone(),
            select: settings.engine.select.clone(),
            failover_only: false,
        });

        obj.insert("type".into(), Value::String("select".into()));
        for key in AUTO_GROUP_KEYS {
            obj.shift_remove(*key);
        }
    }
    plans
}

/// 把智能组并进底（design §4.2）：每个智能组变成一个由引擎选节点的 select 组，
/// 并追加到底里可手动切换的 select 组末尾，让用户像选节点一样选它。
///
/// 智能组始终交给引擎，不看接管开关：那个开关的含义是「底里的自动组退回内核原生行为」，
/// 智能组没有原生行为可退，退成 url-test 的话「只在故障时切换」也兑现不了。
fn add_smart_groups(
    groups: &mut Vec<Value>,
    input: &Input<'_>,
    nodes: &[&NodeRow],
    warnings: &mut Vec<Issue>,
) -> (Vec<SmartPlan>, Vec<SmartGroupView>) {
    let group_names: HashSet<String> = groups
        .iter()
        .filter_map(name_of)
        .map(str::to_owned)
        .collect();
    let settings = input.settings;
    let mut plans = Vec::new();
    let mut views = Vec::with_capacity(input.smart.len());
    let mut added = Vec::new();

    for smart in input.smart {
        let name = &smart.input.name;
        // 节点和组在内核里共用命名空间，撞名会让内核拒绝整份配置。保存时查过一遍，
        // 但机场更新后底里可能新出现同名的组或节点，所以编译时还要再查
        let clash = if group_names.contains(name) {
            Some("底里的代理组")
        } else if nodes.iter().any(|n| &n.name == name) {
            Some("节点")
        } else if RESERVED_NAMES.iter().any(|r| r.eq_ignore_ascii_case(name)) {
            Some("内核保留的名称")
        } else {
            None
        };
        if let Some(what) = clash {
            let reason = format!("智能组「{name}」与{what}重名，没有加入配置");
            warnings.push(Issue::new(
                LocationKind::Group,
                Some(smart.id),
                reason.clone(),
            ));
            views.push(SmartGroupView {
                group: smart.clone(),
                pool_size: 0,
                in_config: false,
                issue: Some(reason),
            });
            continue;
        }

        // 池内顺序跟配置里的节点顺序走，只影响打分并列时取谁
        let pool: Vec<(i64, String)> = match &smart.input.pool {
            Pool::Region { code } => nodes
                .iter()
                .filter(|n| {
                    n.region
                        .as_deref()
                        .is_some_and(|r| r.eq_ignore_ascii_case(code))
                })
                .map(|n| (n.id, n.name.clone()))
                .collect(),
            Pool::Nodes { nodes: picked } => {
                // 先按 id 找；节点删掉后重新出现会换 id，再按名称快照找一次（与覆盖规则的节点目标一致）
                let ids: HashSet<i64> = picked
                    .iter()
                    .filter_map(|p| {
                        nodes
                            .iter()
                            .find(|n| n.id == p.id)
                            .or_else(|| nodes.iter().find(|n| n.name == p.name))
                            .map(|n| n.id)
                    })
                    .collect();
                nodes
                    .iter()
                    .filter(|n| ids.contains(&n.id))
                    .map(|n| (n.id, n.name.clone()))
                    .collect()
            }
        };

        let issue = pool.is_empty().then(|| {
            let reason = format!("智能组「{name}」的节点池是空的，走它的流量会被拦截");
            warnings.push(Issue::new(
                LocationKind::Group,
                Some(smart.id),
                reason.clone(),
            ));
            reason
        });
        // 池空了也保留这个组，成员换成 REJECT：流量不会悄悄换到别的出口，
        // 各 select 组里对它的选择也还在，节点回来后自动恢复
        let members: Vec<&str> = if pool.is_empty() {
            vec!["REJECT"]
        } else {
            pool.iter().map(|(_, n)| n.as_str()).collect()
        };
        added.push(json!({ "name": name, "type": "select", "proxies": members }));
        views.push(SmartGroupView {
            group: smart.clone(),
            pool_size: pool.len(),
            in_config: true,
            issue,
        });
        if !pool.is_empty() {
            plans.push(SmartPlan {
                name: name.clone(),
                nodes: pool,
                probe_url: smart
                    .input
                    .probe_url
                    .clone()
                    .unwrap_or_else(|| settings.probe_url.clone()),
                interval_sec: settings.engine.interval_sec,
                timeout_ms: settings.engine.timeout_ms,
                score: settings.engine.score.clone(),
                select: settings.engine.select.clone(),
                failover_only: smart.input.failover_only,
            });
        }
    }

    // 挂到末尾：第一个成员是内核的默认选择，插到前面会改变没手动选过的组的默认出口
    for group in groups.iter_mut() {
        let Some(obj) = group.as_object_mut() else {
            continue;
        };
        if obj.get("type").and_then(Value::as_str) != Some("select") {
            continue;
        }
        let dynamic = is_dynamic(obj);
        let Some(Value::Array(members)) = obj.get_mut("proxies") else {
            continue;
        };
        // 成员只有内置出站的组（广告拦截一类）是「放行 / 拦截」开关，不是选出口的地方
        let picks_outbound = members.iter().any(|m| {
            m.as_str()
                .is_some_and(|m| !BUILTIN_OUTBOUNDS.iter().any(|b| b.eq_ignore_ascii_case(m)))
        });
        if !dynamic && !picks_outbound {
            continue;
        }
        members.extend(added.iter().filter_map(|g| g.get("name").cloned()));
    }
    groups.extend(added);
    (plans, views)
}

/// 解析覆盖规则。有效的规则排到底规则之前；目标不存在的跳过并记提示，配置照常下发。
fn resolve_rules(
    input: &Input<'_>,
    nodes: &[&NodeRow],
    group_names: &HashSet<String>,
    smart: &[SmartGroupView],
    warnings: &mut Vec<Issue>,
) -> (Vec<ResolvedRule>, Vec<Value>) {
    let mut resolved = Vec::with_capacity(input.rules.len());
    let mut lines = Vec::new();

    for (index, rule) in input.rules.iter().enumerate() {
        // 停用的规则不检查：用户先停用再修目标时不希望一直被提示
        if !rule.input.enabled {
            resolved.push(ResolvedRule {
                rule: rule.clone(),
                invalid: None,
            });
            continue;
        }
        let label = format!(
            "第 {} 条规则（{}）",
            index + 1,
            rule.input.rule_type.as_str()
        );
        let mut invalid = None;

        let payload = if rule.input.rule_type == RuleType::RuleSet {
            if input.base.providers.contains_key(&rule.input.payload) {
                rule.input.payload.clone()
            } else {
                invalid = Some(format!(
                    "{label}引用的规则集「{}」不存在",
                    rule.input.payload
                ));
                String::new()
            }
        } else {
            rule.input.payload.clone()
        };

        let target = match &rule.input.target {
            Target::Direct => Some("DIRECT".to_owned()),
            Target::Reject => Some("REJECT".to_owned()),
            Target::Group { name } => {
                if group_names.contains(name.as_str()) {
                    Some(name.clone())
                } else {
                    invalid.get_or_insert_with(|| format!("{label}指向的代理组「{name}」不存在"));
                    None
                }
            }
            Target::Node { id, name } => {
                // 先按 id 找（扛得住重名后缀变化）；节点删掉后重新出现会换 id，再按名称快照找一次
                if let Some(node) = nodes.iter().find(|n| n.id == *id) {
                    Some(node.name.clone())
                } else if let Some(node) = nodes.iter().find(|n| &n.name == name) {
                    Some(node.name.clone())
                } else {
                    invalid.get_or_insert_with(|| {
                        format!("{label}指向的节点「{name}」不存在，目标可能已被删除")
                    });
                    None
                }
            }
            // 按 id 找，规则行用智能组当前的名字：改名不用回写规则。
            // 池为空的智能组仍在配置里（成员是 REJECT），规则照常生效，流量被拦截
            Target::Smart { id, name } => match smart.iter().find(|s| s.group.id == *id) {
                Some(view) if view.in_config => Some(view.group.input.name.clone()),
                Some(view) => {
                    invalid.get_or_insert_with(|| {
                        format!(
                            "{label}指向的智能组「{}」没有生效：与底里的组或节点重名",
                            view.group.input.name
                        )
                    });
                    None
                }
                None => {
                    invalid.get_or_insert_with(|| {
                        format!("{label}指向的智能组「{name}」不存在，目标可能已被删除")
                    });
                    None
                }
            },
        };

        if let (None, Some(target)) = (&invalid, target) {
            let mut line = format!("{},{payload},{target}", rule.input.rule_type.as_str());
            if rule.input.no_resolve && rule.input.rule_type.supports_no_resolve() {
                line.push_str(",no-resolve");
            }
            lines.push(Value::String(line));
        }
        if let Some(reason) = &invalid {
            warnings.push(Issue::new(
                LocationKind::Rule,
                Some(rule.id),
                reason.clone(),
            ));
        }
        resolved.push(ResolvedRule {
            rule: rule.clone(),
            invalid,
        });
    }
    (resolved, lines)
}

/// 跑完「选底之后」的前五步，得到下发与界面展示共用的中间结果。
pub fn prepare(input: &Input<'_>) -> Prepared {
    let mut warnings = Vec::new();

    // 主订阅的节点替换 proxies，其他启用订阅的节点追加到末尾（design §2.4、§2.5）。
    // 机场代理组引用的是原始节点名，跨订阅重名加后缀之后必须映射到库里的最终名。
    let is_main = |node: &NodeRow| node.subscription_id == input.main_subscription_id;
    let mut origin_to_final: HashMap<&str, (&str, i64)> = HashMap::new();
    for node in input.nodes.iter().filter(|n| is_main(n)) {
        let entry = origin_to_final
            .entry(node.origin_name.as_str())
            .or_insert((node.name.as_str(), node.origin_seq));
        // 同名节点取 origin_seq 最小的那个（库里的最终名以它为准）
        if node.origin_seq < entry.1 {
            *entry = (node.name.as_str(), node.origin_seq);
        }
    }
    let origin_to_final: HashMap<&str, &str> = origin_to_final
        .into_iter()
        .map(|(origin, (name, _))| (origin, name))
        .collect();
    // 节点和组在内核里共用命名空间。底自己的节点和组由机场（或模板）保证不撞名，
    // 追加进来的其他订阅节点没有这个保证；撞名会让内核拒绝整份配置，所以整个排除并提示。
    // 必须在建立名称索引之前排除：否则组成员里的组名会被当成节点，嵌套组被误判成「成员全是节点」而被接管。
    let base_group_names: HashSet<&str> = input.base.groups.iter().filter_map(name_of).collect();
    let mut nodes: Vec<&NodeRow> = input.nodes.iter().filter(|n| is_main(n)).collect();
    for node in input.nodes.iter().filter(|n| !is_main(n)) {
        if base_group_names.contains(node.name.as_str()) {
            warnings.push(Issue::new(
                LocationKind::Group,
                None,
                format!("其他订阅的节点「{}」与代理组重名，没有加入配置", node.name),
            ));
            continue;
        }
        nodes.push(node);
    }
    let node_names: HashSet<&str> = nodes.iter().map(|n| n.name.as_str()).collect();
    let node_ids: HashMap<&str, i64> = nodes.iter().map(|n| (n.name.as_str(), n.id)).collect();
    let mut proxies: Vec<Value> = nodes.iter().map(|n| Value::Object(n.raw.clone())).collect();
    let extra_nodes = input.nodes.iter().any(|n| !is_main(n));

    let mut base = input.base.clone();
    base.groups = normalize_groups(
        &base,
        &origin_to_final,
        &node_names,
        extra_nodes,
        &mut warnings,
    );
    // 必须在建视图和 group_names 之前：之后的视图、规则解析就不用为智能组写特例
    let (mut smart_plans, mut smart) =
        add_smart_groups(&mut base.groups, input, &nodes, &mut warnings);
    // 链式代理要在建视图和接管之前：剔除后的成员就是界面看到、引擎接管、下发得到的成员
    let chains = chain::apply(
        &chain::ChainContext {
            main_subscription_id: input.main_subscription_id,
            all_nodes: input.nodes,
            nodes: &nodes,
            fronts: input.fronts,
        },
        &mut proxies,
        &mut base.groups,
        &mut smart_plans,
        &mut smart,
        &mut warnings,
    );

    // 接管要可变借 groups，所以这里存 owned 名字；组名不多，开销可以忽略
    let group_names: HashSet<String> = base
        .groups
        .iter()
        .filter_map(name_of)
        .map(str::to_owned)
        .collect();

    // 视图要在接管改写之前记录原始类型；接管只改 type 和自动组字段，不改名字
    let mut views = Vec::with_capacity(base.groups.len());
    for group in &base.groups {
        let Some(obj) = group.as_object() else {
            continue;
        };
        let Some(name) = name_of(group) else {
            continue;
        };
        let members = obj
            .get("proxies")
            .and_then(Value::as_array)
            .map(|members| {
                members
                    .iter()
                    .filter_map(Value::as_str)
                    .map(|member| MemberView {
                        name: member.to_owned(),
                        kind: if node_names.contains(member) {
                            MemberKind::Node
                        } else if group_names.contains(member) {
                            MemberKind::Group
                        } else {
                            MemberKind::Builtin
                        },
                    })
                    .collect()
            })
            .unwrap_or_default();
        views.push(GroupView {
            name: name.to_owned(),
            kind: obj
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            members,
            dynamic: is_dynamic(obj),
            taken_over: false,
            smart_id: smart
                .iter()
                .find(|s| s.in_config && s.group.input.name == name)
                .map(|s| s.group.id),
        });
    }

    let mut smart_groups = takeover(&mut base.groups, input.settings, &node_ids);
    smart_groups.extend(smart_plans);
    for view in &mut views {
        view.taken_over = smart_groups.iter().any(|p| p.name == view.name);
    }

    let providers = base
        .providers
        .iter()
        .map(|(name, value)| ProviderView {
            name: name.clone(),
            kind: value
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            behavior: value
                .get("behavior")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            format: value
                .get("format")
                .and_then(Value::as_str)
                .map(str::to_owned),
            url: value.get("url").and_then(Value::as_str).map(str::to_owned),
            interval_sec: value.get("interval").and_then(Value::as_i64),
        })
        .collect();

    let base_rules = base
        .rules
        .iter()
        .map(|rule| match rule {
            Value::String(text) => text.clone(),
            other => other.to_string(),
        })
        .collect();

    let (rules, rule_lines) = resolve_rules(input, &nodes, &group_names, &smart, &mut warnings);

    Prepared {
        base,
        proxies,
        groups: views,
        smart,
        providers,
        base_rules,
        rules,
        rule_lines,
        smart_groups,
        chains,
        warnings,
    }
}

/// TUN 模式下生效的出站网卡：用户手动指定的优先，其次用系统探测出的最优在线物理网卡。
fn effective_outbound_interface<'a>(
    settings: &'a CompilerSettings,
    detected: Option<&'a str>,
) -> Option<&'a str> {
    settings
        .outbound_interface
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| detected.map(str::trim).filter(|s| !s.is_empty()))
}

/// 把中间结果渲染成内核配置文本：覆盖规则在前、底规则在后，运行时设置覆盖机场的同名字段。
pub fn render(
    prepared: &Prepared,
    core: &CoreSettings,
    tun_allowed: bool,
    settings: &CompilerSettings,
    detected_outbound_interface: Option<&str>,
    target: TargetOs,
) -> Result<String, Vec<Issue>> {
    let outbound_interface = effective_outbound_interface(settings, detected_outbound_interface);
    let runtime = base_config(core, tun_allowed, settings, outbound_interface, target);
    // Android 只要拿到 TUN fd 就一定有 tun；桌面还要看用户的 TUN 开关（父任务 design §4）
    let tun_active = if target == TargetOs::Android {
        tun_allowed
    } else {
        core.tun && tun_allowed
    };
    let mut cfg = prepared.base.fields.clone();
    // 这些字段由 FluxGate 控制：端口、模式、IPv6、进程识别都是本机运行环境的一部分
    for key in [
        "mixed-port",
        "allow-lan",
        "mode",
        "log-level",
        "ipv6",
        "find-process-mode",
        "profile",
    ] {
        if let Some(value) = runtime.get(key) {
            cfg.insert(key.into(), value.clone());
        }
    }
    // FluxGate 只对外提供 mixed-port，启动前的占用检查也只查它。机场常带 port: 7890 这类端口，
    // 和 mixed-port 撞号时内核的混合端口起不来；不撞号也会多占几个没人检查的端口
    for key in ["port", "socks-port", "redir-port", "tproxy-port"] {
        cfg.shift_remove(key);
    }
    if tun_active {
        if let Some(tun) = runtime.get("tun") {
            cfg.insert("tun".into(), tun.clone());
        }
        if target == TargetOs::Desktop {
            if let Some(iface) = runtime.get("interface-name") {
                cfg.insert("interface-name".into(), iface.clone());
            }
        } else {
            // Android 上出站走系统默认路由；机场自带的 interface-name 在手机上不存在，留着会让内核拒绝起 TUN
            cfg.shift_remove("interface-name");
        }
        // 机场通常有自己的 DNS；只在缺失时才补 FluxGate 的默认值，避免悄悄改掉机场策略
        if !cfg.contains_key("dns")
            && let Some(dns) = runtime.get("dns")
        {
            cfg.insert("dns".into(), dns.clone());
        }
    } else {
        cfg.shift_remove("tun");
    }

    cfg.insert("proxies".into(), Value::Array(prepared.proxies.clone()));
    cfg.insert(
        "proxy-groups".into(),
        Value::Array(prepared.base.groups.clone()),
    );
    if !prepared.base.providers.is_empty() {
        cfg.insert(
            "rule-providers".into(),
            Value::Object(prepared.base.providers.clone()),
        );
    }
    let mut rules = prepared.rule_lines.clone();
    rules.extend(prepared.base.rules.iter().cloned());
    cfg.insert("rules".into(), Value::Array(rules));

    let overrides = model::parse_override(&settings.override_yaml)
        .map_err(|e| vec![Issue::new(LocationKind::Override, None, e)])?;
    let mut cfg = Value::Object(cfg);
    if let Some(over) = overrides {
        merge(&mut cfg, Value::Object(over));
    }
    serde_json::to_string_pretty(&cfg).map_err(|e| {
        vec![Issue::new(
            LocationKind::Settings,
            None,
            format!("生成配置失败：{e}"),
        )]
    })
}

pub fn compile(input: &Input<'_>) -> Result<Compiled, Vec<Issue>> {
    let prepared = prepare(input);
    let mut yaml = render(
        &prepared,
        input.core,
        input.tun_allowed,
        input.settings,
        input.detected_outbound_interface,
        input.target,
    )?;
    let mut warnings = prepared.warnings;
    if input.target == TargetOs::Android
        && input.tun_allowed
        && let Some(rewritten) = rewrite_fake_ip_range(&yaml)
    {
        yaml = rewritten;
        // VpnService 的地址写死 198.18.0.1/30，内核从 fake-ip-range 推 tun 地址，两边必须一致（父任务 design §4）
        warnings.push(Issue::new(
            LocationKind::Settings,
            None,
            "Android 上 fake-ip 网段固定为 198.18.0.1/16".to_owned(),
        ));
    }
    let outbound_interface = (input.target == TargetOs::Desktop
        && input.core.tun
        && input.tun_allowed)
        .then(|| effective_outbound_interface(input.settings, input.detected_outbound_interface))
        .flatten()
        .map(str::to_owned);
    Ok(Compiled {
        yaml,
        warnings,
        smart_groups: prepared.smart_groups,
        outbound_interface,
    })
}

/// Android 的 tun 地址由 `dns.fake-ip-range` 推出（默认 198.18.0.1/16，截成 /30），
/// VpnService 的地址写死 198.18.0.1/30；机场自带别的网段时两边对不上，gvisor 收到的目的地址全错。
/// 返回 Some 表示改写过。
fn rewrite_fake_ip_range(yaml: &str) -> Option<String> {
    let mut root: Value = serde_json::from_str(yaml).ok()?;
    let dns = root.get_mut("dns")?.as_object_mut()?;
    let range = dns.get("fake-ip-range")?.as_str()?;
    if range == "198.18.0.1/16" {
        return None;
    }
    dns.insert("fake-ip-range".into(), json!("198.18.0.1/16"));
    serde_json::to_string_pretty(&root).ok()
}

/// 模型编译不过、服务端又还没有任何配置时用的最小配置：没有节点和组，全部直连，保证内核能起来、界面能显示问题。
pub fn fallback(
    core: &CoreSettings,
    tun_allowed: bool,
    outbound_interface: Option<&str>,
    target: TargetOs,
) -> String {
    let mut cfg = base_config(
        core,
        tun_allowed,
        &CompilerSettings::default(),
        outbound_interface,
        target,
    );
    cfg.insert("proxies".into(), json!([]));
    cfg.insert("proxy-groups".into(), json!([]));
    cfg.insert("rules".into(), json!(["MATCH,DIRECT"]));
    serde_json::to_string_pretty(&Value::Object(cfg)).unwrap_or_default()
}

/// 内核设置 + DNS / TUN 模板。不声明任何控制接口，由服务（Android 上是 App 自己）注入。
fn base_config(
    core: &CoreSettings,
    tun_allowed: bool,
    settings: &CompilerSettings,
    outbound_interface: Option<&str>,
    target: TargetOs,
) -> Map<String, Value> {
    let mut cfg = Map::new();
    cfg.insert("mixed-port".into(), json!(core.mixed_port));
    cfg.insert("allow-lan".into(), json!(core.allow_lan));
    cfg.insert("mode".into(), json!(core.mode));
    cfg.insert("log-level".into(), json!("info"));
    cfg.insert("ipv6".into(), json!(settings.ipv6));
    // 默认的 strict 在没有 PROCESS-NAME 规则时不查进程，连接的 process 字段为空，统计页就没有进程维度（V1 实测）。
    // Android 上内核根本认不出应用（linux 实现要 netlink SOCK_DIAG，普通应用没权限，V5），查了也全是空：
    // 固定 off，归属改由 Rust 侧的 `Platform::resolve_owners` 补齐
    let find_process = if target == TargetOs::Android {
        "off"
    } else if settings.find_process {
        "always"
    } else {
        "strict"
    };
    cfg.insert("find-process-mode".into(), json!(find_process));
    // 手动组的选择由内核记住（按组名存在 cache.db），热重载和重启后保持
    cfg.insert("profile".into(), json!({ "store-selected": true }));

    if match target {
        // Android 上没有「TUN 开关」：拿到 TUN fd 就必须写 tun 段，否则内核不会读那个 fd
        TargetOs::Android => tun_allowed,
        TargetOs::Desktop => core.tun && tun_allowed,
    } {
        let tun = if target == TargetOs::Android {
            // 父任务 design §4 的四个硬性条件（V4）：gvisor、auto-route / auto-detect-interface 关、fd 固定 3。
            // 不写 device / strict-route / interface-name：路由由 VpnService 负责，网卡和 TUN 都由系统指定
            json!({
                "enable": true,
                "stack": "gvisor",
                "auto-route": false,
                "auto-detect-interface": false,
                "file-descriptor": 3,
                "dns-hijack": ["any:53", "tcp://any:53"],
            })
        } else {
            // 明确指定物理出站网卡时关闭 sing-tun 的 auto-detect-interface，防止 Windows 上已断开但残留
            // 0.0.0.0/0 默认路由的网卡（如未连接的 WLAN）被内核误选为出站接口导致全部 DNS 与拨号超时
            let auto_detect = outbound_interface.is_none();
            if let Some(iface) = outbound_interface {
                cfg.insert("interface-name".into(), json!(iface));
            }
            // strict-route 防 DNS 泄露；dns-hijack 劫持所有 53 端口的查询交给内核
            json!({
                "enable": true,
                "device": TUN_DEVICE,
                "stack": "mixed",
                "auto-route": true,
                "auto-detect-interface": auto_detect,
                "strict-route": true,
                "dns-hijack": ["any:53", "tcp://any:53"],
            })
        };
        cfg.insert("tun".into(), tun);
        // 不设 dns.listen：TUN 模式靠 dns-hijack 接管查询，不必额外占一个 53 端口
        let mut dns = json!({
            "enable": true,
            "ipv6": settings.ipv6,
            "default-nameserver": ["223.5.5.5", "119.29.29.29"],
            "nameserver": ["https://doh.pub/dns-query", "https://dns.alidns.com/dns-query"],
        });
        match settings.dns_mode {
            DnsMode::FakeIp => {
                dns["enhanced-mode"] = json!("fake-ip");
                dns["fake-ip-range"] = json!("198.18.0.1/16");
                dns["fake-ip-filter"] = json!([
                    "*.lan",
                    "+.local",
                    "+.msftconnecttest.com",
                    "+.msftncsi.com"
                ]);
            }
            DnsMode::RedirHost => {
                dns["enhanced-mode"] = json!("redir-host");
            }
        }
        cfg.insert("dns".into(), dns);
    }
    cfg
}

/// 覆写深度合并：映射递归合并，数组和标量整体替换，值为 null 表示删除该键。
pub fn merge(base: &mut Value, over: Value) {
    match (base, over) {
        (Value::Object(base), Value::Object(over)) => {
            for (key, value) in over {
                if value.is_null() {
                    // shift_remove 保持其余键的顺序（preserve_order 下 remove 等同 swap_remove）
                    base.shift_remove(&key);
                    continue;
                }
                match base.get_mut(&key) {
                    Some(existing) if existing.is_object() && value.is_object() => {
                        merge(existing, value)
                    }
                    _ => {
                        base.insert(key, value);
                    }
                }
            }
        }
        (base, over) => *base = over,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compiler::model::{RuleInput, parse_override};
    use crate::compiler::preset;
    use crate::core::Mode;

    fn node(
        id: i64,
        sub: i64,
        origin: &str,
        seq: i64,
        name: &str,
        region: Option<&str>,
    ) -> NodeRow {
        let raw =
            json!({ "name": name, "type": "ss", "server": format!("192.0.2.{id}"), "port": 443 });
        let Value::Object(raw) = raw else {
            unreachable!("json! 对象字面量");
        };
        NodeRow {
            id,
            subscription_id: sub,
            origin_name: origin.into(),
            origin_seq: seq,
            name: name.into(),
            region: region.map(Into::into),
            raw,
        }
    }

    /// 订阅 1 是主订阅；订阅 2 的节点最终名会因为重名被加后缀。
    fn nodes() -> Vec<NodeRow> {
        vec![
            node(1, 1, "日本 东京 01", 1, "日本 东京 01", Some("JP")),
            node(2, 1, "日本 大阪 IPLC", 1, "日本 大阪 IPLC", Some("JP")),
            node(3, 1, "新加坡 01", 1, "新加坡 01", Some("SG")),
            node(4, 1, "香港 01", 1, "香港 01", Some("HK")),
            node(5, 2, "香港 01", 1, "香港 01 · 备用", Some("HK")),
            node(6, 2, "未知地区", 1, "未知地区", None),
        ]
    }

    fn obj(value: Value) -> Map<String, Value> {
        match value {
            Value::Object(map) => map,
            _ => panic!("expected object"),
        }
    }

    #[test]
    fn base_from_source_config_strips_control_fields_and_removes_proxies() {
        let base = airport_base();
        assert!(!base.fields.contains_key("external-controller"));
        assert!(!base.fields.contains_key("secret"));
        assert!(
            !base.fields.contains_key("proxies"),
            "机场原始节点列表被丢弃"
        );
        assert_eq!(base.groups.len(), 2);
        assert_eq!(base.rules.len(), 3);
        assert!(base.providers.contains_key("广告"));
    }

    /// 走真实的 `Base::from_source_config`：顺带验证控制字段会被去掉。
    fn airport_base() -> Base {
        Base::from_source_config(obj(json!({
            "mode": "rule",
            "mixed-port": 7890,
            "dns": { "enable": true, "nameserver": ["https://airport.example/dns"] },
            "external-controller": "0.0.0.0:9090",
            "secret": "airport-secret",
            "proxies": [{ "name": "机场原始节点", "type": "ss" }],
            "proxy-groups": [
                { "name": "机场自动", "type": "select", "proxies": ["日本 东京 01", "香港 01", "DIRECT"] },
                { "name": "机场直连", "type": "select", "proxies": ["DIRECT"] }
            ],
            "rule-providers": {
                "广告": {
                    "type": "http",
                    "behavior": "domain",
                    "format": "yaml",
                    "url": "https://example.com/ads.yaml",
                    "interval": 86400
                }
            },
            "rules": [
                "RULE-SET,广告,机场自动",
                "DOMAIN-SUFFIX,example.com,机场自动",
                "MATCH,机场直连"
            ]
        })))
    }

    fn rule(id: i64, t: RuleType, payload: &str, target: Target) -> Rule {
        Rule {
            id,
            input: RuleInput {
                rule_type: t,
                payload: payload.into(),
                target,
                no_resolve: false,
                enabled: true,
            },
        }
    }

    struct Fixture {
        core: CoreSettings,
        tun_allowed: bool,
        settings: CompilerSettings,
        base: Base,
        rules: Vec<Rule>,
        nodes: Vec<NodeRow>,
        smart: Vec<SmartGroup>,
        fronts: Vec<NodeFront>,
        detected_outbound_interface: Option<String>,
        target: TargetOs,
    }

    impl Fixture {
        fn new() -> Self {
            Self {
                // 端口写死：快照不该跟着产品默认端口变
                core: CoreSettings {
                    mixed_port: 17890,
                    ..CoreSettings::default()
                },
                tun_allowed: true,
                settings: CompilerSettings::default(),
                base: airport_base(),
                rules: Vec::new(),
                nodes: nodes(),
                smart: Vec::new(),
                fronts: Vec::new(),
                detected_outbound_interface: None,
                target: TargetOs::Desktop,
            }
        }

        fn template() -> Self {
            let nodes = nodes();
            Self {
                base: preset::template_base(&nodes, crate::compiler::model::DEFAULT_PROBE_URL),
                ..Self::new()
            }
        }

        fn input(&self) -> Input<'_> {
            Input {
                core: &self.core,
                tun_allowed: self.tun_allowed,
                settings: &self.settings,
                base: &self.base,
                main_subscription_id: 1,
                rules: &self.rules,
                nodes: &self.nodes,
                smart: &self.smart,
                fronts: &self.fronts,
                detected_outbound_interface: self.detected_outbound_interface.as_deref(),
                target: self.target,
            }
        }

        fn run(&self) -> Result<Compiled, Vec<Issue>> {
            compile(&self.input())
        }

        fn ok(&self) -> Compiled {
            self.run()
                .unwrap_or_else(|e| panic!("compile failed: {e:?}"))
        }

        fn value(&self) -> Value {
            serde_json::from_str(&self.ok().yaml).expect("valid json")
        }

        fn errors(&self) -> Vec<Issue> {
            self.run().expect_err("compile must fail")
        }
    }

    fn group(value: &Value, name: &str) -> Value {
        value["proxy-groups"]
            .as_array()
            .expect("proxy-groups")
            .iter()
            .find(|g| g["name"] == name)
            .unwrap_or_else(|| panic!("group {name} missing"))
            .clone()
    }

    fn group_proxies(value: &Value, name: &str) -> Vec<String> {
        group(value, name)
            .get("proxies")
            .and_then(Value::as_array)
            .expect("proxies")
            .iter()
            .map(|p| p.as_str().expect("name").to_owned())
            .collect()
    }

    fn rule_texts(value: &Value) -> Vec<String> {
        value["rules"]
            .as_array()
            .expect("rules")
            .iter()
            .map(|r| r.as_str().expect("rule text").to_owned())
            .collect()
    }

    // ---- 规范化 ----

    #[test]
    fn airport_base_keeps_routing_and_maps_node_names() {
        let f = Fixture::new();
        let v = f.value();
        // 主订阅节点在前，其他订阅节点追加在末尾
        let names: Vec<&str> = v["proxies"]
            .as_array()
            .expect("proxies")
            .iter()
            .map(|p| p["name"].as_str().expect("name"))
            .collect();
        assert_eq!(
            names,
            [
                "日本 东京 01",
                "日本 大阪 IPLC",
                "新加坡 01",
                "香港 01",
                "香港 01 · 备用",
                "未知地区"
            ]
        );
        assert_eq!(
            group_proxies(&v, "机场自动"),
            ["日本 东京 01", "香港 01", "DIRECT"]
        );
        // 机场规则原样保留
        assert_eq!(
            rule_texts(&v),
            [
                "RULE-SET,广告,机场自动",
                "DOMAIN-SUFFIX,example.com,机场自动",
                "MATCH,机场直连"
            ]
        );
        assert_eq!(
            v["rule-providers"]["广告"]["url"],
            "https://example.com/ads.yaml"
        );
        // 控制接口不进配置；运行时字段覆盖机场值
        assert!(v.get("external-controller").is_none());
        assert!(v.get("secret").is_none());
        assert_eq!(v["mixed-port"], 17890);
        assert_eq!(v["mode"], "rule");
        // 机场的 DNS 保留
        assert_eq!(v["dns"]["nameserver"][0], "https://airport.example/dns");
    }

    #[test]
    fn dangling_group_members_are_dropped_and_empty_groups_get_direct() {
        let mut base = airport_base();
        base.groups = vec![
            // 引用了被过滤的信息节点和一个不存在的名字
            json!({ "name": "机场自动", "type": "select", "proxies": ["剩余流量", "香港 01", "DIRECT"] }),
            json!({ "name": "空组", "type": "select", "proxies": ["剩余流量"] }),
            // 动态组没有固定成员也可以空着
            json!({ "name": "动态", "type": "select", "include-all": true, "proxies": [] }),
            // 没有 proxies 字段的组也算空组
            json!({ "name": "无成员字段", "type": "select" }),
            // 认不出的形状原样透传；非对象组同理
            json!({ "name": "怪形状", "type": "select", "proxies": "opaque" }),
            json!("opaque"),
        ];
        let f = Fixture {
            base,
            ..Fixture::new()
        };
        let out = f.ok();
        let v: Value = serde_json::from_str(&out.yaml).expect("json");
        assert_eq!(group_proxies(&v, "机场自动"), ["香港 01", "DIRECT"]);
        assert_eq!(group_proxies(&v, "空组"), ["DIRECT"]);
        assert_eq!(group_proxies(&v, "动态"), Vec::<String>::new());
        assert_eq!(group_proxies(&v, "无成员字段"), ["DIRECT"]);
        assert_eq!(v["proxy-groups"][4]["proxies"], json!("opaque"));
        for name in ["空组", "无成员字段"] {
            assert!(
                out.warnings.iter().any(|w| w.message.contains(name)
                    && w.message.contains("没有可用的成员")
                    && w.location.kind == LocationKind::Group),
                "{name}: {:?}",
                out.warnings
            );
        }
        // 两个订阅时动态组的提示
        assert!(
            out.warnings
                .iter()
                .any(|w| w.message.contains("动态") && w.message.contains("其他订阅"))
        );
        assert_eq!(v["proxy-groups"][5], json!("opaque"));
    }

    #[test]
    fn extra_node_clashing_with_a_group_name_is_left_out() {
        let mut f = Fixture::new();
        f.nodes.push(node(7, 2, "机场自动", 1, "机场自动", None));
        let compiled = f.ok();
        let v: Value = serde_json::from_str(&compiled.yaml).expect("valid json");
        let clashing = v["proxies"]
            .as_array()
            .expect("proxies")
            .iter()
            .filter(|p| p["name"] == "机场自动")
            .count();
        assert_eq!(clashing, 0, "撞名的节点不能进配置，否则内核拒绝加载");
        assert!(
            compiled
                .smart_groups
                .iter()
                .all(|p| p.nodes.iter().all(|(id, _)| *id != 7)),
            "撞名的节点不能混进切换计划"
        );
        assert!(
            compiled
                .warnings
                .iter()
                .any(|w| w.message.contains("与代理组重名")),
            "{:?}",
            compiled.warnings
        );
    }

    /// 实机验收抓到的问题：另一个订阅里有个节点恰好叫「香港组」，嵌套组的成员「香港组」被当成节点，
    /// 整个嵌套组被误判成「成员全是节点」而交给引擎接管。
    #[test]
    fn extra_node_named_like_a_group_does_not_turn_nested_group_into_takeover() {
        let mut f = Fixture::new();
        f.base = Base::from_source_config(obj(json!({
            "proxy-groups": [
                { "name": "香港组", "type": "url-test", "proxies": ["香港 01"] },
                { "name": "嵌套自动", "type": "url-test", "proxies": ["香港组", "日本 东京 01"] }
            ],
            "rules": ["MATCH,嵌套自动"]
        })));
        f.nodes.push(node(7, 2, "香港组", 1, "香港组", None));
        let compiled = f.ok();
        let taken: Vec<&str> = compiled
            .smart_groups
            .iter()
            .map(|p| p.name.as_str())
            .collect();
        assert_eq!(taken, ["香港组"], "嵌套组含有组成员，不能被接管");
        let v: Value = serde_json::from_str(&compiled.yaml).expect("valid json");
        assert_eq!(group(&v, "嵌套自动")["type"], "url-test");
    }

    #[test]
    fn same_origin_name_uses_smallest_origin_seq() {
        // 同一原始名的两个节点，seq 大的排在前面：映射要取 seq 最小的那个最终名
        let mut f = Fixture::new();
        f.nodes = vec![
            node(1, 1, "香港 01", 2, "香港 01 #2", Some("HK")),
            node(2, 1, "香港 01", 1, "香港 01", Some("HK")),
        ];
        f.base.groups = vec![json!({
            "name": "香港",
            "type": "select",
            "proxies": ["香港 01"]
        })];
        let v = f.value();
        assert_eq!(group_proxies(&v, "香港"), ["香港 01"]);
    }

    // ---- 引擎接管 ----

    #[test]
    fn auto_groups_are_taken_over_and_rewritten_to_select() {
        let mut base = airport_base();
        base.groups = vec![
            json!({
                "name": "机场自动",
                "type": "url-test",
                "url": "http://airport.example/204",
                "interval": 120,
                "tolerance": 50,
                "lazy": true,
                "timeout": 3000,
                "proxies": ["日本 东京 01", "香港 01"]
            }),
            json!({ "name": "机场备用", "type": "fallback", "proxies": ["日本 大阪 IPLC"] }),
        ];
        let f = Fixture {
            base,
            ..Fixture::new()
        };
        let v = f.value();
        let auto = group(&v, "机场自动");
        assert_eq!(auto["type"], "select");
        assert_eq!(auto["proxies"], json!(["日本 东京 01", "香港 01"]));
        for key in AUTO_GROUP_KEYS {
            assert!(auto.get(*key).is_none(), "{key} should be removed");
        }
        assert_eq!(group(&v, "机场备用")["type"], "select");

        let plans = f.ok().smart_groups;
        assert_eq!(plans.len(), 2);
        let plan = &plans[0];
        assert_eq!(plan.name, "机场自动");
        assert_eq!(
            plan.nodes,
            [(1, "日本 东京 01".to_owned()), (4, "香港 01".to_owned())]
        );
        // 组自己的 url 优先于全局设置
        assert_eq!(plan.probe_url, "http://airport.example/204");
        assert_eq!(plan.interval_sec, 60);
        assert_eq!(plan.timeout_ms, 5000);
        assert_eq!(plan.score, model::DEFAULT_SCORE);
        assert_eq!(plans[1].probe_url, model::DEFAULT_PROBE_URL);

        let prepared = prepare(&f.input());
        assert!(prepared.groups.iter().all(|g| g.taken_over));
        assert_eq!(
            prepared.groups[0].kind, "url-test",
            "view keeps original type"
        );
    }

    #[test]
    fn takeover_is_skipped_for_unsupported_groups_or_when_disabled() {
        let make_group = |name: &str, kind: &str, extra: Value| {
            let mut value = json!({ "name": name, "type": kind, "proxies": ["日本 东京 01"] });
            if let Value::Object(map) = extra {
                for (k, v) in map {
                    value.as_object_mut().expect("obj").insert(k, v);
                }
            }
            value
        };
        let cases = [
            // load-balance 由内核执行
            make_group("组", "load-balance", json!({})),
            // 含嵌套组的 url-test
            make_group("组", "url-test", json!({ "proxies": ["机场直连"] })),
            // 动态展开成员的组
            make_group("组", "url-test", json!({ "use": ["provider"] })),
            make_group("组", "fallback", json!({ "include-all": true })),
            make_group("组", "select", json!({})),
        ];
        for g in cases {
            let mut base = airport_base();
            let expected = g["type"].as_str().expect("type").to_owned();
            let name = g["name"].as_str().expect("name").to_owned();
            base.groups = vec![
                g,
                json!({ "name": "机场直连", "type": "select", "proxies": ["DIRECT"] }),
            ];
            let f = Fixture {
                base,
                ..Fixture::new()
            };
            let out = f.ok();
            assert!(
                out.smart_groups.is_empty(),
                "{expected} should not be taken over"
            );
            let v: Value = serde_json::from_str(&out.yaml).expect("json");
            assert_eq!(group(&v, &name)["type"], expected);
        }

        // 全局开关关闭后自动组保持原样
        let mut base = airport_base();
        base.groups = vec![json!({
            "name": "机场自动",
            "type": "url-test",
            "url": "http://airport.example/204",
            "interval": 120,
            "proxies": ["日本 东京 01"]
        })];
        let f = Fixture {
            settings: CompilerSettings {
                engine: model::EngineSettings {
                    takeover: false,
                    ..model::EngineSettings::default()
                },
                ..CompilerSettings::default()
            },
            base,
            ..Fixture::new()
        };
        let out = f.ok();
        assert!(out.smart_groups.is_empty());
        let v: Value = serde_json::from_str(&out.yaml).expect("json");
        let auto = group(&v, "机场自动");
        assert_eq!(auto["type"], "url-test");
        assert_eq!(auto["interval"], 120);
    }

    #[test]
    fn taken_over_groups_use_global_engine_settings() {
        let mut base = airport_base();
        base.groups = vec![json!({
            "name": "机场自动",
            "type": "url-test",
            "proxies": ["日本 东京 01"]
        })];
        let f = Fixture {
            settings: CompilerSettings {
                probe_url: "http://global.example/204".into(),
                engine: model::EngineSettings {
                    score: "latency_p50".into(),
                    interval_sec: 30,
                    timeout_ms: 2000,
                    select: Select {
                        cooldown_sec: 10,
                        ..Select::default()
                    },
                    ..model::EngineSettings::default()
                },
                ..CompilerSettings::default()
            },
            base,
            ..Fixture::new()
        };
        let plan = &f.ok().smart_groups[0];
        assert_eq!(plan.probe_url, "http://global.example/204");
        assert_eq!(plan.interval_sec, 30);
        assert_eq!(plan.timeout_ms, 2000);
        assert_eq!(plan.score, "latency_p50");
        assert_eq!(plan.select.cooldown_sec, 10);
    }

    // ---- 覆盖规则 ----

    #[test]
    fn override_rules_resolve_all_target_kinds_and_come_first() {
        let mut f = Fixture::new();
        let domain = rule(
            1,
            RuleType::Domain,
            "group.example",
            Target::Group {
                name: "机场自动".into(),
            },
        );
        let node_rule = rule(
            2,
            RuleType::DomainSuffix,
            "node.example",
            Target::Node {
                id: 1,
                name: "日本 东京 01".into(),
            },
        );
        let direct = rule(3, RuleType::IpCidr, "10.0.0.0/8", Target::Direct);
        let reject = rule(4, RuleType::Domain, "reject.example", Target::Reject);
        f.rules = vec![domain, node_rule, direct, reject];
        let v = f.value();
        assert_eq!(
            rule_texts(&v),
            [
                "DOMAIN,group.example,机场自动",
                "DOMAIN-SUFFIX,node.example,日本 东京 01",
                "IP-CIDR,10.0.0.0/8,DIRECT",
                "DOMAIN,reject.example,REJECT",
                "RULE-SET,广告,机场自动",
                "DOMAIN-SUFFIX,example.com,机场自动",
                "MATCH,机场直连"
            ]
        );
        // no-resolve 只加在支持的规则上
        let mut f = Fixture::new();
        let mut ip = rule(1, RuleType::IpCidr, "10.0.0.0/8", Target::Reject);
        ip.input.no_resolve = true;
        f.rules = vec![ip];
        assert!(rule_texts(&f.value())[0].ends_with(",no-resolve"));
    }

    #[test]
    fn invalid_override_rules_become_warnings_and_are_skipped() {
        let mut f = Fixture::new();
        f.rules = vec![
            rule(
                1,
                RuleType::Domain,
                "a.example",
                Target::Group {
                    name: "不存在的组".into(),
                },
            ),
            rule(
                2,
                RuleType::Domain,
                "b.example",
                Target::Node {
                    id: 99,
                    name: "不存在的节点".into(),
                },
            ),
            rule(3, RuleType::RuleSet, "不存在的规则集", Target::Direct),
            // 停用的规则不检查、不写进配置
            Rule {
                id: 4,
                input: RuleInput {
                    rule_type: RuleType::Domain,
                    payload: "disabled.example".into(),
                    target: Target::Group {
                        name: "不存在的组".into(),
                    },
                    no_resolve: false,
                    enabled: false,
                },
            },
        ];
        let out = f.ok();
        assert_eq!(out.warnings.len(), 3, "{:?}", out.warnings);
        assert_eq!(
            out.warnings
                .iter()
                .map(|w| (w.location.kind, w.location.id))
                .collect::<Vec<_>>(),
            [
                (LocationKind::Rule, Some(1)),
                (LocationKind::Rule, Some(2)),
                (LocationKind::Rule, Some(3))
            ]
        );
        assert!(out.warnings[0].message.contains("不存在的组"));
        assert!(out.warnings[1].message.contains("不存在的节点"));
        assert!(out.warnings[2].message.contains("不存在的规则集"));
        let v: Value = serde_json::from_str(&out.yaml).expect("json");
        assert_eq!(rule_texts(&v), rule_texts(&Fixture::new().value()));

        let prepared = prepare(&f.input());
        assert_eq!(prepared.rules.len(), 4);
        assert!(prepared.rules[0].invalid.is_some());
        assert!(
            prepared.rules[3].invalid.is_none(),
            "disabled is not checked"
        );
    }

    #[test]
    fn node_target_falls_back_to_name_after_id_changed() {
        let mut f = Fixture::new();
        // id 已经变了（节点被删后重新添加），名称快照还能找到目标
        f.rules = vec![rule(
            1,
            RuleType::Domain,
            "a.example",
            Target::Node {
                id: 999,
                name: "香港 01 · 备用".into(),
            },
        )];
        let out = f.ok();
        assert!(out.warnings.is_empty(), "{:?}", out.warnings);
        let v: Value = serde_json::from_str(&out.yaml).expect("json");
        assert_eq!(rule_texts(&v)[0], "DOMAIN,a.example,香港 01 · 备用");
    }

    #[test]
    fn rule_set_must_exist_in_the_base() {
        let mut f = Fixture::new();
        f.rules = vec![rule(1, RuleType::RuleSet, "广告", Target::Reject)];
        let out = f.ok();
        assert!(out.warnings.is_empty());
        let v: Value = serde_json::from_str(&out.yaml).expect("json");
        assert_eq!(rule_texts(&v)[0], "RULE-SET,广告,REJECT");
    }

    // ---- 智能组 ----

    fn smart_group(id: i64, name: &str, pool: Pool) -> SmartGroup {
        SmartGroup {
            id,
            input: model::SmartGroupInput {
                name: name.into(),
                pool,
                probe_url: None,
                failover_only: false,
            },
        }
    }

    fn region(code: &str) -> Pool {
        Pool::Region { code: code.into() }
    }

    fn picked(nodes: &[(i64, &str)]) -> Pool {
        Pool::Nodes {
            nodes: nodes
                .iter()
                .map(|(id, name)| model::PoolNode {
                    id: *id,
                    name: (*name).into(),
                })
                .collect(),
        }
    }

    #[test]
    fn region_pool_spans_subscriptions_and_ignores_case() {
        let mut f = Fixture::new();
        // 小写的地区代码也认；香港在主订阅和订阅 2 里各有一个节点
        f.smart = vec![smart_group(1, "香港稳定", region("hk"))];
        let out = f.ok();
        let v: Value = serde_json::from_str(&out.yaml).expect("json");
        let g = group(&v, "香港稳定");
        assert_eq!(g["type"], "select");
        assert_eq!(g["proxies"], json!(["香港 01", "香港 01 · 备用"]));
        for key in AUTO_GROUP_KEYS {
            assert!(g.get(*key).is_none(), "{key} 不该出现在智能组上");
        }
        assert_eq!(
            out.smart_groups,
            [SmartPlan {
                name: "香港稳定".into(),
                nodes: vec![(4, "香港 01".into()), (5, "香港 01 · 备用".into())],
                probe_url: model::DEFAULT_PROBE_URL.into(),
                interval_sec: 60,
                timeout_ms: 5000,
                score: model::DEFAULT_SCORE.into(),
                select: Select::default(),
                failover_only: false,
            }]
        );
        assert!(out.warnings.is_empty(), "{:?}", out.warnings);

        let prepared = prepare(&f.input());
        let view = prepared.groups.last().expect("smart group view");
        assert_eq!(
            (view.name.as_str(), view.smart_id, view.taken_over),
            ("香港稳定", Some(1), true)
        );
        assert!(
            prepared.groups[..prepared.groups.len() - 1]
                .iter()
                .all(|g| g.smart_id.is_none()),
            "底里的组没有 smart_id"
        );
        assert_eq!(prepared.smart.len(), 1);
        assert_eq!(prepared.smart[0].pool_size, 2);
        assert!(prepared.smart[0].in_config && prepared.smart[0].issue.is_none());
    }

    #[test]
    fn picked_pool_finds_nodes_by_id_then_name_and_drops_missing() {
        let mut f = Fixture::new();
        f.smart = vec![smart_group(
            1,
            "手选",
            picked(&[
                // id 已经变了，靠名称快照找回
                (999, "香港 01 · 备用"),
                // id 对得上，名称快照是旧的也没关系
                (3, "新加坡 旧名"),
                // 两样都找不到的丢弃
                (998, "已经不在的节点"),
                (1, "日本 东京 01"),
            ]),
        )];
        let out = f.ok();
        // 池内顺序跟配置里的节点顺序走，不跟勾选顺序
        assert_eq!(
            out.smart_groups[0].nodes,
            [
                (1, "日本 东京 01".to_owned()),
                (3, "新加坡 01".to_owned()),
                (5, "香港 01 · 备用".to_owned())
            ]
        );
        let v: Value = serde_json::from_str(&out.yaml).expect("json");
        assert_eq!(
            group_proxies(&v, "手选"),
            ["日本 东京 01", "新加坡 01", "香港 01 · 备用"]
        );
    }

    #[test]
    fn smart_groups_are_appended_to_selectable_groups_only() {
        let mut f = Fixture::new();
        f.base.groups = vec![
            json!({ "name": "AI", "type": "select", "proxies": ["日本 东京 01", "DIRECT"] }),
            // 只有内置出站：是放行 / 拦截的开关，不挂
            json!({ "name": "广告拦截", "type": "select", "proxies": ["REJECT", "DIRECT"] }),
            // 自动组不是手动选的地方，不挂；它照常被引擎接管
            json!({ "name": "机场自动", "type": "url-test", "proxies": ["香港 01"] }),
            // 动态 select 组的成员由内核展开，固定成员为空也挂
            json!({ "name": "动态", "type": "select", "include-all": true, "proxies": [] }),
            json!({ "name": "嵌套", "type": "select", "proxies": ["AI"] }),
        ];
        f.base.rules = vec![json!("MATCH,AI")];
        f.smart = vec![
            smart_group(1, "美国稳定", region("JP")),
            smart_group(2, "手选", picked(&[(4, "香港 01")])),
        ];
        let out = f.ok();
        let v: Value = serde_json::from_str(&out.yaml).expect("json");
        // 追加在原有成员之后，按智能组 id 顺序；原有成员一个不动
        assert_eq!(
            group_proxies(&v, "AI"),
            ["日本 东京 01", "DIRECT", "美国稳定", "手选"]
        );
        assert_eq!(group_proxies(&v, "广告拦截"), ["REJECT", "DIRECT"]);
        assert_eq!(group_proxies(&v, "机场自动"), ["香港 01"]);
        assert_eq!(group_proxies(&v, "动态"), ["美国稳定", "手选"]);
        assert_eq!(group_proxies(&v, "嵌套"), ["AI", "美国稳定", "手选"]);
        // 智能组自己不互相挂，成员只有节点
        assert_eq!(
            group_proxies(&v, "美国稳定"),
            ["日本 东京 01", "日本 大阪 IPLC"]
        );
        assert_eq!(group_proxies(&v, "手选"), ["香港 01"]);
        // 组的顺序：底的组在前，智能组在后
        let names: Vec<&str> = v["proxy-groups"]
            .as_array()
            .expect("groups")
            .iter()
            .map(|g| g["name"].as_str().expect("name"))
            .collect();
        assert_eq!(
            names,
            [
                "AI",
                "广告拦截",
                "机场自动",
                "动态",
                "嵌套",
                "美国稳定",
                "手选"
            ]
        );
        assert_eq!(
            out.smart_groups
                .iter()
                .map(|p| p.name.as_str())
                .collect::<Vec<_>>(),
            ["机场自动", "美国稳定", "手选"]
        );

        // 界面上智能组作为成员显示成「组」
        let prepared = prepare(&f.input());
        let ai = &prepared.groups[0];
        assert_eq!(ai.kind, "select");
        assert!(!ai.taken_over, "挂了智能组的 select 组仍然手动切换");
        assert_eq!(
            ai.members.last().map(|m| (m.name.as_str(), m.kind)),
            Some(("手选", MemberKind::Group))
        );
    }

    #[test]
    fn empty_pool_becomes_reject_with_a_warning_and_no_plan() {
        let mut f = Fixture::new();
        f.base.groups =
            vec![json!({ "name": "AI", "type": "select", "proxies": ["日本 东京 01"] })];
        f.base.rules = vec![json!("MATCH,AI")];
        f.smart = vec![
            smart_group(7, "美国稳定", region("US")),
            smart_group(8, "手选", picked(&[(998, "已经不在的节点")])),
        ];
        f.rules = vec![rule(
            1,
            RuleType::Domain,
            "ai.example",
            Target::Smart {
                id: 7,
                name: "美国稳定".into(),
            },
        )];
        let out = f.ok();
        let v: Value = serde_json::from_str(&out.yaml).expect("json");
        assert_eq!(group_proxies(&v, "美国稳定"), ["REJECT"]);
        assert_eq!(group_proxies(&v, "手选"), ["REJECT"]);
        // 选择不丢：空池的智能组仍然挂在 select 组里
        assert_eq!(
            group_proxies(&v, "AI"),
            ["日本 东京 01", "美国稳定", "手选"]
        );
        assert!(out.smart_groups.is_empty(), "空池不交给引擎");
        // 规则照常生效，流量被拦截，而不是退回底规则
        assert_eq!(rule_texts(&v)[0], "DOMAIN,ai.example,美国稳定");
        assert_eq!(
            out.warnings
                .iter()
                .map(|w| (w.location.kind, w.location.id))
                .collect::<Vec<_>>(),
            [
                (LocationKind::Group, Some(7)),
                (LocationKind::Group, Some(8))
            ]
        );
        assert!(out.warnings[0].message.contains("节点池是空的"));

        let prepared = prepare(&f.input());
        let view = prepared
            .groups
            .iter()
            .find(|g| g.name == "美国稳定")
            .expect("view");
        assert_eq!((view.smart_id, view.taken_over), (Some(7), false));
        assert_eq!(view.members[0].kind, MemberKind::Builtin);
        assert!(prepared.smart[0].in_config);
        assert_eq!(prepared.smart[0].pool_size, 0);
        assert!(prepared.smart[0].issue.is_some());
        assert!(prepared.rules[0].invalid.is_none());
    }

    #[test]
    fn smart_group_clashing_with_base_names_is_left_out() {
        let mut f = Fixture::new();
        f.smart = vec![
            smart_group(1, "机场自动", region("HK")),
            smart_group(2, "香港 01 · 备用", region("HK")),
            smart_group(3, "Direct", region("HK")),
            smart_group(4, "香港稳定", region("HK")),
        ];
        f.rules = vec![
            rule(
                1,
                RuleType::Domain,
                "a.example",
                Target::Smart {
                    id: 1,
                    name: "机场自动".into(),
                },
            ),
            rule(
                2,
                RuleType::Domain,
                "b.example",
                Target::Smart {
                    id: 4,
                    name: "香港稳定".into(),
                },
            ),
        ];
        let out = f.ok();
        let v: Value = serde_json::from_str(&out.yaml).expect("json");
        let names: Vec<&str> = v["proxy-groups"]
            .as_array()
            .expect("groups")
            .iter()
            .map(|g| g["name"].as_str().expect("name"))
            .collect();
        assert_eq!(
            names,
            ["机场自动", "机场直连", "香港稳定"],
            "撞名的智能组不进配置"
        );
        // 没进配置的也不会被挂进 select 组
        assert_eq!(
            group_proxies(&v, "机场自动"),
            ["日本 东京 01", "香港 01", "DIRECT", "香港稳定"]
        );
        // 关键：指向撞名智能组的规则不能静默落到底里那个同名组上
        assert_eq!(rule_texts(&v)[0], "DOMAIN,b.example,香港稳定");
        assert!(
            !rule_texts(&v).iter().any(|r| r.contains("a.example")),
            "{:?}",
            rule_texts(&v)
        );
        let clashes: Vec<(LocationKind, Option<i64>)> = out
            .warnings
            .iter()
            .filter(|w| w.message.contains("重名"))
            .map(|w| (w.location.kind, w.location.id))
            .collect();
        assert_eq!(
            clashes,
            [
                (LocationKind::Group, Some(1)),
                (LocationKind::Group, Some(2)),
                (LocationKind::Group, Some(3)),
                (LocationKind::Rule, Some(1))
            ]
        );
        assert_eq!(out.smart_groups.len(), 1);

        let prepared = prepare(&f.input());
        assert_eq!(
            prepared
                .smart
                .iter()
                .map(|s| s.in_config)
                .collect::<Vec<_>>(),
            [false, false, false, true]
        );
        assert!(prepared.rules[0].invalid.is_some());
        assert!(
            prepared
                .groups
                .iter()
                .find(|g| g.name == "机场自动")
                .expect("base group")
                .smart_id
                .is_none(),
            "底里的同名组不能被当成智能组"
        );
    }

    #[test]
    fn rules_follow_smart_group_by_id_and_fail_when_it_is_gone() {
        let mut f = Fixture::new();
        f.smart = vec![smart_group(4, "新名字", region("JP"))];
        f.rules = vec![
            // 名称快照还是旧的：按 id 找，规则行用当前名字
            rule(
                1,
                RuleType::Domain,
                "a.example",
                Target::Smart {
                    id: 4,
                    name: "旧名字".into(),
                },
            ),
            rule(
                2,
                RuleType::Domain,
                "b.example",
                Target::Smart {
                    id: 99,
                    name: "已删除".into(),
                },
            ),
        ];
        let out = f.ok();
        let v: Value = serde_json::from_str(&out.yaml).expect("json");
        assert_eq!(rule_texts(&v)[0], "DOMAIN,a.example,新名字");
        assert!(!rule_texts(&v).iter().any(|r| r.contains("b.example")));
        assert_eq!(out.warnings.len(), 1, "{:?}", out.warnings);
        assert_eq!(
            (out.warnings[0].location.kind, out.warnings[0].location.id),
            (LocationKind::Rule, Some(2))
        );
        assert!(out.warnings[0].message.contains("已删除"));
    }

    #[test]
    fn smart_groups_ignore_the_takeover_switch_and_carry_their_own_params() {
        let mut base = airport_base();
        base.groups =
            vec![json!({ "name": "机场自动", "type": "url-test", "proxies": ["日本 东京 01"] })];
        base.rules = vec![json!("MATCH,机场自动")];
        let mut own = smart_group(1, "AI 专用", region("JP"));
        own.input.probe_url = Some("https://ai.example/probe".into());
        own.input.failover_only = true;
        let f = Fixture {
            settings: CompilerSettings {
                probe_url: "http://global.example/204".into(),
                engine: model::EngineSettings {
                    takeover: false,
                    interval_sec: 30,
                    ..model::EngineSettings::default()
                },
                ..CompilerSettings::default()
            },
            base,
            smart: vec![own, smart_group(2, "跟全局", region("JP"))],
            ..Fixture::new()
        };
        let out = f.ok();
        let v: Value = serde_json::from_str(&out.yaml).expect("json");
        assert_eq!(
            group(&v, "机场自动")["type"],
            "url-test",
            "关了接管，底的自动组退回内核"
        );
        // 智能组没有原生行为可退，照常交给引擎
        assert_eq!(group(&v, "AI 专用")["type"], "select");
        let plans = out.smart_groups;
        assert_eq!(
            plans
                .iter()
                .map(|p| (p.name.as_str(), p.probe_url.as_str(), p.failover_only))
                .collect::<Vec<_>>(),
            [
                ("AI 专用", "https://ai.example/probe", true),
                ("跟全局", "http://global.example/204", false)
            ]
        );
        assert_eq!(plans[0].interval_sec, 30, "其余参数仍取全局");
    }

    // ---- 运行时字段 ----

    #[test]
    fn runtime_settings_override_airport_values_and_non_tun_drops_tun() {
        let mut base = airport_base();
        base.fields
            .insert("tun".into(), json!({ "enable": true, "device": "airport" }));
        base.fields.insert("ipv6".into(), json!(true));
        base.fields.insert("find-process-mode".into(), json!("off"));
        for (key, port) in [
            ("port", 17891),
            ("socks-port", 7891),
            ("redir-port", 7892),
            ("tproxy-port", 7893),
        ] {
            base.fields.insert(key.into(), json!(port));
        }
        let f = Fixture {
            core: CoreSettings {
                mixed_port: 17891,
                allow_lan: true,
                mode: Mode::Global,
                ..CoreSettings::default()
            },
            tun_allowed: false,
            base,
            ..Fixture::new()
        };
        let v = f.value();
        assert_eq!(v["mixed-port"], 17891);
        for key in ["port", "socks-port", "redir-port", "tproxy-port"] {
            assert!(
                v.get(key).is_none(),
                "机场的 {key} 必须去掉，只留 mixed-port"
            );
        }
        assert_eq!(v["allow-lan"], true);
        assert_eq!(v["mode"], "global");
        assert_eq!(v["ipv6"], false);
        assert_eq!(v["find-process-mode"], "always");
        assert!(v.get("tun").is_none(), "TUN 关闭时机场的 tun 段必须去掉");
        assert_eq!(
            v["dns"]["nameserver"][0], "https://airport.example/dns",
            "机场 DNS 保留"
        );
    }

    #[test]
    fn tun_adds_strict_route_and_fake_ip_dns() {
        let mut f = Fixture::template();
        f.core.tun = true;
        let v = f.value();
        assert_eq!(v["tun"]["enable"], true);
        assert_eq!(v["tun"]["strict-route"], true);
        assert_eq!(v["tun"]["device"], "FluxGate");
        assert_eq!(v["tun"]["dns-hijack"], json!(["any:53", "tcp://any:53"]));
        assert_eq!(v["dns"]["enhanced-mode"], "fake-ip");
        assert!(v["dns"].get("listen").is_none());
    }

    #[test]
    fn airport_dns_wins_over_default_when_tun_is_on() {
        let mut f = Fixture::new();
        f.core.tun = true;
        let v = f.value();
        assert_eq!(v["tun"]["enable"], true);
        assert_eq!(
            v["dns"]["nameserver"][0], "https://airport.example/dns",
            "机场有自己的 DNS 时不覆盖"
        );
    }

    #[test]
    fn android_tun_section_ignores_core_tun_setting() {
        let mut f = Fixture::template();
        f.target = TargetOs::Android;
        // Android 上没有 TUN 开关：拿到 fd 就要写 tun 段
        assert!(!f.core.tun, "Fixture 默认没开 TUN");
        let v = f.value();
        assert_eq!(
            v["tun"],
            json!({
                "enable": true,
                "stack": "gvisor",
                "auto-route": false,
                "auto-detect-interface": false,
                "file-descriptor": 3,
                "dns-hijack": ["any:53", "tcp://any:53"],
            })
        );
        // 父任务 design §4：不写 interface-name / device / strict-route
        assert!(v.get("interface-name").is_none());
        assert!(v["tun"].get("device").is_none());
        assert!(v["tun"].get("strict-route").is_none());
        assert_eq!(v["dns"]["fake-ip-range"], "198.18.0.1/16");
    }

    #[test]
    fn android_removes_airport_interface_name() {
        let mut f = Fixture::template();
        f.target = TargetOs::Android;
        f.base.fields.insert("interface-name".into(), json!("WLAN"));
        f.settings.outbound_interface = Some("WLAN".into());
        let compiled = f.ok();
        let v: Value = serde_json::from_str(&compiled.yaml).expect("json");
        assert!(v.get("interface-name").is_none(), "手机上不存在这个网卡");
        assert_eq!(compiled.outbound_interface, None);
    }

    #[test]
    fn android_rewrites_foreign_fake_ip_range_and_warns() {
        let mut f = Fixture::new();
        f.target = TargetOs::Android;
        f.base.fields.insert(
            "dns".into(),
            json!({
                "enable": true,
                "enhanced-mode": "fake-ip",
                "fake-ip-range": "172.19.0.1/16",
                "nameserver": ["https://airport.example/dns"],
            }),
        );
        let compiled = f.ok();
        let v: Value = serde_json::from_str(&compiled.yaml).expect("json");
        assert_eq!(v["dns"]["fake-ip-range"], "198.18.0.1/16");
        assert!(
            compiled
                .warnings
                .iter()
                .any(|w| w.message.contains("198.18.0.1/16")),
            "改写要有编译提示：{:?}",
            compiled.warnings
        );

        // 已经是目标网段时不改写，也不多一条提示
        let mut ok = Fixture::new();
        ok.target = TargetOs::Android;
        ok.base.fields.insert(
            "dns".into(),
            json!({"enhanced-mode": "fake-ip", "fake-ip-range": "198.18.0.1/16"}),
        );
        let out = ok.ok();
        assert!(!out.warnings.iter().any(|w| w.message.contains("fake-ip")));
    }

    #[test]
    fn desktop_keeps_foreign_fake_ip_range() {
        let mut f = Fixture::new();
        f.base.fields.insert(
            "dns".into(),
            json!({"enhanced-mode": "fake-ip", "fake-ip-range": "172.19.0.1/16"}),
        );
        let v = f.value();
        assert_eq!(v["dns"]["fake-ip-range"], "172.19.0.1/16");
    }

    #[test]
    fn redir_host_and_ipv6_switches() {
        let mut f = Fixture::template();
        f.core.tun = true;
        f.settings.dns_mode = DnsMode::RedirHost;
        f.settings.ipv6 = true;
        let v = f.value();
        assert_eq!(v["dns"]["enhanced-mode"], "redir-host");
        assert!(v["dns"].get("fake-ip-range").is_none());
        assert_eq!(v["dns"]["ipv6"], true);
        assert_eq!(v["ipv6"], true);
    }

    #[test]
    fn find_process_mode_follows_setting() {
        let mut f = Fixture::template();
        assert_eq!(f.value()["find-process-mode"], "always");
        // 关闭时回到 strict 而不是 off：off 会让 PROCESS-NAME 规则失效
        f.settings.find_process = false;
        assert_eq!(f.value()["find-process-mode"], "strict");
    }

    #[test]
    fn android_turns_process_lookup_off() {
        // V5：内核在 Android 上一个应用的连接也认不出，开着只是白花力气；归属由 Rust 经 JNI 补
        let mut f = Fixture::template();
        f.target = TargetOs::Android;
        assert_eq!(f.value()["find-process-mode"], "off");
        f.settings.find_process = false;
        assert_eq!(f.value()["find-process-mode"], "off");
    }

    #[test]
    fn tun_binds_detected_outbound_interface_and_disables_auto_detect() {
        let mut f = Fixture::template();
        f.core.tun = true;
        f.detected_outbound_interface = Some("以太网".into());
        let compiled = f.ok();
        assert_eq!(compiled.outbound_interface.as_deref(), Some("以太网"));
        let v: Value = serde_json::from_str(&compiled.yaml).expect("json");
        assert_eq!(v["interface-name"], "以太网");
        assert_eq!(v["tun"]["auto-detect-interface"], false);
    }

    #[test]
    fn manual_outbound_interface_wins_over_detected() {
        let mut f = Fixture::template();
        f.core.tun = true;
        f.detected_outbound_interface = Some("以太网".into());
        f.settings.outbound_interface = Some("WLAN".into());
        let compiled = f.ok();
        assert_eq!(compiled.outbound_interface.as_deref(), Some("WLAN"));
        let v: Value = serde_json::from_str(&compiled.yaml).expect("json");
        assert_eq!(v["interface-name"], "WLAN");
        assert_eq!(v["tun"]["auto-detect-interface"], false);
    }

    #[test]
    fn tun_falls_back_to_auto_detect_when_no_interface_detected() {
        let mut f = Fixture::template();
        f.core.tun = true;
        let compiled = f.ok();
        assert_eq!(compiled.outbound_interface, None);
        let v: Value = serde_json::from_str(&compiled.yaml).expect("json");
        assert!(v.get("interface-name").is_none());
        assert_eq!(v["tun"]["auto-detect-interface"], true);
    }

    #[test]
    fn non_tun_does_not_inject_interface_name() {
        let mut f = Fixture::template();
        f.core.tun = false;
        f.detected_outbound_interface = Some("以太网".into());
        f.settings.outbound_interface = Some("WLAN".into());
        let compiled = f.ok();
        assert_eq!(compiled.outbound_interface, None);
        let v: Value = serde_json::from_str(&compiled.yaml).expect("json");
        assert!(v.get("interface-name").is_none());
    }

    #[test]
    fn fallback_is_direct_only() {
        let v: Value = serde_json::from_str(&fallback(
            &CoreSettings::default(),
            true,
            None,
            TargetOs::Desktop,
        ))
        .expect("json");
        assert_eq!(v["rules"], json!(["MATCH,DIRECT"]));
        assert_eq!(v["proxies"], json!([]));

        let tun_core = CoreSettings {
            tun: true,
            ..CoreSettings::default()
        };
        let v: Value = serde_json::from_str(&fallback(
            &tun_core,
            true,
            Some("以太网"),
            TargetOs::Desktop,
        ))
        .expect("json");
        assert_eq!(v["interface-name"], "以太网");
        assert_eq!(v["tun"]["auto-detect-interface"], false);
    }

    #[test]
    fn android_fallback_reads_tun_without_interface_name() {
        let v: Value = serde_json::from_str(&fallback(
            &CoreSettings::default(),
            true,
            Some("以太网"),
            TargetOs::Android,
        ))
        .expect("json");
        assert_eq!(v["tun"]["file-descriptor"], 3);
        assert!(v.get("interface-name").is_none());
    }

    #[test]
    fn empty_node_list_still_compiles() {
        let mut f = Fixture::template();
        f.nodes.clear();
        let v = f.value();
        assert_eq!(v["proxies"], json!([]));
        assert_eq!(v["rules"].as_array().expect("rules").len(), 6);
    }

    #[test]
    fn bad_override_is_reported() {
        let mut f = Fixture::template();
        f.settings.override_yaml = "- a".into();
        let errs = f.errors();
        assert_eq!(errs[0].location.kind, LocationKind::Override);
        assert!(parse_override(&f.settings.override_yaml).is_err());
    }

    #[test]
    fn merge_replaces_scalars_and_arrays_recursively_merges_maps() {
        let mut base = json!({ "a": { "b": 1, "c": [1, 2] }, "d": 1 });
        merge(
            &mut base,
            json!({ "a": { "c": [3], "e": true }, "d": { "x": 1 } }),
        );
        assert_eq!(
            base,
            json!({ "a": { "b": 1, "c": [3], "e": true }, "d": { "x": 1 } })
        );
    }

    // ---- 快照 ----

    #[test]
    fn snapshot_airport_base() {
        let mut f = Fixture::new();
        f.rules = vec![
            rule(
                1,
                RuleType::Domain,
                "chatgpt.com",
                Target::Group {
                    name: "机场自动".into(),
                },
            ),
            rule(
                2,
                RuleType::DomainSuffix,
                "example.net",
                Target::Node {
                    id: 4,
                    name: "香港 01".into(),
                },
            ),
        ];
        insta::assert_snapshot!(f.ok().yaml);
    }

    #[test]
    fn snapshot_template_base() {
        let mut f = Fixture::template();
        f.settings.override_yaml = "\
log-level: debug
dns:
  nameserver: [\"tls://1.1.1.1\"]
  fake-ip-filter: null
profile: null
"
        .into();
        insta::assert_snapshot!(f.ok().yaml);
    }

    /// Android 的 tun 段单独一个快照：VpnService 的地址和 fd 号都是硬性约定（父任务 design §4）
    #[test]
    fn snapshot_android_tun() {
        let mut f = Fixture::template();
        f.target = TargetOs::Android;
        insta::assert_snapshot!(f.ok().yaml);
    }

    #[test]
    fn override_merge_deletes_and_replaces() {
        let mut f = Fixture::template();
        f.core.tun = true;
        f.settings.override_yaml = "\
log-level: debug
tun:
  stack: gvisor
dns:
  nameserver: [\"tls://1.1.1.1\"]
  fake-ip-filter: null
profile: null
rules: [\"MATCH,REJECT\"]
"
        .into();
        let v = f.value();
        // 映射合并：未覆写的键保留
        assert_eq!(v["tun"]["stack"], "gvisor");
        assert_eq!(v["tun"]["strict-route"], true);
        // 数组整体替换
        assert_eq!(v["dns"]["nameserver"], json!(["tls://1.1.1.1"]));
        assert_eq!(v["rules"], json!(["MATCH,REJECT"]));
        // null 删除
        assert!(v["dns"].get("fake-ip-filter").is_none());
        assert!(v.get("profile").is_none());
    }
}
