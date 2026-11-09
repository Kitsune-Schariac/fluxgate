//! `probe_samples` / `switch_events` 读写（迁移 v4）。调用方持有数据库锁，这里只做 SQL，不做 IO 之外的事。

use std::collections::HashMap;

use rusqlite::Connection;
use serde::Serialize;

use super::decide::Reason;
use super::metrics::Sample;
use crate::error::AppResult;

/// 样本保留 24 小时（PRD），切换记录保留 30 天（PRD 规划时补充）。
pub const SAMPLE_RETENTION_SECS: i64 = 24 * 3600;
pub const EVENT_RETENTION_SECS: i64 = 30 * 24 * 3600;

#[derive(Debug, Clone)]
pub struct PendingSample {
    pub node_id: i64,
    pub url: String,
    pub sample: Sample,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitchEvent {
    pub id: i64,
    pub switched_at: i64,
    pub from_node: Option<String>,
    pub to_node: String,
    pub reason: Reason,
    /// 切换当时的打分快照，原样返回给界面
    pub snapshot: serde_json::Value,
}

pub struct NewEvent<'a> {
    pub group_id: i64,
    pub switched_at: i64,
    pub from_node: Option<&'a str>,
    pub to_node: &'a str,
    pub reason: Reason,
    pub snapshot: &'a str,
}

/// 批量写入一个事务。主键冲突（同一单位同一秒）忽略：探测间隔下限 10 秒，只会在时钟回拨时出现。
pub fn insert_samples(conn: &Connection, samples: &[PendingSample]) -> AppResult<()> {
    if samples.is_empty() {
        return Ok(());
    }
    let tx = conn.unchecked_transaction()?;
    {
        let mut stmt = tx.prepare_cached(
            "INSERT OR IGNORE INTO probe_samples (node_id, url, probed_at, delay) VALUES (?1, ?2, ?3, ?4)",
        )?;
        for s in samples {
            stmt.execute(rusqlite::params![
                s.node_id,
                s.url,
                s.sample.at,
                s.sample.delay
            ])?;
        }
    }
    tx.commit()?;
    Ok(())
}

