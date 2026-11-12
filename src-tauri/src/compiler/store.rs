//! 编排模型的表读写（本任务 design.md §2、§5）。只做本地 SQL，调用方持 DB 锁调用，锁内不做网络 IO。
//!
//! JSON 里的引用（组成员、规则目标、规则集 via、兜底目标）没有外键，删除前在这里做引用检查。

use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::{Map, Value};

use super::compile::NodeRow;
use super::model::{
    Behavior, CompilerSettings, Format, Group, GroupDef, Member, Provider, ProviderInput, Rule,
    RuleInput, RuleType, Target,
};
use crate::db;
use crate::error::{AppError, AppResult};

pub const SETTINGS_KEY: &str = "compiler.settings";

fn invalid(msg: impl Into<String>) -> AppError {
    AppError::Compiler(msg.into())
}

pub fn settings(conn: &Connection) -> AppResult<CompilerSettings> {
    Ok(db::get_setting(conn, SETTINGS_KEY)?.unwrap_or_default())
}

pub fn save_settings(conn: &Connection, settings: &CompilerSettings) -> AppResult<()> {
    if let Target::Group(id) = settings.final_target {
        group_must_exist(conn, id)?;
    }
    db::set_setting(conn, SETTINGS_KEY, settings)
}

// ---- 组 ----

pub fn groups(conn: &Connection) -> AppResult<Vec<Group>> {
    let mut stmt =
        conn.prepare("SELECT id, name, kind, definition FROM groups ORDER BY position, id")?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (id, name, kind, definition) = row?;
        out.push(Group {
            id,
            name,
            definition: decode_def(&kind, &definition)?,
        });
    }
    Ok(out)
}

/// 定义 JSON 不含 kind（kind 单独一列，便于 SQL 过滤），读出时拼回带标签的枚举。
fn decode_def(kind: &str, definition: &str) -> AppResult<GroupDef> {
    let mut value: Value =
        serde_json::from_str(definition).map_err(|e| AppError::Internal(e.to_string()))?;
    if let Value::Object(map) = &mut value {
        map.insert("kind".into(), Value::String(kind.into()));
    }
    serde_json::from_value(value).map_err(|e| AppError::Internal(format!("组定义损坏：{e}")))
}

fn encode_def(def: &GroupDef) -> AppResult<String> {
    let mut value = serde_json::to_value(def).map_err(|e| AppError::Internal(e.to_string()))?;
    if let Value::Object(map) = &mut value {
        map.shift_remove("kind");
    }
    Ok(value.to_string())
}

/// 组名不能和其他组、节点重名（mihomo 里两者共用命名空间）。
fn check_group_name(conn: &Connection, name: &str, except: Option<i64>) -> AppResult<()> {
    let taken: bool = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM groups WHERE name = ?1 AND id IS NOT ?2)",
        params![name, except],
        |row| row.get(0),
    )?;
    if taken {
        return Err(invalid(format!("已经有名为「{name}」的组")));
    }
    let node: bool = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM nodes WHERE name = ?1)",
        [name],
        |row| row.get(0),
    )?;
    if node {
        return Err(invalid(format!("「{name}」和一个节点同名，请换一个组名")));
    }
    Ok(())
}

/// 组名是否可用。自动起名（默认模板、地区组）时用来挑一个不冲突的名字。
pub fn group_name_free(conn: &Connection, name: &str) -> AppResult<bool> {
    match check_group_name(conn, name, None) {
        Ok(()) => Ok(true),
        Err(AppError::Compiler(_)) => Ok(false),
        Err(e) => Err(e),
    }
}

/// 编排是否为空：没有组也没有规则。默认模板只在这时可用，不覆盖用户已有的编排。
pub fn is_blank(conn: &Connection) -> AppResult<bool> {
    let count: i64 = conn.query_row(
        "SELECT (SELECT count(*) FROM groups) + (SELECT count(*) FROM rules)",
        [],
        |row| row.get(0),
    )?;
    Ok(count == 0)
}

