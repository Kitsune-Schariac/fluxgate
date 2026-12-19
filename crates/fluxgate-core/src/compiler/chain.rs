//! 链式代理（本任务 design.md §3）：订阅自带 `dialer-proxy` 的映射、用户前置的解析、防环剔除与下发。
//!
//! 三条不变量，任何输入下都成立：
//! 1. 下发的每个 `dialer-proxy` 都指向配置里存在的出站（否则内核拒载整份配置）；
//! 2. 「节点 → 前置」与「组 → 成员」合起来的图无环（节点间成环内核拒载，经组成环内核崩溃）；
//! 3. 链不成立的节点一律 `dialer-proxy: REJECT`，绝不去掉字段退回直连。
//!
//! 插入点在 `prepare` 里、`add_smart_groups` 之后、建组视图与 `takeover` 之前：那时智能组已经是
//! select 组，前置可以指向它；剔除发生在视图和接管之前，界面看到的成员和下发的一致。

use std::collections::{HashMap, HashSet, VecDeque};

use serde::Serialize;
use serde_json::{Map, Value, json};

use super::compile::{
    BUILTIN_OUTBOUNDS, Issue, LocationKind, NodeRow, SmartGroupView, SmartPlan, is_dynamic, name_of,
};
use super::model::{NodeFront, Target};

/// 链不成立时下发的目标。留着节点本身，组和规则对它的引用不变，流量被拦（K1）。
pub const BLOCKED: &str = "REJECT";

/// 由内核按全部节点展开成员的字段：落地在展开结果里，只能用 `exclude-filter` 排除（K5）。
const INCLUDE_ALL_KEYS: &[&str] = &["include-all", "include-all-proxies"];

/// 一条链的视图。`node_missing` 的行不下发任何东西，只在界面列出落地已经不在了。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChainView {
    pub node_id: i64,
    /// 落地节点当前的名字；落地已不在订阅里时是保存时的快照
    pub node_name: String,
    pub node_missing: bool,
    /// 用户设置的前置；只有订阅自带前置时为 None
    pub target: Option<Target>,
    /// 订阅自带的原始值（被用户覆盖时也给出来，界面显示「订阅自带前置：XX」）
    pub subscription_front: Option<String>,
    /// 实际下发的 dialer-proxy 目标；被拦截时为 None
    pub front: Option<String>,
    pub blocked: Option<String>,
    /// 因为这条链被剔除成员的组
    pub excluded_from: Vec<String>,
    /// 前置组里有 DIRECT：用户在组里选中它时落地会直连
    pub direct_in_front: bool,
}

/// 一次链式解析要用的输入。`nodes` 与 `proxies` 一一对应，`all_nodes` 用来判断落地是否还在订阅里。
pub struct ChainContext<'a> {
    pub main_subscription_id: i64,
    pub all_nodes: &'a [NodeRow],
    pub nodes: &'a [&'a NodeRow],
    pub fronts: &'a [NodeFront],
}

/// 解析过程中的一条链。
struct Resolved {
    node_id: i64,
    node_name: String,
    target: Option<Target>,
    subscription_front: Option<String>,
    front: Option<String>,
    /// 前置是组时的组名（组、智能组也算），DIRECT 提示用
    front_group: Option<String>,
    blocked: Option<String>,
    excluded_from: Vec<String>,
    direct_in_front: bool,
    node_missing: bool,
}

/// 组是不是靠内核把全部节点展开成成员（`include-all` / `include-all-proxies`）。
/// 只算这两种：`include-all-providers` 展开的是 provider 的节点，不在本轮节点库里。
fn includes_all_nodes(group: &Map<String, Value>) -> bool {
    INCLUDE_ALL_KEYS.iter().any(|key| {
        group.get(*key).is_some_and(|value| match value {
            Value::Null | Value::Bool(false) => false,
            Value::Array(items) => !items.is_empty(),
            _ => true,
        })
    })
}