/// 一个探测单位 `since` 之后的样本，按时间升序。走主键范围扫描。
pub fn samples_since(
    conn: &Connection,
    node_id: i64,
    url: &str,
    since: i64,
) -> AppResult<Vec<Sample>> {
    let mut stmt = conn.prepare_cached(
        "SELECT probed_at, delay FROM probe_samples
         WHERE node_id = ?1 AND url = ?2 AND probed_at > ?3 ORDER BY probed_at",
    )?;
    let rows = stmt.query_map(rusqlite::params![node_id, url, since], |row| {
        Ok(Sample {
            at: row.get(0)?,
            delay: row.get(1)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub fn insert_event(conn: &Connection, e: &NewEvent<'_>) -> AppResult<i64> {
    conn.execute(
        "INSERT INTO switch_events (group_id, switched_at, from_node, to_node, reason, snapshot)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        rusqlite::params![
            e.group_id,
            e.switched_at,
            e.from_node,
            e.to_node,
            e.reason.as_str(),
            e.snapshot
        ],
    )?;
    Ok(conn.last_insert_rowid())
}

/// 按时间倒序。快照损坏（手改过库）时返回 null 而不是让整页读不出来。
pub fn events(conn: &Connection, group_id: i64, limit: u32) -> AppResult<Vec<SwitchEvent>> {
    let mut stmt = conn.prepare_cached(
        "SELECT id, switched_at, from_node, to_node, reason, snapshot FROM switch_events
         WHERE group_id = ?1 ORDER BY switched_at DESC, id DESC LIMIT ?2",
    )?;
    let rows = stmt.query_map(rusqlite::params![group_id, limit], |row| {
        let reason: String = row.get(4)?;
        let snapshot: String = row.get(5)?;
        Ok(SwitchEvent {
            id: row.get(0)?,
            switched_at: row.get(1)?,
            from_node: row.get(2)?,
            to_node: row.get(3)?,
            // 表上有 CHECK 约束，解析失败只可能是库被手改；按故障切换显示也不会误导太多，但不能 panic
            reason: Reason::parse(&reason).unwrap_or(Reason::Unavailable),
            snapshot: serde_json::from_str(&snapshot).unwrap_or(serde_json::Value::Null),
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// 各组最近一次切换时间。冷却以它为准，重启 App 后照样生效。
pub fn last_switches(conn: &Connection) -> AppResult<HashMap<i64, i64>> {
    let mut stmt =
        conn.prepare("SELECT group_id, max(switched_at) FROM switch_events GROUP BY group_id")?;
    let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// 清理过期数据，返回删掉的（样本数，记录数）。
pub fn purge(conn: &Connection, now: i64) -> AppResult<(usize, usize)> {
    let samples = conn.execute(
        "DELETE FROM probe_samples WHERE probed_at < ?1",
        [now - SAMPLE_RETENTION_SECS],
    )?;
    let events = conn.execute(
        "DELETE FROM switch_events WHERE switched_at < ?1",
        [now - EVENT_RETENTION_SECS],
    )?;
    Ok((samples, events))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;

    fn conn() -> Connection {
        let mut conn = Connection::open_in_memory().expect("memory db");
        conn.pragma_update(None, "foreign_keys", "ON").expect("fk");
        db::migrate(&mut conn).expect("migrate");
        conn.execute_batch(
            "INSERT INTO subscriptions (id, name, kind, user_agent, interval_min)
                 VALUES (1, 's', 'local', 'clash.meta', 0);
             INSERT INTO nodes (id, subscription_id, origin_name, origin_seq, position, name, type, server, port, raw)
                 VALUES (1, 1, 'a', 1, 0, 'a', 'ss', 'x', 1, '{}'), (2, 1, 'b', 1, 1, 'b', 'ss', 'x', 1, '{}');
             INSERT INTO groups (id, name, kind, definition, position)
                 VALUES (1, 'g1', 'smart', '{}', 0), (2, 'g2', 'smart', '{}', 1);",
        )
        .expect("seed");
        conn
    }

    fn pending(node_id: i64, url: &str, at: i64, delay: Option<u32>) -> PendingSample {
        PendingSample {
            node_id,
            url: url.into(),
            sample: Sample { at, delay },
        }
    }

    #[test]
    fn samples_round_trip_per_unit_in_time_order() {
        let conn = conn();
        insert_samples(
            &conn,
            &[
                pending(1, "u", 120, None),
                pending(1, "u", 100, Some(80)),
                pending(1, "v", 110, Some(1)),
                pending(2, "u", 110, Some(2)),
                // 同一秒重复：忽略，不报错
                pending(1, "u", 100, Some(999)),
            ],
        )
        .expect("insert");

        let got = samples_since(&conn, 1, "u", 0).expect("read");
        assert_eq!(
            got,
            [
                Sample {
                    at: 100,
                    delay: Some(80)
                },
                Sample {
                    at: 120,
                    delay: None
                }
            ]
        );
        assert_eq!(samples_since(&conn, 1, "u", 100).expect("read").len(), 1);
    }

    #[test]
    fn events_are_listed_newest_first_with_parsed_snapshot() {
        let conn = conn();
        for (at, to, reason) in [(100, "a", Reason::Initial), (200, "b", Reason::Failover)] {
            insert_event(
                &conn,
                &NewEvent {
                    group_id: 1,
                    switched_at: at,
                    from_node: None,
                    to_node: to,
                    reason,
                    snapshot: r#"{"nodes":[]}"#,
                },
            )
            .expect("event");
        }
        insert_event(
            &conn,
            &NewEvent {
                group_id: 2,
                switched_at: 50,
                from_node: Some("a"),
                to_node: "b",
                reason: Reason::Better,
                snapshot: "not json",
            },
        )
        .expect("event");

        let g1 = events(&conn, 1, 10).expect("list");
        assert_eq!(g1.len(), 2);
        assert_eq!(g1[0].to_node, "b");
        assert_eq!(g1[0].reason, Reason::Failover);
        assert_eq!(g1[0].snapshot["nodes"], serde_json::json!([]));
        assert_eq!(events(&conn, 1, 1).expect("limit").len(), 1);
        assert_eq!(
            events(&conn, 2, 10).expect("g2")[0].snapshot,
            serde_json::Value::Null
        );

        let last = last_switches(&conn).expect("last");
        assert_eq!(last.get(&1), Some(&200));
        assert_eq!(last.get(&2), Some(&50));
    }

    #[test]
    fn purge_drops_expired_rows_only() {
        let conn = conn();
        let now = 100 * 24 * 3600;
        insert_samples(
            &conn,
            &[
                pending(1, "u", now - SAMPLE_RETENTION_SECS - 1, Some(1)),
                pending(1, "u", now - SAMPLE_RETENTION_SECS, Some(2)),
            ],
        )
        .expect("insert");
        for at in [now - EVENT_RETENTION_SECS - 1, now - 10] {
            insert_event(
                &conn,
                &NewEvent {
                    group_id: 1,
                    switched_at: at,
                    from_node: None,
                    to_node: "a",
                    reason: Reason::Initial,
                    snapshot: "{}",
                },
            )
            .expect("event");
        }

        assert_eq!(purge(&conn, now).expect("purge"), (1, 1));
        assert_eq!(samples_since(&conn, 1, "u", 0).expect("read").len(), 1);
        assert_eq!(events(&conn, 1, 10).expect("list").len(), 1);
    }
}