/// 成员里引用的组必须存在。节点可以不存在（订阅更新后删掉的节点由编译器跳过并提示），所以不查。
fn check_members(conn: &Connection, def: &GroupDef, self_id: Option<i64>) -> AppResult<()> {
    let GroupDef::Manual(m) = def else {
        return Ok(());
    };
    for member in &m.members {
        if let Member::Group(id) = member {
            if Some(*id) == self_id {
                return Err(invalid("组不能把自己作为成员"));
            }
            group_must_exist(conn, *id)?;
        }
    }
    Ok(())
}

fn group_must_exist(conn: &Connection, id: i64) -> AppResult<()> {
    let exists: bool = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM groups WHERE id = ?1)",
        [id],
        |row| row.get(0),
    )?;
    if exists {
        Ok(())
    } else {
        Err(invalid("引用的组不存在，可能已被删除"))
    }
}

pub fn insert_group(tx: &Transaction<'_>, name: &str, def: &GroupDef) -> AppResult<i64> {
    check_group_name(tx, name, None)?;
    check_members(tx, def, None)?;
    tx.execute(
        "INSERT INTO groups (name, kind, definition, position)
         VALUES (?1, ?2, ?3, (SELECT COALESCE(MAX(position) + 1, 0) FROM groups))",
        params![name, def.kind(), encode_def(def)?],
    )?;
    Ok(tx.last_insert_rowid())
}

pub fn update_group(tx: &Transaction<'_>, id: i64, name: &str, def: &GroupDef) -> AppResult<()> {
    group_must_exist(tx, id)?;
    check_group_name(tx, name, Some(id))?;
    check_members(tx, def, Some(id))?;
    tx.execute(
        "UPDATE groups SET name = ?2, kind = ?3, definition = ?4 WHERE id = ?1",
        params![id, name, def.kind(), encode_def(def)?],
    )?;
    Ok(())
}

pub fn delete_group(tx: &Transaction<'_>, id: i64) -> AppResult<()> {
    let target = Target::Group(id).to_string();
    let mut users = Vec::new();
    for g in groups(tx)? {
        if let GroupDef::Manual(m) = &g.definition
            && m.members.contains(&Member::Group(id))
        {
            users.push(format!("手动组「{}」", g.name));
        }
    }
    let rules: i64 = tx.query_row(
        "SELECT count(*) FROM rules WHERE target = ?1",
        [&target],
        |row| row.get(0),
    )?;
    if rules > 0 {
        users.push(format!("{rules} 条规则"));
    }
    let mut stmt = tx.prepare("SELECT name FROM rule_providers WHERE via = ?1")?;
    for name in stmt.query_map([&target], |row| row.get::<_, String>(0))? {
        users.push(format!("规则集「{}」的下载出站", name?));
    }
    if settings(tx)?.final_target == Target::Group(id) {
        users.push("兜底规则".into());
    }
    if !users.is_empty() {
        return Err(invalid(format!(
            "这个组正被 {} 使用，请先修改它们",
            users.join("、")
        )));
    }
    tx.execute("DELETE FROM groups WHERE id = ?1", [id])?;
    Ok(())
}

/// 与相邻项交换位置。delta 为 -1 上移、+1 下移；已在边界时不动。
fn move_row(tx: &Transaction<'_>, table: &str, id: i64, delta: i64) -> AppResult<()> {
    let ids: Vec<i64> = {
        let mut stmt = tx.prepare(&format!("SELECT id FROM {table} ORDER BY position, id"))?;
        let rows = stmt.query_map([], |row| row.get(0))?;
        rows.collect::<Result<_, _>>()?
    };
    let Some(index) = ids.iter().position(|x| *x == id) else {
        return Err(invalid("要移动的项不存在，可能已被删除"));
    };
    let mut ids = ids;
    let other = index as i64 + delta;
    if (0..ids.len() as i64).contains(&other) {
        ids.swap(index, other as usize);
    }
    // 整体重写 position：顺带修正历史上可能出现的重复或空洞，避免交换两个相同 position 时无效
    let mut set = tx.prepare(&format!("UPDATE {table} SET position = ?2 WHERE id = ?1"))?;
    for (position, id) in ids.iter().enumerate() {
        set.execute(params![id, position as i64])?;
    }
    Ok(())
}

pub fn move_group(tx: &Transaction<'_>, id: i64, delta: i64) -> AppResult<()> {
    move_row(tx, "groups", id, delta)
}