/// 链式代理主流程，返回所有链的视图（含落地已不在订阅里的）。
pub fn apply(
    ctx: &ChainContext<'_>,
    proxies: &mut [Value],
    groups: &mut [Value],
    smart_plans: &mut Vec<SmartPlan>,
    smart_views: &mut [SmartGroupView],
    warnings: &mut Vec<Issue>,
) -> Vec<ChainView> {
    let nodes = ctx.nodes;
    let node_names: HashSet<&str> = nodes.iter().map(|n| n.name.as_str()).collect();
    let nodes_by_id: HashMap<i64, &NodeRow> = nodes.iter().map(|n| (n.id, *n)).collect();
    let nodes_by_name: HashMap<&str, &NodeRow> =
        nodes.iter().map(|n| (n.name.as_str(), *n)).collect();
    let group_names: HashSet<String> = groups
        .iter()
        .filter_map(name_of)
        .map(str::to_owned)
        .collect();
    // 智能组按名字查 id：剔除成员后要同步计划与视图
    let smart_ids: HashMap<String, i64> = smart_views
        .iter()
        .filter(|view| view.in_config)
        .map(|view| (view.group.input.name.clone(), view.group.id))
        .collect();
    // 订阅自带的 dialer-proxy 写的是同一订阅里的原始节点名，按 (订阅, 原始名) 映射到最终名。
    // 同名取 origin_seq 最小的那个，与主订阅成员映射同规则，推广到每个订阅
    let mut origin_to_final: HashMap<(i64, &str), (&str, i64)> = HashMap::new();
    for node in nodes {
        let entry = origin_to_final
            .entry((node.subscription_id, node.origin_name.as_str()))
            .or_insert((node.name.as_str(), node.origin_seq));
        if node.origin_seq < entry.1 {
            *entry = (node.name.as_str(), node.origin_seq);
        }
    }

    // 每条用户设置只落到一个节点上：落地 id 还在启用的订阅里就只认 id；id 不在了（节点被删后
    // 重新出现会换 id）才按名称快照找回，且不抢已经按 id 有设置的节点。名称快照不随改名刷新，
    // 不这样限制的话，节点因重名被加后缀后，占了原名的另一个节点会白白挂上这条前置。
    // 写库一侧（store.rs 的 FALLBACK_ROW）按同一条规则清理，「清除」才删得到这里用上的那行
    let subscribed_ids: HashSet<i64> = ctx.all_nodes.iter().map(|n| n.id).collect();
    let mut setting_of: HashMap<i64, &NodeFront> = HashMap::new();
    for front in ctx.fronts {
        if nodes_by_id.contains_key(&front.node_id) {
            setting_of.insert(front.node_id, front);
        }
    }
    for front in ctx.fronts {
        if subscribed_ids.contains(&front.node_id) {
            continue;
        }
        if let Some(node) = nodes_by_name.get(front.node_name.as_str()) {
            setting_of.entry(node.id).or_insert(front);
        }
    }

    let mut resolved: Vec<Resolved> = Vec::with_capacity(nodes.len());
    // proxies 与 nodes 一一对应（prepare 里直接按同样顺序构建）
    for (node, proxy) in nodes.iter().zip(proxies.iter()) {
        let raw_front = proxy
            .get("dialer-proxy")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let front_setting = setting_of.get(&node.id).map(|front| (*front).clone());

        let mut entry = Resolved {
            node_id: node.id,
            node_name: node.name.clone(),
            target: front_setting.as_ref().map(|f| f.target.clone()),
            subscription_front: raw_front.clone(),
            front: None,
            front_group: None,
            blocked: None,
            excluded_from: Vec::new(),
            direct_in_front: false,
            node_missing: false,
        };

        match &front_setting {
            Some(setting) => match resolve_target(
                &setting.target,
                node.name.as_str(),
                &nodes_by_id,
                &nodes_by_name,
                &group_names,
                smart_views,
            ) {
                Ok((name, is_group)) => {
                    entry.front = Some(name.clone());
                    if is_group {
                        entry.front_group = Some(name);
                    }
                }
                Err(reason) => entry.blocked = Some(reason),
            },
            None => {
                if let Some(raw) = &raw_front {
                    match map_subscription_front(
                        node.subscription_id,
                        ctx.main_subscription_id,
                        raw,
                        &origin_to_final,
                        &group_names,
                        &node_names,
                    ) {
                        Ok(name) => {
                            if group_names.contains(name.as_str()) {
                                entry.front_group = Some(name.clone());
                            }
                            entry.front = Some(name);
                        }
                        Err(reason) => entry.blocked = Some(reason),
                    }
                }
            }
        }
        resolved.push(entry);
    }

    // 用户设置里没落到本轮节点上的行：不下发任何东西，只在视图里列出来
    let applied: HashSet<i64> = setting_of.values().map(|front| front.node_id).collect();
    for setting in ctx.fronts {
        if applied.contains(&setting.node_id) {
            continue;
        }
        // 按名称兜底时让给了按 id 命中的设置：旧数据的残留，不生效，那个节点下次保存或清除时一并删掉
        if !subscribed_ids.contains(&setting.node_id)
            && nodes_by_name.contains_key(setting.node_name.as_str())
        {
            continue;
        }
        // 还在订阅里、只是与代理组重名没进配置：不算「已不在订阅里」，但仍然下不发
        let still_subscribed = subscribed_ids.contains(&setting.node_id)
            || ctx.all_nodes.iter().any(|n| n.name == setting.node_name);
        resolved.push(Resolved {
            node_id: setting.node_id,
            node_name: setting.node_name.clone(),
            target: Some(setting.target.clone()),
            subscription_front: None,
            front: None,
            front_group: None,
            // 落地不在了不是「链被拦截」，界面上是另一种状态，不写拦截原因
            blocked: still_subscribed.then(|| "落地节点与代理组重名，没有加入配置".to_owned()),
            excluded_from: Vec::new(),
            direct_in_front: false,
            node_missing: !still_subscribed,
        });
    }

    // ---- 防环（D7）：先把原图上的可达组算完，再统一剔除，结果与执行顺序无关 ----
    let members: HashMap<String, Vec<String>> = groups
        .iter()
        .filter_map(|group| {
            let obj = group.as_object()?;
            let name = name_of(group)?.to_owned();
            let list = obj
                .get("proxies")
                .and_then(Value::as_array)?
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect();
            Some((name, list))
        })
        .collect();
    let dynamic: HashSet<String> = groups
        .iter()
        .filter(|group| group.as_object().is_some_and(includes_all_nodes))
        .filter_map(name_of)
        .map(str::to_owned)
        .collect();
    // 节点 → 前置的边，只取解析成功的
    let mut node_edges: HashMap<String, String> = HashMap::new();
    for entry in &resolved {
        if entry.blocked.is_some() {
            continue;
        }
        if let (Some(front), false) = (&entry.front, entry.node_missing) {
            node_edges.insert(entry.node_name.clone(), front.clone());
        }
    }

    let reaches: Vec<Option<HashSet<String>>> = resolved
        .iter()
        .map(|entry| {
            if entry.blocked.is_some() {
                return None;
            }
            let front = entry.front.as_ref()?;
            Some(reachable_groups(
                front,
                &members,
                &dynamic,
                &node_edges,
                &node_names,
            ))
        })
        .collect();

    let smart_by_name = smart_ids.clone();
    // 被剔掉过静态成员的组：只有它们可能因为链式代理变空，剔空处理只看这些
    let mut emptied_candidates: HashSet<String> = HashSet::new();
    for (entry, reach) in resolved.iter_mut().zip(&reaches) {
        let Some(reach) = reach else { continue };
        let landing = entry.node_name.clone();
        for group in groups.iter_mut() {
            let Some(obj) = group.as_object_mut() else {
                continue;
            };
            let Some(name) = obj.get("name").and_then(Value::as_str).map(str::to_owned) else {
                continue;
            };
            if !reach.contains(&name) {
                continue;
            }
            let mut member_removed = false;
            if let Some(Value::Array(list)) = obj.get_mut("proxies") {
                let before = list.len();
                list.retain(|member| member.as_str() != Some(landing.as_str()));
                member_removed = list.len() != before;
            }
            // 动态展开的组拿不到成员列表，只能让内核在展开时排掉它
            let filtered = includes_all_nodes(obj);
            if filtered {
                append_exclude(obj, &landing);
            }
            if !member_removed && !filtered {
                continue;
            }
            if member_removed {
                emptied_candidates.insert(name.clone());
            }
            entry.excluded_from.push(name.clone());
            // 智能组的成员镜像在计划里，剔除后引擎就不会再把它选出来
            if member_removed && let Some(id) = smart_by_name.get(&name).copied() {
                if let Some(plan) = smart_plans.iter_mut().find(|plan| plan.name == name) {
                    plan.nodes.retain(|(_, node)| node != &landing);
                }
                if let Some(view) = smart_views.iter_mut().find(|v| v.group.id == id) {
                    view.pool_size = view.pool_size.saturating_sub(1);
                }
            }
        }
    }

    // 剔除改了用户看得到的组成员，要说出来；一个落地一条，前置是大组时可能连带剔好几个组
    for entry in &resolved {
        if entry.excluded_from.is_empty() {
            continue;
        }
        let names: Vec<String> = entry
            .excluded_from
            .iter()
            .map(|group| format!("「{group}」"))
            .collect();
        warnings.push(Issue::new(
            LocationKind::Chain,
            Some(entry.node_id),
            format!(
                "已把落地「{}」从代理组 {} 剔除，避免前置绕回落地自己",
                entry.node_name,
                names.join("、")
            ),
        ));
    }

    // ---- 剔空：不用 DIRECT 兜底，那样会让前置变成直连，违反「链不成立就拦截」 ----
    // 只处理本轮被剔过成员的组：底里本来就是空数组的组（例如只靠 use 展开）不归这里管，
    // 碰了会让没设任何链的配置也变样。动态组还有内核展开的成员，静态成员空了也不是空组
    for group in groups.iter_mut() {
        let Some(obj) = group.as_object_mut() else {
            continue;
        };
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        if !emptied_candidates.contains(&name) || is_dynamic(obj) {
            continue;
        }
        let Some(Value::Array(list)) = obj.get_mut("proxies") else {
            continue;
        };
        if !list.is_empty() {
            continue;
        }
        list.push(json!(BLOCKED));
        let reason = format!("代理组「{name}」的成员都被链式代理剔除，已换成 {BLOCKED}");
        warnings.push(Issue::new(LocationKind::Group, None, reason.clone()));
        if let Some(id) = smart_by_name.get(&name).copied() {
            smart_plans.retain(|plan| plan.name != name);
            if let Some(view) = smart_views.iter_mut().find(|v| v.group.id == id) {
                view.pool_size = 0;
                view.issue = Some(reason);
            }
        }
    }

    // ---- 兜底环检测：剔除后只剩「节点 → 前置」边还可能成环（对应 K3，内核拒载整份配置）----
    let cyclic = cycle_nodes(&node_edges);
    for entry in resolved.iter_mut() {
        if entry.blocked.is_some() || !cyclic.contains(&entry.node_name) {
            continue;
        }
        let mut others: Vec<&str> = cyclic
            .iter()
            .filter(|name| **name != entry.node_name)
            .map(String::as_str)
            .collect();
        others.sort_unstable();
        entry.blocked = Some(if others.is_empty() {
            "前置是节点自己".to_owned()
        } else {
            format!("与 {} 互为前置", others.join("、"))
        });
        entry.front = None;
        entry.front_group = None;
    }

    // ---- 前置组里有 DIRECT：用户在组里选中它时落地会直连，这是显式选择，不拦截 ----
    for entry in resolved.iter_mut() {
        let Some(name) = entry.front_group.as_deref() else {
            continue;
        };
        if entry.blocked.is_some() || !group_has_direct(groups, name) {
            continue;
        }
        entry.direct_in_front = true;
        warnings.push(Issue::new(
            LocationKind::Chain,
            Some(entry.node_id),
            format!(
                "前置组「{name}」里有 DIRECT：在组里选中它时，落地「{}」会直连落地服务器",
                entry.node_name
            ),
        ));
    }

    // ---- 下发 ----
    for (index, proxy) in proxies.iter_mut().enumerate() {
        let Some(entry) = resolved.get(index) else {
            continue;
        };
        let Some(obj) = proxy.as_object_mut() else {
            continue;
        };
        let had_field = obj.contains_key("dialer-proxy");
        match (&entry.front, &entry.blocked) {
            (Some(front), None) => {
                obj.insert("dialer-proxy".into(), json!(front));
            }
            (_, Some(_)) => {
                obj.insert("dialer-proxy".into(), json!(BLOCKED));
            }
            // 没有前置、也没有订阅自带的引用：什么都不碰，保证无前置时下发配置逐字节不变
            (None, None) => {
                if had_field {
                    // 订阅自带的值解析不出目标：按「链不成立」拦截，不退回直连
                    obj.insert("dialer-proxy".into(), json!(BLOCKED));
                }
            }
        }
    }

    // 被拦截的链记一条定位到落地的提示
    for entry in &resolved {
        let (Some(reason), false) = (&entry.blocked, entry.node_missing) else {
            continue;
        };
        warnings.push(Issue::new(
            LocationKind::Chain,
            Some(entry.node_id),
            format!(
                "节点「{}」的链式代理不成立：{reason}；已改为拦截",
                entry.node_name
            ),
        ));
    }

    resolved
        .into_iter()
        .filter(|entry| {
            entry.target.is_some() || entry.subscription_front.is_some() || entry.node_missing
        })
        .map(|entry| ChainView {
            node_id: entry.node_id,
            node_name: entry.node_name,
            node_missing: entry.node_missing,
            target: entry.target,
            subscription_front: entry.subscription_front,
            front: entry.front,
            blocked: entry.blocked,
            excluded_from: entry.excluded_from,
            direct_in_front: entry.direct_in_front,
        })
        .collect()
}

