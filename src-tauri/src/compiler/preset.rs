//! 内置预设（fg-onboarding-region-routing design.md §4）：默认模板、地区组、快速规则。
//!
//! 三个入口都只在调用方给的事务里写库，要么整套写完，要么什么都不留。
//! 写进去的全是普通的组和规则，之后用户想怎么改就怎么改；模型里没有「模板」「地区」这类特殊对象。

use std::collections::HashMap;

use rusqlite::Transaction;
use serde::{Deserialize, Serialize};

use super::compile::NodeRow;
use super::model::{
    self, CompilerSettings, GroupDef, ManualDef, Member, Pool, Probe, Rule, RuleInput, RuleType,
    Select, SmartDef, Target,
};
use super::store;
use crate::db;
use crate::error::{AppError, AppResult};
use crate::subscription::region_name_zh;

/// 模板生成过一次后置 true，之后添加订阅不再自动生成：用户把编排清空多半是有意的，不能又塞一套回来。
pub const APPLIED_KEY: &str = "compiler.template_applied";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateSummary {
    pub groups: u32,
    pub rules: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickRuleInput {
    pub rule_type: RuleType,
    pub payload: String,
    #[serde(default)]
    pub no_resolve: bool,
    /// `DIRECT` / `REJECT` / `group:<id>` / `region:<地区代码>`。
    /// 地区只在创建规则的这一刻有意义，落库后就是普通的组引用，所以不进 `Target`
    pub target: String,
}

fn invalid(msg: impl Into<String>) -> AppError {
    AppError::Compiler(msg.into())
}

fn smart_def(pool: Pool) -> GroupDef {
    GroupDef::Smart(SmartDef {
        pool,
        probe: Probe::default(),
        score: model::DEFAULT_SCORE.into(),
        select: Select::default(),
    })
}

/// 组和节点在内核里共用命名空间，机场完全可能有个节点就叫「日本」；撞名时加后缀，而不是让整套预设失败。
fn free_name(tx: &Transaction<'_>, base: &str) -> AppResult<String> {
    if store::group_name_free(tx, base)? {
        return Ok(base.to_owned());
    }
    for n in 1..100 {
        let candidate = if n == 1 {
            format!("{base} 组")
        } else {
            format!("{base} 组 {n}")
        };
        if store::group_name_free(tx, &candidate)? {
            return Ok(candidate);
        }
    }
    Err(AppError::Internal(format!("给「{base}」找不到可用的组名")))
}

/// 默认模板：手动组「节点选择」、智能组「自动选择」、每个现有地区一个智能组，加五条基础规则，兜底走「节点选择」。
/// 只在编排为空时可用。
pub fn apply_default(tx: &Transaction<'_>, nodes: &[NodeRow]) -> AppResult<TemplateSummary> {
    if !store::is_blank(tx)? {
        return Err(invalid("编排里已经有组或规则，默认模板只能在空白时应用"));
    }
    if nodes.is_empty() {
        return Err(invalid("还没有可用的节点，请先添加并启用订阅"));
    }

    // 「节点选择」要排在组列表第一位，但它的成员 id 要等别的组建完才有：先建后改
    let select_name = free_name(tx, "节点选择")?;
    let every_node = Some(Pool::default());
    let select = store::insert_group(
        tx,
        &select_name,
        &GroupDef::Manual(ManualDef {
            members: vec![Member::Direct],
            pool: every_node.clone(),
        }),
    )?;
    let auto = store::insert_group(tx, &free_name(tx, "自动选择")?, &smart_def(Pool::default()))?;

    let mut counts: HashMap<&str, usize> = HashMap::new();
    for region in nodes.iter().filter_map(|n| n.region.as_deref()) {
        *counts.entry(region).or_default() += 1;
    }
    // 节点多的地区排前面；同数按代码排，保证每次生成的顺序一致
    let mut regions: Vec<(&str, usize)> = counts.into_iter().collect();
    regions.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(b.0)));

    let mut members = vec![Member::Group(auto)];
    for (code, _) in &regions {
        members.push(Member::Group(ensure_region_group(tx, code, nodes)?));
    }
    members.push(Member::Direct);
    store::update_group(
        tx,
        select,
        &select_name,
        &GroupDef::Manual(ManualDef {
            members,
            pool: every_node,
        }),
    )?;

    // 全部用随包的 geo 数据，不依赖联网下载的规则集：没代理下不了规则、没规则走不了代理
    let proxy = Target::Group(select);
    let rules = [
        (RuleType::Geosite, "private", Target::Direct, false),
        (RuleType::Geoip, "private", Target::Direct, true),
        (RuleType::Geosite, "cn", Target::Direct, false),
        // 已知的国外域名先分流，不必为了比对国内 IP 先做一次本地 DNS 解析
        (RuleType::Geosite, "geolocation-!cn", proxy, false),
        (RuleType::Geoip, "CN", Target::Direct, false),
    ];
    for (rule_type, payload, target, no_resolve) in rules {
        store::insert_rule(
            tx,
            &RuleInput {
                rule_type,
                payload: payload.into(),
                target,
                no_resolve,
                enabled: true,
            },
        )?;
    }
    store::save_settings(
        tx,
        &CompilerSettings {
            final_target: proxy,
            ..store::settings(tx)?
        },
    )?;
    db::set_setting(tx, APPLIED_KEY, &true)?;

    Ok(TemplateSummary {
        groups: 2 + regions.len() as u32,
        rules: rules.len() as u32,
    })
}

