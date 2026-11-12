//! 配置编译（本任务 design.md §4）：模型进，mihomo 配置文本出，纯函数。
//!
//! 错误一次收集完再返回，界面能一次看到所有问题，而不是改一个冒一个。
//! 输出是 JSON 文本：JSON 是合法的 YAML，服务端按 YAML 解析即可，App 不需要 YAML 序列化库。

use std::collections::{HashMap, HashSet};

use serde::Serialize;
use serde_json::{Map, Value, json};

use super::model::{
    self, CompilerSettings, DnsMode, Group, GroupDef, Member, Pool, Provider, Rule, RuleType,
    Select, Target,
};
use super::score;
use crate::core::CoreSettings;

/// TUN 网卡名与 FlClash 等其他客户端区分开，避免两个 TUN 争用同一张网卡。
const TUN_DEVICE: &str = "FluxGate";

/// 编译用的节点。只包含启用订阅的节点，按订阅 id、订阅内位置排好序。
#[derive(Debug, Clone)]
pub struct NodeRow {
    pub id: i64,
    pub subscription_id: i64,
    pub name: String,
    pub kind: String,
    pub region: Option<String>,
    /// mihomo proxy 映射，其中 name 等于 `name`（订阅模块保证）
    pub raw: Map<String, Value>,
}

pub struct Input<'a> {
    pub core: &'a CoreSettings,
    pub tun_allowed: bool,
    pub settings: &'a CompilerSettings,
    pub groups: &'a [Group],
    pub providers: &'a [Provider],
    pub rules: &'a [Rule],
    pub nodes: &'a [NodeRow],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LocationKind {
    Group,
    Rule,
    Provider,
    Settings,
    Override,
}

/// 问题出在哪里，界面据此跳转并高亮。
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
    fn new(kind: LocationKind, id: Option<i64>, message: impl Into<String>) -> Self {
        Self {
            location: Location { kind, id },
            message: message.into(),
        }
    }
}

/// 给切换引擎的智能组计划：节点池与内核里的 select 组一字不差（design.md §7）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SmartPlan {
    pub group_id: i64,
    pub name: String,
    /// (node_id, 节点名)，顺序与 select 组的 proxies 一致
    pub nodes: Vec<(i64, String)>,
    /// 生效的测速地址：组内设置优先，否则全局设置。引擎不用再关心「留空是什么意思」
    pub probe_url: String,
    pub interval_sec: u32,
    pub timeout_ms: u32,
    pub score: String,
    pub select: Select,
}

#[derive(Debug, Clone)]
pub struct Compiled {
    pub yaml: String,
    /// 不阻塞下发的提示，例如手动组里的节点已被订阅更新删掉
    pub warnings: Vec<Issue>,
    pub smart_groups: Vec<SmartPlan>,
}

/// 按节点池条件筛选。条件之间 AND，同一条件内 OR；空条件不限。
pub fn filter_pool<'a>(pool: &Pool, nodes: &'a [NodeRow]) -> Result<Vec<&'a NodeRow>, String> {
    let include = model::build_name_regex(&pool.name_include)?;
    let exclude = model::build_name_regex(&pool.name_exclude)?;
    Ok(nodes
        .iter()
        .filter(|n| {
            pool.subscriptions.is_empty() || pool.subscriptions.contains(&n.subscription_id)
        })
        .filter(|n| {
            pool.regions.is_empty()
                || n.region
                    .as_deref()
                    .is_some_and(|r| pool.regions.iter().any(|want| want.eq_ignore_ascii_case(r)))
        })
        .filter(|n| {
            pool.types.is_empty() || pool.types.iter().any(|t| t.eq_ignore_ascii_case(&n.kind))
        })
        .filter(|n| include.as_ref().is_none_or(|re| re.is_match(&n.name)))
        .filter(|n| exclude.as_ref().is_none_or(|re| !re.is_match(&n.name)))
        .collect())
}

/// 节点池为空时的说明：列出生效的条件，方便用户判断是哪一条过严。
fn describe_pool(pool: &Pool) -> String {
    let mut parts = Vec::new();
    if !pool.subscriptions.is_empty() {
        parts.push(format!("限定 {} 个订阅", pool.subscriptions.len()));
    }
    if !pool.regions.is_empty() {
        parts.push(format!("地区 ∈ {{{}}}", pool.regions.join(", ")));
    }
    if !pool.types.is_empty() {
        parts.push(format!("类型 ∈ {{{}}}", pool.types.join(", ")));
    }
    if !pool.name_include.trim().is_empty() {
        parts.push(format!("名称包含 /{}/", pool.name_include));
    }
    if !pool.name_exclude.trim().is_empty() {
        parts.push(format!("名称排除 /{}/", pool.name_exclude));
    }
    if parts.is_empty() {
        "当前没有任何启用订阅的节点".into()
    } else {
        format!("没有节点同时满足 {}", parts.join("、"))
    }
}

