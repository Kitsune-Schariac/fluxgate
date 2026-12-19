//! 订阅与节点的表读写（本任务 design.md §2）。只做本地 SQL，调用方持 DB 锁调用，锁内不做网络 IO。

use std::collections::{HashMap, HashSet};

use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::fetch::UserInfo;
use super::parse::{self, Parsed};
use super::region;
use crate::error::{AppError, AppResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Remote,
    Local,
}

impl Kind {
    fn as_str(self) -> &'static str {
        match self {
            Kind::Remote => "remote",
            Kind::Local => "local",
        }
    }
}

/// 订阅列表项，直接序列化给前端。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionView {
    pub id: i64,
    pub name: String,
    pub kind: Kind,
    pub url: Option<String>,
    pub user_agent: String,
    pub via_proxy: bool,
    pub interval_min: i64,
    pub enabled: bool,
    pub updated_at: Option<i64>,
    pub attempted_at: Option<i64>,
    pub last_error: Option<String>,
    pub upload: Option<i64>,
    pub download: Option<i64>,
    pub total: Option<i64>,
    pub expire_at: Option<i64>,
    pub skipped: i64,
    pub filtered: i64,
    pub node_count: i64,
    /// 是否保存了完整 Clash/mihomo 配置
    pub has_config: bool,
    /// 由管理器填写：是否有更新正在进行
    pub updating: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeView {
    pub id: i64,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub region: Option<String>,
    pub subscription_id: i64,
    pub subscription_name: String,
}

pub struct NewSubscription<'a> {
    pub name: &'a str,
    pub kind: Kind,
    pub url: Option<&'a str>,
    pub user_agent: &'a str,
    pub via_proxy: bool,
    pub interval_min: i64,
}

/// 编辑订阅时允许改的字段，None 表示不改。合法性由调用方先校验。
#[derive(Debug, Default)]
pub struct Edit<'a> {
    pub name: Option<&'a str>,
    pub url: Option<&'a str>,
    pub user_agent: Option<&'a str>,
    pub via_proxy: Option<bool>,
    pub interval_min: Option<i64>,
    pub enabled: Option<bool>,
}

/// 调度器需要的最小信息。
pub struct DueInfo {
    pub id: i64,
    pub interval_min: i64,
    pub attempted_at: Option<i64>,
    pub failed: bool,
}

const SELECT_SUBSCRIPTION: &str = "SELECT s.id, s.name, s.kind, s.url, s.user_agent, s.via_proxy, s.interval_min,
        s.enabled, s.updated_at, s.attempted_at, s.last_error, s.upload, s.download, s.total, s.expire_at,
        s.skipped, s.filtered, s.source_config IS NOT NULL,
        (SELECT count(*) FROM nodes n WHERE n.subscription_id = s.id)
     FROM subscriptions s";

fn subscription_from_row(row: &Row<'_>) -> rusqlite::Result<SubscriptionView> {
    let kind: String = row.get(2)?;
    Ok(SubscriptionView {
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
        updated_at: row.get(8)?,
        attempted_at: row.get(9)?,
        last_error: row.get(10)?,
        upload: row.get(11)?,
        download: row.get(12)?,
        total: row.get(13)?,
        expire_at: row.get(14)?,
        skipped: row.get(15)?,
        filtered: row.get(16)?,
        has_config: row.get(17)?,
        node_count: row.get(18)?,
        updating: false,
    })
}