/// 某个地区对应的智能组：有就复用，没有就创建。返回组 id。
pub fn ensure_region_group(tx: &Transaction<'_>, code: &str, nodes: &[NodeRow]) -> AppResult<i64> {
    // 用节点上实际存的代码，不用调用方传来的写法：大小写以识别结果为准
    let Some(code) = nodes
        .iter()
        .filter_map(|n| n.region.as_deref())
        .find(|r| r.eq_ignore_ascii_case(code))
    else {
        return Err(invalid(format!(
            "节点库里没有「{}」地区的节点",
            region_name_zh(code).unwrap_or(code)
        )));
    };

    // 按节点池的形状认，不按名字认：用户给组改了名也能复用
    for g in store::groups(tx)? {
        if let GroupDef::Smart(def) = &g.definition {
            let p = &def.pool;
            let only_this_region = matches!(p.regions.as_slice(), [r] if r.eq_ignore_ascii_case(code))
                && p.subscriptions.is_empty()
                && p.types.is_empty()
                && p.name_include.trim().is_empty()
                && p.name_exclude.trim().is_empty();
            if only_this_region {
                return Ok(g.id);
            }
        }
    }

    let name = free_name(tx, region_name_zh(code).unwrap_or(code))?;
    store::insert_group(
        tx,
        &name,
        &smart_def(Pool {
            regions: vec![code.to_owned()],
            ..Pool::default()
        }),
    )
}

/// 快速规则：目标可以直接写地区，需要时顺手建好地区组；规则插到最前面。
pub fn quick_rule(
    tx: &Transaction<'_>,
    input: &QuickRuleInput,
    nodes: &[NodeRow],
) -> AppResult<Rule> {
    let target = match input.target.strip_prefix("region:") {
        Some(code) => Target::Group(ensure_region_group(tx, code, nodes)?),
        None => input.target.parse().map_err(AppError::Compiler)?,
    };
    let rule = model::validate_rule(&RuleInput {
        rule_type: input.rule_type,
        payload: input.payload.clone(),
        target,
        no_resolve: input.no_resolve,
        enabled: true,
    })
    .map_err(AppError::Compiler)?;
    let id = store::insert_rule_first(tx, &rule)?;
    Ok(Rule { id, input: rule })
}

#[cfg(test)]
mod tests {
    use rusqlite::Connection;

    use super::*;
    use crate::compiler::compile::{self, Input};
    use crate::core::CoreSettings;

