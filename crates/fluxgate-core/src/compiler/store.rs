//! 覆盖规则的表读写（本任务 design.md §5）。只做本地 SQL，调用方持 DB 锁调用，锁内不做网络 IO。
//!
//! 目标按名称（组）或 id + 名称快照（节点）存，不加外键：目标暂时消失时规则要留着，
//! 等机场更新把目标带回来自动生效。

use std::collections::HashMap;

use rusqlite::{Connection, OptionalExtension, Transaction, params};

use super::compile::NodeRow;
use super::model::{
    CompilerSettings, NodeFront, Pool, PoolNode, Rule, RuleInput, RuleType, SmartGroup,
    SmartGroupInput, Target,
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
    db::set_setting(conn, SETTINGS_KEY, settings)
}

// ---- 覆盖规则 ----

/// target 的四个列对应 `Target` 的五种形态。direct / reject 没有附加信息，group 只有名称，
/// node 和 smart 同时存 id 和名称快照，各用各的 id 列。
fn target_columns(target: &Target) -> (&'static str, Option<&str>, Option<i64>, Option<i64>) {
    let kind = target.kind();
    match target {
        Target::Direct | Target::Reject => (kind, None, None, None),
        Target::Group { name } => (kind, Some(name), None, None),
        Target::Node { id, name } => (kind, Some(name), Some(*id), None),
        Target::Smart { id, name } => (kind, Some(name), None, Some(*id)),
    }
}

fn target_from_row(
    kind: &str,
    name: Option<String>,
    node_id: Option<i64>,
    smart_id: Option<i64>,
) -> AppResult<Target> {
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
        "smart" => match (smart_id, name) {
            (Some(id), Some(name)) => Ok(Target::Smart { id, name }),
            _ => Err(AppError::Internal(
                "覆盖规则的智能组目标缺少 id 或名称".into(),
            )),
        },
        other => Err(AppError::Internal(format!(
            "未知的覆盖规则目标类型：{other}"
        ))),
    }
}

