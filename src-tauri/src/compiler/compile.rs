//! 配置编译（本任务 design.md §1–§4）：底 + 覆盖规则进，mihomo 配置文本出，纯函数。
//!
//! 只有一条编译路径：选底（由调用方决定）→ 规范化 → 追加其他订阅节点 → 引擎接管 → 覆盖规则 → 运行时设置与覆写。
//! 同一套中间结果（`Prepared`）同时供下发和界面展示，保证「看到的」和「下发的」是同一份。
//!
//! 输出是 JSON 文本：JSON 是合法的 YAML，服务端按 YAML 解析即可，App 不需要 YAML 序列化库。

use std::collections::{HashMap, HashSet};

use serde::Serialize;
use serde_json::{Map, Value, json};

use super::model::{self, CompilerSettings, DnsMode, Rule, RuleType, Select, Target};
use crate::core::CoreSettings;

/// TUN 网卡名与 FlClash 等其他客户端区分开，避免两个 TUN 争用同一张网卡。
const TUN_DEVICE: &str = "FluxGate";

/// 内核内置出站，可以出现在代理组的成员里。
const BUILTIN_OUTBOUNDS: &[&str] = &["DIRECT", "REJECT", "REJECT-DROP", "PASS", "COMPATIBLE"];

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
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LocationKind {
    Group,
    Rule,
    Settings,
    Override,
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
    pub providers: Vec<ProviderView>,
    /// 底规则的原文，供界面只读展示
    pub base_rules: Vec<String>,
    pub rules: Vec<ResolvedRule>,
    /// 有效覆盖规则的行，按顺序排到底规则之前
    pub rule_lines: Vec<Value>,
    pub smart_groups: Vec<SmartPlan>,
    pub warnings: Vec<Issue>,
}

#[derive(Debug, Clone)]
pub struct Compiled {
    pub yaml: String,
    /// 不阻塞下发的提示，例如覆盖规则的目标暂时不存在
    pub warnings: Vec<Issue>,
    pub smart_groups: Vec<SmartPlan>,
}

/// 组是不是靠内核动态展开成员。值为 false / null / 空数组时视为没开。
fn is_dynamic(obj: &Map<String, Value>) -> bool {
    DYNAMIC_KEYS.iter().any(|key| {
        obj.get(*key).is_some_and(|value| match value {
            Value::Null | Value::Bool(false) => false,
            Value::Array(items) => !items.is_empty(),
            _ => true,
        })
    })
}

fn name_of(group: &Value) -> Option<&str> {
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
        });

        obj.insert("type".into(), Value::String("select".into()));
        for key in AUTO_GROUP_KEYS {
            obj.shift_remove(*key);
        }
    }
    plans
}

/// 解析覆盖规则。有效的规则排到底规则之前；目标不存在的跳过并记提示，配置照常下发。
fn resolve_rules(
    input: &Input<'_>,
    nodes: &[&NodeRow],
    group_names: &HashSet<String>,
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
    let proxies: Vec<Value> = nodes.iter().map(|n| Value::Object(n.raw.clone())).collect();
    let extra_nodes = input.nodes.iter().any(|n| !is_main(n));

    let mut base = input.base.clone();
    base.groups = normalize_groups(
        &base,
        &origin_to_final,
        &node_names,
        extra_nodes,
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
        });
    }

    let smart_groups = takeover(&mut base.groups, input.settings, &node_ids);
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

    let (rules, rule_lines) = resolve_rules(input, &nodes, &group_names, &mut warnings);

    Prepared {
        base,
        proxies,
        groups: views,
        providers,
        base_rules,
        rules,
        rule_lines,
        smart_groups,
        warnings,
    }
}

/// 把中间结果渲染成内核配置文本：覆盖规则在前、底规则在后，运行时设置覆盖机场的同名字段。
pub fn render(
    prepared: &Prepared,
    core: &CoreSettings,
    tun_allowed: bool,
    settings: &CompilerSettings,
) -> Result<String, Vec<Issue>> {
    let runtime = base_config(core, tun_allowed, settings);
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
    if core.tun && tun_allowed {
        if let Some(tun) = runtime.get("tun") {
            cfg.insert("tun".into(), tun.clone());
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
    let yaml = render(&prepared, input.core, input.tun_allowed, input.settings)?;
    Ok(Compiled {
        yaml,
        warnings: prepared.warnings,
        smart_groups: prepared.smart_groups,
    })
}

/// 模型编译不过、服务端又还没有任何配置时用的最小配置：没有节点和组，全部直连，保证内核能起来、界面能显示问题。
pub fn fallback(core: &CoreSettings, tun_allowed: bool) -> String {
    let mut cfg = base_config(core, tun_allowed, &CompilerSettings::default());
    cfg.insert("proxies".into(), json!([]));
    cfg.insert("proxy-groups".into(), json!([]));
    cfg.insert("rules".into(), json!(["MATCH,DIRECT"]));
    serde_json::to_string_pretty(&Value::Object(cfg)).unwrap_or_default()
}

/// 内核设置 + DNS / TUN 模板。不声明任何控制接口，由服务注入。
fn base_config(
    core: &CoreSettings,
    tun_allowed: bool,
    settings: &CompilerSettings,
) -> Map<String, Value> {
    let mut cfg = Map::new();
    cfg.insert("mixed-port".into(), json!(core.mixed_port));
    cfg.insert("allow-lan".into(), json!(core.allow_lan));
    cfg.insert("mode".into(), json!(core.mode));
    cfg.insert("log-level".into(), json!("info"));
    cfg.insert("ipv6".into(), json!(settings.ipv6));
    // 默认的 strict 在没有 PROCESS-NAME 规则时不查进程，连接的 process 字段为空，统计页就没有进程维度（V1 实测）
    cfg.insert(
        "find-process-mode".into(),
        json!(if settings.find_process {
            "always"
        } else {
            "strict"
        }),
    );
    // 手动组的选择由内核记住（按组名存在 cache.db），热重载和重启后保持
    cfg.insert("profile".into(), json!({ "store-selected": true }));

    if core.tun && tun_allowed {
        // strict-route 防 DNS 泄露；dns-hijack 劫持所有 53 端口的查询交给内核
        cfg.insert(
            "tun".into(),
            json!({
                "enable": true,
                "device": TUN_DEVICE,
                "stack": "mixed",
                "auto-route": true,
                "auto-detect-interface": true,
                "strict-route": true,
                "dns-hijack": ["any:53", "tcp://any:53"],
            }),
        );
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

    // ---- 运行时字段 ----

    #[test]
    fn runtime_settings_override_airport_values_and_non_tun_drops_tun() {
        let mut base = airport_base();
        base.fields
            .insert("tun".into(), json!({ "enable": true, "device": "airport" }));
        base.fields.insert("ipv6".into(), json!(true));
        base.fields.insert("find-process-mode".into(), json!("off"));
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
    fn fallback_is_direct_only() {
        let v: Value =
            serde_json::from_str(&fallback(&CoreSettings::default(), true)).expect("json");
        assert_eq!(v["rules"], json!(["MATCH,DIRECT"]));
        assert_eq!(v["proxies"], json!([]));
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