pub fn compile(input: &Input<'_>) -> Result<Compiled, Vec<Issue>> {
    let mut issues = Vec::new();
    let mut warnings = Vec::new();

    let node_names: HashMap<i64, &str> = input
        .nodes
        .iter()
        .map(|n| (n.id, n.name.as_str()))
        .collect();
    let node_name_set: HashSet<&str> = node_names.values().copied().collect();
    let group_names: HashMap<i64, &str> = input
        .groups
        .iter()
        .map(|g| (g.id, g.name.as_str()))
        .collect();
    let provider_names: HashMap<i64, &Provider> =
        input.providers.iter().map(|p| (p.id, p)).collect();

    let target_name = |t: Target| -> Option<String> {
        match t {
            Target::Direct => Some("DIRECT".into()),
            Target::Reject => Some("REJECT".into()),
            Target::Group(id) => group_names.get(&id).map(|n| (*n).to_owned()),
        }
    };

    // 先算出每个智能组的节点池：手动组可能排在它引用的智能组前面，输出手动组之前就得知道哪些组是空的
    let mut pools: HashMap<i64, Vec<&NodeRow>> = HashMap::new();
    let mut empty_groups: HashSet<i64> = HashSet::new();
    for g in input.groups {
        let GroupDef::Smart(def) = &g.definition else {
            continue;
        };
        match filter_pool(&def.pool, input.nodes) {
            Ok(pool) if pool.is_empty() => {
                empty_groups.insert(g.id);
                // 节点池变空多半是订阅更新把这个地区的节点下架了，属于外部变化，不该让整份配置从此下发不了。
                // 没有流量会直接走到它（只是手动组的成员，或没人引用）就跳过并提示；有规则、兜底、规则集下载指向它才阻塞
                let target = Target::Group(g.id);
                let mut users = Vec::new();
                let rule_count = input
                    .rules
                    .iter()
                    .filter(|r| r.input.enabled && r.input.target == target)
                    .count();
                if rule_count > 0 {
                    users.push(format!("{rule_count} 条规则"));
                }
                if input.settings.final_target == target {
                    users.push("兜底规则".into());
                }
                for p in input.providers {
                    if p.input.via == Some(target) {
                        users.push(format!("规则集「{}」的下载出站", p.input.name));
                    }
                }
                let what = format!(
                    "智能组「{}」的节点池为空：{}",
                    g.name,
                    describe_pool(&def.pool)
                );
                if users.is_empty() {
                    warnings.push(Issue::new(
                        LocationKind::Group,
                        Some(g.id),
                        format!("{what}，已跳过"),
                    ));
                } else {
                    issues.push(Issue::new(
                        LocationKind::Group,
                        Some(g.id),
                        format!("{what}；{}正指向它", users.join("、")),
                    ));
                }
            }
            Ok(pool) => {
                pools.insert(g.id, pool);
            }
            Err(e) => issues.push(Issue::new(
                LocationKind::Group,
                Some(g.id),
                format!("智能组「{}」：{e}", g.name),
            )),
        }
    }

    // 组：mihomo 里组和节点共用命名空间，订阅更新可能带进来一个与组同名的节点，所以编译时再查一次
    let mut proxy_groups = Vec::with_capacity(input.groups.len());
    let mut smart_groups = Vec::new();
    for g in input.groups {
        if node_name_set.contains(g.name.as_str()) {
            issues.push(Issue::new(
                LocationKind::Group,
                Some(g.id),
                format!("组「{}」与一个节点同名，请给组改个名字", g.name),
            ));
        }
        match &g.definition {
            GroupDef::Smart(def) => {
                if let Err(e) = score::validate(&def.score) {
                    issues.push(Issue::new(
                        LocationKind::Group,
                        Some(g.id),
                        format!("智能组「{}」：{e}", g.name),
                    ));
                }
                // 空组和节点池有误的组已在上面报告过，这里不输出
                if let Some(pool) = pools.get(&g.id) {
                    let names: Vec<&str> = pool.iter().map(|n| n.name.as_str()).collect();
                    proxy_groups
                        .push(json!({ "name": g.name, "type": "select", "proxies": names }));
                    smart_groups.push(SmartPlan {
                        group_id: g.id,
                        name: g.name.clone(),
                        nodes: pool.iter().map(|n| (n.id, n.name.clone())).collect(),
                        probe_url: def
                            .probe
                            .url
                            .clone()
                            .unwrap_or_else(|| input.settings.probe_url.clone()),
                        interval_sec: def.probe.interval_sec,
                        timeout_ms: def.probe.timeout_ms,
                        score: def.score.clone(),
                        select: def.select.clone(),
                    });
                }
            }
            GroupDef::Manual(def) => {
                let mut members = Vec::with_capacity(def.members.len());
                let mut missing_nodes = 0;
                for m in &def.members {
                    match m {
                        Member::Node(id) => match node_names.get(id) {
                            Some(name) => members.push((*name).to_owned()),
                            None => missing_nodes += 1,
                        },
                        // 空的智能组没有写进配置，引用它只会让内核报「组不存在」；提示已经挂在那个组上
                        Member::Group(id) if empty_groups.contains(id) => {}
                        Member::Group(id) => match group_names.get(id) {
                            Some(name) => members.push((*name).to_owned()),
                            None => issues.push(Issue::new(
                                LocationKind::Group,
                                Some(g.id),
                                format!("手动组「{}」引用的组已不存在", g.name),
                            )),
                        },
                        Member::Direct => members.push("DIRECT".into()),
                        Member::Reject => members.push("REJECT".into()),
                    }
                }
                // 节点被订阅更新删掉是外部变化，只提示不阻塞；节点所在订阅被停用也走这里
                if missing_nodes > 0 {
                    warnings.push(Issue::new(
                        LocationKind::Group,
                        Some(g.id),
                        format!("手动组「{}」有 {missing_nodes} 个节点已不在订阅里（或订阅已停用），已跳过", g.name),
                    ));
                }
                if let Some(pool) = &def.pool {
                    match filter_pool(pool, input.nodes) {
                        Ok(hits) => {
                            // 固定成员在前；已是固定成员的节点不重复（内核不接受组里有重名成员）
                            let fixed: HashSet<String> = members.iter().cloned().collect();
                            members.extend(
                                hits.iter()
                                    .filter(|n| !fixed.contains(&n.name))
                                    .map(|n| n.name.clone()),
                            );
                        }
                        Err(e) => issues.push(Issue::new(
                            LocationKind::Group,
                            Some(g.id),
                            format!("手动组「{}」：{e}", g.name),
                        )),
                    }
                }
                if members.is_empty() {
                    issues.push(Issue::new(
                        LocationKind::Group,
                        Some(g.id),
                        format!("手动组「{}」没有可用的成员", g.name),
                    ));
                } else {
                    proxy_groups
                        .push(json!({ "name": g.name, "type": "select", "proxies": members }));
                }
            }
        }
    }
    issues.extend(find_cycles(input.groups));

    let mut rule_providers = Map::new();
    for p in input.providers {
        let mut entry = json!({
            "type": "http",
            "url": p.input.url,
            "behavior": p.input.behavior.as_str(),
            "format": p.input.format.as_str(),
            "interval": p.input.interval_sec,
        });
        if let Some(via) = p.input.via.filter(|v| *v != Target::Direct) {
            match target_name(via) {
                Some(name) => {
                    entry["proxy"] = Value::String(name);
                }
                None => issues.push(Issue::new(
                    LocationKind::Provider,
                    Some(p.id),
                    format!("规则集「{}」的下载出站组已不存在", p.input.name),
                )),
            }
        }
        // 不写 path：服务会把 http 规则集的缓存路径统一改写到受保护目录（sanitize.rs::rewrite_http_provider_paths）
        rule_providers.insert(p.input.name.clone(), entry);
    }

    let mut rules = Vec::with_capacity(input.rules.len() + 1);
    for (index, r) in input.rules.iter().enumerate() {
        if !r.input.enabled {
            continue;
        }
        let label = format!("第 {} 条规则（{}）", index + 1, r.input.rule_type.as_str());
        let payload = if r.input.rule_type == RuleType::RuleSet {
            match r
                .input
                .payload
                .parse::<i64>()
                .ok()
                .and_then(|id| provider_names.get(&id))
            {
                Some(p) => p.input.name.clone(),
                None => {
                    issues.push(Issue::new(
                        LocationKind::Rule,
                        Some(r.id),
                        format!("{label}引用的规则集已不存在"),
                    ));
                    continue;
                }
            }
        } else {
            r.input.payload.clone()
        };
        let Some(target) = target_name(r.input.target) else {
            issues.push(Issue::new(
                LocationKind::Rule,
                Some(r.id),
                format!("{label}指向的组已不存在"),
            ));
            continue;
        };
        let mut line = format!("{},{payload},{target}", r.input.rule_type.as_str());
        if r.input.no_resolve && r.input.rule_type.supports_no_resolve() {
            line.push_str(",no-resolve");
        }
        rules.push(Value::String(line));
    }
    match target_name(input.settings.final_target) {
        Some(t) => rules.push(Value::String(format!("MATCH,{t}"))),
        None => issues.push(Issue::new(
            LocationKind::Settings,
            None,
            "兜底规则指向的组已不存在",
        )),
    }

    let overrides = match model::parse_override(&input.settings.override_yaml) {
        Ok(o) => o,
        Err(e) => {
            issues.push(Issue::new(LocationKind::Override, None, e));
            None
        }
    };

    if !issues.is_empty() {
        return Err(issues);
    }

    let proxies: Vec<Value> = input
        .nodes
        .iter()
        .map(|n| Value::Object(n.raw.clone()))
        .collect();
    let mut cfg = base_config(input.core, input.tun_allowed, input.settings);
    cfg.insert("proxies".into(), Value::Array(proxies));
    cfg.insert("proxy-groups".into(), Value::Array(proxy_groups));
    if !rule_providers.is_empty() {
        cfg.insert("rule-providers".into(), Value::Object(rule_providers));
    }
    cfg.insert("rules".into(), Value::Array(rules));

    let mut cfg = Value::Object(cfg);
    if let Some(over) = overrides {
        merge(&mut cfg, Value::Object(over));
    }
    let yaml = serde_json::to_string_pretty(&cfg).map_err(|e| {
        vec![Issue::new(
            LocationKind::Settings,
            None,
            format!("生成配置失败：{e}"),
        )]
    })?;
    Ok(Compiled {
        yaml,
        warnings,
        smart_groups,
    })
}

