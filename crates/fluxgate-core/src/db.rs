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
    // v7：本地编排退场（fg-airport-base-override-rules）。底来自机场完整配置或默认模板，用户只写覆盖规则：
    // 只迁移目标是 DIRECT / REJECT 的旧规则（它们是真正的「自定义分流」，可以脱离本地组存在），
    // 目标是本地组的规则、组和规则集直接丢弃。switch_events 有指向 groups 的外键，必须先删它再删 groups
    "CREATE TABLE override_rules (
        id             INTEGER PRIMARY KEY,
        position       INTEGER NOT NULL,
        type           TEXT    NOT NULL,
        payload        TEXT    NOT NULL,
        target_kind    TEXT    NOT NULL CHECK (target_kind IN ('direct', 'reject', 'group', 'node')),
        target_name    TEXT,
        target_node_id INTEGER,
        no_resolve     INTEGER NOT NULL DEFAULT 0,
        enabled        INTEGER NOT NULL DEFAULT 1
    ) STRICT;
    INSERT INTO override_rules (position, type, payload, target_kind, no_resolve, enabled)
        SELECT position, type, payload, lower(target), no_resolve, enabled
        FROM rules
        WHERE target IN ('DIRECT', 'REJECT') AND type <> 'RULE-SET';
    DROP TABLE switch_events;
    DROP TABLE rules;
    DROP TABLE rule_providers;
    DROP TABLE groups;
    CREATE TABLE switch_events (
        id          INTEGER PRIMARY KEY,
        group_name  TEXT    NOT NULL,
        switched_at INTEGER NOT NULL,
        from_node   TEXT,
        to_node     TEXT    NOT NULL,
        reason      TEXT    NOT NULL CHECK (reason IN ('initial', 'failover', 'unavailable', 'better')),
        snapshot    TEXT    NOT NULL
    ) STRICT;
    CREATE INDEX switch_events_group_at ON switch_events (group_name, switched_at);
    DELETE FROM settings WHERE key = 'compiler.template_applied';",
    // v8：智能组（fg-smart-pool-groups）。用户圈一个节点池，引擎在池内选优。
    // smart_group_nodes.node_id 不加外键：节点被删后重新出现会换 id，要靠名称快照找回，行必须留着。
    // 覆盖规则多一种目标 smart；target_kind 的 CHECK 改不了，只能重建表，数据原样拷贝
    "CREATE TABLE smart_groups (
        id            INTEGER PRIMARY KEY,
        name          TEXT    NOT NULL UNIQUE,
        pool_kind     TEXT    NOT NULL CHECK (pool_kind IN ('region', 'nodes')),
        region        TEXT,
        probe_url     TEXT,
        failover_only INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE smart_group_nodes (
        group_id  INTEGER NOT NULL REFERENCES smart_groups (id) ON DELETE CASCADE,
        node_id   INTEGER NOT NULL,
        node_name TEXT    NOT NULL,
        PRIMARY KEY (group_id, node_id)
    ) STRICT;
    CREATE TABLE override_rules_new (
        id              INTEGER PRIMARY KEY,
        position        INTEGER NOT NULL,
        type            TEXT    NOT NULL,
        payload         TEXT    NOT NULL,
        target_kind     TEXT    NOT NULL CHECK (target_kind IN ('direct', 'reject', 'group', 'node', 'smart')),
        target_name     TEXT,
        target_node_id  INTEGER,
        target_smart_id INTEGER,
        no_resolve      INTEGER NOT NULL DEFAULT 0,
        enabled         INTEGER NOT NULL DEFAULT 1
    ) STRICT;
    INSERT INTO override_rules_new (id, position, type, payload, target_kind, target_name, target_node_id, no_resolve, enabled)
        SELECT id, position, type, payload, target_kind, target_name, target_node_id, no_resolve, enabled
        FROM override_rules;
    DROP TABLE override_rules;
    ALTER TABLE override_rules_new RENAME TO override_rules;",
    // v9：链式代理（fg-proxy-chain）。用户给落地节点设的前置，与订阅内容分开存：订阅更新会覆盖 nodes.raw。
    // node_id 不加外键：节点被删后重新出现会换 id，要靠 node_name 快照找回（与 smart_group_nodes 一致）
    "CREATE TABLE node_fronts (
        node_id         INTEGER PRIMARY KEY,
        node_name       TEXT    NOT NULL,
        target_kind     TEXT    NOT NULL CHECK (target_kind IN ('group', 'node', 'smart')),
        target_name     TEXT,
        target_node_id  INTEGER,
        target_smart_id INTEGER
    ) STRICT;",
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
        assert!(table_exists(&conn, "override_rules"));
        assert!(table_exists(&conn, "smart_groups"));
        assert!(table_exists(&conn, "smart_group_nodes"));
        assert!(table_exists(&conn, "probe_samples"));
        // v7 删掉了本地编排的三张表
        assert!(!table_exists(&conn, "groups"));
        assert!(!table_exists(&conn, "rule_providers"));
        assert!(!table_exists(&conn, "rules"));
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
    fn deleting_node_cascades_to_probe_samples() {
        let dir = tempfile::tempdir().expect("tempdir");
        let conn = open(&dir.path().join("fluxgate.db")).expect("open");
        conn.execute_batch(
            "INSERT INTO subscriptions (id, name, kind, user_agent, interval_min)
                 VALUES (1, 's', 'local', 'clash.meta', 0);
             INSERT INTO nodes (id, subscription_id, origin_name, origin_seq, position, name, type, server, port, raw)
                 VALUES (7, 1, 'a', 1, 0, 'a', 'ss', 'example.com', 443, '{}');
             INSERT INTO probe_samples (node_id, url, probed_at, delay) VALUES (7, 'u', 100, 80), (7, 'u', 110, NULL);",
        )
        .expect("seed");

        conn.execute("DELETE FROM nodes WHERE id = 7", [])
            .expect("delete node");

        let left: i64 = conn
            .query_row("SELECT count(*) FROM probe_samples", [], |row| row.get(0))
            .expect("count");
        assert_eq!(left, 0);
    }

    #[test]
    fn switch_event_reason_is_constrained() {
        let mut conn = Connection::open_in_memory().expect("memory db");
        migrate(&mut conn).expect("migrate");
        let err = conn.execute(
            "INSERT INTO switch_events (group_name, switched_at, to_node, reason, snapshot)
             VALUES ('g', 1, 'a', 'manual', '{}')",
            [],
        );
        assert!(err.is_err(), "unknown reason must be rejected");
    }

    /// 按迁移数组的前 `version` 条建库，用来构造指定版本的旧库。
    fn migrate_to(conn: &mut Connection, version: usize) {
        for (index, sql) in MIGRATIONS.iter().enumerate().take(version) {
            conn.execute_batch(sql).expect("old migration");
            conn.pragma_update(None, "user_version", index as u32 + 1)
                .expect("old version");
        }
    }

    #[test]
    fn v7_migrates_direct_and_reject_rules_and_drops_local_orchestration() {
        let mut conn = Connection::open_in_memory().expect("memory db");
        // 真实升级路径上 foreign_keys 是开的：DROP groups 之前必须先 DROP 引用它的 switch_events
        conn.pragma_update(None, "foreign_keys", "ON").expect("fk");
        migrate_to(&mut conn, 6);
        conn.execute_batch(
            "INSERT INTO settings (key, value) VALUES
                 ('compiler.template_applied', 'true'), ('compiler.settings', '{}');
             INSERT INTO groups (id, name, kind, definition, position) VALUES (3, '旧组', 'smart', '{}', 0);
             INSERT INTO rule_providers (id, name, url, behavior, format, interval_sec)
                 VALUES (5, '旧规则集', 'https://example.com/r.yaml', 'domain', 'yaml', 3600);
             INSERT INTO rules (position, type, payload, target, no_resolve, enabled) VALUES
                 (0, 'DOMAIN', 'direct.example', 'DIRECT', 0, 1),
                 (1, 'DOMAIN-SUFFIX', 'reject.example', 'REJECT', 0, 0),
                 (2, 'DOMAIN', 'group.example', 'group:3', 0, 1),
                 (3, 'RULE-SET', '5', 'DIRECT', 0, 1),
                 (4, 'GEOIP', 'CN', 'REJECT', 1, 1);
             INSERT INTO switch_events (group_id, switched_at, from_node, to_node, reason, snapshot)
                 VALUES (3, 100, NULL, '旧节点', 'initial', '{}');",
        )
        .expect("seed v6 data");

        migrate(&mut conn).expect("upgrade");
        assert_eq!(schema_version(&conn).expect("version"), SCHEMA_VERSION);

        struct Row {
            rule_type: String,
            target_kind: String,
            target_name: Option<String>,
            target_node_id: Option<i64>,
            no_resolve: bool,
            enabled: bool,
        }
        // 只保留目标是 DIRECT / REJECT、且不是 RULE-SET 的规则；顺序与旧表一致
        let rows: Vec<Row> = {
            let mut stmt = conn
                .prepare(
                    "SELECT type, target_kind, target_name, target_node_id, no_resolve, enabled
                     FROM override_rules ORDER BY position, id",
                )
                .expect("prepare");
            stmt.query_map([], |row| {
                Ok(Row {
                    rule_type: row.get(0)?,
                    target_kind: row.get(1)?,
                    target_name: row.get(2)?,
                    target_node_id: row.get(3)?,
                    no_resolve: row.get(4)?,
                    enabled: row.get(5)?,
                })
            })
            .expect("query")
            .collect::<Result<_, _>>()
            .expect("rows")
        };
        assert_eq!(rows.len(), 3);
        assert_eq!(
            rows.iter()
                .map(|r| (r.rule_type.as_str(), r.target_kind.as_str()))
                .collect::<Vec<_>>(),
            [
                ("DOMAIN", "direct"),
                ("DOMAIN-SUFFIX", "reject"),
                ("GEOIP", "reject")
            ]
        );
        assert_eq!(rows[0].target_name, None);
        assert_eq!(rows[0].target_node_id, None);
        assert!(!rows[1].enabled, "disabled flag is kept");
        assert!(rows[2].no_resolve, "no_resolve is kept");

        for gone in ["groups", "rule_providers", "rules"] {
            assert!(!table_exists(&conn, gone), "{gone} should be dropped");
        }
        assert!(table_exists(&conn, "override_rules"));
        assert!(table_exists(&conn, "switch_events"));
        // 旧的切换记录随表丢弃，新表按组名索引
        let events: i64 = conn
            .query_row("SELECT count(*) FROM switch_events", [], |row| row.get(0))
            .expect("count events");
        assert_eq!(events, 0);
        assert_eq!(
            get_setting::<bool>(&conn, "compiler.template_applied").expect("flag"),
            None
        );
        let settings: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'compiler.settings'",
                [],
                |row| row.get(0),
            )
            .optional()
            .expect("settings");
        assert_eq!(settings.as_deref(), Some("{}"), "其他设置不受影响");
    }

    #[test]
    fn v8_keeps_override_rules_and_accepts_smart_targets() {
        let mut conn = Connection::open_in_memory().expect("memory db");
        conn.pragma_update(None, "foreign_keys", "ON").expect("fk");
        migrate_to(&mut conn, 7);
        conn.execute_batch(
            "INSERT INTO override_rules (id, position, type, payload, target_kind, target_name, target_node_id, no_resolve, enabled) VALUES
                 (2, 0, 'DOMAIN', 'a.example', 'direct', NULL, NULL, 0, 1),
                 (5, 1, 'IP-CIDR', '10.0.0.0/8', 'reject', NULL, NULL, 1, 0),
                 (7, 2, 'DOMAIN', 'g.example', 'group', 'AI', NULL, 0, 1),
                 (9, 3, 'DOMAIN', 'n.example', 'node', '香港 01', 12, 0, 1);",
        )
        .expect("seed v7 rules");

        migrate(&mut conn).expect("upgrade");
        assert_eq!(schema_version(&conn).expect("version"), SCHEMA_VERSION);

        // 重建表后 id、顺序、目标、开关全部原样保留
        type Row = (i64, String, Option<String>, Option<i64>, bool, bool);
        let rows: Vec<Row> = {
            let mut stmt = conn
                .prepare(
                    "SELECT id, target_kind, target_name, target_node_id, no_resolve, enabled
                     FROM override_rules ORDER BY position, id",
                )
                .expect("prepare");
            stmt.query_map([], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                ))
            })
            .expect("query")
            .collect::<Result<_, _>>()
            .expect("rows")
        };
        assert_eq!(
            rows,
            [
                (2, "direct".to_owned(), None, None, false, true),
                (5, "reject".to_owned(), None, None, true, false),
                (
                    7,
                    "group".to_owned(),
                    Some("AI".to_owned()),
                    None,
                    false,
                    true
                ),
                (
                    9,
                    "node".to_owned(),
                    Some("香港 01".to_owned()),
                    Some(12),
                    false,
                    true
                ),
            ]
        );
        assert!(!table_exists(&conn, "override_rules_new"));

        conn.execute_batch(
            "INSERT INTO smart_groups (id, name, pool_kind, region) VALUES (1, '美国稳定', 'region', 'US');
             INSERT INTO smart_group_nodes (group_id, node_id, node_name) VALUES (1, 12, '香港 01');
             INSERT INTO override_rules (position, type, payload, target_kind, target_name, target_smart_id)
                 VALUES (4, 'DOMAIN', 's.example', 'smart', '美国稳定', 1);",
        )
        .expect("smart target is accepted");
        assert!(
            conn.execute(
                "INSERT INTO smart_groups (name, pool_kind) VALUES ('美国稳定', 'nodes')",
                [],
            )
            .is_err(),
            "smart group names are unique"
        );
        assert!(
            conn.execute(
                "INSERT INTO smart_groups (name, pool_kind) VALUES ('x', 'keyword')",
                [],
            )
            .is_err(),
            "unknown pool kind must be rejected"
        );
        // 手选节点随智能组级联删除；规则不动，等编译期标记失效
        conn.execute("DELETE FROM smart_groups WHERE id = 1", [])
            .expect("delete smart group");
        let (nodes, rules): (i64, i64) = conn
            .query_row(
                "SELECT (SELECT count(*) FROM smart_group_nodes), (SELECT count(*) FROM override_rules)",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("counts");
        assert_eq!((nodes, rules), (0, 5));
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
