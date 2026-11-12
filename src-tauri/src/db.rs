//! SQLite 初始化与迁移。
//!
//! 迁移机制：`MIGRATIONS[i]` 把库从版本 i 升到 i+1，当前版本记在 `PRAGMA user_version`。
//! 每条迁移和版本号写入在同一个事务里提交，中途失败不会留下「表建了一半、版本没变」的状态。
//! 已发布的迁移禁止修改，只能追加；各子任务在这里追加自己的表。

use std::path::Path;

use rusqlite::{Connection, OptionalExtension};

use crate::error::{AppError, AppResult};

const MIGRATIONS: &[&str] = &[
    // v1：通用键值设置。业务表（订阅、节点、统计等）由各自的子任务追加迁移创建
    "CREATE TABLE settings (
        key   TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
    ) STRICT;",
    // v2：订阅与节点（fg-subscription）。节点按 (subscription_id, origin_name, origin_seq) 保持稳定身份，
    // 订阅更新时 upsert 而不是删光重插，探测样本、手动组等按 nodes.id 的引用才不会随更新失效
    "CREATE TABLE subscriptions (
        id           INTEGER PRIMARY KEY,
        name         TEXT    NOT NULL,
        kind         TEXT    NOT NULL CHECK (kind IN ('remote', 'local')),
        url          TEXT,
        user_agent   TEXT    NOT NULL,
        via_proxy    INTEGER NOT NULL DEFAULT 0,
        interval_min INTEGER NOT NULL,
        enabled      INTEGER NOT NULL DEFAULT 1,
        updated_at   INTEGER,
        attempted_at INTEGER,
        last_error   TEXT,
        upload       INTEGER,
        download     INTEGER,
        total        INTEGER,
        expire_at    INTEGER,
        skipped      INTEGER NOT NULL DEFAULT 0,
        filtered     INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE nodes (
        id              INTEGER PRIMARY KEY,
        subscription_id INTEGER NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
        origin_name     TEXT    NOT NULL,
        origin_seq      INTEGER NOT NULL,
        position        INTEGER NOT NULL,
        name            TEXT    NOT NULL UNIQUE,
        type            TEXT    NOT NULL,
        server          TEXT    NOT NULL,
        port            INTEGER NOT NULL,
        region          TEXT,
        raw             TEXT    NOT NULL,
        UNIQUE (subscription_id, origin_name, origin_seq)
    ) STRICT;",
    // v3：编排模型（fg-compiler）。组成员、规则目标、规则集引用都存 id 而不是名字：节点名会随订阅重名规则变化，
    // 组和规则集也能改名，按名字引用会静默指错。JSON 里的引用没有外键，删除前由 compiler/store.rs 做引用检查
    "CREATE TABLE groups (
        id         INTEGER PRIMARY KEY,
        name       TEXT    NOT NULL UNIQUE,
        kind       TEXT    NOT NULL CHECK (kind IN ('smart', 'manual')),
        definition TEXT    NOT NULL,
        position   INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE rule_providers (
        id           INTEGER PRIMARY KEY,
        name         TEXT    NOT NULL UNIQUE,
        url          TEXT    NOT NULL,
        behavior     TEXT    NOT NULL CHECK (behavior IN ('domain', 'ipcidr', 'classical')),
        format       TEXT    NOT NULL CHECK (format IN ('yaml', 'text', 'mrs')),
        interval_sec INTEGER NOT NULL,
        via          TEXT
    ) STRICT;
    CREATE TABLE rules (
        id         INTEGER PRIMARY KEY,
        position   INTEGER NOT NULL,
        type       TEXT    NOT NULL,
        payload    TEXT    NOT NULL,
        target     TEXT    NOT NULL,
        no_resolve INTEGER NOT NULL DEFAULT 0,
        enabled    INTEGER NOT NULL DEFAULT 1
    ) STRICT;",
    // v4：探测样本与切换记录（fg-switch-engine）。样本表的主键就是「按单位、按时间」的聚簇索引，
    // 启动恢复走主键范围扫描，所以用 WITHOUT ROWID 而不另建索引；切换记录存节点名快照，节点删了历史仍可读
    "CREATE TABLE probe_samples (
        node_id   INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        url       TEXT    NOT NULL,
        probed_at INTEGER NOT NULL,
        delay     INTEGER,
        PRIMARY KEY (node_id, url, probed_at)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE switch_events (
        id          INTEGER PRIMARY KEY,
        group_id    INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        switched_at INTEGER NOT NULL,
        from_node   TEXT,
        to_node     TEXT    NOT NULL,
        reason      TEXT    NOT NULL CHECK (reason IN ('initial', 'failover', 'unavailable', 'better')),
        snapshot    TEXT    NOT NULL
    ) STRICT;
    CREATE INDEX switch_events_group_at ON switch_events (group_id, switched_at);",
    // v5：流量统计（fg-stats）。明细按小时 × 四个维度聚合，主键以 hour 打头，时间范围查询走主键范围扫描。
    // 总量单独两张表：它来自内核全局累计计数，比按连接归属的明细完整（短连接看不到），
    // 「未归属」= 总量 − 明细之和，30 / 90 天的范围超出分钟表保留期，所以还要一张按小时的总量
    "CREATE TABLE traffic_hourly (
        hour     INTEGER NOT NULL,
        host     TEXT    NOT NULL,
        process  TEXT    NOT NULL,
        node     TEXT    NOT NULL,
        rule     TEXT    NOT NULL,
        upload   INTEGER NOT NULL,
        download INTEGER NOT NULL,
        PRIMARY KEY (hour, host, process, node, rule)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE traffic_hourly_total (
        hour     INTEGER PRIMARY KEY,
        upload   INTEGER NOT NULL,
        download INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE traffic_minute_total (
        minute   INTEGER PRIMARY KEY,
        upload   INTEGER NOT NULL,
        download INTEGER NOT NULL
    ) STRICT;",
    // v6：完整 Clash/mihomo 订阅配置（fg-airport-managed-config），纯节点订阅为 NULL；旧迁移只追加不修改
    "ALTER TABLE subscriptions ADD COLUMN source_config TEXT;",
];

