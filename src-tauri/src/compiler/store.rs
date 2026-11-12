//! 覆盖规则的表读写（本任务 design.md §5）。只做本地 SQL，调用方持 DB 锁调用，锁内不做网络 IO。
//!
//! 目标按名称（组）或 id + 名称快照（节点）存，不加外键：目标暂时消失时规则要留着，
//! 等机场更新把目标带回来自动生效。

use rusqlite::{Connection, Transaction, params};

use super::compile::NodeRow;
use super::model::{CompilerSettings, Rule, RuleInput, RuleType, Target};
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
    db::set_setting(conn, SETTINGS_KEY, settings)
}

// ---- 覆盖规则 ----

/// target 的三个列对应 `Target` 的四种形态。direct / reject 没有附加信息，group 只有名称，
/// node 同时存 id 和名称快照。
fn target_columns(target: &Target) -> (&'static str, Option<&str>, Option<i64>) {
    let kind = target.kind();
    match target {
        Target::Direct | Target::Reject => (kind, None, None),
        Target::Group { name } => (kind, Some(name), None),
        Target::Node { id, name } => (kind, Some(name), Some(*id)),
    }
}

fn target_from_row(kind: &str, name: Option<String>, node_id: Option<i64>) -> AppResult<Target> {
    match kind {
        "direct" => Ok(Target::Direct),
        "reject" => Ok(Target::Reject),
        "group" => name
            .map(|name| Target::Group { name })
            .ok_or_else(|| AppError::Internal("覆盖规则的目标组缺少名称".into())),
        "node" => match (node_id, name) {
            (Some(id), Some(name)) => Ok(Target::Node { id, name }),
            _ => Err(AppError::Internal(
                "覆盖规则的节点目标缺少 id 或名称".into(),
            )),
        },
        other => Err(AppError::Internal(format!(
            "未知的覆盖规则目标类型：{other}"
        ))),
    }
}

pub fn rules(conn: &Connection) -> AppResult<Vec<Rule>> {
    let mut stmt = conn.prepare(
        "SELECT id, type, payload, target_kind, target_name, target_node_id, no_resolve, enabled
         FROM override_rules ORDER BY position, id",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, Option<String>>(4)?,
            row.get::<_, Option<i64>>(5)?,
            row.get::<_, bool>(6)?,
            row.get::<_, bool>(7)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (id, rule_type, payload, target_kind, target_name, target_node_id, no_resolve, enabled) =
            row?;
        let rule_type = RuleType::parse(&rule_type)
            .ok_or_else(|| AppError::Internal(format!("未知的规则类型：{rule_type}")))?;
        out.push(Rule {
            id,
            input: RuleInput {
                rule_type,
                payload,
                target: target_from_row(&target_kind, target_name, target_node_id)?,
                no_resolve,
                enabled,
            },
        });
    }
    Ok(out)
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
    let (kind, name, node_id) = target_columns(&input.target);
    tx.execute(
        &format!(
            "INSERT INTO override_rules (position, type, payload, target_kind, target_name, target_node_id, no_resolve, enabled)
             VALUES ((SELECT {position} FROM override_rules), ?1, ?2, ?3, ?4, ?5, ?6, ?7)"
        ),
        params![
            input.rule_type.as_str(),
            input.payload,
            kind,
            name,
            node_id,
            input.no_resolve,
            input.enabled
        ],
    )?;
    Ok(tx.last_insert_rowid())
}

