//! 内置默认模板（本任务 design.md §2.3）：机场只给节点时，用全部启用节点生成一份与机场配置同形状的底。
//!
//! 纯函数，不碰数据库：底的来源只由主订阅有没有完整配置决定。生成的组和规则之后就是普通数据，
//! 没有「模板」这类特殊对象；用户不能编辑它们，只能靠覆盖规则改分流。

use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value, json};

use super::compile::{Base, NodeRow};
use crate::subscription::region_name_zh;

/// 内核内置出站与全局出口，组不能与它们重名。
const RESERVED_NAMES: &[&str] = &[
    "DIRECT",
    "REJECT",
    "REJECT-DROP",
    "PASS",
    "COMPATIBLE",
    "GLOBAL",
];

/// 组和节点在内核里共用命名空间，机场完全可能有个节点就叫「日本」；撞名时加后缀，而不是让整套模板失败。
fn free_name(base: &str, taken: &mut HashSet<String>) -> String {
    if !taken.contains(base) {
        taken.insert(base.to_owned());
        return base.to_owned();
    }
    let mut n = 1;
    let mut candidate = format!("{base} 组");
    while taken.contains(&candidate) {
        n += 1;
        candidate = format!("{base} 组 {n}");
    }
    taken.insert(candidate.clone());
    candidate
}

fn select_group(name: &str, members: &[&str]) -> Value {
    json!({ "name": name, "type": "select", "proxies": members })
}

/// 自动组显式写上测速地址和间隔：引擎接管时会去掉它们，但用户关掉接管开关后这些组交给内核原生执行，
/// 不写的话就落到内核自己的默认值上，行为不受全局测速地址控制。
fn auto_group(name: &str, members: &[&str], probe_url: &str) -> Value {
    json!({ "name": name, "type": "url-test", "proxies": members, "url": probe_url, "interval": 300 })
}