    /// 两个订阅：日本 3 个、香港 2 个、美国 1 个、未识别 1 个；第二个订阅停用（它的新加坡节点不该算进来）。
    fn conn() -> Connection {
        let mut conn = Connection::open_in_memory().expect("memory db");
        conn.pragma_update(None, "foreign_keys", "ON").expect("fk");
        db::migrate(&mut conn).expect("migrate");
        conn.execute_batch(
            "INSERT INTO subscriptions (id, name, kind, user_agent, interval_min, enabled) VALUES
                 (1, 'a', 'local', 'x', 0, 1), (2, 'b', 'local', 'x', 0, 0);",
        )
        .expect("subscriptions");
        let nodes = [
            (1, 1, "香港 01", Some("HK")),
            (2, 1, "香港 02", Some("HK")),
            (3, 1, "日本 01", Some("JP")),
            (4, 1, "日本 02", Some("JP")),
            (5, 1, "日本 03", Some("JP")),
            (6, 1, "美国 01", Some("US")),
            (7, 1, "IPLC 专线", None),
            (8, 2, "新加坡 01", Some("SG")),
        ];
        for (id, sub, name, region) in nodes {
            let raw = serde_json::json!({
                "name": name, "type": "ss", "server": format!("192.0.2.{id}"), "port": 443,
                "cipher": "aes-128-gcm", "password": "p",
            });
            conn.execute(
                "INSERT INTO nodes (id, subscription_id, origin_name, origin_seq, position, name, type, server, port, region, raw)
                 VALUES (?1, ?2, ?3, 1, ?1, ?3, 'ss', 'h', 443, ?4, ?5)",
                rusqlite::params![id, sub, name, region, raw.to_string()],
            )
            .expect("node");
        }
        conn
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

    fn apply(conn: &Connection) -> AppResult<TemplateSummary> {
        with_tx(conn, |tx| apply_default(tx, &store::nodes(tx)?))
    }

    fn quick(
        conn: &Connection,
        rule_type: RuleType,
        payload: &str,
        target: &str,
    ) -> AppResult<Rule> {
        let input = QuickRuleInput {
            rule_type,
            payload: payload.into(),
            no_resolve: false,
            target: target.into(),
        };
        with_tx(conn, |tx| quick_rule(tx, &input, &store::nodes(tx)?))
    }

    fn group_names(conn: &Connection) -> Vec<String> {
        store::groups(conn)
            .expect("groups")
            .into_iter()
            .map(|g| g.name)
            .collect()
    }

    fn compile_yaml(conn: &Connection) -> compile::Compiled {
        let core = CoreSettings {
            mixed_port: 17890,
            ..CoreSettings::default()
        };
        compile::compile(&Input {
            core: &core,
            tun_allowed: false,
            settings: &store::settings(conn).expect("settings"),
            groups: &store::groups(conn).expect("groups"),
            providers: &store::providers(conn).expect("providers"),
            rules: &store::rules(conn).expect("rules"),
            nodes: &store::nodes(conn).expect("nodes"),
        })
        .unwrap_or_else(|e| panic!("compile failed: {e:?}"))
    }

    #[test]
    fn default_template_builds_groups_rules_and_final_target() {
        let c = conn();
        let summary = apply(&c).expect("apply");
        assert_eq!(
            summary,
            TemplateSummary {
                groups: 5,
                rules: 5
            }
        );

        let groups = store::groups(&c).expect("groups");
        // 「节点选择」排第一；地区按节点数从多到少，停用订阅的新加坡不算
        assert_eq!(
            group_names(&c),
            ["节点选择", "自动选择", "日本", "香港", "美国"]
        );
        let ids: Vec<i64> = groups.iter().map(|g| g.id).collect();
        let GroupDef::Manual(select) = &groups[0].definition else {
            panic!("节点选择应为手动组");
        };
        assert_eq!(
            select.members,
            [
                Member::Group(ids[1]),
                Member::Group(ids[2]),
                Member::Group(ids[3]),
                Member::Group(ids[4]),
                Member::Direct
            ]
        );
        assert_eq!(select.pool, Some(Pool::default()));
        let GroupDef::Smart(japan) = &groups[2].definition else {
            panic!("地区组应为智能组");
        };
        assert_eq!(japan.pool.regions, ["JP"]);
        assert_eq!(japan.score, model::DEFAULT_SCORE);

        let rules: Vec<String> = store::rules(&c)
            .expect("rules")
            .iter()
            .map(|r| {
                format!(
                    "{},{},{}{}",
                    r.input.rule_type.as_str(),
                    r.input.payload,
                    r.input.target,
                    if r.input.no_resolve {
                        ",no-resolve"
                    } else {
                        ""
                    }
                )
            })
            .collect();
        let proxy = format!("group:{}", ids[0]);
        assert_eq!(
            rules,
            [
                "GEOSITE,private,DIRECT".to_owned(),
                "GEOIP,private,DIRECT,no-resolve".to_owned(),
                "GEOSITE,cn,DIRECT".to_owned(),
                format!("GEOSITE,geolocation-!cn,{proxy}"),
                "GEOIP,CN,DIRECT".to_owned(),
            ]
        );
        assert_eq!(
            store::settings(&c).expect("settings").final_target,
            Target::Group(ids[0])
        );
        assert_eq!(
            db::get_setting::<bool>(&c, APPLIED_KEY).expect("flag"),
            Some(true)
        );
    }

    #[test]
    fn snapshot_default_template_compiles() {
        let c = conn();
        apply(&c).expect("apply");
        let out = compile_yaml(&c);
        assert!(out.warnings.is_empty(), "{:?}", out.warnings);
        // 自动选择 + 三个地区组交给切换引擎
        assert_eq!(out.smart_groups.len(), 4);
        insta::assert_snapshot!(out.yaml);
    }

    #[test]
    fn template_keeps_other_compiler_settings() {
        let c = conn();
        store::save_settings(
            &c,
            &CompilerSettings {
                ipv6: true,
                override_yaml: "log-level: debug\n".into(),
                ..CompilerSettings::default()
            },
        )
        .expect("settings");
        apply(&c).expect("apply");
        let s = store::settings(&c).expect("settings");
        assert!(s.ipv6);
        assert_eq!(s.override_yaml, "log-level: debug\n");
    }

    #[test]
    fn template_renames_groups_that_clash_with_node_names() {
        let c = conn();
        // 机场里有节点就叫「日本」「节点选择」
        c.execute_batch(
            "UPDATE nodes SET name = '日本', raw = json_set(raw, '$.name', '日本') WHERE id = 3;
             UPDATE nodes SET name = '节点选择', raw = json_set(raw, '$.name', '节点选择') WHERE id = 7;",
        )
        .expect("rename");
        apply(&c).expect("apply");
        assert_eq!(
            group_names(&c),
            ["节点选择 组", "自动选择", "日本 组", "香港", "美国"]
        );
        // 改过名的配置内核也要能接受：组名与节点名不撞
        compile_yaml(&c);
    }

    #[test]
    fn template_refuses_non_blank_model_or_empty_node_library_and_writes_nothing() {
        let c = conn();
        with_tx(&c, |tx| {
            store::insert_rule(
                tx,
                &RuleInput {
                    rule_type: RuleType::Domain,
                    payload: "a.com".into(),
                    target: Target::Direct,
                    no_resolve: false,
                    enabled: true,
                },
            )
        })
        .expect("rule");
        let e = apply(&c).expect_err("not blank").to_string();
        assert!(e.contains("空白"), "{e}");
        assert!(store::groups(&c).expect("groups").is_empty());

        let c = conn();
        c.execute("UPDATE subscriptions SET enabled = 0", [])
            .expect("disable");
        let e = apply(&c).expect_err("no nodes").to_string();
        assert!(e.contains("订阅"), "{e}");
        assert!(store::is_blank(&c).expect("blank"));
        assert_eq!(
            db::get_setting::<bool>(&c, APPLIED_KEY).expect("flag"),
            None
        );
    }

    #[test]
    fn failed_template_leaves_nothing_behind() {
        let c = conn();
        // 事务中途失败（这里用丢弃事务模拟）：已经建好的组不能留下
        {
            let tx = c.unchecked_transaction().expect("tx");
            apply_default(&tx, &store::nodes(&tx).expect("nodes")).expect("apply");
        }
        assert!(store::is_blank(&c).expect("blank"));
        assert_eq!(
            db::get_setting::<bool>(&c, APPLIED_KEY).expect("flag"),
            None
        );
    }

    #[test]
    fn region_group_is_found_by_pool_shape_even_after_rename() {
        let c = conn();
        let ensure =
            |code: &str| with_tx(&c, |tx| ensure_region_group(tx, code, &store::nodes(tx)?));
        let jp = ensure("JP").expect("create");
        assert_eq!(group_names(&c), ["日本"]);
        // 大小写不同也算同一个地区
        assert_eq!(ensure("jp").expect("reuse"), jp);

        let def = store::group(&c, jp).expect("group").definition;
        with_tx(&c, |tx| store::update_group(tx, jp, "东瀛", &def)).expect("rename");
        assert_eq!(ensure("JP").expect("reuse after rename"), jp);
        assert_eq!(group_names(&c), ["东瀛"]);

        // 加了别的条件就不再是「这个地区的组」，另建一个
        let narrowed = smart_def(Pool {
            regions: vec!["JP".into()],
            name_include: "IPLC".into(),
            ..Pool::default()
        });
        with_tx(&c, |tx| store::update_group(tx, jp, "东瀛", &narrowed)).expect("narrow");
        let other = ensure("JP").expect("new");
        assert_ne!(other, jp);
        assert_eq!(group_names(&c), ["东瀛", "日本"]);
    }

    #[test]
    fn region_group_needs_nodes_in_that_region() {
        let c = conn();
        // 新加坡的节点只在停用的订阅里；错误里有中文名的显示中文名，没有的显示代码
        for (code, shown) in [("SG", "新加坡"), ("ZZ", "ZZ")] {
            let e = with_tx(&c, |tx| ensure_region_group(tx, code, &store::nodes(tx)?))
                .expect_err(code)
                .to_string();
            assert!(e.contains(shown), "{e}");
        }
        assert!(store::groups(&c).expect("groups").is_empty());
    }

    #[test]
    fn quick_rule_goes_first_and_creates_then_reuses_region_group() {
        let c = conn();
        apply(&c).expect("apply");
        let us = store::groups(&c)
            .expect("groups")
            .into_iter()
            .find(|g| g.name == "美国")
            .expect("us group")
            .id;

        let first = quick(&c, RuleType::Geosite, "openai", "region:US").expect("openai");
        assert_eq!(first.input.target, Target::Group(us));
        let second =
            quick(&c, RuleType::DomainSuffix, " example.com ", "region:us").expect("domain");
        assert_eq!(second.input.payload, "example.com");
        assert_eq!(second.input.target, Target::Group(us));

        let rules = store::rules(&c).expect("rules");
        assert_eq!(rules.len(), 7);
        assert_eq!(rules[0].id, second.id);
        assert_eq!(rules[1].id, first.id);
        // 没有多建地区组
        assert_eq!(group_names(&c).len(), 5);
        compile_yaml(&c);
    }

    #[test]
    fn quick_rule_creates_missing_region_group_in_the_same_transaction() {
        let c = conn();
        let rule = quick(&c, RuleType::DomainSuffix, "example.com", "region:JP").expect("rule");
        let groups = store::groups(&c).expect("groups");
        assert_eq!(groups.len(), 1);
        assert_eq!(rule.input.target, Target::Group(groups[0].id));

        // 规则内容不合法：连带建好的地区组一起回滚
        let c = conn();
        assert!(quick(&c, RuleType::DomainSuffix, "a b.com", "region:JP").is_err());
        assert!(store::is_blank(&c).expect("blank"));
    }

    #[test]
    fn quick_rule_accepts_plain_targets_and_rejects_unknown_ones() {
        let c = conn();
        let r = quick(&c, RuleType::IpCidr, "1.2.3.4/32", "DIRECT").expect("direct");
        assert_eq!(r.input.target, Target::Direct);
        assert!(quick(&c, RuleType::Domain, "a.com", "REJECT").is_ok());
        for bad in ["region:ZZ", "group:99", "nowhere", "region:"] {
            assert!(quick(&c, RuleType::Domain, "a.com", bad).is_err(), "{bad}");
        }
        assert_eq!(store::rules(&c).expect("rules").len(), 2);
    }
}