// ---- 规则集 ----

pub fn providers(conn: &Connection) -> AppResult<Vec<Provider>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, url, behavior, format, interval_sec, via FROM rule_providers ORDER BY id",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, i64>(5)?,
            row.get::<_, Option<String>>(6)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (id, name, url, behavior, format, interval_sec, via) = row?;
        let behavior = match behavior.as_str() {
            "ipcidr" => Behavior::Ipcidr,
            "classical" => Behavior::Classical,
            _ => Behavior::Domain,
        };
        let format = match format.as_str() {
            "text" => Format::Text,
            "mrs" => Format::Mrs,
            _ => Format::Yaml,
        };
        let via = via
            .map(|v| v.parse::<Target>())
            .transpose()
            .map_err(AppError::Internal)?;
        out.push(Provider {
            id,
            input: ProviderInput {
                name,
                url,
                behavior,
                format,
                interval_sec,
                via,
            },
        });
    }
    Ok(out)
}

fn check_provider(conn: &Connection, input: &ProviderInput, except: Option<i64>) -> AppResult<()> {
    let taken: bool = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM rule_providers WHERE name = ?1 AND id IS NOT ?2)",
        params![input.name, except],
        |row| row.get(0),
    )?;
    if taken {
        return Err(invalid(format!("已经有名为「{}」的规则集", input.name)));
    }
    if let Some(Target::Group(id)) = input.via {
        group_must_exist(conn, id)?;
    }
    Ok(())
}

pub fn insert_provider(tx: &Transaction<'_>, input: &ProviderInput) -> AppResult<i64> {
    check_provider(tx, input, None)?;
    tx.execute(
        "INSERT INTO rule_providers (name, url, behavior, format, interval_sec, via)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            input.name,
            input.url,
            input.behavior.as_str(),
            input.format.as_str(),
            input.interval_sec,
            input.via.map(|v| v.to_string())
        ],
    )?;
    Ok(tx.last_insert_rowid())
}

pub fn update_provider(tx: &Transaction<'_>, id: i64, input: &ProviderInput) -> AppResult<()> {
    check_provider(tx, input, Some(id))?;
    let changed = tx.execute(
        "UPDATE rule_providers SET name = ?2, url = ?3, behavior = ?4, format = ?5, interval_sec = ?6, via = ?7
         WHERE id = ?1",
        params![
            id,
            input.name,
            input.url,
            input.behavior.as_str(),
            input.format.as_str(),
            input.interval_sec,
            input.via.map(|v| v.to_string())
        ],
    )?;
    if changed == 0 {
        return Err(invalid("规则集不存在，可能已被删除"));
    }
    Ok(())
}

pub fn delete_provider(tx: &Transaction<'_>, id: i64) -> AppResult<()> {
    let used: i64 = tx.query_row(
        "SELECT count(*) FROM rules WHERE type = 'RULE-SET' AND payload = ?1",
        [id.to_string()],
        |row| row.get(0),
    )?;
    if used > 0 {
        return Err(invalid(format!(
            "这个规则集正被 {used} 条规则使用，请先删除或修改这些规则"
        )));
    }
    tx.execute("DELETE FROM rule_providers WHERE id = ?1", [id])?;
    Ok(())
}

// ---- 规则 ----

pub fn rules(conn: &Connection) -> AppResult<Vec<Rule>> {
    let mut stmt = conn.prepare(
        "SELECT id, type, payload, target, no_resolve, enabled FROM rules ORDER BY position, id",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, bool>(4)?,
            row.get::<_, bool>(5)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (id, rule_type, payload, target, no_resolve, enabled) = row?;
        let rule_type = RuleType::parse(&rule_type)
            .ok_or_else(|| AppError::Internal(format!("未知的规则类型：{rule_type}")))?;
        out.push(Rule {
            id,
            input: RuleInput {
                rule_type,
                payload,
                target: target.parse().map_err(AppError::Internal)?,
                no_resolve,
                enabled,
            },
        });
    }
    Ok(out)
}