/// 解析用户设置的前置目标：节点按 id 再按名称快照找，智能组按 id 且必须生效，代理组按名称。
/// 返回 (出站名, 是不是组)。
fn resolve_target(
    target: &Target,
    landing: &str,
    nodes_by_id: &HashMap<i64, &NodeRow>,
    nodes_by_name: &HashMap<&str, &NodeRow>,
    group_names: &HashSet<String>,
    smart_views: &[SmartGroupView],
) -> Result<(String, bool), String> {
    match target {
        Target::Node { id, name } => {
            let node = nodes_by_id
                .get(id)
                .or_else(|| nodes_by_name.get(name.as_str()));
            match node {
                Some(node) if node.name == landing => Err("前置不能是节点自己".to_owned()),
                Some(node) => Ok((node.name.clone(), false)),
                None => Err(format!("前置节点「{name}」不在配置里")),
            }
        }
        Target::Smart { id, name } => match smart_views.iter().find(|view| view.group.id == *id) {
            Some(view) if view.in_config => Ok((view.group.input.name.clone(), true)),
            Some(view) => Err(format!(
                "前置智能组「{}」没有生效：与底里的组或节点重名",
                view.group.input.name
            )),
            None => Err(format!("前置智能组「{name}」不存在，目标可能已被删除")),
        },
        Target::Group { name } => {
            if group_names.contains(name.as_str()) {
                Ok((name.clone(), true))
            } else {
                Err(format!("前置代理组「{name}」不存在"))
            }
        }
        Target::Direct | Target::Reject => Err("前置只能是节点、智能组或代理组".to_owned()),
    }
}

/// 订阅自带的 `dialer-proxy`：写的是同一订阅里的原始节点名，或（只有主订阅）底里的组名与内置出站。
fn map_subscription_front(
    subscription_id: i64,
    main_subscription_id: i64,
    raw: &str,
    origin_to_final: &HashMap<(i64, &str), (&str, i64)>,
    group_names: &HashSet<String>,
    node_names: &HashSet<&str>,
) -> Result<String, String> {
    if let Some((name, _)) = origin_to_final.get(&(subscription_id, raw)) {
        // 与代理组重名被排除出配置的节点不算可用目标
        if node_names.contains(name) {
            return Ok((*name).to_owned());
        }
    }
    if subscription_id == main_subscription_id {
        if group_names.contains(raw) {
            return Ok(raw.to_owned());
        }
        if let Some(builtin) = BUILTIN_OUTBOUNDS
            .iter()
            .find(|b| b.eq_ignore_ascii_case(raw))
        {
            return Ok((*builtin).to_owned());
        }
        return Err(format!("订阅自带的 dialer-proxy「{raw}」在配置里找不到"));
    }
    Err(format!(
        "订阅自带的 dialer-proxy「{raw}」在这个订阅里找不到同名节点；只有主订阅的代理组会进配置"
    ))
}