/// 默认模板的底：手动选择的「节点选择」、全部节点的「自动选择」、每个地区一个自动组，
/// 五条用到随包 geo 数据的基础规则，末尾 `MATCH` 兜底到「节点选择」。
///
/// 地区组和「自动选择」都是「成员全是节点的 url-test 组」，会被引擎自然接管，行为与旧的智能组一致。
pub fn template_base(nodes: &[NodeRow], probe_url: &str) -> Base {
    // 先占用全部节点名和内置出站名，保证生成的组名在内核里唯一
    let mut taken: HashSet<String> = nodes.iter().map(|n| n.name.clone()).collect();
    taken.extend(RESERVED_NAMES.iter().map(|s| (*s).to_owned()));

    let select_name = free_name("节点选择", &mut taken);
    let auto_name = free_name("自动选择", &mut taken);

    let mut counts: HashMap<&str, usize> = HashMap::new();
    for region in nodes.iter().filter_map(|n| n.region.as_deref()) {
        *counts.entry(region).or_default() += 1;
    }
    // 节点多的地区排前面；同数按代码排，保证每次生成的顺序一致
    let mut regions: Vec<(&str, usize)> = counts.into_iter().collect();
    regions.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(b.0)));

    let all_nodes: Vec<&str> = nodes.iter().map(|n| n.name.as_str()).collect();
    let mut groups = Vec::with_capacity(2 + regions.len());
    let mut region_groups = Vec::with_capacity(regions.len());
    for (code, _) in &regions {
        let name = free_name(region_name_zh(code).unwrap_or(code), &mut taken);
        let members: Vec<&str> = nodes
            .iter()
            .filter(|n| {
                n.region
                    .as_deref()
                    .is_some_and(|r| r.eq_ignore_ascii_case(code))
            })
            .map(|n| n.name.as_str())
            .collect();
        groups.push(auto_group(&name, &members, probe_url));
        region_groups.push(name);
    }

    // 「节点选择」排第一：成员依次是自动选择、地区组、DIRECT、全部节点
    let mut select_members = vec![auto_name.as_str()];
    select_members.extend(region_groups.iter().map(String::as_str));
    select_members.push("DIRECT");
    select_members.extend(all_nodes.iter().copied());
    groups.insert(0, select_group(&select_name, &select_members));
    groups.insert(1, auto_group(&auto_name, &all_nodes, probe_url));

    // 全部用随包的 geo 数据，不依赖联网下载的规则集：没代理下不了规则、没规则走不了代理
    let rules = vec![
        Value::String("GEOSITE,private,DIRECT".into()),
        Value::String("GEOIP,private,DIRECT,no-resolve".into()),
        Value::String("GEOSITE,cn,DIRECT".into()),
        Value::String(format!("GEOSITE,geolocation-!cn,{select_name}")),
        Value::String("GEOIP,CN,DIRECT".into()),
        Value::String(format!("MATCH,{select_name}")),
    ];

    Base {
        fields: Map::new(),
        groups,
        providers: Map::new(),
        rules,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(id: i64, name: &str, region: Option<&str>) -> NodeRow {
        let raw =
            json!({ "name": name, "type": "ss", "server": format!("192.0.2.{id}"), "port": 443 });
        let Value::Object(raw) = raw else {
            unreachable!("json! 对象字面量");
        };
        NodeRow {
            id,
            subscription_id: 1,
            origin_name: name.into(),
            origin_seq: 1,
            name: name.into(),
            region: region.map(Into::into),
            raw,
        }
    }

    /// 香港 2、日本 3、美国 1、未识别 1。
    fn nodes() -> Vec<NodeRow> {
        vec![
            node(1, "香港 01", Some("HK")),
            node(2, "香港 02", Some("HK")),
            node(3, "日本 01", Some("JP")),
            node(4, "日本 02", Some("JP")),
            node(5, "日本 03", Some("JP")),
            node(6, "美国 01", Some("US")),
            node(7, "IPLC 专线", None),
        ]
    }

    fn names(base: &Base) -> Vec<&str> {
        base.groups
            .iter()
            .map(|g| g["name"].as_str().expect("name"))
            .collect()
    }

    fn members<'a>(base: &'a Base, name: &str) -> Vec<&'a str> {
        base.groups
            .iter()
            .find(|g| g["name"] == name)
            .expect("group")["proxies"]
            .as_array()
            .expect("proxies")
            .iter()
            .map(|v| v.as_str().expect("name"))
            .collect()
    }

    fn rules(base: &Base) -> Vec<&str> {
        base.rules
            .iter()
            .map(|r| r.as_str().expect("rule"))
            .collect()
    }

    #[test]
    fn template_groups_and_rules_have_expected_shape() {
        let base = template_base(&nodes(), crate::compiler::model::DEFAULT_PROBE_URL);
        assert_eq!(
            names(&base),
            ["节点选择", "自动选择", "日本", "香港", "美国"]
        );
        assert_eq!(
            members(&base, "节点选择"),
            [
                "自动选择",
                "日本",
                "香港",
                "美国",
                "DIRECT",
                "香港 01",
                "香港 02",
                "日本 01",
                "日本 02",
                "日本 03",
                "美国 01",
                "IPLC 专线"
            ]
        );
        assert_eq!(
            members(&base, "自动选择"),
            [
                "香港 01",
                "香港 02",
                "日本 01",
                "日本 02",
                "日本 03",
                "美国 01",
                "IPLC 专线"
            ]
        );
        assert_eq!(members(&base, "日本"), ["日本 01", "日本 02", "日本 03"]);
        for name in ["自动选择", "日本", "香港", "美国"] {
            let group = base
                .groups
                .iter()
                .find(|g| g["name"] == name)
                .expect("group");
            assert_eq!(group["type"], "url-test");
        }
        assert_eq!(
            rules(&base),
            [
                "GEOSITE,private,DIRECT",
                "GEOIP,private,DIRECT,no-resolve",
                "GEOSITE,cn,DIRECT",
                "GEOSITE,geolocation-!cn,节点选择",
                "GEOIP,CN,DIRECT",
                "MATCH,节点选择"
            ]
        );
        assert!(base.providers.is_empty());
        assert!(base.fields.is_empty());
    }

    #[test]
    fn template_regions_are_sorted_by_count_then_code() {
        let nodes = vec![
            node(1, "香港 01", Some("HK")),
            node(2, "日本 01", Some("JP")),
            node(3, "美国 01", Some("US")),
            node(4, "美国 02", Some("US")),
        ];
        let base = template_base(&nodes, crate::compiler::model::DEFAULT_PROBE_URL);
        // 美国 2 个排第一；香港、日本同数，按代码排
        assert_eq!(
            names(&base),
            ["节点选择", "自动选择", "美国", "香港", "日本"]
        );
    }

    #[test]
    fn template_renames_groups_that_clash_with_node_names() {
        let mut nodes = nodes();
        nodes[2].name = "日本".into();
        nodes[2].origin_name = "日本".into();
        nodes[2].raw.insert("name".into(), json!("日本"));
        nodes[6].name = "节点选择".into();
        nodes[6].origin_name = "节点选择".into();
        nodes[6].raw.insert("name".into(), json!("节点选择"));

        let base = template_base(&nodes, crate::compiler::model::DEFAULT_PROBE_URL);
        assert_eq!(
            names(&base),
            ["节点选择 组", "自动选择", "日本 组", "香港", "美国"]
        );
        // 规则指向改名后的「节点选择 组」
        assert_eq!(
            rules(&base)[3..],
            [
                "GEOSITE,geolocation-!cn,节点选择 组",
                "GEOIP,CN,DIRECT",
                "MATCH,节点选择 组"
            ]
        );
        // 原名「节点选择」的节点仍然以节点身份出现在成员里，组名则变成了「节点选择 组」
        assert!(members(&base, "节点选择 组").contains(&"节点选择"));
    }

    #[test]
    fn template_keeps_adding_suffixes_until_a_free_name_is_found() {
        let mut nodes = nodes();
        for (index, name) in ["日本", "日本 组"].iter().enumerate() {
            nodes[index].name = (*name).into();
            nodes[index].origin_name = (*name).into();
            nodes[index].region = Some("JP".into());
            nodes[index].raw.insert("name".into(), json!(name));
        }
        let base = template_base(&nodes, crate::compiler::model::DEFAULT_PROBE_URL);
        assert!(names(&base).contains(&"日本 组 2"), "{:?}", names(&base));
    }

    #[test]
    fn template_without_known_regions_still_has_select_and_auto() {
        let nodes = vec![node(1, "Premium", None)];
        let base = template_base(&nodes, crate::compiler::model::DEFAULT_PROBE_URL);
        assert_eq!(names(&base), ["节点选择", "自动选择"]);
        assert_eq!(
            members(&base, "节点选择"),
            ["自动选择", "DIRECT", "Premium"]
        );
        assert_eq!(members(&base, "自动选择"), ["Premium"]);
    }

    #[test]
    fn snapshot_template_base_shape() {
        let base = template_base(&nodes(), crate::compiler::model::DEFAULT_PROBE_URL);
        insta::assert_snapshot!(serde_json::to_string_pretty(&base).expect("json"));
    }
}