pub fn list(conn: &Connection) -> AppResult<Vec<SubscriptionView>> {
    let mut stmt = conn.prepare(&format!("{SELECT_SUBSCRIPTION} ORDER BY s.id"))?;
    let rows = stmt.query_map([], subscription_from_row)?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub fn get(conn: &Connection, id: i64) -> AppResult<SubscriptionView> {
    conn.query_row(
        &format!("{SELECT_SUBSCRIPTION} WHERE s.id = ?1"),
        [id],
        subscription_from_row,
    )
    .optional()?
    .ok_or_else(|| AppError::Subscription("订阅不存在，可能已被删除".into()))
}

/// 选底用的主订阅：指定的 id 存在且启用就用它，否则回退到 id 最小的启用订阅。
/// 回退结果不写回设置，所以删掉主订阅不需要额外处理。
pub struct MainSubscription {
    pub id: i64,
    pub name: String,
    /// 保存的完整配置；纯节点订阅为 None
    pub config: Option<Map<String, Value>>,
}

pub fn main_subscription(
    conn: &Connection,
    preferred: Option<i64>,
) -> AppResult<Option<MainSubscription>> {
    let row: Option<(i64, String, Option<String>)> = conn
        .query_row(
            // preferred 不存在或已停用时为 NULL，排序后自然落到 id 最小的启用订阅
            "SELECT id, name, source_config FROM subscriptions
             WHERE enabled = 1
             ORDER BY (id = ?1) DESC, id
             LIMIT 1",
            [preferred.unwrap_or(-1)],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    row.map(|(id, name, raw)| {
        let config = raw
            .map(|raw| match serde_json::from_str::<Value>(&raw) {
                Ok(Value::Object(map)) => Ok(map),
                Ok(_) => Err(AppError::Internal("订阅完整配置不是对象".into())),
                Err(e) => Err(AppError::Internal(format!("订阅完整配置损坏：{e}"))),
            })
            .transpose()?;
        Ok(MainSubscription { id, name, config })
    })
    .transpose()
}
pub fn nodes(conn: &Connection) -> AppResult<Vec<NodeView>> {
    let mut stmt = conn.prepare(
        "SELECT n.id, n.name, n.type, n.region, s.id, s.name
         FROM nodes n JOIN subscriptions s ON s.id = n.subscription_id
         ORDER BY s.id, n.position",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(NodeView {
            id: row.get(0)?,
            name: row.get(1)?,
            kind: row.get(2)?,
            region: row.get(3)?,
            subscription_id: row.get(4)?,
            subscription_name: row.get(5)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub fn due_candidates(conn: &Connection) -> AppResult<Vec<DueInfo>> {
    let mut stmt = conn.prepare(
        "SELECT id, interval_min, attempted_at, last_error IS NOT NULL FROM subscriptions
         WHERE enabled = 1 AND kind = 'remote' AND interval_min > 0",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(DueInfo {
            id: row.get(0)?,
            interval_min: row.get(1)?,
            attempted_at: row.get(2)?,
            failed: row.get(3)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub fn insert(tx: &Transaction<'_>, new: &NewSubscription<'_>) -> AppResult<i64> {
    tx.execute(
        "INSERT INTO subscriptions (name, kind, url, user_agent, via_proxy, interval_min)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            new.name,
            new.kind.as_str(),
            new.url,
            new.user_agent,
            new.via_proxy,
            new.interval_min
        ],
    )?;
    Ok(tx.last_insert_rowid())
}

/// 一次成功更新的全部落库：节点 upsert、删除消失的节点、全局重名重算、订阅状态。
pub fn save_success(
    tx: &Transaction<'_>,
    id: i64,
    parsed: &Parsed,
    userinfo: Option<&UserInfo>,
    now: i64,
) -> AppResult<()> {
    let existing: HashSet<i64> = {
        let mut stmt = tx.prepare("SELECT id FROM nodes WHERE subscription_id = ?1")?;
        let ids = stmt.query_map([id], |row| row.get(0))?;
        ids.collect::<Result<_, _>>()?
    };

    let mut kept = HashSet::with_capacity(parsed.proxies.len());
    let mut seq_of: HashMap<&str, i64> = HashMap::new();
    {
        // 新行先用临时名插入（含 \0，订阅里不可能出现），最终名由 rename_all 统一分配，避免和现有名字撞 UNIQUE
        let mut upsert = tx.prepare(
            "INSERT INTO nodes (subscription_id, origin_name, origin_seq, position, name, type, server, port, region, raw)
             VALUES (?1, ?2, ?3, ?4, char(0) || ?1 || char(0) || ?2 || char(0) || ?3, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT (subscription_id, origin_name, origin_seq) DO UPDATE SET
                 position = excluded.position, type = excluded.type, server = excluded.server,
                 port = excluded.port, region = excluded.region, raw = excluded.raw
             RETURNING id",
        )?;
        for (position, proxy) in parsed.proxies.iter().enumerate() {
            let name = str_field(proxy, "name");
            let seq = seq_of.entry(name).or_insert(0);
            *seq += 1;
            let raw =
                serde_json::to_string(proxy).map_err(|e| AppError::Internal(e.to_string()))?;
            let node_id: i64 = upsert.query_row(
                params![
                    id,
                    name,
                    *seq,
                    position as i64,
                    str_field(proxy, "type"),
                    str_field(proxy, "server"),
                    parse::port_of(proxy).unwrap_or_default(),
                    region::detect(name),
                    raw
                ],
                |row| row.get(0),
            )?;
            kept.insert(node_id);
        }
    }
    let mut delete = tx.prepare("DELETE FROM nodes WHERE id = ?1")?;
    for gone in existing.difference(&kept) {
        delete.execute([gone])?;
    }

    rename_all(tx)?;

    let info = userinfo.copied().unwrap_or_default();
    let source_config = parsed
        .source_config
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|e| AppError::Internal(e.to_string()))?;
    tx.execute(
        "UPDATE subscriptions SET updated_at = ?2, attempted_at = ?2, last_error = NULL,
             upload = ?3, download = ?4, total = ?5, expire_at = ?6, skipped = ?7, filtered = ?8,
             source_config = ?9
         WHERE id = ?1",
        params![
            id,
            now,
            info.upload,
            info.download,
            info.total,
            info.expire,
            parsed.skipped,
            parsed.filtered,
            source_config
        ],
    )?;
    // 导入时写下的负数占位 id 在节点到位后按名称接回真实 id。没有占位行时只是几条走不到行的 UPDATE；
    // 放在这里，最后一个启用订阅加载成功的那次调用满足 reattach 的前置条件，一次性接回，不需要额外调度
    crate::transfer::reattach(tx)?;
    Ok(())
}

pub fn record_failure(conn: &Connection, id: i64, error: &str, now: i64) -> AppResult<()> {
    conn.execute(
        "UPDATE subscriptions SET attempted_at = ?2, last_error = ?3 WHERE id = ?1",
        params![id, now, error],
    )?;
    Ok(())
}

pub fn edit(tx: &Transaction<'_>, id: i64, edit: &Edit<'_>) -> AppResult<()> {
    if let Some(v) = edit.name {
        tx.execute(
            "UPDATE subscriptions SET name = ?2 WHERE id = ?1",
            params![id, v],
        )?;
    }
    if let Some(v) = edit.url {
        tx.execute(
            "UPDATE subscriptions SET url = ?2 WHERE id = ?1",
            params![id, v],
        )?;
    }
    if let Some(v) = edit.user_agent {
        tx.execute(
            "UPDATE subscriptions SET user_agent = ?2 WHERE id = ?1",
            params![id, v],
        )?;
    }
    if let Some(v) = edit.via_proxy {
        tx.execute(
            "UPDATE subscriptions SET via_proxy = ?2 WHERE id = ?1",
            params![id, v],
        )?;
    }
    if let Some(v) = edit.interval_min {
        tx.execute(
            "UPDATE subscriptions SET interval_min = ?2 WHERE id = ?1",
            params![id, v],
        )?;
    }
    if let Some(v) = edit.enabled {
        tx.execute(
            "UPDATE subscriptions SET enabled = ?2 WHERE id = ?1",
            params![id, v],
        )?;
    }
    // 订阅名参与跨订阅重名后缀（「名称 · 订阅名」）
    if edit.name.is_some() {
        rename_all(tx)?;
    }
    Ok(())
}

pub fn delete(tx: &Transaction<'_>, id: i64) -> AppResult<()> {
    // 节点靠外键级联删除；删除后其他订阅的节点可能拿回不带后缀的原名
    tx.execute("DELETE FROM subscriptions WHERE id = ?1", [id])?;
    rename_all(tx)
}

/// 全局重名重算（老大 2026-11-08 定的规则，design.md §2）：
/// 订阅按添加顺序、订阅内按位置遍历；同订阅内第 k 个同名加「 #k」；被更早的节点占用时加「 · 订阅名」，仍冲突再加序号。
fn rename_all(tx: &Transaction<'_>) -> AppResult<()> {
    let rows: Vec<(i64, String, String, i64, String)> = {
        let mut stmt = tx.prepare(
            "SELECT n.id, s.name, n.origin_name, n.origin_seq, n.name
             FROM nodes n JOIN subscriptions s ON s.id = n.subscription_id
             ORDER BY s.id, n.position",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
            ))
        })?;
        rows.collect::<Result<_, _>>()?
    };

    let mut taken: HashSet<String> = HashSet::with_capacity(rows.len());
    let mut changes = Vec::new();
    for (id, sub_name, origin, seq, current) in rows {
        let base = if seq >= 2 {
            format!("{origin} #{seq}")
        } else {
            origin
        };
        let mut name = base.clone();
        if taken.contains(&name) {
            name = format!("{base} · {sub_name}");
            let mut k = 2;
            while taken.contains(&name) {
                name = format!("{base} · {sub_name} #{k}");
                k += 1;
            }
        }
        if name != current {
            changes.push((id, name.clone()));
        }
        taken.insert(name);
    }

    // 两步写：先全部挪到临时名，再写最终名，避免交换名字时中途撞 UNIQUE
    {
        let mut park = tx.prepare("UPDATE nodes SET name = char(0) || id WHERE id = ?1")?;
        for (id, _) in &changes {
            park.execute([id])?;
        }
        let mut set = tx.prepare("UPDATE nodes SET name = ?2 WHERE id = ?1")?;
        for (id, name) in &changes {
            set.execute(params![id, name])?;
        }
    }
    // raw 里的 name 始终与最终名一致，编译器拿出来就能直接放进 mihomo 配置
    tx.execute(
        "UPDATE nodes SET raw = json_set(raw, '$.name', name)
         WHERE json_extract(raw, '$.name') IS NOT name",
        [],
    )?;
    Ok(())
}

fn str_field<'a>(proxy: &'a Map<String, Value>, key: &str) -> &'a str {
    proxy.get(key).and_then(Value::as_str).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;
    use serde_json::json;

    fn conn() -> Connection {
        let mut conn = Connection::open_in_memory().expect("memory db");
        conn.pragma_update(None, "foreign_keys", "ON").expect("fk");
        db::migrate(&mut conn).expect("migrate");
        conn
    }

    fn add(conn: &mut Connection, name: &str) -> i64 {
        let tx = conn.transaction().expect("tx");
        let id = insert(
            &tx,
            &NewSubscription {
                name,
                kind: Kind::Remote,
                url: Some("https://example.com/sub"),
                user_agent: "clash.meta",
                via_proxy: false,
                interval_min: 1440,
            },
        )
        .expect("insert");
        tx.commit().expect("commit");
        id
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
            skipped: 1,
            filtered: 2,
        }
    }

    fn save(conn: &mut Connection, id: i64, names: &[&str]) {
        let tx = conn.transaction().expect("tx");
        save_success(&tx, id, &parsed(names), None, 100).expect("save");
        tx.commit().expect("commit");
    }

    /// (id, name, raw.name, region)
    fn rows(conn: &Connection, sub: i64) -> Vec<(i64, String, String, Option<String>)> {
        let mut stmt = conn
            .prepare(
                "SELECT id, name, json_extract(raw, '$.name'), region FROM nodes
                 WHERE subscription_id = ?1 ORDER BY position",
            )
            .expect("prepare");
        stmt.query_map([sub], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .expect("query")
            .collect::<Result<_, _>>()
            .expect("rows")
    }

    fn names(conn: &Connection, sub: i64) -> Vec<String> {
        rows(conn, sub).into_iter().map(|r| r.1).collect()
    }

    #[test]
    fn update_keeps_ids_of_unchanged_nodes_and_removes_gone_ones() {
        let mut c = conn();
        let s = add(&mut c, "A");
        save(&mut c, s, &["香港 01", "日本 01", "美国 01"]);
        let before = rows(&c, s);

        save(&mut c, s, &["日本 01", "新加坡 01", "香港 01"]);
        let after = rows(&c, s);

        let id_of = |rows: &[(i64, String, String, Option<String>)], name: &str| {
            rows.iter().find(|r| r.1 == name).map(|r| r.0)
        };
        assert_eq!(id_of(&after, "香港 01"), id_of(&before, "香港 01"));
        assert_eq!(id_of(&after, "日本 01"), id_of(&before, "日本 01"));
        assert_eq!(id_of(&after, "美国 01"), None);
        assert_eq!(names(&c, s), ["日本 01", "新加坡 01", "香港 01"]);
        assert_eq!(after[1].3.as_deref(), Some("SG"));

        let view = get(&c, s).expect("get");
        assert_eq!(view.node_count, 3);
        assert_eq!((view.skipped, view.filtered), (1, 2));
        assert_eq!(view.updated_at, Some(100));
    }

    #[test]
    fn duplicates_within_and_across_subscriptions_get_suffixes() {
        let mut c = conn();
        let a = add(&mut c, "机场A");
        let b = add(&mut c, "机场B");
        save(&mut c, a, &["JP", "JP", "JP #2"]);
        save(&mut c, b, &["JP", "JP", "US"]);

        assert_eq!(names(&c, a), ["JP", "JP #2", "JP #2 · 机场A"]);
        assert_eq!(names(&c, b), ["JP · 机场B", "JP #2 · 机场B", "US"]);
        // raw 里的 name 跟着改
        for (_, name, raw_name, _) in rows(&c, a).into_iter().chain(rows(&c, b)) {
            assert_eq!(name, raw_name);
        }
    }

    #[test]
    fn deleting_earlier_subscription_frees_names_and_keeps_ids() {
        let mut c = conn();
        let a = add(&mut c, "A");
        let b = add(&mut c, "B");
        save(&mut c, a, &["JP"]);
        save(&mut c, b, &["JP"]);
        let b_id = rows(&c, b)[0].0;
        assert_eq!(names(&c, b), ["JP · B"]);

        let tx = c.transaction().expect("tx");
        delete(&tx, a).expect("delete");
        tx.commit().expect("commit");

        let after = rows(&c, b);
        assert_eq!(
            (after[0].0, after[0].1.as_str(), after[0].2.as_str()),
            (b_id, "JP", "JP")
        );
    }

    #[test]
    fn renaming_subscription_updates_suffixes() {
        let mut c = conn();
        let a = add(&mut c, "A");
        let b = add(&mut c, "B");
        save(&mut c, a, &["X"]);
        save(&mut c, b, &["X"]);

        let tx = c.transaction().expect("tx");
        edit(
            &tx,
            b,
            &Edit {
                name: Some("新名字"),
                ..Edit::default()
            },
        )
        .expect("edit");
        tx.commit().expect("commit");

        assert_eq!(names(&c, b), ["X · 新名字"]);
        assert_eq!(rows(&c, b)[0].2, "X · 新名字");
    }

    #[test]
    fn full_source_config_is_saved_and_exposed() {
        let mut c = conn();
        let s = add(&mut c, "A");
        let mut parsed = parsed(&["日本 01"]);
        parsed.source_config = Some(
            serde_json::from_value(json!({
                "proxies": [{ "name": "日本 01" }],
                "rules": ["MATCH,DIRECT"]
            }))
            .expect("config map"),
        );
        let tx = c.transaction().expect("tx");
        save_success(&tx, s, &parsed, None, 100).expect("save");
        tx.commit().expect("commit");

        assert!(get(&c, s).expect("view").has_config);
        let main = main_subscription(&c, Some(s)).expect("main").expect("some");
        assert_eq!((main.id, main.name.as_str()), (s, "A"));
        assert_eq!(main.config.expect("config")["rules"][0], "MATCH,DIRECT");
    }

    #[test]
    fn main_subscription_prefers_a_valid_id_and_falls_back_to_the_smallest() {
        let mut c = conn();
        let a = add(&mut c, "A");
        let b = add(&mut c, "B");
        let id_of = |conn: &Connection, preferred| {
            main_subscription(conn, preferred)
                .expect("main")
                .expect("some")
                .id
        };
        // 指定一个不存在的 id：回退到 id 最小的启用订阅
        assert_eq!(id_of(&c, Some(999)), a);
        assert_eq!(id_of(&c, None), a);
        assert_eq!(id_of(&c, Some(b)), b);
        // 指定的订阅停用后回退到另一个启用订阅
        let tx = c.transaction().expect("tx");
        edit(
            &tx,
            b,
            &Edit {
                enabled: Some(false),
                ..Edit::default()
            },
        )
        .expect("edit");
        tx.commit().expect("commit");
        assert_eq!(id_of(&c, Some(b)), a);
        // 全都停用就没有底
        c.execute("UPDATE subscriptions SET enabled = 0", [])
            .expect("disable");
        assert!(main_subscription(&c, None).expect("main").is_none());
    }

    #[test]
    fn failure_is_recorded_without_touching_nodes() {
        let mut c = conn();
        let s = add(&mut c, "A");
        save(&mut c, s, &["a", "b"]);
        let before = rows(&c, s);

        record_failure(&c, s, "服务器返回 HTTP 403", 200).expect("fail");

        assert_eq!(rows(&c, s), before);
        let view = get(&c, s).expect("get");
        assert_eq!(view.last_error.as_deref(), Some("服务器返回 HTTP 403"));
        assert_eq!((view.updated_at, view.attempted_at), (Some(100), Some(200)));

        // 下一次成功会清掉错误
        save(&mut c, s, &["a"]);
        assert_eq!(get(&c, s).expect("get").last_error, None);
    }

    #[test]
    fn userinfo_is_stored_and_cleared() {
        let mut c = conn();
        let s = add(&mut c, "A");
        let info = UserInfo {
            upload: Some(1),
            download: Some(2),
            total: Some(10),
            expire: Some(1_800_000_000),
        };
        let tx = c.transaction().expect("tx");
        save_success(&tx, s, &parsed(&["a"]), Some(&info), 1).expect("save");
        tx.commit().expect("commit");
        let v = get(&c, s).expect("get");
        assert_eq!(
            (v.upload, v.download, v.total, v.expire_at),
            (Some(1), Some(2), Some(10), Some(1_800_000_000))
        );

        save(&mut c, s, &["a"]);
        let v = get(&c, s).expect("get");
        assert_eq!((v.upload, v.total, v.expire_at), (None, None, None));
    }

    #[test]
    fn list_nodes_and_due_candidates() {
        let mut c = conn();
        let a = add(&mut c, "A");
        save(&mut c, a, &["🇯🇵 x"]);
        let nodes = nodes(&c).expect("nodes");
        assert_eq!(nodes.len(), 1);
        assert_eq!(nodes[0].region.as_deref(), Some("JP"));
        assert_eq!(nodes[0].subscription_name, "A");

        let due = due_candidates(&c).expect("due");
        assert_eq!(due.len(), 1);
        assert!(!due[0].failed);
        let tx = c.transaction().expect("tx");
        edit(
            &tx,
            a,
            &Edit {
                enabled: Some(false),
                ..Edit::default()
            },
        )
        .expect("edit");
        tx.commit().expect("commit");
        assert!(due_candidates(&c).expect("due").is_empty());
    }
}