/// 从起点出发在原图上可达的组。节点走自己的前置边，组走成员，动态组视为包含全部节点。
/// 动态组的静态成员也要走：`include-all` 的 select 组里常挂着别的组，智能组也会被自动挂进去，
/// 漏走一条就会留下「前置组 → 智能组 → 落地 → 前置组」的环，内核选中即崩溃（K4）。
fn reachable_groups(
    start: &str,
    members: &HashMap<String, Vec<String>>,
    dynamic: &HashSet<String>,
    node_edges: &HashMap<String, String>,
    node_names: &HashSet<&str>,
) -> HashSet<String> {
    let mut reached: HashSet<String> = HashSet::new();
    let mut visited: HashSet<String> = HashSet::new();
    let mut queue: VecDeque<String> = VecDeque::from([start.to_owned()]);
    while let Some(name) = queue.pop_front() {
        if !visited.insert(name.clone()) {
            continue;
        }
        let expands_all = dynamic.contains(&name);
        let list = members.get(&name);
        if expands_all || list.is_some() {
            if expands_all {
                queue.extend(node_names.iter().map(|n| (*n).to_owned()));
            }
            if let Some(list) = list {
                queue.extend(list.iter().cloned());
            }
            reached.insert(name);
            continue;
        }
        if let Some(front) = node_edges.get(&name) {
            queue.push_back(front.clone());
        }
    }
    reached
}

/// 在动态组的 `exclude-filter` 上追加一条。「`exclude-filter` 是正则，多条用反引号分隔」（K6）。
fn append_exclude(group: &mut Map<String, Value>, landing: &str) {
    let pattern = format!("^(?:{})$", regex::escape(landing));
    let merged = match group.get("exclude-filter").and_then(Value::as_str) {
        Some(existing) if !existing.trim().is_empty() => format!("{existing}`{pattern}"),
        _ => pattern,
    };
    group.insert("exclude-filter".into(), json!(merged));
}

/// 组自己（或经嵌套组）的静态成员里有 DIRECT。
fn group_has_direct(groups: &[Value], start: &str) -> bool {
    let by_name: HashMap<&str, &Value> = groups
        .iter()
        .filter_map(|group| name_of(group).map(|name| (name, group)))
        .collect();
    let mut visited: HashSet<&str> = HashSet::new();
    let mut queue: VecDeque<&str> = VecDeque::from([start]);
    while let Some(name) = queue.pop_front() {
        if !visited.insert(name) {
            continue;
        }
        let Some(group) = by_name.get(name) else {
            continue;
        };
        let Some(members) = group.get("proxies").and_then(Value::as_array) else {
            continue;
        };
        for member in members.iter().filter_map(Value::as_str) {
            if member.eq_ignore_ascii_case("DIRECT") {
                return true;
            }
            if by_name.contains_key(member) {
                queue.push_back(member);
            }
        }
    }
    false
}