fn check_rule(conn: &Connection, input: &RuleInput) -> AppResult<()> {
    if let Target::Group(id) = input.target {
        group_must_exist(conn, id)?;
    }
    if input.rule_type == RuleType::RuleSet {
        let exists: bool = conn.query_row(
            "SELECT EXISTS (SELECT 1 FROM rule_providers WHERE id = ?1)",
            [input.payload.parse::<i64>().unwrap_or(-1)],
            |row| row.get(0),
        )?;
        if !exists {
            return Err(invalid("选择的规则集不存在，可能已被删除"));
        }
    }
    Ok(())
}

pub fn insert_rule(tx: &Transaction<'_>, input: &RuleInput) -> AppResult<i64> {
    insert_rule_at(tx, input, "COALESCE(MAX(position) + 1, 0)")
}

/// 插到最前面：规则从上往下匹配，快速规则是用户点名要的分流，不能被前面的通用规则抢先命中。
/// 位置可以是负数，`move_row` 每次都会整体重写成 0..n。
pub fn insert_rule_first(tx: &Transaction<'_>, input: &RuleInput) -> AppResult<i64> {
    insert_rule_at(tx, input, "COALESCE(MIN(position) - 1, 0)")
}

fn insert_rule_at(tx: &Transaction<'_>, input: &RuleInput, position: &str) -> AppResult<i64> {
    check_rule(tx, input)?;
    tx.execute(
        &format!(
            "INSERT INTO rules (position, type, payload, target, no_resolve, enabled)
             VALUES ((SELECT {position} FROM rules), ?1, ?2, ?3, ?4, ?5)"
        ),
        params![
            input.rule_type.as_str(),
            input.payload,
            input.target.to_string(),
            input.no_resolve,
            input.enabled
        ],
    )?;
    Ok(tx.last_insert_rowid())
}

pub fn update_rule(tx: &Transaction<'_>, id: i64, input: &RuleInput) -> AppResult<()> {
    check_rule(tx, input)?;
    let changed = tx.execute(
        "UPDATE rules SET type = ?2, payload = ?3, target = ?4, no_resolve = ?5, enabled = ?6 WHERE id = ?1",
        params![
            id,
            input.rule_type.as_str(),
            input.payload,
            input.target.to_string(),
            input.no_resolve,
            input.enabled
        ],
    )?;
    if changed == 0 {
        return Err(invalid("规则不存在，可能已被删除"));
    }
    Ok(())
}

pub fn delete_rule(tx: &Transaction<'_>, id: i64) -> AppResult<()> {
    tx.execute("DELETE FROM rules WHERE id = ?1", [id])?;
    Ok(())
}

pub fn move_rule(tx: &Transaction<'_>, id: i64, delta: i64) -> AppResult<()> {
    move_row(tx, "rules", id, delta)
}

// ---- 编译输入 ----

/// 启用订阅的节点，按订阅 id、订阅内位置排序（与订阅页的顺序一致）。
pub fn nodes(conn: &Connection) -> AppResult<Vec<NodeRow>> {
    let mut stmt = conn.prepare(
        "SELECT n.id, n.subscription_id, n.name, n.type, n.region, n.raw
         FROM nodes n JOIN subscriptions s ON s.id = n.subscription_id
         WHERE s.enabled = 1
         ORDER BY s.id, n.position",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, Option<String>>(4)?,
            row.get::<_, String>(5)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (id, subscription_id, name, kind, region, raw) = row?;
        // raw 由订阅模块写入，正常不会损坏；真坏了就跳过这一个节点并记日志，不让整份配置下发不了
        let Ok(raw) = serde_json::from_str::<Map<String, Value>>(&raw) else {
            tracing::warn!(id, "节点 raw 字段损坏，已跳过");
            continue;
        };
        out.push(NodeRow {
            id,
            subscription_id,
            name,
            kind,
            region,
            raw,
        });
    }
    Ok(out)
}