/// 机场托管模式：保留机场完整配置的代理组、规则和规则集，只覆盖 FluxGate 必须控制的运行时字段。
///
/// 完整配置已经在订阅解析阶段校验过节点并保存为 JSON；这里仍检查根对象，避免旧库或手工改库导致
/// 编译器生成一份无法理解的配置。机场配置不进入本地 groups/providers/rules 模型，因此切换回自定义模式时数据仍在。
pub fn compile_managed(
    core: &CoreSettings,
    tun_allowed: bool,
    settings: &CompilerSettings,
    source: &Value,
) -> Result<Compiled, Vec<Issue>> {
    let Value::Object(mut cfg) = source.clone() else {
        return Err(vec![Issue::new(
            LocationKind::Settings,
            None,
            "机场完整配置不是对象，无法应用",
        )]);
    };
    if !cfg.contains_key("proxies") {
        return Err(vec![Issue::new(
            LocationKind::Settings,
            None,
            "机场完整配置缺少 proxies，无法应用",
        )]);
    }

    let runtime = base_config(core, tun_allowed, settings);
    for key in [
        "mixed-port",
        "allow-lan",
        "mode",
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
        // 机场配置通常已经有自己的 DNS；只有缺失时才补 FluxGate 的可用默认值，避免悄悄改掉机场策略。
        if !cfg.contains_key("dns")
            && let Some(dns) = runtime.get("dns")
        {
            cfg.insert("dns".into(), dns.clone());
        }
    } else {
        cfg.shift_remove("tun");
    }

    // 服务会重新注入本机控制接口和 secret，但先在 App 侧去掉机场可能携带的旧地址，
    // 防止完整配置在热重载前短暂指向机场提供的外部控制端口。
    for key in ["external-controller", "secret"] {
        cfg.shift_remove(key);
    }

    let mut cfg = Value::Object(cfg);
    let overrides = match model::parse_override(&settings.override_yaml) {
        Ok(value) => value,
        Err(error) => {
            return Err(vec![Issue::new(LocationKind::Override, None, error)]);
        }
    };
    if let Some(overrides) = overrides {
        merge(&mut cfg, Value::Object(overrides));
    }
    let yaml = serde_json::to_string_pretty(&cfg).map_err(|error| {
        vec![Issue::new(
            LocationKind::Settings,
            None,
            format!("生成机场托管配置失败：{error}"),
        )]
    })?;
    Ok(Compiled {
        yaml,
        warnings: Vec::new(),
        smart_groups: Vec::new(),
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

/// 内核设置 + DNS / TUN 模板（父任务 design.md §5 第 4 步）。不声明任何控制接口，由服务注入。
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

/// 手动组之间的引用环。DFS 三色标记，发现回边时从栈里截出环路；同一个环只报一次。
fn find_cycles(groups: &[Group]) -> Vec<Issue> {
    let edges: HashMap<i64, Vec<i64>> = groups
        .iter()
        .map(|g| {
            let next = match &g.definition {
                GroupDef::Manual(m) => m
                    .members
                    .iter()
                    .filter_map(|m| match m {
                        Member::Group(id) => Some(*id),
                        _ => None,
                    })
                    .collect(),
                GroupDef::Smart(_) => Vec::new(),
            };
            (g.id, next)
        })
        .collect();
    let names: HashMap<i64, &str> = groups.iter().map(|g| (g.id, g.name.as_str())).collect();

    #[derive(Clone, Copy, PartialEq)]
    enum Color {
        White,
        Gray,
        Black,
    }
    let mut color: HashMap<i64, Color> = groups.iter().map(|g| (g.id, Color::White)).collect();
    let mut seen_cycles: HashSet<Vec<i64>> = HashSet::new();
    let mut issues = Vec::new();

    // 显式栈代替递归：组数量不多，但没必要把深度交给调用栈
    for g in groups {
        if color.get(&g.id) != Some(&Color::White) {
            continue;
        }
        let mut path: Vec<i64> = vec![g.id];
        let mut cursor: Vec<usize> = vec![0];
        color.insert(g.id, Color::Gray);
        while let (Some(&node), Some(index)) = (path.last(), cursor.last_mut()) {
            let next = edges.get(&node).and_then(|e| e.get(*index)).copied();
            *index += 1;
            match next {
                None => {
                    color.insert(node, Color::Black);
                    path.pop();
                    cursor.pop();
                }
                Some(child) => match color.get(&child) {
                    Some(Color::White) => {
                        color.insert(child, Color::Gray);
                        path.push(child);
                        cursor.push(0);
                    }
                    Some(Color::Gray) => {
                        let start = path.iter().position(|id| *id == child).unwrap_or(0);
                        let cycle = &path[start..];
                        let mut key = cycle.to_vec();
                        key.sort_unstable();
                        if seen_cycles.insert(key) {
                            let mut text: Vec<&str> = cycle
                                .iter()
                                .map(|id| names.get(id).copied().unwrap_or("?"))
                                .collect();
                            text.push(names.get(&child).copied().unwrap_or("?"));
                            issues.push(Issue::new(
                                LocationKind::Group,
                                Some(child),
                                format!("组之间存在循环引用：{}", text.join(" → ")),
                            ));
                        }
                    }
                    // 已完成的节点或引用了不存在的组（缺失由上面的成员解析报告）
                    _ => {}
                },
            }
        }
    }
    issues
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compiler::model::{
        Behavior, Format, ManualDef, Probe, ProviderInput, RuleInput, SmartDef,
    };
    use crate::core::Mode;

    fn node(id: i64, sub: i64, name: &str, region: Option<&str>, kind: &str) -> NodeRow {
        let raw =
            json!({ "name": name, "type": kind, "server": format!("192.0.2.{id}"), "port": 443 });
        let Value::Object(raw) = raw else {
            unreachable!("json! 对象字面量");
        };
        NodeRow {
            id,
            subscription_id: sub,
            name: name.into(),
            kind: kind.into(),
            region: region.map(Into::into),
            raw,
        }
    }

    fn nodes() -> Vec<NodeRow> {
        vec![
            node(1, 1, "日本 东京 01", Some("JP"), "vmess"),
            node(2, 1, "日本 大阪 IPLC", Some("JP"), "trojan"),
            node(3, 1, "新加坡 01", Some("SG"), "ss"),
            node(4, 1, "香港 01", Some("HK"), "ss"),
            node(5, 2, "SG 专线 过期", Some("SG"), "vless"),
            node(6, 2, "未知地区", None, "ss"),
        ]
    }

    fn smart(id: i64, name: &str, pool: Pool) -> Group {
        Group {
            id,
            name: name.into(),
            definition: GroupDef::Smart(SmartDef {
                pool,
                probe: Probe::default(),
                score: "fail_rate_1h * 1000 + latency_p50".into(),
                select: Select::default(),
            }),
        }
    }

    fn manual(id: i64, name: &str, members: Vec<Member>) -> Group {
        Group {
            id,
            name: name.into(),
            definition: GroupDef::Manual(ManualDef {
                members,
                pool: None,
            }),
        }
    }

    fn manual_with_pool(id: i64, name: &str, members: Vec<Member>, pool: Pool) -> Group {
        Group {
            id,
            name: name.into(),
            definition: GroupDef::Manual(ManualDef {
                members,
                pool: Some(pool),
            }),
        }
    }

    fn mars() -> Pool {
        Pool {
            regions: vec!["ZZ".into()],
            ..Pool::default()
        }
    }

    fn group_proxies(v: &Value, name: &str) -> Vec<String> {
        v["proxy-groups"]
            .as_array()
            .expect("proxy-groups")
            .iter()
            .find(|g| g["name"] == name)
            .unwrap_or_else(|| panic!("group {name} missing"))["proxies"]
            .as_array()
            .expect("proxies")
            .iter()
            .map(|p| p.as_str().expect("name").to_owned())
            .collect()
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

    fn jp_sg() -> Pool {
        Pool {
            regions: vec!["JP".into(), "SG".into()],
            ..Pool::default()
        }
    }

    struct Fixture {
        core: CoreSettings,
        tun_allowed: bool,
        settings: CompilerSettings,
        groups: Vec<Group>,
        providers: Vec<Provider>,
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
                groups: Vec::new(),
                providers: Vec::new(),
                rules: Vec::new(),
                nodes: nodes(),
            }
        }

        fn run(&self) -> Result<Compiled, Vec<Issue>> {
            compile(&Input {
                core: &self.core,
                tun_allowed: self.tun_allowed,
                settings: &self.settings,
                groups: &self.groups,
                providers: &self.providers,
                rules: &self.rules,
                nodes: &self.nodes,
            })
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

    // ---- 快照 ----

    #[test]
    fn snapshot_benchmark_jp_sg_smart_group() {
        let mut f = Fixture::new();
        f.groups.push(smart(
            1,
            "日本新加坡",
            Pool {
                name_exclude: "过期".into(),
                ..jp_sg()
            },
        ));
        f.settings.final_target = Target::Group(1);
        let out = f.ok();
        insta::assert_snapshot!(out.yaml);
        assert_eq!(out.smart_groups.len(), 1);
        let plan = &out.smart_groups[0];
        assert_eq!(
            plan.nodes.iter().map(|(id, _)| *id).collect::<Vec<_>>(),
            [1, 2, 3]
        );
        assert_eq!(plan.probe_url, model::DEFAULT_PROBE_URL);
    }

    #[test]
    fn smart_plan_prefers_group_probe_url_over_global() {
        let mut f = Fixture::new();
        let mut g = smart(1, "日本新加坡", jp_sg());
        if let GroupDef::Smart(def) = &mut g.definition {
            def.probe.url = Some("http://cp.cloudflare.com".into());
        }
        f.groups.push(g);
        f.settings.probe_url = "http://global.example/204".into();
        assert_eq!(f.ok().smart_groups[0].probe_url, "http://cp.cloudflare.com");

        let mut f = Fixture::new();
        f.groups.push(smart(1, "日本新加坡", jp_sg()));
        f.settings.probe_url = "http://global.example/204".into();
        assert_eq!(
            f.ok().smart_groups[0].probe_url,
            "http://global.example/204"
        );
    }

    #[test]
    fn snapshot_nested_manual_groups() {
        let mut f = Fixture::new();
        f.groups = vec![
            smart(
                1,
                "日本",
                Pool {
                    regions: vec!["JP".into()],
                    ..Pool::default()
                },
            ),
            manual(2, "地区", vec![Member::Group(1), Member::Node(4)]),
            manual(
                3,
                "节点选择",
                vec![Member::Group(2), Member::Direct, Member::Reject],
            ),
        ];
        f.settings.final_target = Target::Group(3);
        insta::assert_snapshot!(f.ok().yaml);
    }

    #[test]
    fn snapshot_rule_providers_and_rules() {
        let mut f = Fixture::new();
        f.groups.push(manual(1, "代理", vec![Member::Node(1)]));
        f.providers = vec![
            Provider {
                id: 10,
                input: ProviderInput {
                    name: "广告".into(),
                    url: "https://example.com/ads.mrs".into(),
                    behavior: Behavior::Domain,
                    format: Format::Mrs,
                    interval_sec: 86400,
                    via: Some(Target::Group(1)),
                },
            },
            Provider {
                id: 11,
                input: ProviderInput {
                    name: "telegram-ip".into(),
                    url: "https://example.com/tg.txt".into(),
                    behavior: Behavior::Ipcidr,
                    format: Format::Text,
                    interval_sec: 0,
                    via: None,
                },
            },
        ];
        let mut tg = rule(3, RuleType::RuleSet, "11", Target::Group(1));
        tg.input.no_resolve = true;
        let mut disabled = rule(4, RuleType::Domain, "disabled.example", Target::Reject);
        disabled.input.enabled = false;
        f.rules = vec![
            rule(1, RuleType::RuleSet, "10", Target::Reject),
            rule(2, RuleType::DomainSuffix, "google.com", Target::Group(1)),
            tg,
            disabled,
            rule(5, RuleType::Geoip, "CN", Target::Direct),
        ];
        insta::assert_snapshot!(f.ok().yaml);
    }

    #[test]
    fn managed_config_preserves_airport_routing_and_applies_runtime_settings() {
        let core = CoreSettings {
            mixed_port: 17891,
            ..CoreSettings::default()
        };
        let source = json!({
            "mode": "rule",
            "mixed-port": 7890,
            "proxies": [{ "name": "机场节点", "type": "ss", "server": "example.com", "port": 443 }],
            "proxy-groups": [{ "name": "机场自动", "type": "select", "proxies": ["机场节点"] }],
            "rule-providers": { "广告": { "type": "http", "url": "https://example.com/ads.yaml" } },
            "rules": ["DOMAIN-SUFFIX,example.com,机场自动"],
            "external-controller": "0.0.0.0:9090",
            "secret": "airport-secret"
        });

        let compiled = compile_managed(&core, false, &CompilerSettings::default(), &source)
            .expect("managed config");
        let output: Value = serde_json::from_str(&compiled.yaml).expect("json output");
        assert_eq!(output["mixed-port"], 17891);
        assert_eq!(output["proxy-groups"][0]["name"], "机场自动");
        assert_eq!(
            output["rule-providers"]["广告"]["url"],
            "https://example.com/ads.yaml"
        );
        assert_eq!(output["rules"][0], "DOMAIN-SUFFIX,example.com,机场自动");
        assert!(output.get("external-controller").is_none());
        assert!(output.get("secret").is_none());
    }

    #[test]
    fn snapshot_override_merge() {
        let mut f = Fixture::new();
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
        insta::assert_snapshot!(serde_json::to_string_pretty(&v).expect("pretty"));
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

    // ---- 原 config.rs 的行为 ----

    #[test]
    fn empty_model_is_isolated_and_direct() {
        let f = Fixture {
            nodes: Vec::new(),
            ..Fixture::new()
        };
        let v = f.value();
        assert_eq!(v["mixed-port"], 17890);
        assert_eq!(v["allow-lan"], false);
        assert_eq!(v["mode"], "rule");
        assert_eq!(v["rules"], json!(["MATCH,DIRECT"]));
        assert_eq!(v["proxy-groups"], json!([]));
        assert!(v.get("tun").is_none());
        assert!(v.get("dns").is_none());
        assert!(v.get("rule-providers").is_none());
        assert!(v.get("external-controller").is_none());
    }

    #[test]
    fn tun_adds_strict_route_and_fake_ip_dns() {
        let mut f = Fixture::new();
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
    fn redir_host_and_ipv6_switches() {
        let mut f = Fixture::new();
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
        let mut f = Fixture::new();
        assert_eq!(f.value()["find-process-mode"], "always");
        // 关闭时回到 strict 而不是 off：off 会让 PROCESS-NAME 规则失效
        f.settings.find_process = false;
        assert_eq!(f.value()["find-process-mode"], "strict");
    }

    #[test]
    fn tun_is_omitted_when_not_allowed() {
        let mut f = Fixture::new();
        f.core.tun = true;
        f.tun_allowed = false;
        let v = f.value();
        assert!(v.get("tun").is_none());
        assert!(v.get("dns").is_none());
    }

    #[test]
    fn mode_and_lan_follow_settings() {
        let mut f = Fixture::new();
        f.core.mode = Mode::Global;
        f.core.allow_lan = true;
        f.core.mixed_port = 27890;
        let v = f.value();
        assert_eq!(v["mode"], "global");
        assert_eq!(v["allow-lan"], true);
        assert_eq!(v["mixed-port"], 27890);
    }

    #[test]
    fn fallback_is_direct_only() {
        let v: Value =
            serde_json::from_str(&fallback(&CoreSettings::default(), true)).expect("json");
        assert_eq!(v["rules"], json!(["MATCH,DIRECT"]));
        assert_eq!(v["proxies"], json!([]));
    }

    // ---- 节点池 ----

    #[test]
    fn pool_conditions_combine_with_and() {
        let ns = nodes();
        let ids = |pool: Pool| -> Vec<i64> {
            filter_pool(&pool, &ns)
                .expect("filter")
                .iter()
                .map(|n| n.id)
                .collect()
        };
        assert_eq!(ids(Pool::default()), [1, 2, 3, 4, 5, 6]);
        assert_eq!(ids(jp_sg()), [1, 2, 3, 5]);
        assert_eq!(
            ids(Pool {
                subscriptions: vec![2],
                ..jp_sg()
            }),
            [5]
        );
        assert_eq!(
            ids(Pool {
                name_include: "iplc|专线".into(),
                ..Pool::default()
            }),
            [2, 5]
        );
        assert_eq!(
            ids(Pool {
                types: vec!["SS".into()],
                ..Pool::default()
            }),
            [3, 4, 6]
        );
        // 地区识别不出的节点不命中非空的地区条件
        assert_eq!(
            ids(Pool {
                regions: vec!["ZZ".into()],
                ..Pool::default()
            }),
            Vec::<i64>::new()
        );
        assert!(
            filter_pool(
                &Pool {
                    name_include: "(".into(),
                    ..Pool::default()
                },
                &ns
            )
            .is_err()
        );
    }

    // ---- 校验错误 ----

    #[test]
    fn unreferenced_empty_smart_group_is_skipped_with_warning() {
        let mut f = Fixture::new();
        f.groups.push(smart(7, "火星", mars()));
        let out = f.ok();
        assert_eq!(out.warnings.len(), 1);
        assert_eq!(
            out.warnings[0].location,
            Location {
                kind: LocationKind::Group,
                id: Some(7)
            }
        );
        let message = &out.warnings[0].message;
        assert!(message.contains("节点池为空"), "{message}");
        assert!(message.contains("ZZ"), "{message}");
        assert!(message.contains("已跳过"), "{message}");
        // 既不进内核配置，也不交给切换引擎
        assert!(out.smart_groups.is_empty());
        assert_eq!(f.value()["proxy-groups"], json!([]));
    }

    #[test]
    fn empty_smart_group_is_dropped_from_manual_members_even_when_listed_later() {
        let mut f = Fixture::new();
        // 手动组排在它引用的空智能组前面
        f.groups = vec![
            manual(1, "节点选择", vec![Member::Group(2), Member::Direct]),
            smart(2, "火星", mars()),
        ];
        f.settings.final_target = Target::Group(1);
        let out = f.ok();
        assert_eq!(out.warnings.len(), 1);
        assert_eq!(out.warnings[0].location.id, Some(2));
        let v = f.value();
        assert_eq!(group_proxies(&v, "节点选择"), ["DIRECT"]);
        assert_eq!(v["proxy-groups"].as_array().expect("groups").len(), 1);
    }

    #[test]
    fn empty_smart_group_blocks_when_traffic_is_routed_to_it() {
        let mut f = Fixture::new();
        f.groups.push(smart(7, "火星", mars()));
        let mut disabled = rule(3, RuleType::Domain, "c.com", Target::Group(7));
        disabled.input.enabled = false;
        f.rules = vec![
            rule(1, RuleType::Domain, "a.com", Target::Group(7)),
            rule(2, RuleType::Domain, "b.com", Target::Group(7)),
            disabled,
        ];
        f.settings.final_target = Target::Group(7);
        f.providers.push(Provider {
            id: 10,
            input: ProviderInput {
                name: "广告".into(),
                url: "https://example.com/ads.mrs".into(),
                behavior: Behavior::Domain,
                format: Format::Mrs,
                interval_sec: 86400,
                via: Some(Target::Group(7)),
            },
        });
        let errs = f.errors();
        assert_eq!(errs.len(), 1, "{errs:?}");
        assert_eq!(
            errs[0].location,
            Location {
                kind: LocationKind::Group,
                id: Some(7)
            }
        );
        let message = &errs[0].message;
        // 停用的规则不进配置，不算引用
        for want in ["节点池为空", "2 条规则", "兜底规则", "规则集「广告」"] {
            assert!(message.contains(want), "{message} missing {want}");
        }
    }

    #[test]
    fn manual_group_left_without_members_still_blocks() {
        let mut f = Fixture::new();
        f.groups = vec![
            smart(1, "火星", mars()),
            manual(2, "只有火星", vec![Member::Group(1)]),
        ];
        let errs = f.errors();
        assert_eq!(errs.len(), 1, "{errs:?}");
        assert_eq!(errs[0].location.id, Some(2));
        assert!(errs[0].message.contains("没有可用的成员"));
    }

    #[test]
    fn manual_pool_appends_nodes_after_fixed_members_without_duplicates() {
        let mut f = Fixture::new();
        f.groups = vec![
            smart(
                1,
                "日本",
                Pool {
                    regions: vec!["JP".into()],
                    ..Pool::default()
                },
            ),
            // 节点 3 既是固定成员又命中节点池
            manual_with_pool(
                2,
                "节点选择",
                vec![Member::Group(1), Member::Node(3), Member::Direct],
                jp_sg(),
            ),
        ];
        assert_eq!(
            group_proxies(&f.value(), "节点选择"),
            [
                "日本",
                "新加坡 01",
                "DIRECT",
                "日本 东京 01",
                "日本 大阪 IPLC",
                "SG 专线 过期"
            ]
        );

        // 空条件 = 全部节点；没有固定成员也成立
        f.groups = vec![manual_with_pool(2, "全部", Vec::new(), Pool::default())];
        assert_eq!(group_proxies(&f.value(), "全部").len(), 6);
    }

    #[test]
    fn manual_pool_with_bad_regex_or_no_hits() {
        let mut f = Fixture::new();
        f.groups = vec![manual_with_pool(
            1,
            "坏正则",
            vec![Member::Direct],
            Pool {
                name_include: "(".into(),
                ..Pool::default()
            },
        )];
        let errs = f.errors();
        assert_eq!(errs[0].location.id, Some(1));
        assert!(errs[0].message.contains("正则"), "{}", errs[0].message);

        // 节点池没命中但有固定成员：照常输出，不报问题
        f.groups = vec![manual_with_pool(1, "选择", vec![Member::Direct], mars())];
        let out = f.ok();
        assert!(out.warnings.is_empty());
        assert_eq!(group_proxies(&f.value(), "选择"), ["DIRECT"]);
    }

    #[test]
    fn detects_two_and_three_group_cycles_and_self_loop() {
        let mut f = Fixture::new();
        f.groups = vec![
            manual(1, "A", vec![Member::Group(2)]),
            manual(2, "B", vec![Member::Group(1)]),
            manual(3, "C", vec![Member::Group(4)]),
            manual(4, "D", vec![Member::Group(5)]),
            manual(5, "E", vec![Member::Group(3), Member::Node(1)]),
            manual(6, "F", vec![Member::Group(6)]),
        ];
        let msgs: Vec<String> = f.errors().into_iter().map(|i| i.message).collect();
        assert_eq!(msgs.len(), 3, "{msgs:?}");
        assert!(msgs.iter().any(|m| m.ends_with("A → B → A")), "{msgs:?}");
        assert!(
            msgs.iter().any(|m| m.ends_with("C → D → E → C")),
            "{msgs:?}"
        );
        assert!(msgs.iter().any(|m| m.ends_with("F → F")), "{msgs:?}");
    }

    #[test]
    fn acyclic_shared_references_are_fine() {
        let mut f = Fixture::new();
        f.groups = vec![
            manual(1, "A", vec![Member::Group(2), Member::Group(3)]),
            manual(2, "B", vec![Member::Group(3)]),
            manual(3, "C", vec![Member::Node(1)]),
        ];
        f.ok();
    }

    #[test]
    fn rules_pointing_to_missing_group_or_provider() {
        let mut f = Fixture::new();
        f.rules = vec![
            rule(1, RuleType::Domain, "a.com", Target::Group(99)),
            rule(2, RuleType::RuleSet, "42", Target::Direct),
        ];
        f.settings.final_target = Target::Group(98);
        let errs = f.errors();
        let locs: Vec<(LocationKind, Option<i64>)> = errs
            .iter()
            .map(|i| (i.location.kind, i.location.id))
            .collect();
        assert_eq!(
            locs,
            [
                (LocationKind::Rule, Some(1)),
                (LocationKind::Rule, Some(2)),
                (LocationKind::Settings, None)
            ]
        );
        assert!(errs[0].message.starts_with("第 1 条规则"));
    }

    #[test]
    fn group_name_colliding_with_node_is_reported() {
        let mut f = Fixture::new();
        f.groups.push(manual(1, "香港 01", vec![Member::Direct]));
        let errs = f.errors();
        assert!(errs[0].message.contains("同名"));
    }

    #[test]
    fn bad_expression_in_stored_model_is_reported() {
        let mut f = Fixture::new();
        let mut g = smart(1, "坏表达式", jp_sg());
        if let GroupDef::Smart(s) = &mut g.definition {
            s.score = "latency_p05".into();
        }
        f.groups.push(g);
        let errs = f.errors();
        assert!(
            errs[0].message.contains("latency_p05"),
            "{}",
            errs[0].message
        );
    }

    #[test]
    fn bad_override_is_reported() {
        let mut f = Fixture::new();
        f.settings.override_yaml = "- a".into();
        let errs = f.errors();
        assert_eq!(errs[0].location.kind, LocationKind::Override);
    }

    #[test]
    fn missing_manual_node_is_warning_until_group_is_empty() {
        let mut f = Fixture::new();
        f.groups
            .push(manual(1, "手动", vec![Member::Node(1), Member::Node(404)]));
        let out = f.ok();
        assert_eq!(out.warnings.len(), 1);
        assert!(out.warnings[0].message.contains("1 个节点"));

        f.groups[0] = manual(1, "手动", vec![Member::Node(404)]);
        let errs = f.errors();
        assert!(errs[0].message.contains("没有可用的成员"));
    }

    #[test]
    fn collects_all_errors_at_once() {
        let mut f = Fixture::new();
        f.groups = vec![
            smart(
                1,
                "空池",
                Pool {
                    regions: vec!["ZZ".into()],
                    ..Pool::default()
                },
            ),
            manual(2, "空组", vec![]),
        ];
        // 空池的智能组要有流量指向它才算阻塞问题
        f.settings.final_target = Target::Group(1);
        f.rules = vec![rule(1, RuleType::Domain, "a.com", Target::Group(99))];
        assert_eq!(f.errors().len(), 3);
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
}