/// 本程序认识的最新 schema 版本。
pub const SCHEMA_VERSION: u32 = MIGRATIONS.len() as u32;

/// 打开（必要时创建）数据库并迁移到最新版本。
pub fn open(path: &Path) -> AppResult<Connection> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut conn = Connection::open(path)?;
    // WAL：统计采集会持续写入，WAL 让界面读取不被写入阻塞；
    // busy_timeout：后续子任务会有后台线程写库，避免偶发 SQLITE_BUSY 直接报错
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    migrate(&mut conn)?;
    Ok(conn)
}

/// 把库迁移到 [`SCHEMA_VERSION`]，返回迁移后的版本。
pub fn migrate(conn: &mut Connection) -> AppResult<u32> {
    let current = schema_version(conn)?;
    // 库比程序新（用户降级了程序）：拒绝打开，免得旧程序按旧结构写坏新库
    if current > SCHEMA_VERSION {
        return Err(AppError::SchemaTooNew {
            found: current,
            supported: SCHEMA_VERSION,
        });
    }
    for (index, sql) in MIGRATIONS.iter().enumerate().skip(current as usize) {
        let next = index as u32 + 1;
        let tx = conn.transaction()?;
        tx.execute_batch(sql)?;
        tx.pragma_update(None, "user_version", next)?;
        tx.commit()?;
        tracing::info!(version = next, "数据库迁移完成");
    }
    Ok(SCHEMA_VERSION)
}