/// 读一个组（命令里用来判断组类型）。
pub fn group(conn: &Connection, id: i64) -> AppResult<Group> {
    let row: Option<(String, String, String)> = conn
        .query_row(
            "SELECT name, kind, definition FROM groups WHERE id = ?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let (name, kind, definition) = row.ok_or_else(|| invalid("组不存在，可能已被删除"))?;
    Ok(Group {
        id,
        name,
        definition: decode_def(&kind, &definition)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compiler::model::{ManualDef, Pool, Probe, Select, SmartDef};

    fn conn() -> Connection {
        let mut conn = Connection::open_in_memory().expect("memory db");
        conn.pragma_update(None, "foreign_keys", "ON").expect("fk");
        db::migrate(&mut conn).expect("migrate");
        conn
    }

    fn manual(members: Vec<Member>) -> GroupDef {
        GroupDef::Manual(ManualDef {
            members,
            pool: None,
        })
    }

    fn smart() -> GroupDef {
        GroupDef::Smart(SmartDef {
            pool: Pool {
                regions: vec!["JP".into()],
                ..Pool::default()
            },
            probe: Probe::default(),
            score: "latency_p50".into(),
            select: Select::default(),
        })
    }

    fn rule(target: Target) -> RuleInput {
        RuleInput {
            rule_type: RuleType::Domain,
            payload: "a.com".into(),
            target,
            no_resolve: false,
            enabled: true,
        }
    }

    fn provider(name: &str) -> ProviderInput {
        ProviderInput {
            name: name.into(),
            url: "https://example.com/r.yaml".into(),
            behavior: Behavior::Domain,
            format: Format::Yaml,
            interval_sec: 3600,
            via: None,
        }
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

    #[test]
    fn groups_round_trip_in_insertion_order() {
        let c = conn();
        let a = with_tx(&c, |tx| insert_group(tx, "日本", &smart())).expect("a");
        let b = with_tx(&c, |tx| {
            insert_group(tx, "选择", &manual(vec![Member::Group(a), Member::Node(9)]))
        })
        .expect("b");
        let list = groups(&c).expect("list");
        assert_eq!(list.iter().map(|g| g.id).collect::<Vec<_>>(), [a, b]);
        assert_eq!(list[0].definition, smart());
        assert_eq!(
            list[1].definition,
            manual(vec![Member::Group(a), Member::Node(9)])
        );
        // kind 单独存列，定义 JSON 里不重复
        let raw: String = c
            .query_row("SELECT definition FROM groups WHERE id = ?1", [a], |r| {
                r.get(0)
            })
            .expect("raw");
        assert!(!raw.contains("\"kind\""));
    }

    #[test]
    fn group_name_must_not_clash_with_group_or_node() {
        let c = conn();
        with_tx(&c, |tx| insert_group(tx, "A", &manual(vec![]))).expect("a");
        assert!(with_tx(&c, |tx| insert_group(tx, "A", &manual(vec![]))).is_err());
        c.execute_batch(
            "INSERT INTO subscriptions (id, name, kind, user_agent, interval_min) VALUES (1, 's', 'local', 'x', 0);
             INSERT INTO nodes (subscription_id, origin_name, origin_seq, position, name, type, server, port, raw)
             VALUES (1, 'HK', 1, 0, 'HK', 'ss', 'h', 1, '{\"name\":\"HK\"}');",
        )
        .expect("seed");
        let e = with_tx(&c, |tx| insert_group(tx, "HK", &manual(vec![]))).expect_err("node clash");
        assert!(e.to_string().contains("节点同名"));
        // 改名为自己原来的名字不算冲突
        let id = groups(&c).expect("list")[0].id;
        with_tx(&c, |tx| {
            update_group(tx, id, "A", &manual(vec![Member::Direct]))
        })
        .expect("same name");
    }

    #[test]
    fn members_must_reference_existing_other_groups() {
        let c = conn();
        assert!(
            with_tx(&c, |tx| insert_group(
                tx,
                "A",
                &manual(vec![Member::Group(42)])
            ))
            .is_err()
        );
        let a = with_tx(&c, |tx| insert_group(tx, "A", &manual(vec![]))).expect("a");
        let e = with_tx(&c, |tx| {
            update_group(tx, a, "A", &manual(vec![Member::Group(a)]))
        })
        .expect_err("self");
        assert!(e.to_string().contains("自己"));
    }

    #[test]
    fn deleting_referenced_group_is_refused_with_users() {
        let c = conn();
        let a = with_tx(&c, |tx| insert_group(tx, "A", &smart())).expect("a");
        with_tx(&c, |tx| {
            insert_group(tx, "B", &manual(vec![Member::Group(a)]))
        })
        .expect("b");
        with_tx(&c, |tx| insert_rule(tx, &rule(Target::Group(a)))).expect("rule");
        with_tx(&c, |tx| {
            insert_provider(
                tx,
                &ProviderInput {
                    via: Some(Target::Group(a)),
                    ..provider("p")
                },
            )
        })
        .expect("provider");
        save_settings(
            &c,
            &CompilerSettings {
                final_target: Target::Group(a),
                ..CompilerSettings::default()
            },
        )
        .expect("settings");

        let e = with_tx(&c, |tx| delete_group(tx, a))
            .expect_err("referenced")
            .to_string();
        for want in ["手动组「B」", "1 条规则", "规则集「p」", "兜底规则"] {
            assert!(e.contains(want), "{e} missing {want}");
        }
        assert_eq!(groups(&c).expect("list").len(), 2);
    }

    #[test]
    fn unreferenced_group_can_be_deleted() {
        let c = conn();
        let a = with_tx(&c, |tx| insert_group(tx, "A", &smart())).expect("a");
        with_tx(&c, |tx| delete_group(tx, a)).expect("delete");
        assert!(groups(&c).expect("list").is_empty());
    }

    #[test]
    fn move_swaps_neighbours_and_stops_at_edges() {
        let c = conn();
        let ids: Vec<i64> = (0..3)
            .map(|i| {
                with_tx(&c, |tx| {
                    insert_rule(
                        tx,
                        &RuleInput {
                            payload: format!("{i}.com"),
                            ..rule(Target::Direct)
                        },
                    )
                })
                .expect("rule")
            })
            .collect();
        let order = |c: &Connection| {
            rules(c)
                .expect("rules")
                .iter()
                .map(|r| r.id)
                .collect::<Vec<_>>()
        };
        with_tx(&c, |tx| move_rule(tx, ids[2], -1)).expect("up");
        assert_eq!(order(&c), [ids[0], ids[2], ids[1]]);
        with_tx(&c, |tx| move_rule(tx, ids[0], -1)).expect("top stays");
        assert_eq!(order(&c), [ids[0], ids[2], ids[1]]);
        with_tx(&c, |tx| move_rule(tx, ids[0], 1)).expect("down");
        assert_eq!(order(&c), [ids[2], ids[0], ids[1]]);
        assert!(with_tx(&c, |tx| move_rule(tx, 999, 1)).is_err());
    }

    #[test]
    fn insert_rule_first_goes_before_everything_and_survives_moves() {
        let c = conn();
        let first = |payload: &str| {
            with_tx(&c, |tx| {
                insert_rule_first(
                    tx,
                    &RuleInput {
                        payload: payload.into(),
                        ..rule(Target::Direct)
                    },
                )
            })
            .expect("first")
        };
        let payloads = |c: &Connection| {
            rules(c)
                .expect("rules")
                .into_iter()
                .map(|r| r.input.payload)
                .collect::<Vec<_>>()
        };
        // 空表也能插
        let a = first("a.com");
        with_tx(&c, |tx| insert_rule(tx, &rule(Target::Direct))).expect("append");
        first("b.com");
        first("c.com");
        assert_eq!(payloads(&c), ["c.com", "b.com", "a.com", "a.com"]);
        // 负数位置不影响之后的上移下移
        with_tx(&c, |tx| move_rule(tx, a, -1)).expect("up");
        assert_eq!(rules(&c).expect("rules")[1].id, a);
        // 引用检查与追加时一样
        assert!(with_tx(&c, |tx| insert_rule_first(tx, &rule(Target::Group(5)))).is_err());
    }

    #[test]
    fn blank_means_no_groups_and_no_rules() {
        let c = conn();
        assert!(is_blank(&c).expect("blank"));
        // 规则集和编排设置不算：它们不会被默认模板覆盖
        with_tx(&c, |tx| insert_provider(tx, &provider("p"))).expect("provider");
        save_settings(&c, &CompilerSettings::default()).expect("settings");
        assert!(is_blank(&c).expect("blank"));

        let r = with_tx(&c, |tx| insert_rule(tx, &rule(Target::Direct))).expect("rule");
        assert!(!is_blank(&c).expect("blank"));
        with_tx(&c, |tx| delete_rule(tx, r)).expect("delete");
        with_tx(&c, |tx| insert_group(tx, "A", &manual(vec![]))).expect("group");
        assert!(!is_blank(&c).expect("blank"));
    }

    #[test]
    fn group_name_free_reports_clashes_without_failing() {
        let c = conn();
        assert!(group_name_free(&c, "A").expect("free"));
        with_tx(&c, |tx| insert_group(tx, "A", &manual(vec![]))).expect("group");
        assert!(!group_name_free(&c, "A").expect("taken"));
    }

    #[test]
    fn provider_crud_and_reference_check() {
        let c = conn();
        let p = with_tx(&c, |tx| insert_provider(tx, &provider("ads"))).expect("insert");
        assert!(with_tx(&c, |tx| insert_provider(tx, &provider("ads"))).is_err());
        with_tx(&c, |tx| {
            update_provider(
                tx,
                p,
                &ProviderInput {
                    format: Format::Text,
                    ..provider("ads2")
                },
            )
        })
        .expect("update");
        let list = providers(&c).expect("list");
        assert_eq!(list[0].input.name, "ads2");
        assert_eq!(list[0].input.format, Format::Text);

        let r = RuleInput {
            rule_type: RuleType::RuleSet,
            payload: p.to_string(),
            ..rule(Target::Reject)
        };
        with_tx(&c, |tx| insert_rule(tx, &r)).expect("rule-set rule");
        assert!(with_tx(&c, |tx| delete_provider(tx, p)).is_err());
        let bad = RuleInput {
            payload: "777".into(),
            ..r
        };
        assert!(with_tx(&c, |tx| insert_rule(tx, &bad)).is_err());
    }

    #[test]
    fn rules_round_trip() {
        let c = conn();
        let input = RuleInput {
            rule_type: RuleType::IpCidr,
            payload: "10.0.0.0/8".into(),
            target: Target::Reject,
            no_resolve: true,
            enabled: false,
        };
        let id = with_tx(&c, |tx| insert_rule(tx, &input)).expect("insert");
        assert_eq!(rules(&c).expect("rules"), [Rule { id, input }]);
        assert!(with_tx(&c, |tx| insert_rule(tx, &rule(Target::Group(5)))).is_err());
    }

    #[test]
    fn nodes_only_from_enabled_subscriptions_in_order() {
        let c = conn();
        c.execute_batch(
            "INSERT INTO subscriptions (id, name, kind, user_agent, interval_min, enabled) VALUES
                 (1, 'a', 'local', 'x', 0, 1), (2, 'b', 'local', 'x', 0, 0), (3, 'c', 'local', 'x', 0, 1);
             INSERT INTO nodes (id, subscription_id, origin_name, origin_seq, position, name, type, server, port, region, raw) VALUES
                 (10, 3, 'c1', 1, 0, 'c1', 'ss', 'h', 1, NULL, '{\"name\":\"c1\"}'),
                 (11, 1, 'a2', 1, 1, 'a2', 'ss', 'h', 1, 'JP', '{\"name\":\"a2\"}'),
                 (12, 1, 'a1', 1, 0, 'a1', 'ss', 'h', 1, 'SG', '{\"name\":\"a1\"}'),
                 (13, 2, 'b1', 1, 0, 'b1', 'ss', 'h', 1, NULL, '{\"name\":\"b1\"}'),
                 (14, 1, 'bad', 1, 2, 'bad', 'ss', 'h', 1, NULL, 'not json');",
        )
        .expect("seed");
        let ids: Vec<i64> = nodes(&c).expect("nodes").iter().map(|n| n.id).collect();
        assert_eq!(ids, [12, 11, 10]);
    }

    #[test]
    fn final_target_must_exist() {
        let c = conn();
        let s = CompilerSettings {
            final_target: Target::Group(3),
            ..CompilerSettings::default()
        };
        assert!(save_settings(&c, &s).is_err());
        assert_eq!(settings(&c).expect("settings"), CompilerSettings::default());
    }
}
