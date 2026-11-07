//! SQLite 初始化与迁移。
//!
//! 迁移机制：`MIGRATIONS[i]` 把库从版本 i 升到 i+1，当前版本记在 `PRAGMA user_version`。
//! 每条迁移和版本号写入在同一个事务里提交，中途失败不会留下「表建了一半、版本没变」的状态。
//! 已发布的迁移禁止修改，只能追加；各子任务在这里追加自己的表。

use std::path::Path;

use rusqlite::Connection;

use crate::error::{AppError, AppResult};

const MIGRATIONS: &[&str] = &[
    // v1：通用键值设置。业务表（订阅、节点、统计等）由各自的子任务追加迁移创建
    "CREATE TABLE settings (
        key   TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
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