/// 读取 `settings` 表中以 JSON 保存的值。键不存在返回 None；值损坏（手改过、旧版本格式）按不存在处理并记日志，
/// 让调用方回退到默认值，而不是让整个功能起不来。
pub fn get_setting<T: serde::de::DeserializeOwned>(
    conn: &Connection,
    key: &str,
) -> AppResult<Option<T>> {
    let raw: Option<String> = conn
        .query_row("SELECT value FROM settings WHERE key = ?1", [key], |row| {
            row.get(0)
        })
        .optional()?;
    Ok(raw.and_then(|s| match serde_json::from_str(&s) {
        Ok(v) => Some(v),
        Err(e) => {
            tracing::warn!(key, error = %e, "设置值无法解析，按默认值处理");
            None
        }
    }))
}

pub fn set_setting<T: serde::Serialize>(conn: &Connection, key: &str, value: &T) -> AppResult<()> {
    let json = serde_json::to_string(value).map_err(|e| AppError::Internal(e.to_string()))?;
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [key, json.as_str()],
    )?;
    Ok(())
}

pub fn delete_setting(conn: &Connection, key: &str) -> AppResult<()> {
    conn.execute("DELETE FROM settings WHERE key = ?1", [key])?;
    Ok(())
}

pub fn schema_version(conn: &Connection) -> AppResult<u32> {
    Ok(conn.pragma_query_value(None, "user_version", |row| row.get(0))?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn table_exists(conn: &Connection, name: &str) -> bool {
        conn.query_row(
            "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
            [name],
            |row| row.get::<_, i64>(0),
        )
        .expect("query sqlite_master")
            == 1
    }

    #[test]
    fn open_creates_file_in_missing_dir_and_migrates_to_latest() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("nested").join("fluxgate.db");

        let conn = open(&path).expect("open");

        assert!(path.exists());
        assert_eq!(schema_version(&conn).expect("version"), SCHEMA_VERSION);
        assert!(table_exists(&conn, "settings"));
        assert!(table_exists(&conn, "subscriptions"));
        assert!(table_exists(&conn, "nodes"));
        assert!(table_exists(&conn, "groups"));
        assert!(table_exists(&conn, "rule_providers"));
        assert!(table_exists(&conn, "rules"));
        assert!(table_exists(&conn, "probe_samples"));
        assert!(table_exists(&conn, "switch_events"));
        assert!(table_exists(&conn, "traffic_hourly"));
        assert!(table_exists(&conn, "traffic_hourly_total"));
        assert!(table_exists(&conn, "traffic_minute_total"));
        let mode: String = conn
            .pragma_query_value(None, "journal_mode", |row| row.get(0))
            .expect("journal_mode");
        assert_eq!(mode, "wal");
    }

    #[test]
    fn reopening_is_idempotent_and_keeps_data() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("fluxgate.db");
        {
            let conn = open(&path).expect("first open");
            conn.execute("INSERT INTO settings (key, value) VALUES ('k', 'v')", [])
                .expect("insert");
        }

        let conn = open(&path).expect("second open");

        assert_eq!(schema_version(&conn).expect("version"), SCHEMA_VERSION);
        let value: String = conn
            .query_row("SELECT value FROM settings WHERE key = 'k'", [], |row| {
                row.get(0)
            })
            .expect("select");
        assert_eq!(value, "v");
    }

    #[test]
    fn settings_round_trip_overwrite_and_delete() {
        let mut conn = Connection::open_in_memory().expect("memory db");
        migrate(&mut conn).expect("migrate");

        assert_eq!(get_setting::<u32>(&conn, "k").expect("get"), None);
        set_setting(&conn, "k", &1u32).expect("set");
        set_setting(&conn, "k", &2u32).expect("overwrite");
        assert_eq!(get_setting::<u32>(&conn, "k").expect("get"), Some(2));
        delete_setting(&conn, "k").expect("delete");
        assert_eq!(get_setting::<u32>(&conn, "k").expect("get"), None);
    }

    #[test]
    fn deleting_subscription_cascades_to_nodes() {
        let dir = tempfile::tempdir().expect("tempdir");
        // 走 open 而不是裸连接：级联依赖 open 里打开的 foreign_keys
        let conn = open(&dir.path().join("fluxgate.db")).expect("open");
        conn.execute(
            "INSERT INTO subscriptions (id, name, kind, user_agent, interval_min)
             VALUES (1, 's', 'local', 'clash.meta', 0)",
            [],
        )
        .expect("insert subscription");
        conn.execute(
            "INSERT INTO nodes (subscription_id, origin_name, origin_seq, position, name, type, server, port, raw)
             VALUES (1, 'a', 1, 0, 'a', 'ss', 'example.com', 443, '{}')",
            [],
        )
        .expect("insert node");

        conn.execute("DELETE FROM subscriptions WHERE id = 1", [])
            .expect("delete");

        let left: i64 = conn
            .query_row("SELECT count(*) FROM nodes", [], |row| row.get(0))
            .expect("count");
        assert_eq!(left, 0);
    }

    #[test]
    fn deleting_node_or_group_cascades_to_engine_tables() {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = open(&dir.path().join("fluxgate.db")).expect("open");
        conn.execute_batch(
            "INSERT INTO subscriptions (id, name, kind, user_agent, interval_min)
                 VALUES (1, 's', 'local', 'clash.meta', 0);
             INSERT INTO nodes (id, subscription_id, origin_name, origin_seq, position, name, type, server, port, raw)
                 VALUES (7, 1, 'a', 1, 0, 'a', 'ss', 'example.com', 443, '{}');
             INSERT INTO groups (id, name, kind, definition, position) VALUES (3, 'g', 'smart', '{}', 0);
             INSERT INTO probe_samples (node_id, url, probed_at, delay) VALUES (7, 'u', 100, 80), (7, 'u', 110, NULL);
             INSERT INTO switch_events (group_id, switched_at, from_node, to_node, reason, snapshot)
                 VALUES (3, 100, NULL, 'a', 'initial', '{}');",
        )
        .expect("seed");

        conn.execute("DELETE FROM nodes WHERE id = 7", [])
            .expect("delete node");
        conn.execute("DELETE FROM groups WHERE id = 3", [])
            .expect("delete group");

        let count = |table: &str| -> i64 {
            conn.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .expect("count")
        };
        assert_eq!(count("probe_samples"), 0);
        assert_eq!(count("switch_events"), 0);
    }

    #[test]
    fn switch_event_reason_is_constrained() {
        let mut conn = Connection::open_in_memory().expect("memory db");
        migrate(&mut conn).expect("migrate");
        conn.execute(
            "INSERT INTO groups (id, name, kind, definition, position) VALUES (1, 'g', 'smart', '{}', 0)",
            [],
        )
        .expect("group");
        let err = conn.execute(
            "INSERT INTO switch_events (group_id, switched_at, to_node, reason, snapshot)
             VALUES (1, 1, 'a', 'manual', '{}')",
            [],
        );
        assert!(err.is_err(), "unknown reason must be rejected");
    }

    #[test]
    fn corrupt_setting_reads_as_missing() {
        let mut conn = Connection::open_in_memory().expect("memory db");
        migrate(&mut conn).expect("migrate");
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('k', 'not json')",
            [],
        )
        .expect("insert");
        assert_eq!(get_setting::<u32>(&conn, "k").expect("get"), None);
    }

    #[test]
    fn rejects_database_newer_than_program() {
        let mut conn = Connection::open_in_memory().expect("memory db");
        conn.pragma_update(None, "user_version", SCHEMA_VERSION + 1)
            .expect("set version");

        let err = migrate(&mut conn).expect_err("must refuse newer schema");

        assert!(matches!(
            err,
            AppError::SchemaTooNew { found, supported }
                if found == SCHEMA_VERSION + 1 && supported == SCHEMA_VERSION
        ));
    }

    #[test]
    fn failed_migration_leaves_version_untouched() {
        let mut conn = Connection::open_in_memory().expect("memory db");
        // 预先占用 v1 要建的表名，让 v1 迁移失败
        conn.execute_batch("CREATE TABLE settings (x INTEGER);")
            .expect("pre-create");

        assert!(migrate(&mut conn).is_err());
        assert_eq!(schema_version(&conn).expect("version"), 0);
    }
}