pub fn update_rule(tx: &Transaction<'_>, id: i64, input: &RuleInput) -> AppResult<()> {
    let (kind, name, node_id) = target_columns(&input.target);
    let changed = tx.execute(
        "UPDATE override_rules
         SET type = ?2, payload = ?3, target_kind = ?4, target_name = ?5, target_node_id = ?6,
             no_resolve = ?7, enabled = ?8
         WHERE id = ?1",
        params![
            id,
            input.rule_type.as_str(),
            input.payload,
            kind,
            name,
            node_id,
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
    tx.execute("DELETE FROM override_rules WHERE id = ?1", [id])?;
    Ok(())
}

/// 与相邻项交换位置。delta 为 -1 上移、+1 下移；已在边界时不动。
/// 整体重写 position：顺带修正历史上可能出现的重复或空洞，避免交换两个相同 position 时无效。
pub fn move_rule(tx: &Transaction<'_>, id: i64, delta: i64) -> AppResult<()> {
    let ids: Vec<i64> = {
        let mut stmt = tx.prepare("SELECT id FROM override_rules ORDER BY position, id")?;
        let rows = stmt.query_map([], |row| row.get(0))?;
        rows.collect::<Result<_, _>>()?
    };
    let Some(index) = ids.iter().position(|x| *x == id) else {
        return Err(invalid("要移动的规则不存在，可能已被删除"));
    };
    let mut ids = ids;
    let other = index as i64 + delta;
    if (0..ids.len() as i64).contains(&other) {
        ids.swap(index, other as usize);
    }
    let mut set = tx.prepare("UPDATE override_rules SET position = ?2 WHERE id = ?1")?;
    for (position, id) in ids.iter().enumerate() {
        set.execute(params![id, position as i64])?;
    }
    Ok(())
}

// ---- 编译输入 ----

/// 启用订阅的节点，按订阅 id、订阅内位置排序（与订阅页的顺序一致）。
pub fn nodes(conn: &Connection) -> AppResult<Vec<NodeRow>> {
    let mut stmt = conn.prepare(
        "SELECT n.id, n.subscription_id, n.origin_name, n.origin_seq, n.name, n.region, n.raw
         FROM nodes n JOIN subscriptions s ON s.id = n.subscription_id
         WHERE s.enabled = 1
         ORDER BY s.id, n.position",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, i64>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, Option<String>>(5)?,
            row.get::<_, String>(6)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (id, subscription_id, origin_name, origin_seq, name, region, raw) = row?;
        // raw 由订阅模块写入，正常不会损坏；真坏了就跳过这一个节点并记日志，不让整份配置下发不了
        let Ok(raw) = serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(&raw)
        else {
            tracing::warn!(id, "节点 raw 字段损坏，已跳过");
            continue;
        };
        out.push(NodeRow {
            id,
            subscription_id,
            origin_name,
            origin_seq,
            name,
            region,
            raw,
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compiler::model::RuleInput;

    fn conn() -> Connection {
        let mut conn = Connection::open_in_memory().expect("memory db");
        conn.pragma_update(None, "foreign_keys", "ON").expect("fk");
        db::migrate(&mut conn).expect("migrate");
        conn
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
    fn rules_round_trip_all_target_kinds() {
        let c = conn();
        let targets = [
            Target::Direct,
            Target::Reject,
            Target::Group {
                name: "节点选择".into(),
            },
            Target::Node {
                id: 12,
                name: "香港 01".into(),
            },
        ];
        for target in targets {
            let input = RuleInput {
                no_resolve: matches!(
                    target,
                    Target::Group { .. } | Target::Node { .. } | Target::Reject
                ),
                ..rule(target.clone())
            };
            let id = with_tx(&c, |tx| insert_rule(tx, &input)).expect("insert");
            let list = rules(&c).expect("rules");
            let saved = list.iter().find(|r| r.id == id).expect("saved");
            assert_eq!(saved.input, input);
        }
        // 数据库里存的是分解后的三个列，不是 JSON
        let kind: String = c
            .query_row(
                "SELECT target_kind FROM override_rules WHERE target_name = '节点选择'",
                [],
                |r| r.get(0),
            )
            .expect("kind");
        assert_eq!(kind, "group");
    }

    #[test]
    fn unknown_target_kind_is_an_internal_error() {
        // 表上有 CHECK 约束，只有手改库才会出现未知取值；读到它不能 panic
        assert!(matches!(
            target_from_row("nowhere", None, None),
            Err(AppError::Internal(message)) if message.contains("nowhere")
        ));
        assert!(matches!(
            target_from_row("group", None, None),
            Err(AppError::Internal(message)) if message.contains("目标组")
        ));
        assert!(matches!(
            target_from_row("node", Some("x".into()), None),
            Err(AppError::Internal(message)) if message.contains("节点目标")
        ));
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
    }

    #[test]
    fn update_and_delete() {
        let c = conn();
        let id = with_tx(&c, |tx| insert_rule(tx, &rule(Target::Direct))).expect("insert");
        with_tx(&c, |tx| {
            update_rule(
                tx,
                id,
                &RuleInput {
                    target: Target::Group {
                        name: "自动选择".into(),
                    },
                    enabled: false,
                    ..rule(Target::Direct)
                },
            )
        })
        .expect("update");
        let saved = rules(&c).expect("rules");
        assert_eq!(saved.len(), 1);
        assert_eq!(
            saved[0].input.target,
            Target::Group {
                name: "自动选择".into()
            }
        );
        assert!(!saved[0].input.enabled);
        assert!(with_tx(&c, |tx| update_rule(tx, 999, &rule(Target::Direct))).is_err());
        with_tx(&c, |tx| delete_rule(tx, id)).expect("delete");
        assert!(rules(&c).expect("rules").is_empty());
    }

    #[test]
    fn settings_round_trip_and_unknown_fields_are_ignored() {
        let c = conn();
        assert_eq!(settings(&c).expect("settings"), CompilerSettings::default());
        c.execute(
            "INSERT INTO settings (key, value) VALUES ('compiler.settings', ?1)",
            [r#"{"routingMode":"managed","managedSubscriptionId":2,"finalTarget":"DIRECT","ipv6":true}"#],
        )
        .expect("legacy settings");
        let s = settings(&c).expect("settings");
        assert!(s.ipv6);
        assert_eq!(s.main_subscription_id, None);

        let custom = CompilerSettings {
            main_subscription_id: Some(3),
            ..CompilerSettings::default()
        };
        save_settings(&c, &custom).expect("save");
        assert_eq!(settings(&c).expect("settings"), custom);
    }

    #[test]
    fn nodes_only_from_enabled_subscriptions_in_order_with_origin_name() {
        let c = conn();
        c.execute_batch(
            "INSERT INTO subscriptions (id, name, kind, user_agent, interval_min, enabled) VALUES
                 (1, 'a', 'local', 'x', 0, 1), (2, 'b', 'local', 'x', 0, 0), (3, 'c', 'local', 'x', 0, 1);
             INSERT INTO nodes (id, subscription_id, origin_name, origin_seq, position, name, type, server, port, region, raw) VALUES
                 (10, 3, 'c1', 1, 0, 'c1', 'ss', 'h', 1, NULL, '{\"name\":\"c1\"}'),
                 (11, 1, 'a2', 2, 1, 'a2 · a', 'ss', 'h', 1, 'JP', '{\"name\":\"a2 · a\"}'),
                 (12, 1, 'a1', 1, 0, 'a1', 'ss', 'h', 1, 'SG', '{\"name\":\"a1\"}'),
                 (13, 2, 'b1', 1, 0, 'b1', 'ss', 'h', 1, NULL, '{\"name\":\"b1\"}'),
                 (14, 1, 'bad', 1, 2, 'bad', 'ss', 'h', 1, NULL, 'not json');",
        )
        .expect("seed");
        let nodes = nodes(&c).expect("nodes");
        let ids: Vec<i64> = nodes.iter().map(|n| n.id).collect();
        assert_eq!(ids, [12, 11, 10]);
        assert_eq!(nodes[1].origin_name, "a2");
        assert_eq!(nodes[1].origin_seq, 2);
        assert_eq!(nodes[1].name, "a2 · a");
    }
}