pub fn rules(conn: &Connection) -> AppResult<Vec<Rule>> {
    let mut stmt = conn.prepare(
        "SELECT id, type, payload, target_kind, target_name, target_node_id, target_smart_id,
                no_resolve, enabled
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
            row.get::<_, Option<i64>>(6)?,
            row.get::<_, bool>(7)?,
            row.get::<_, bool>(8)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (
            id,
            rule_type,
            payload,
            target_kind,
            target_name,
            target_node_id,
            target_smart_id,
            no_resolve,
            enabled,
        ) = row?;
        let rule_type = RuleType::parse(&rule_type)
            .ok_or_else(|| AppError::Internal(format!("未知的规则类型：{rule_type}")))?;
        out.push(Rule {
            id,
            input: RuleInput {
                rule_type,
                payload,
                target: target_from_row(
                    &target_kind,
                    target_name,
                    target_node_id,
                    target_smart_id,
                )?,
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
    let (kind, name, node_id, smart_id) = target_columns(&input.target);
    tx.execute(
        &format!(
            "INSERT INTO override_rules (position, type, payload, target_kind, target_name, target_node_id, target_smart_id, no_resolve, enabled)
             VALUES ((SELECT {position} FROM override_rules), ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)"
        ),
        params![
            input.rule_type.as_str(),
            input.payload,
            kind,
            name,
            node_id,
            smart_id,
            input.no_resolve,
            input.enabled
        ],
    )?;
    Ok(tx.last_insert_rowid())
}

pub fn update_rule(tx: &Transaction<'_>, id: i64, input: &RuleInput) -> AppResult<()> {
    let (kind, name, node_id, smart_id) = target_columns(&input.target);
    let changed = tx.execute(
        "UPDATE override_rules
         SET type = ?2, payload = ?3, target_kind = ?4, target_name = ?5, target_node_id = ?6,
             target_smart_id = ?7, no_resolve = ?8, enabled = ?9
         WHERE id = ?1",
        params![
            id,
            input.rule_type.as_str(),
            input.payload,
            kind,
            name,
            node_id,
            smart_id,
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

/// 把规则移到 `index`（0 起；超出范围就夹到两端），其余规则保持相对顺序。拖拽排序一次跨好几格时用它，
/// 一个事务、一次编译；逐格调用 `move_rule` 会触发好几次编译。
pub fn move_rule_to(tx: &Transaction<'_>, id: i64, index: usize) -> AppResult<()> {
    let mut ids: Vec<i64> = {
        let mut stmt = tx.prepare("SELECT id FROM override_rules ORDER BY position, id")?;
        let rows = stmt.query_map([], |row| row.get(0))?;
        rows.collect::<Result<_, _>>()?
    };
    let Some(from) = ids.iter().position(|x| *x == id) else {
        return Err(invalid("要移动的规则不存在，可能已被删除"));
    };
    let moved = ids.remove(from);
    ids.insert(index.min(ids.len()), moved);
    let mut set = tx.prepare("UPDATE override_rules SET position = ?2 WHERE id = ?1")?;
    for (position, id) in ids.iter().enumerate() {
        set.execute(params![id, position as i64])?;
    }
    Ok(())
}

// ---- 智能组 ----

/// 全部智能组，按 id 排序；手选节点按选中的先后。
pub fn smart_groups(conn: &Connection) -> AppResult<Vec<SmartGroup>> {
    let mut picked: HashMap<i64, Vec<PoolNode>> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT group_id, node_id, node_name FROM smart_group_nodes ORDER BY group_id, rowid",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        for row in rows {
            let (group_id, id, name) = row?;
            picked
                .entry(group_id)
                .or_default()
                .push(PoolNode { id, name });
        }
    }
    let mut stmt = conn.prepare(
        "SELECT id, name, pool_kind, region, probe_url, failover_only FROM smart_groups ORDER BY id",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, Option<String>>(4)?,
            row.get::<_, bool>(5)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (id, name, pool_kind, region, probe_url, failover_only) = row?;
        let pool = match pool_kind.as_str() {
            "region" => Pool::Region {
                code: region
                    .ok_or_else(|| AppError::Internal("按地区的智能组缺少地区代码".into()))?,
            },
            "nodes" => Pool::Nodes {
                nodes: picked.remove(&id).unwrap_or_default(),
            },
            other => {
                return Err(AppError::Internal(format!(
                    "未知的智能组节点池类型：{other}"
                )));
            }
        };
        out.push(SmartGroup {
            id,
            input: SmartGroupInput {
                name,
                pool,
                probe_url,
                failover_only,
            },
        });
    }
    Ok(out)
}

/// 表上有 UNIQUE 兜底，这里先查一遍是为了给出能看懂的提示，而不是一句「数据库错误」。
fn ensure_smart_name_free(tx: &Transaction<'_>, name: &str, except: Option<i64>) -> AppResult<()> {
    let taken: bool = tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM smart_groups WHERE name = ?1 AND id IS NOT ?2)",
        params![name, except],
        |row| row.get(0),
    )?;
    if taken {
        return Err(invalid(format!("已经有一个叫「{name}」的智能组")));
    }
    Ok(())
}

fn pool_columns(pool: &Pool) -> (&'static str, Option<&str>) {
    match pool {
        Pool::Region { code } => ("region", Some(code)),
        Pool::Nodes { .. } => ("nodes", None),
    }
}

fn insert_pool_nodes(tx: &Transaction<'_>, id: i64, pool: &Pool) -> AppResult<()> {
    let Pool::Nodes { nodes } = pool else {
        return Ok(());
    };
    let mut stmt = tx.prepare(
        "INSERT INTO smart_group_nodes (group_id, node_id, node_name) VALUES (?1, ?2, ?3)",
    )?;
    for node in nodes {
        stmt.execute(params![id, node.id, node.name])?;
    }
    Ok(())
}

pub fn insert_smart_group(tx: &Transaction<'_>, input: &SmartGroupInput) -> AppResult<i64> {
    ensure_smart_name_free(tx, &input.name, None)?;
    let (pool_kind, region) = pool_columns(&input.pool);
    tx.execute(
        "INSERT INTO smart_groups (name, pool_kind, region, probe_url, failover_only)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            input.name,
            pool_kind,
            region,
            input.probe_url,
            input.failover_only
        ],
    )?;
    let id = tx.last_insert_rowid();
    insert_pool_nodes(tx, id, &input.pool)?;
    Ok(id)
}

/// 整体替换定义。改名时把按组名记的切换记录和规则里的名称快照一起改掉：
/// 规则本身按 id 引用不会失效，快照只是为了智能组被删后界面还显示得出最后的名字。
pub fn update_smart_group(tx: &Transaction<'_>, id: i64, input: &SmartGroupInput) -> AppResult<()> {
    let old_name: Option<String> = tx
        .query_row("SELECT name FROM smart_groups WHERE id = ?1", [id], |row| {
            row.get(0)
        })
        .optional()?;
    let Some(old_name) = old_name else {
        return Err(invalid("智能组不存在，可能已被删除"));
    };
    ensure_smart_name_free(tx, &input.name, Some(id))?;
    let (pool_kind, region) = pool_columns(&input.pool);
    tx.execute(
        "UPDATE smart_groups
         SET name = ?2, pool_kind = ?3, region = ?4, probe_url = ?5, failover_only = ?6
         WHERE id = ?1",
        params![
            id,
            input.name,
            pool_kind,
            region,
            input.probe_url,
            input.failover_only
        ],
    )?;
    tx.execute("DELETE FROM smart_group_nodes WHERE group_id = ?1", [id])?;
    insert_pool_nodes(tx, id, &input.pool)?;
    if old_name != input.name {
        tx.execute(
            "UPDATE switch_events SET group_name = ?2 WHERE group_name = ?1",
            params![old_name, input.name],
        )?;
        tx.execute(
            "UPDATE override_rules SET target_name = ?2
             WHERE target_kind = 'smart' AND target_smart_id = ?1",
            params![id, input.name],
        )?;
    }
    Ok(())
}

/// 指向它的覆盖规则不删：和其他目标一样，等编译期标记「目标不存在」。
pub fn delete_smart_group(tx: &Transaction<'_>, id: i64) -> AppResult<()> {
    tx.execute("DELETE FROM smart_groups WHERE id = ?1", [id])?;
    Ok(())
}

// ---- 链式代理前置 ----

/// 用户给落地节点设的全部前置，按节点 id 排序。
pub fn node_fronts(conn: &Connection) -> AppResult<Vec<NodeFront>> {
    let mut stmt = conn.prepare(
        "SELECT node_id, node_name, target_kind, target_name, target_node_id, target_smart_id
         FROM node_fronts ORDER BY node_id",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, Option<i64>>(4)?,
            row.get::<_, Option<i64>>(5)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (node_id, node_name, kind, name, target_node_id, target_smart_id) = row?;
        out.push(NodeFront {
            node_id,
            node_name,
            target: target_from_row(&kind, name, target_node_id, target_smart_id)?,
        });
    }
    Ok(out)
}

/// 「这行设置会按名称快照兜底」的条件：落地 id 已不在启用的订阅里。与编译期 chain.rs 的找回规则一致，
/// 保存和清除按它删掉会兜底落到同一个节点上的旧行，否则旧行会在清除后按名字把前置带回来。
const FALLBACK_ROW: &str = "node_id NOT IN (
    SELECT n.id FROM nodes n JOIN subscriptions s ON s.id = n.subscription_id WHERE s.enabled = 1
)";

/// 覆盖同一个落地的前置，订阅更新后名称快照也跟着刷新。
pub fn set_node_front(tx: &Transaction<'_>, front: &NodeFront) -> AppResult<()> {
    let (kind, name, target_node_id, target_smart_id) = target_columns(&front.target);
    tx.execute(
        &format!(
            "DELETE FROM node_fronts WHERE node_id <> ?1 AND node_name = ?2 AND {FALLBACK_ROW}"
        ),
        params![front.node_id, front.node_name],
    )?;
    tx.execute(
        "INSERT INTO node_fronts (node_id, node_name, target_kind, target_name, target_node_id, target_smart_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT (node_id) DO UPDATE SET
             node_name = excluded.node_name,
             target_kind = excluded.target_kind,
             target_name = excluded.target_name,
             target_node_id = excluded.target_node_id,
             target_smart_id = excluded.target_smart_id",
        params![front.node_id, front.node_name, kind, name, target_node_id, target_smart_id],
    )?;
    Ok(())
}

/// 清掉用户设置；节点有订阅自带的前置时，下一次编译就会恢复到它。
/// 界面给的是节点当前的 id，按名称快照兜底落到它身上的那行主键是旧 id，要一并删掉。
/// 落地已不在库里时（视图给的就是那行的主键）子查询为 NULL，只按 id 删
pub fn delete_node_front(tx: &Transaction<'_>, node_id: i64) -> AppResult<()> {
    tx.execute(
        &format!(
            "DELETE FROM node_fronts
             WHERE node_id = ?1
                OR (node_name = (SELECT name FROM nodes WHERE id = ?1) AND {FALLBACK_ROW})"
        ),
        [node_id],
    )?;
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
            Target::Smart {
                id: 3,
                name: "美国稳定".into(),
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
            target_from_row("nowhere", None, None, None),
            Err(AppError::Internal(message)) if message.contains("nowhere")
        ));
        assert!(matches!(
            target_from_row("group", None, None, None),
            Err(AppError::Internal(message)) if message.contains("目标组")
        ));
        assert!(matches!(
            target_from_row("node", Some("x".into()), None, None),
            Err(AppError::Internal(message)) if message.contains("节点目标")
        ));
        // 节点 id 列不能冒充智能组 id
        assert!(matches!(
            target_from_row("smart", Some("x".into()), Some(1), None),
            Err(AppError::Internal(message)) if message.contains("智能组目标")
        ));
    }

    #[test]
    fn move_to_jumps_several_places_and_clamps() {
        let c = conn();
        let ids: Vec<i64> = (0..4)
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
        with_tx(&c, |tx| move_rule_to(tx, ids[3], 0)).expect("to top");
        assert_eq!(order(&c), [ids[3], ids[0], ids[1], ids[2]]);
        with_tx(&c, |tx| move_rule_to(tx, ids[3], 2)).expect("down two");
        assert_eq!(order(&c), [ids[0], ids[1], ids[3], ids[2]]);
        with_tx(&c, |tx| move_rule_to(tx, ids[0], 99)).expect("clamped to bottom");
        assert_eq!(order(&c), [ids[1], ids[3], ids[2], ids[0]]);
        assert!(with_tx(&c, |tx| move_rule_to(tx, 999, 0)).is_err());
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

    fn smart(name: &str, pool: Pool) -> SmartGroupInput {
        SmartGroupInput {
            name: name.into(),
            pool,
            probe_url: None,
            failover_only: false,
        }
    }

    fn picked(nodes: &[(i64, &str)]) -> Pool {
        Pool::Nodes {
            nodes: nodes
                .iter()
                .map(|(id, name)| PoolNode {
                    id: *id,
                    name: (*name).into(),
                })
                .collect(),
        }
    }

    #[test]
    fn smart_groups_round_trip_both_pool_kinds() {
        let c = conn();
        let region = SmartGroupInput {
            probe_url: Some("https://example.com/204".into()),
            failover_only: true,
            ..smart("美国稳定", Pool::Region { code: "US".into() })
        };
        // 手选节点保持选中的先后，不按 id 排
        let nodes = smart("手选", picked(&[(9, "日本 01"), (4, "香港 01")]));
        let a = with_tx(&c, |tx| insert_smart_group(tx, &region)).expect("region");
        let b = with_tx(&c, |tx| insert_smart_group(tx, &nodes)).expect("nodes");
        assert_eq!(
            smart_groups(&c).expect("list"),
            [
                SmartGroup {
                    id: a,
                    input: region
                },
                SmartGroup {
                    id: b,
                    input: nodes
                }
            ]
        );
    }

    #[test]
    fn smart_group_names_are_unique_with_a_readable_error() {
        let c = conn();
        let region = || Pool::Region { code: "US".into() };
        let a = with_tx(&c, |tx| insert_smart_group(tx, &smart("甲", region()))).expect("a");
        let b = with_tx(&c, |tx| insert_smart_group(tx, &smart("乙", region()))).expect("b");
        let err = with_tx(&c, |tx| insert_smart_group(tx, &smart("甲", region())))
            .expect_err("duplicate insert");
        assert!(
            matches!(&err, AppError::Compiler(m) if m.contains("已经有一个叫「甲」的智能组")),
            "{err}"
        );
        assert!(with_tx(&c, |tx| update_smart_group(tx, b, &smart("甲", region()))).is_err());
        // 不改名的保存不能被自己的名字挡住
        with_tx(&c, |tx| update_smart_group(tx, a, &smart("甲", region()))).expect("same name");
        assert!(with_tx(&c, |tx| update_smart_group(tx, 999, &smart("丙", region()))).is_err());
    }

    #[test]
    fn updating_smart_group_replaces_pool_and_rename_follows_history() {
        let c = conn();
        let id = with_tx(&c, |tx| {
            insert_smart_group(
                tx,
                &smart("旧名", picked(&[(4, "香港 01"), (9, "日本 01")])),
            )
        })
        .expect("insert");
        let rule_id = with_tx(&c, |tx| {
            insert_rule(
                tx,
                &rule(Target::Smart {
                    id,
                    name: "旧名".into(),
                }),
            )
        })
        .expect("rule");
        c.execute_batch(
            "INSERT INTO switch_events (group_name, switched_at, to_node, reason, snapshot) VALUES
                 ('旧名', 1, 'a', 'initial', '{}'), ('别的组', 2, 'b', 'initial', '{}');",
        )
        .expect("events");

        let next = smart("新名", picked(&[(9, "日本 01")]));
        with_tx(&c, |tx| update_smart_group(tx, id, &next)).expect("update");

        assert_eq!(
            smart_groups(&c).expect("list"),
            [SmartGroup { id, input: next }]
        );
        let events: Vec<String> = c
            .prepare("SELECT group_name FROM switch_events ORDER BY switched_at")
            .expect("prepare")
            .query_map([], |row| row.get(0))
            .expect("query")
            .collect::<Result<_, _>>()
            .expect("rows");
        assert_eq!(events, ["新名", "别的组"], "切换记录跟着改名走");
        let saved = rules(&c).expect("rules");
        assert_eq!(
            saved
                .iter()
                .find(|r| r.id == rule_id)
                .expect("rule")
                .input
                .target,
            Target::Smart {
                id,
                name: "新名".into()
            }
        );

        // 改成按地区后，手选节点要清掉
        with_tx(&c, |tx| {
            update_smart_group(tx, id, &smart("新名", Pool::Region { code: "JP".into() }))
        })
        .expect("to region");
        let left: i64 = c
            .query_row("SELECT count(*) FROM smart_group_nodes", [], |r| r.get(0))
            .expect("count");
        assert_eq!(left, 0);
    }

    #[test]
    fn deleting_smart_group_keeps_rules_pointing_at_it() {
        let c = conn();
        let id = with_tx(&c, |tx| {
            insert_smart_group(tx, &smart("手选", picked(&[(4, "香港 01")])))
        })
        .expect("insert");
        with_tx(&c, |tx| {
            insert_rule(
                tx,
                &rule(Target::Smart {
                    id,
                    name: "手选".into(),
                }),
            )
        })
        .expect("rule");
        with_tx(&c, |tx| delete_smart_group(tx, id)).expect("delete");
        assert!(smart_groups(&c).expect("list").is_empty());
        let left: i64 = c
            .query_row("SELECT count(*) FROM smart_group_nodes", [], |r| r.get(0))
            .expect("count");
        assert_eq!(left, 0, "手选节点随智能组级联删除");
        assert_eq!(rules(&c).expect("rules").len(), 1);
    }

    #[test]
    fn node_fronts_round_trip_upsert_and_delete() {
        let c = conn();
        let targets = [
            Target::Group {
                name: "节点选择".into(),
            },
            Target::Node {
                id: 7,
                name: "香港 01".into(),
            },
            Target::Smart {
                id: 3,
                name: "美国稳定".into(),
            },
        ];
        for (index, target) in targets.into_iter().enumerate() {
            let node_id = index as i64 + 1;
            with_tx(&c, |tx| {
                set_node_front(
                    tx,
                    &NodeFront {
                        node_id,
                        node_name: format!("落地 {node_id}"),
                        target: target.clone(),
                    },
                )
            })
            .expect("set");
            let list = node_fronts(&c).expect("list");
            let saved = list.iter().find(|f| f.node_id == node_id).expect("saved");
            assert_eq!(saved.target, target);
        }

        // 同一个落地再设一次是覆盖，不是插入第二行
        with_tx(&c, |tx| {
            set_node_front(
                tx,
                &NodeFront {
                    node_id: 1,
                    node_name: "落地改名了".into(),
                    target: Target::Group {
                        name: "自动选择".into(),
                    },
                },
            )
        })
        .expect("upsert");
        let list = node_fronts(&c).expect("list");
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].node_name, "落地改名了");
        assert_eq!(
            list[0].target,
            Target::Group {
                name: "自动选择".into()
            }
        );

        with_tx(&c, |tx| delete_node_front(tx, 2)).expect("delete");
        let list = node_fronts(&c).expect("list");
        assert_eq!(list.len(), 2);
        assert!(list.iter().all(|f| f.node_id != 2));
        // 删不存在的行不报错（重复清除）
        with_tx(&c, |tx| delete_node_front(tx, 99)).expect("delete missing");
    }

    #[test]
    fn node_fronts_fallen_back_by_name_are_cleared_and_replaced() {
        let c = conn();
        // 节点 L 现在的 id 是 2；库里那行前置是它换 id 之前（99）存的，编译期按名称快照落到它身上。
        // 节点 5 改名前也叫 L，它那行按 id 生效，不能被误删
        c.execute_batch(
            "INSERT INTO subscriptions (id, name, kind, user_agent, interval_min, enabled) VALUES
                 (1, 'a', 'local', 'x', 0, 1);
             INSERT INTO nodes (id, subscription_id, origin_name, origin_seq, position, name, type, server, port, region, raw) VALUES
                 (1, 1, 'F', 1, 0, 'F', 'ss', 'h', 1, NULL, '{\"name\":\"F\"}'),
                 (2, 1, 'L', 1, 1, 'L', 'ss', 'h', 1, NULL, '{\"name\":\"L\"}'),
                 (5, 1, 'L', 2, 2, 'L #2', 'ss', 'h', 1, NULL, '{\"name\":\"L #2\"}');",
        )
        .expect("seed");
        let front = |node_id: i64, node_name: &str| NodeFront {
            node_id,
            node_name: node_name.into(),
            target: Target::Node {
                id: 1,
                name: "F".into(),
            },
        };
        // 直接写库造出旧状态：两行的名称快照都是 L，set_node_front 会把它们当成残留清掉
        let seed = |c: &Connection| {
            c.execute_batch(
                "DELETE FROM node_fronts;
                 INSERT INTO node_fronts (node_id, node_name, target_kind, target_name, target_node_id) VALUES
                     (99, 'L', 'node', 'F', 1),
                     (5, 'L', 'node', 'F', 1);",
            )
            .expect("seed fronts");
        };
        let ids = |c: &Connection| -> Vec<i64> {
            node_fronts(c)
                .expect("list")
                .iter()
                .map(|f| f.node_id)
                .collect()
        };

        // 界面按当前 id 2 清除：按名称兜底的旧行 99 一起删掉，节点 5 的行留着
        seed(&c);
        with_tx(&c, |tx| delete_node_front(tx, 2)).expect("clear");
        assert_eq!(ids(&c), [5]);

        // 按当前 id 重新保存：旧行 99 被替换掉，不会在之后清除时按名字复活
        seed(&c);
        with_tx(&c, |tx| set_node_front(tx, &front(2, "L"))).expect("set");
        assert_eq!(ids(&c), [2, 5]);
        with_tx(&c, |tx| delete_node_front(tx, 2)).expect("clear");
        assert_eq!(ids(&c), [5]);
    }

    #[test]
    fn node_fronts_reject_direct_and_unknown_kind() {
        let c = conn();
        // CHECK 约束拦住 direct / reject：内置出站不能当前置目标；未知种类同样拦在写入时
        let insert = |kind: &str| {
            c.execute(
                "INSERT INTO node_fronts (node_id, node_name, target_kind) VALUES (1, 'L', ?1)",
                [kind],
            )
        };
        assert!(insert("direct").is_err());
        assert!(insert("reject").is_err());
        assert!(insert("nodes").is_err());
        // 万一将来放宽约束让未知种类落到库里，读的时候报内部错误，不 panic、不静默丢掉
        assert!(matches!(
            target_from_row("nodes", None, None, None),
            Err(AppError::Internal(message)) if message.contains("nodes")
        ));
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