/// 在「节点 → 前置节点」的边上找出所有在环里的节点。剔除之后只可能剩这种环（K3）。
fn cycle_nodes(edges: &HashMap<String, String>) -> HashSet<String> {
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum State {
        New,
        Open,
        Done,
    }

    fn walk(
        node: &str,
        edges: &HashMap<String, String>,
        state: &mut HashMap<String, State>,
        stack: &mut Vec<String>,
        found: &mut HashSet<String>,
    ) {
        state.insert(node.to_owned(), State::Open);
        stack.push(node.to_owned());
        if let Some(next) = edges.get(node) {
            match state.get(next.as_str()).copied().unwrap_or(State::New) {
                State::New => walk(next, edges, state, stack, found),
                State::Open => {
                    // 回边：栈上从 next 到栈顶就是环
                    if let Some(pos) = stack.iter().position(|name| name == next) {
                        found.extend(stack[pos..].iter().cloned());
                    }
                }
                State::Done => {}
            }
        }
        stack.pop();
        state.insert(node.to_owned(), State::Done);
    }

    let mut state: HashMap<String, State> = HashMap::new();
    let mut stack = Vec::new();
    let mut found = HashSet::new();
    for node in edges.keys() {
        if state.get(node).copied().unwrap_or(State::New) == State::New {
            walk(node, edges, &mut state, &mut stack, &mut found);
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compiler::compile::{Base, Input, Prepared, TargetOs, prepare};
    use crate::compiler::model::{CompilerSettings, Pool, PoolNode, SmartGroup, SmartGroupInput};
    use crate::core::CoreSettings;
    use serde_json::Map;

    fn node(id: i64, sub: i64, origin: &str, name: &str) -> NodeRow {
        let raw = json!({
            "name": name,
            "type": "ss",
            "server": format!("192.0.2.{id}"),
            "port": 443,
            "cipher": "aes-128-gcm",
            "password": "secret"
        });
        let Value::Object(raw) = raw else {
            unreachable!("object")
        };
        NodeRow {
            id,
            subscription_id: sub,
            origin_name: origin.into(),
            origin_seq: 1,
            name: name.into(),
            region: None,
            raw,
        }
    }

    fn with_region(mut row: NodeRow, region: &str) -> NodeRow {
        row.region = Some(region.into());
        row
    }

    fn with_front(mut row: NodeRow, front: &str) -> NodeRow {
        row.raw.insert("dialer-proxy".into(), json!(front));
        row
    }

    fn group(name: &str, members: &[&str]) -> Value {
        json!({ "name": name, "type": "select", "proxies": members })
    }

    fn group_with(name: &str, extra: Value) -> Value {
        let Value::Object(mut obj) = json!({ "name": name, "type": "select" }) else {
            unreachable!("object")
        };
        let Value::Object(extra) = extra else {
            unreachable!("object")
        };
        obj.extend(extra);
        Value::Object(obj)
    }

    fn smart_group(id: i64, name: &str, pool: Pool) -> SmartGroup {
        SmartGroup {
            id,
            input: SmartGroupInput {
                name: name.into(),
                pool,
                probe_url: None,
                failover_only: false,
            },
        }
    }

    fn run(
        groups: Vec<Value>,
        nodes: Vec<NodeRow>,
        smart: Vec<SmartGroup>,
        fronts: Vec<NodeFront>,
    ) -> Prepared {
        let base = Base {
            fields: Map::new(),
            groups,
            providers: Map::new(),
            rules: Vec::new(),
        };
        let core = CoreSettings::default();
        let settings = CompilerSettings::default();
        let prepared = prepare(&Input {
            core: &core,
            tun_allowed: false,
            settings: &settings,
            base: &base,
            main_subscription_id: 1,
            rules: &[],
            nodes: &nodes,
            smart: &smart,
            fronts: &fronts,
            detected_outbound_interface: None,
            target: TargetOs::Desktop,
        });
        assert_invariants(&prepared);
        prepared
    }

    /// 不变量 1、2，每个用例的输出都过一遍：dialer-proxy 都指向存在的出站；
    /// 「节点 → 前置」与「组 → 成员」合起来无环。动态组按「全部节点减去 exclude-filter 命中的」展开，
    /// 静态成员照样算（比内核实际展开的只多不少，断言只会更严）
    fn assert_invariants(prepared: &Prepared) {
        let node_names: Vec<&str> = prepared
            .proxies
            .iter()
            .filter_map(|proxy| proxy.get("name").and_then(Value::as_str))
            .collect();
        let mut known: HashSet<&str> = node_names.iter().copied().collect();
        known.extend(BUILTIN_OUTBOUNDS.iter().copied());
        let mut edges: HashMap<&str, Vec<&str>> = HashMap::new();
        for group in &prepared.base.groups {
            let (Some(obj), Some(name)) = (group.as_object(), name_of(group)) else {
                continue;
            };
            known.insert(name);
            let list = edges.entry(name).or_default();
            if let Some(members) = obj.get("proxies").and_then(Value::as_array) {
                list.extend(members.iter().filter_map(Value::as_str));
            }
            if includes_all_nodes(obj) {
                let excludes: Vec<regex::Regex> = obj
                    .get("exclude-filter")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .split('`')
                    .filter(|pattern| !pattern.is_empty())
                    .map(|pattern| regex::Regex::new(pattern).expect("exclude-filter"))
                    .collect();
                list.extend(
                    node_names
                        .iter()
                        .copied()
                        .filter(|node| !excludes.iter().any(|re| re.is_match(node))),
                );
            }
        }
        for proxy in &prepared.proxies {
            let (Some(name), Some(front)) = (
                proxy.get("name").and_then(Value::as_str),
                proxy.get("dialer-proxy").and_then(Value::as_str),
            ) else {
                continue;
            };
            assert!(
                known.contains(front),
                "不变量 1：「{name}」的 dialer-proxy 指向不存在的出站「{front}」"
            );
            edges.entry(name).or_default().push(front);
        }

        // false = 在栈上，true = 已走完；碰到栈上的点就是环
        fn visit<'a>(
            at: &'a str,
            edges: &HashMap<&'a str, Vec<&'a str>>,
            state: &mut HashMap<&'a str, bool>,
            path: &mut Vec<&'a str>,
        ) {
            match state.get(at) {
                Some(true) => return,
                Some(false) => panic!("不变量 2：成环 {path:?} → {at}"),
                None => {}
            }
            state.insert(at, false);
            path.push(at);
            for next in edges.get(at).into_iter().flatten() {
                visit(next, edges, state, path);
            }
            path.pop();
            state.insert(at, true);
        }
        let mut state = HashMap::new();
        for start in edges.keys() {
            visit(start, &edges, &mut state, &mut Vec::new());
        }
    }

    fn front_of(prepared: &Prepared, name: &str) -> Option<String> {
        prepared
            .proxies
            .iter()
            .find(|proxy| proxy.get("name").and_then(Value::as_str) == Some(name))
            .and_then(|proxy| proxy.get("dialer-proxy"))
            .and_then(Value::as_str)
            .map(str::to_owned)
    }

    fn group_of<'a>(prepared: &'a Prepared, name: &str) -> &'a Map<String, Value> {
        prepared
            .base
            .groups
            .iter()
            .find(|group| group.get("name").and_then(Value::as_str) == Some(name))
            .and_then(Value::as_object)
            .expect("group")
    }

    fn members_of(prepared: &Prepared, name: &str) -> Vec<String> {
        group_of(prepared, name)
            .get("proxies")
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default()
    }

    fn chain_of<'a>(prepared: &'a Prepared, node_name: &str) -> &'a ChainView {
        prepared
            .chains
            .iter()
            .find(|chain| chain.node_name == node_name)
            .expect("chain")
    }

    fn node_target(row: &NodeRow) -> Target {
        Target::Node {
            id: row.id,
            name: row.name.clone(),
        }
    }

    fn has_chain_warning(prepared: &Prepared, node_id: i64, needle: &str) -> bool {
        prepared.warnings.iter().any(|issue| {
            issue.location.kind == LocationKind::Chain
                && issue.location.id == Some(node_id)
                && issue.message.contains(needle)
        })
    }

    #[test]
    fn subscription_front_is_mapped_to_the_final_name() {
        // 两个订阅有同名节点，后进来的加了后缀；A 里的落地引用的是它，必须改写成最终名（BUG-1）
        let landing = with_front(node(3, 2, "L", "L"), "HK");
        let prepared = run(
            vec![group("节点选择", &["HK", "HK · 第二个", "L"])],
            vec![
                node(1, 1, "HK", "HK"),
                node(2, 2, "HK", "HK · 第二个"),
                landing,
            ],
            Vec::new(),
            Vec::new(),
        );
        assert_eq!(front_of(&prepared, "L").as_deref(), Some("HK · 第二个"));
        let chain = chain_of(&prepared, "L");
        assert_eq!(chain.subscription_front.as_deref(), Some("HK"));
        assert_eq!(chain.front.as_deref(), Some("HK · 第二个"));
        assert!(chain.blocked.is_none());
        assert!(chain.target.is_none());
    }

    #[test]
    fn broken_subscription_front_is_blocked_not_dropped() {
        // 机场的信息节点在解析时被过滤掉了，组里、dialer-proxy 里还引用着它：内核会拒载整份配置（K2）
        let landing = with_front(node(2, 1, "L", "L"), "信息节点");
        let prepared = run(
            vec![group("节点选择", &["L"])],
            vec![node(1, 1, "F", "F"), landing],
            Vec::new(),
            Vec::new(),
        );
        assert_eq!(front_of(&prepared, "L").as_deref(), Some(BLOCKED));
        let chain = chain_of(&prepared, "L");
        assert!(chain.front.is_none());
        assert!(
            chain
                .blocked
                .as_deref()
                .expect("blocked")
                .contains("找不到")
        );
        assert!(has_chain_warning(&prepared, 2, "已改为拦截"));
    }

    #[test]
    fn non_main_subscription_cannot_reference_its_own_group() {
        let landing = with_front(node(2, 2, "L", "L"), "自动选择");
        let prepared = run(
            vec![group("自动选择", &["L"])],
            vec![node(1, 1, "F", "F"), landing],
            Vec::new(),
            Vec::new(),
        );
        assert_eq!(front_of(&prepared, "L").as_deref(), Some(BLOCKED));
        assert!(
            chain_of(&prepared, "L")
                .blocked
                .as_deref()
                .expect("blocked")
                .contains("只有主订阅的代理组会进配置")
        );
    }

    #[test]
    fn builtin_outbound_front_is_kept_for_the_main_subscription() {
        let landing = with_front(node(2, 1, "L", "L"), "direct");
        let prepared = run(
            vec![group("自动选择", &["L"])],
            vec![node(1, 1, "F", "F"), landing],
            Vec::new(),
            Vec::new(),
        );
        assert_eq!(front_of(&prepared, "L").as_deref(), Some("DIRECT"));
        assert!(chain_of(&prepared, "L").blocked.is_none());
    }

    #[test]
    fn main_subscription_front_can_point_at_a_group() {
        // 机场自己的配置里 dialer-proxy 也可能写成组名；只有主订阅的组会进配置
        let landing = with_front(node(2, 1, "L", "L"), "自动选择");
        let prepared = run(
            vec![group("自动选择", &["F", "L"])],
            vec![node(1, 1, "F", "F"), landing],
            Vec::new(),
            Vec::new(),
        );
        assert_eq!(front_of(&prepared, "L").as_deref(), Some("自动选择"));
        assert!(chain_of(&prepared, "L").blocked.is_none());
    }

    #[test]
    fn user_front_overrides_and_clearing_restores_subscription_front() {
        let landing = with_front(node(2, 1, "L", "L"), "F1");
        let nodes = vec![
            node(1, 1, "F1", "F1"),
            node(3, 1, "F2", "F2"),
            landing.clone(),
        ];

        let prepared = run(
            vec![group("自动选择", &["F1", "F2", "L"])],
            nodes.clone(),
            Vec::new(),
            vec![NodeFront {
                node_id: 2,
                node_name: "L".into(),
                target: node_target(&nodes[1]),
            }],
        );
        assert_eq!(front_of(&prepared, "L").as_deref(), Some("F2"));
        let chain = chain_of(&prepared, "L");
        assert_eq!(chain.subscription_front.as_deref(), Some("F1"));
        assert_eq!(chain.target, Some(node_target(&nodes[1])));
        assert_eq!(chain.front.as_deref(), Some("F2"));

        // 清掉设置后订阅自带的那个重新生效
        let prepared = run(
            vec![group("自动选择", &["F1", "F2", "L"])],
            nodes,
            Vec::new(),
            Vec::new(),
        );
        assert_eq!(front_of(&prepared, "L").as_deref(), Some("F1"));
    }

    #[test]
    fn node_target_falls_back_to_the_name_snapshot() {
        let nodes = vec![node(1, 1, "F1", "F1"), node(2, 1, "L", "L")];
        let prepared = run(
            vec![group("自动选择", &["F1", "L"])],
            nodes,
            Vec::new(),
            vec![NodeFront {
                // 节点被删后重新出现会换 id，只能按名称快照找回
                node_id: 99,
                node_name: "L".into(),
                target: Target::Node {
                    id: 999,
                    name: "F1".into(),
                },
            }],
        );
        assert_eq!(front_of(&prepared, "L").as_deref(), Some("F1"));
    }

    #[test]
    fn invalid_user_targets_are_blocked_with_reasons() {
        let nodes = vec![
            with_region(node(1, 1, "F1", "F1"), "HK"),
            node(2, 1, "L", "L"),
            node(3, 1, "M", "M"),
        ];
        let smart = vec![smart_group(
            5,
            "香港",
            Pool::Nodes {
                nodes: vec![PoolNode {
                    id: 1,
                    name: "F1".into(),
                }],
            },
        )];
        // 智能组与底里的组重名 → 没有生效 → 前置不可用
        let mut duplicated = smart.clone();
        duplicated[0].input.name = "自动选择".into();
        let cases = vec![
            (
                Target::Group {
                    name: "不存在".into(),
                },
                "前置代理组「不存在」不存在",
                duplicated.clone(),
            ),
            (
                Target::Smart {
                    id: 5,
                    name: "香港".into(),
                },
                "没有生效",
                duplicated,
            ),
            (
                Target::Smart {
                    id: 77,
                    name: "已删".into(),
                },
                "不存在",
                Vec::new(),
            ),
            (Target::Direct, "只能是节点、智能组或代理组", smart.clone()),
            (Target::Reject, "只能是节点、智能组或代理组", smart),
            (
                Target::Node {
                    id: 2,
                    name: "L".into(),
                },
                "不能是节点自己",
                Vec::new(),
            ),
            (
                Target::Node {
                    id: 77,
                    name: "不存在".into(),
                },
                "不在配置里",
                Vec::new(),
            ),
        ];
        for (target, needle, smart) in cases {
            let prepared = run(
                vec![group("自动选择", &["F1", "L"])],
                nodes.clone(),
                smart,
                vec![NodeFront {
                    node_id: 2,
                    node_name: "L".into(),
                    target: target.clone(),
                }],
            );
            assert_eq!(
                front_of(&prepared, "L").as_deref(),
                Some(BLOCKED),
                "{target:?}"
            );
            assert!(
                chain_of(&prepared, "L")
                    .blocked
                    .as_deref()
                    .expect("blocked")
                    .contains(needle),
                "{target:?}: {:?}",
                chain_of(&prepared, "L").blocked
            );
        }
    }

    #[test]
    fn missing_landing_is_listed_but_nothing_is_emitted() {
        let prepared = run(
            vec![group("自动选择", &["F1"])],
            vec![node(1, 1, "F1", "F1")],
            Vec::new(),
            vec![NodeFront {
                node_id: 42,
                node_name: "已删的落地".into(),
                target: Target::Group {
                    name: "自动选择".into(),
                },
            }],
        );
        let chain = chain_of(&prepared, "已删的落地");
        assert!(chain.node_missing);
        assert!(chain.blocked.is_none());
        assert!(front_of(&prepared, "F1").is_none());
    }

    #[test]
    fn front_nodes_cannot_point_at_each_other() {
        let nodes = vec![node(1, 1, "A", "A"), node(2, 1, "B", "B")];
        let prepared = run(
            vec![group("自动选择", &["A", "B"])],
            nodes.clone(),
            Vec::new(),
            vec![
                NodeFront {
                    node_id: 1,
                    node_name: "A".into(),
                    target: node_target(&nodes[1]),
                },
                NodeFront {
                    node_id: 2,
                    node_name: "B".into(),
                    target: node_target(&nodes[0]),
                },
            ],
        );
        for name in ["A", "B"] {
            assert_eq!(
                front_of(&prepared, name).as_deref(),
                Some(BLOCKED),
                "{name}"
            );
            let chain = chain_of(&prepared, name);
            assert!(chain.front.is_none(), "{name}");
            assert!(
                chain
                    .blocked
                    .as_deref()
                    .expect("blocked")
                    .contains("互为前置")
            );
        }
        // 两边的提示都指向对方
        assert!(has_chain_warning(&prepared, 1, "B"));
        assert!(has_chain_warning(&prepared, 2, "A"));
    }

    #[test]
    fn landing_is_removed_from_the_front_group() {
        let nodes = vec![node(1, 1, "F", "F"), node(2, 1, "L", "L")];
        let prepared = run(
            vec![group("前置", &["F", "L", "DIRECT"])],
            nodes.clone(),
            Vec::new(),
            vec![NodeFront {
                node_id: 2,
                node_name: "L".into(),
                target: Target::Group {
                    name: "前置".into(),
                },
            }],
        );
        assert_eq!(members_of(&prepared, "前置"), ["F", "DIRECT"]);
        assert_eq!(front_of(&prepared, "L").as_deref(), Some("前置"));
        let chain = chain_of(&prepared, "L");
        assert_eq!(chain.excluded_from, ["前置"]);
        assert!(chain.blocked.is_none());
        // 剔除改了用户看得到的组成员，要有一条定位到落地的提示（design §3.4）
        assert!(has_chain_warning(&prepared, 2, "从代理组 「前置」 剔除"));
        // 组里还有 DIRECT：用户在组里选中它会直连，要提示但不拦截（R5）
        assert!(chain.direct_in_front);
        assert!(has_chain_warning(&prepared, 2, "DIRECT"));
    }

    #[test]
    fn emptied_group_falls_back_to_reject_not_direct() {
        let nodes = vec![node(2, 1, "L", "L")];
        let prepared = run(
            vec![group("前置", &["L"])],
            nodes,
            Vec::new(),
            vec![NodeFront {
                node_id: 2,
                node_name: "L".into(),
                target: Target::Group {
                    name: "前置".into(),
                },
            }],
        );
        assert_eq!(members_of(&prepared, "前置"), [BLOCKED]);
        assert!(
            prepared
                .warnings
                .iter()
                .any(|issue| issue.message.contains("成员都被链式代理剔除"))
        );
    }

    #[test]
    fn nested_groups_are_walked() {
        // 前置 G ⊃ H ⊃ L：落地要从最里层的 H 剔除（每层都在可达集合里）
        let nodes = vec![node(1, 1, "F", "F"), node(2, 1, "L", "L")];
        let prepared = run(
            vec![group("G", &["H"]), group("H", &["F", "L"])],
            nodes,
            Vec::new(),
            vec![NodeFront {
                node_id: 2,
                node_name: "L".into(),
                target: Target::Group { name: "G".into() },
            }],
        );
        assert_eq!(members_of(&prepared, "H"), ["F"]);
        assert_eq!(chain_of(&prepared, "L").excluded_from, ["H"]);
    }

    #[test]
    fn groups_reached_through_another_nodes_front_are_walked() {
        // 前置 T ⊃ M，M 自己又经 H：H 里也不能留着落地
        let nodes = vec![
            node(1, 1, "F", "F"),
            node(3, 1, "M", "M"),
            node(2, 1, "L", "L"),
        ];
        let prepared = run(
            vec![group("T", &["M"]), group("H", &["F", "L"])],
            nodes.clone(),
            Vec::new(),
            vec![
                NodeFront {
                    node_id: 2,
                    node_name: "L".into(),
                    target: Target::Group { name: "T".into() },
                },
                NodeFront {
                    node_id: 3,
                    node_name: "M".into(),
                    target: Target::Group { name: "H".into() },
                },
            ],
        );
        assert_eq!(members_of(&prepared, "H"), ["F"]);
        assert!(
            chain_of(&prepared, "L")
                .excluded_from
                .contains(&"H".to_owned())
        );
    }

    #[test]
    fn dynamic_groups_get_an_exclude_filter() {
        let nodes = vec![
            node(1, 1, "F", "F"),
            node(2, 1, "L (IPLC) 01", "L (IPLC) 01"),
        ];
        let prepared = run(
            vec![
                group_with(
                    "全自动",
                    json!({ "include-all-proxies": true, "exclude-filter": "^(?:X)$" }),
                ),
                group("兜底", &["F"]),
            ],
            nodes,
            Vec::new(),
            vec![NodeFront {
                node_id: 2,
                node_name: "L (IPLC) 01".into(),
                target: Target::Group {
                    name: "全自动".into(),
                },
            }],
        );
        let filter = group_of(&prepared, "全自动")
            .get("exclude-filter")
            .and_then(Value::as_str)
            .expect("filter")
            .to_owned();
        // 已有的一条用反引号接上（K6），名字按正则转义
        assert_eq!(filter, r"^(?:X)$`^(?:L \(IPLC\) 01)$");
        assert!(
            chain_of(&prepared, "L (IPLC) 01")
                .excluded_from
                .contains(&"全自动".to_owned())
        );
    }

    #[test]
    fn smart_group_front_drops_the_landing_from_pool_and_plan() {
        let nodes = vec![
            with_region(node(1, 1, "F-美国", "F-美国"), "US"),
            with_region(node(2, 1, "L-美国", "L-美国"), "US"),
        ];
        let smart = vec![smart_group(
            7,
            "美国出口",
            Pool::Region { code: "US".into() },
        )];
        let prepared = run(
            Vec::new(),
            nodes,
            smart,
            vec![NodeFront {
                node_id: 2,
                node_name: "L-美国".into(),
                target: Target::Smart {
                    id: 7,
                    name: "美国出口".into(),
                },
            }],
        );
        assert_eq!(members_of(&prepared, "美国出口"), ["F-美国"]);
        let plan = prepared
            .smart_groups
            .iter()
            .find(|plan| plan.name == "美国出口")
            .expect("plan");
        assert_eq!(plan.nodes, [(1, "F-美国".to_owned())]);
        let view = prepared
            .smart
            .iter()
            .find(|view| view.group.id == 7)
            .expect("view");
        assert_eq!(view.pool_size, 1);
        assert_eq!(front_of(&prepared, "L-美国").as_deref(), Some("美国出口"));
    }

    #[test]
    fn emptied_smart_group_is_blocked_like_an_empty_pool() {
        let nodes = vec![with_region(node(2, 1, "L", "L"), "US")];
        let smart = vec![smart_group(
            7,
            "美国出口",
            Pool::Region { code: "US".into() },
        )];
        let prepared = run(
            Vec::new(),
            nodes,
            smart,
            vec![NodeFront {
                node_id: 2,
                node_name: "L".into(),
                target: Target::Smart {
                    id: 7,
                    name: "美国出口".into(),
                },
            }],
        );
        assert_eq!(members_of(&prepared, "美国出口"), [BLOCKED]);
        assert!(
            prepared
                .smart_groups
                .iter()
                .all(|plan| plan.name != "美国出口")
        );
        let view = prepared
            .smart
            .iter()
            .find(|view| view.group.id == 7)
            .expect("view");
        assert_eq!(view.pool_size, 0);
        assert!(view.issue.is_some());
    }

    #[test]
    fn no_front_means_no_change_to_proxies() {
        let prepared = run(
            vec![group("自动选择", &["F", "L"])],
            vec![node(1, 1, "F", "F"), node(2, 1, "L", "L")],
            Vec::new(),
            Vec::new(),
        );
        assert!(prepared.chains.is_empty());
        for proxy in &prepared.proxies {
            assert!(proxy.get("dialer-proxy").is_none());
        }
        // 只有订阅自带的引用也要出现在视图里
        let prepared = run(
            vec![group("自动选择", &["F", "L"])],
            vec![node(1, 1, "F", "F"), with_front(node(2, 1, "L", "L"), "F")],
            Vec::new(),
            Vec::new(),
        );
        assert_eq!(prepared.chains.len(), 1);
        assert_eq!(front_of(&prepared, "L").as_deref(), Some("F"));
    }

    #[test]
    fn groups_the_chain_never_touched_are_left_alone() {
        // 只靠 use 展开、静态成员是空数组（或只剩被过滤的信息节点）的组本来就合法。
        // 剔空处理碰了它，没设任何链的配置也会多出一个 REJECT，select 组的默认选择随之变成拦截
        for fronts in [
            Vec::new(),
            vec![NodeFront {
                node_id: 2,
                node_name: "L".into(),
                target: Target::Group {
                    name: "自动选择".into(),
                },
            }],
        ] {
            let prepared = run(
                vec![
                    group("自动选择", &["F", "L"]),
                    group_with("机场", json!({ "use": ["p1"], "proxies": [] })),
                    group_with(
                        "全部",
                        json!({ "include-all-providers": true, "proxies": ["剩余流量：1G"] }),
                    ),
                ],
                vec![node(1, 1, "F", "F"), node(2, 1, "L", "L")],
                Vec::new(),
                fronts,
            );
            assert!(members_of(&prepared, "机场").is_empty());
            assert!(members_of(&prepared, "全部").is_empty());
            assert!(
                prepared
                    .warnings
                    .iter()
                    .all(|issue| !issue.message.contains("成员都被链式代理剔除"))
            );
        }
    }

    #[test]
    fn dynamic_group_left_with_no_static_members_is_not_given_reject() {
        // 动态组的静态成员被剔空了，内核展开的成员还在，不是空组
        let prepared = run(
            vec![group_with(
                "D",
                json!({ "type": "select", "include-all-proxies": true, "proxies": ["L"] }),
            )],
            vec![node(1, 1, "F", "F"), node(2, 1, "L", "L")],
            Vec::new(),
            vec![NodeFront {
                node_id: 2,
                node_name: "L".into(),
                target: Target::Group { name: "D".into() },
            }],
        );
        assert!(members_of(&prepared, "D").is_empty());
        assert!(
            group_of(&prepared, "D")
                .get("exclude-filter")
                .and_then(Value::as_str)
                .is_some_and(|filter| filter.contains("^(?:L)$"))
        );
    }

    #[test]
    fn static_members_of_dynamic_groups_are_walked() {
        // 前置 D 是 include-all 组，静态成员里还挂着组 H，H ⊃ L：不剔就是 D → H → L → D
        let prepared = run(
            vec![
                group_with("D", json!({ "include-all": true, "proxies": ["H"] })),
                group("H", &["F", "L"]),
            ],
            vec![node(1, 1, "F", "F"), node(2, 1, "L", "L")],
            Vec::new(),
            vec![NodeFront {
                node_id: 2,
                node_name: "L".into(),
                target: Target::Group { name: "D".into() },
            }],
        );
        assert_eq!(members_of(&prepared, "H"), ["F"]);
        let chain = chain_of(&prepared, "L");
        assert!(chain.excluded_from.contains(&"D".to_owned()));
        assert!(chain.excluded_from.contains(&"H".to_owned()));
    }

    #[test]
    fn smart_groups_hung_into_a_dynamic_front_are_walked() {
        // 智能组会被自动挂进带静态成员的动态 select 组。落地在地区池里、前置选这个动态组时，
        // 要从智能组和它的计划里剔掉，否则 D → 美国 → L → D，内核选中即崩溃（K4）
        let prepared = run(
            vec![group_with(
                "D",
                json!({ "type": "select", "include-all": true, "proxies": ["DIRECT"] }),
            )],
            vec![
                with_region(node(1, 1, "F", "F"), "US"),
                with_region(node(2, 3, "L", "L"), "US"),
            ],
            vec![smart_group(7, "美国", Pool::Region { code: "US".into() })],
            vec![NodeFront {
                node_id: 2,
                node_name: "L".into(),
                target: Target::Group { name: "D".into() },
            }],
        );
        assert_eq!(members_of(&prepared, "D"), ["DIRECT", "美国"]);
        assert_eq!(members_of(&prepared, "美国"), ["F"]);
        let plan = prepared
            .smart_groups
            .iter()
            .find(|plan| plan.name == "美国")
            .expect("plan");
        assert_eq!(plan.nodes, [(1, "F".to_owned())]);
    }

    #[test]
    fn name_snapshot_only_rescues_settings_whose_landing_is_gone() {
        // 设过前置的节点 5 因重名被加了后缀，另一个节点 9 占了原名：设置跟着 id 走，9 不能白白挂上
        let prepared = run(
            vec![group("自动选择", &["F", "X", "X · 本地"])],
            vec![
                node(1, 1, "F", "F"),
                node(9, 1, "X", "X"),
                node(5, 3, "X", "X · 本地"),
            ],
            Vec::new(),
            vec![NodeFront {
                node_id: 5,
                node_name: "X".into(),
                target: Target::Node {
                    id: 1,
                    name: "F".into(),
                },
            }],
        );
        assert_eq!(front_of(&prepared, "X · 本地").as_deref(), Some("F"));
        assert!(front_of(&prepared, "X").is_none());
        assert_eq!(prepared.chains.len(), 1);
        assert_eq!(prepared.chains[0].node_id, 5);
    }

    #[test]
    fn setting_found_by_id_wins_over_a_leftover_found_by_name() {
        // 旧数据里同一个落地有两行：当前 id 的一行，和换 id 之前存下、按名称才找得回的一行。
        // 生效的是按 id 的那行；残留行不生效也不单独列出（store 在保存、清除时一并删掉它）
        let prepared = run(
            vec![group("自动选择", &["F1", "F2", "L"])],
            vec![
                node(1, 1, "F1", "F1"),
                node(3, 1, "F2", "F2"),
                node(2, 1, "L", "L"),
            ],
            Vec::new(),
            vec![
                NodeFront {
                    node_id: 2,
                    node_name: "L".into(),
                    target: Target::Node {
                        id: 3,
                        name: "F2".into(),
                    },
                },
                NodeFront {
                    node_id: 99,
                    node_name: "L".into(),
                    target: Target::Node {
                        id: 1,
                        name: "F1".into(),
                    },
                },
            ],
        );
        assert_eq!(front_of(&prepared, "L").as_deref(), Some("F2"));
        assert_eq!(prepared.chains.len(), 1);
        assert_eq!(prepared.chains[0].node_id, 2);
    }

    #[test]
    fn every_emitted_front_points_at_an_existing_outbound() {
        // 不变量 1：任意输入下，下发的 dialer-proxy 都能在配置里找到（订阅自带、用户设置、成环都过一遍）
        let nodes = vec![
            with_region(node(1, 1, "A", "A"), "US"),
            with_front(node(2, 1, "B", "B"), "不存在"),
            node(3, 2, "C", "C"),
            node(4, 1, "L", "L"),
        ];
        let prepared = run(
            vec![group("自动选择", &["A", "B", "C", "L"])],
            nodes.clone(),
            Vec::new(),
            vec![
                NodeFront {
                    node_id: 1,
                    node_name: "A".into(),
                    target: node_target(&nodes[1]),
                },
                NodeFront {
                    node_id: 2,
                    node_name: "B".into(),
                    target: node_target(&nodes[0]),
                },
                NodeFront {
                    node_id: 4,
                    node_name: "L".into(),
                    target: Target::Group {
                        name: "自动选择".into(),
                    },
                },
            ],
        );
        let mut known: HashSet<String> = prepared
            .proxies
            .iter()
            .filter_map(|proxy| proxy.get("name").and_then(Value::as_str))
            .map(str::to_owned)
            .collect();
        known.extend(
            prepared
                .base
                .groups
                .iter()
                .filter_map(name_of)
                .map(str::to_owned),
        );
        known.extend(BUILTIN_OUTBOUNDS.iter().map(|b| (*b).to_owned()));
        for proxy in &prepared.proxies {
            let Some(front) = proxy.get("dialer-proxy").and_then(Value::as_str) else {
                continue;
            };
            assert!(
                known.contains(front),
                "dialer-proxy 指向不存在的出站：{front}"
            );
        }
    }
}
