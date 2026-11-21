//! traffic_hourly / traffic_hourly_total / traffic_minute_total 的写入、清理与查询（本任务 design.md §2、§5.3）。

use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};

use super::collect::Pending;
use crate::error::AppResult;

/// 明细与小时总量保留 90 天，分钟总量保留 7 天（PRD）
const HOURLY_KEEP_SECS: i64 = 90 * 86_400;
const MINUTE_KEEP_SECS: i64 = 7 * 86_400;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Dimension {
    Host,
    Process,
    Node,
    Rule,
}

impl Dimension {
    /// 列名来自这个枚举而不是用户输入，所以可以拼进 SQL
    fn column(self) -> &'static str {
        match self {
            Dimension::Host => "host",
            Dimension::Process => "process",
            Dimension::Node => "node",
            Dimension::Rule => "rule",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Granularity {
    Minute,
    Hour,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Volume {
    pub upload: u64,
    pub download: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrafficPoint {
    /// 分钟或小时起点的 Unix 秒
    pub at: i64,
    pub upload: u64,
    pub download: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopItem {
    /// 维度取值；空串表示拿不到
    pub key: String,
    pub upload: u64,
    pub download: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrafficTop {
    pub items: Vec<TopItem>,
    /// 范围内的总量（来自内核全局计数）
    pub total: Volume,
    /// 总量减去全部明细之和：快照没看到的短连接
    pub unattributed: Volume,
}

/// 一个事务写完一批增量：已有行累加，没有就插入。
pub fn write(conn: &mut Connection, p: &Pending) -> AppResult<()> {
    let tx = conn.transaction()?;
    {
        let mut hourly = tx.prepare_cached(
            "INSERT INTO traffic_hourly (hour, host, process, node, rule, upload, download)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT (hour, host, process, node, rule) DO UPDATE SET
                 upload = upload + excluded.upload, download = download + excluded.download",
        )?;
        for ((hour, d), b) in &p.hourly {
            hourly.execute(params![
                hour,
                d.host,
                d.process,
                d.node,
                d.rule,
                to_db(b.up),
                to_db(b.down)
            ])?;
        }
        let mut hourly_total = tx.prepare_cached(
            "INSERT INTO traffic_hourly_total (hour, upload, download) VALUES (?1, ?2, ?3)
             ON CONFLICT (hour) DO UPDATE SET
                 upload = upload + excluded.upload, download = download + excluded.download",
        )?;
        for (hour, b) in &p.hourly_total {
            hourly_total.execute(params![hour, to_db(b.up), to_db(b.down)])?;
        }
        let mut minute_total = tx.prepare_cached(
            "INSERT INTO traffic_minute_total (minute, upload, download) VALUES (?1, ?2, ?3)
             ON CONFLICT (minute) DO UPDATE SET
                 upload = upload + excluded.upload, download = download + excluded.download",
        )?;
        for (minute, b) in &p.minute_total {
            minute_total.execute(params![minute, to_db(b.up), to_db(b.down)])?;
        }
    }
    tx.commit()?;
    Ok(())
}

/// 删掉超过保留期的数据，返回删除的行数（明细, 小时总量, 分钟总量）。
pub fn purge(conn: &Connection, now: i64) -> AppResult<(usize, usize, usize)> {
    let hourly_before = now - HOURLY_KEEP_SECS;
    Ok((
        conn.execute(
            "DELETE FROM traffic_hourly WHERE hour < ?1",
            [hourly_before],
        )?,
        conn.execute(
            "DELETE FROM traffic_hourly_total WHERE hour < ?1",
            [hourly_before],
        )?,
        conn.execute(
            "DELETE FROM traffic_minute_total WHERE minute < ?1",
            [now - MINUTE_KEEP_SECS],
        )?,
    ))
}

/// `[from, to)` 内的总量序列，按时间升序。没有流量的分钟 / 小时不返回，由前端补零。
pub fn trend(
    conn: &Connection,
    from: i64,
    to: i64,
    granularity: Granularity,
) -> AppResult<Vec<TrafficPoint>> {
    let sql = match granularity {
        Granularity::Minute => {
            "SELECT minute, upload, download FROM traffic_minute_total
             WHERE minute >= ?1 AND minute < ?2 ORDER BY minute"
        }
        Granularity::Hour => {
            "SELECT hour, upload, download FROM traffic_hourly_total
             WHERE hour >= ?1 AND hour < ?2 ORDER BY hour"
        }
    };
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map([from, to], |row| {
        Ok(TrafficPoint {
            at: row.get(0)?,
            upload: from_db(row.get(1)?),
            download: from_db(row.get(2)?),
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// `[from, to)` 内按某个维度的排行（上下行合计降序）+ 总量 + 未归属。
pub fn top(
    conn: &Connection,
    from: i64,
    to: i64,
    dimension: Dimension,
    limit: u32,
) -> AppResult<TrafficTop> {
    let col = dimension.column();
    let mut stmt = conn.prepare(&format!(
        "SELECT {col}, SUM(upload), SUM(download) FROM traffic_hourly
         WHERE hour >= ?1 AND hour < ?2
         GROUP BY {col} ORDER BY SUM(upload) + SUM(download) DESC, {col} LIMIT ?3"
    ))?;
    let items = stmt
        .query_map(params![from, to, limit], |row| {
            Ok(TopItem {
                key: row.get(0)?,
                upload: from_db(row.get(1)?),
                download: from_db(row.get(2)?),
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let sum = |table: &str| -> AppResult<Volume> {
        Ok(conn.query_row(
            &format!(
                "SELECT COALESCE(SUM(upload), 0), COALESCE(SUM(download), 0) FROM {table}
                 WHERE hour >= ?1 AND hour < ?2"
            ),
            [from, to],
            |row| {
                Ok(Volume {
                    upload: from_db(row.get(0)?),
                    download: from_db(row.get(1)?),
                })
            },
        )?)
    };
    let total = sum("traffic_hourly_total")?;
    let attributed = sum("traffic_hourly")?;
    Ok(TrafficTop {
        items,
        total,
        unattributed: Volume {
            upload: total.upload.saturating_sub(attributed.upload),
            download: total.download.saturating_sub(attributed.download),
        },
    })
}

/// SQLite 的整数是 i64。单格累计到 2^63 字节（8 EiB）不可能发生，截断只是为了不 panic
fn to_db(v: u64) -> i64 {
    i64::try_from(v).unwrap_or(i64::MAX)
}

fn from_db(v: i64) -> u64 {
    u64::try_from(v).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;
    use crate::stats::collect::{Bytes, Dims};

    const H: i64 = 1_700_000_000 - 1_700_000_000 % 3600;

    fn memory_db() -> Connection {
        let mut conn = Connection::open_in_memory().expect("memory db");
        db::migrate(&mut conn).expect("migrate");
        conn
    }

    fn dims(host: &str, process: &str) -> Dims {
        Dims {
            host: host.into(),
            process: process.into(),
            node: "DIRECT".into(),
            rule: "Match".into(),
        }
    }

    fn pending(rows: &[(i64, &str, &str, u64, u64)], totals: &[(i64, u64, u64)]) -> Pending {
        let mut p = Pending::default();
        for (hour, host, process, up, down) in rows {
            p.hourly.insert(
                (*hour, dims(host, process)),
                Bytes {
                    up: *up,
                    down: *down,
                },
            );
        }
        for (hour, up, down) in totals {
            p.hourly_total.insert(
                *hour,
                Bytes {
                    up: *up,
                    down: *down,
                },
            );
            p.minute_total.insert(
                *hour,
                Bytes {
                    up: *up,
                    down: *down,
                },
            );
        }
        p
    }

    #[test]
    fn writes_accumulate_into_existing_rows() {
        let mut conn = memory_db();
        let p = pending(&[(H, "a.com", "x.exe", 1, 10)], &[(H, 2, 20)]);
        write(&mut conn, &p).expect("first");
        write(&mut conn, &p).expect("second");

        let t = top(&conn, H, H + 3600, Dimension::Host, 10).expect("top");
        assert_eq!(
            t.items,
            [TopItem {
                key: "a.com".into(),
                upload: 2,
                download: 20
            }]
        );
        assert_eq!(
            t.total,
            Volume {
                upload: 4,
                download: 40
            }
        );
        assert_eq!(
            t.unattributed,
            Volume {
                upload: 2,
                download: 20
            }
        );
        let minutes = trend(&conn, H, H + 60, Granularity::Minute).expect("trend");
        assert_eq!(
            minutes,
            [TrafficPoint {
                at: H,
                upload: 4,
                download: 40
            }]
        );
    }

    #[test]
    fn top_groups_by_dimension_sorts_and_limits() {
        let mut conn = memory_db();
        let p = pending(
            &[
                (H, "a.com", "x.exe", 0, 100),
                (H, "b.com", "x.exe", 0, 300),
                (H + 3600, "a.com", "y.exe", 0, 250),
                (H, "c.com", "y.exe", 0, 5),
            ],
            &[(H, 0, 405), (H + 3600, 0, 250)],
        );
        write(&mut conn, &p).expect("write");

        let hosts = top(&conn, H, H + 7200, Dimension::Host, 2).expect("hosts");
        let keys: Vec<_> = hosts
            .items
            .iter()
            .map(|i| (i.key.as_str(), i.download))
            .collect();
        assert_eq!(keys, [("a.com", 350), ("b.com", 300)]);
        assert_eq!(hosts.unattributed, Volume::default());

        let procs = top(&conn, H, H + 7200, Dimension::Process, 10).expect("procs");
        let keys: Vec<_> = procs
            .items
            .iter()
            .map(|i| (i.key.as_str(), i.download))
            .collect();
        assert_eq!(keys, [("x.exe", 400), ("y.exe", 255)]);

        // 范围是左闭右开：只取第一个小时
        let first = top(&conn, H, H + 3600, Dimension::Host, 10).expect("first hour");
        assert_eq!(first.total.download, 405);
        assert_eq!(first.items.len(), 3);
    }

    #[test]
    fn trend_by_hour_is_ordered_and_bounded() {
        let mut conn = memory_db();
        write(
            &mut conn,
            &pending(&[], &[(H + 7200, 1, 1), (H, 3, 3), (H + 3600, 2, 2)]),
        )
        .expect("write");
        let points = trend(&conn, H, H + 7200, Granularity::Hour).expect("trend");
        let ats: Vec<_> = points.iter().map(|p| p.at).collect();
        assert_eq!(ats, [H, H + 3600]);
    }

    #[test]
    fn purge_keeps_exactly_the_retention_window() {
        let mut conn = memory_db();
        let now = H + 90 * 86_400;
        let mut p = pending(
            &[(H - 3600, "old.com", "", 1, 1), (H, "kept.com", "", 1, 1)],
            &[(H - 3600, 1, 1), (H, 1, 1)],
        );
        p.minute_total.clear();
        p.minute_total
            .insert(now - 7 * 86_400 - 60, Bytes { up: 1, down: 1 });
        p.minute_total
            .insert(now - 7 * 86_400, Bytes { up: 1, down: 1 });
        write(&mut conn, &p).expect("write");

        assert_eq!(purge(&conn, now).expect("purge"), (1, 1, 1));
        let left = top(&conn, 0, i64::MAX, Dimension::Host, 10).expect("top");
        assert_eq!(left.items.len(), 1);
        assert_eq!(left.items[0].key, "kept.com");
    }

    #[test]
    fn empty_range_returns_zeroes() {
        let conn = memory_db();
        let t = top(&conn, H, H + 3600, Dimension::Rule, 10).expect("top");
        assert!(t.items.is_empty());
        assert_eq!(t.total, Volume::default());
        assert_eq!(t.unattributed, Volume::default());
    }
}
