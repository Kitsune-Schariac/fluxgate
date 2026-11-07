//! 卸载时删除 FluxGate 的数据目录（NSIS 卸载钩子在用户勾选「删除应用数据」时调用 `fluxgate-svc purge-data <目录>...`）。
//!
//! 卸载以管理员身份运行，而 %APPDATA%、%LOCALAPPDATA% 下的目录由普通用户控制。实测 NSIS 的 `RMDir /r`
//! 会顺着目录**内部**的目录联接继续删，用户只要在目录里放一个指向别处的联接，就能借卸载的管理员权限删掉任意文件。
//! 这里改用 Rust 的 `remove_dir_all`：它不穿透符号链接和联接，只删除链接本身。下面的测试用真实联接验证了这一点。

use std::io;
use std::os::windows::fs::MetadataExt;
use std::path::Path;

const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
/// 只删除最后一级叫这个名字的目录，防止这个子命令被拿去删别的目录。
const DATA_DIR_NAME: &str = "FluxGate";

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    Removed,
    Missing,
    /// 目录本身是符号链接或联接：不删，也不跟进去
    SkippedReparsePoint,
    /// 最后一级目录名不是 FluxGate
    SkippedUnexpectedName,
    Failed(String),
}

pub fn purge_one(dir: &Path) -> Outcome {
    let name_ok = dir
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.eq_ignore_ascii_case(DATA_DIR_NAME));
    if !name_ok {
        return Outcome::SkippedUnexpectedName;
    }
    let meta = match std::fs::symlink_metadata(dir) {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Outcome::Missing,
        Err(e) => return Outcome::Failed(e.to_string()),
    };
    if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Outcome::SkippedReparsePoint;
    }
    if !meta.is_dir() {
        return Outcome::Failed("不是目录".into());
    }
    match std::fs::remove_dir_all(dir) {
        Ok(()) => Outcome::Removed,
        Err(e) => Outcome::Failed(e.to_string()),
    }
}

/// 命令行入口：逐个处理并打印结果。卸载不应因为删数据失败而中断，所以总是返回 Ok。
pub fn run(dirs: &[String]) -> Result<(), String> {
    for d in dirs {
        let outcome = purge_one(Path::new(d));
        println!("{d}: {outcome:?}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::process::Command;

    /// 用 mklink /J 创建目录联接（不需要管理员权限，和攻击者能做的事一致）。
    fn junction(link: &Path, target: &Path) {
        let status = Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .expect("run mklink");
        assert!(status.status.success(), "mklink failed: {status:?}");
    }

    fn setup() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let root = tempfile::tempdir().expect("tempdir");
        let outside = root.path().join("outside");
        std::fs::create_dir_all(&outside).expect("mkdir outside");
        let keep = outside.join("keep.txt");
        std::fs::write(&keep, "must survive").expect("write keep");
        (root, outside, keep)
    }

    #[test]
    fn removes_dir_but_not_what_a_nested_junction_points_to() {
        let (root, outside, keep) = setup();
        let data = root.path().join("FluxGate");
        std::fs::create_dir_all(data.join("logs")).expect("mkdir");
        std::fs::write(data.join("logs").join("a.log"), "x").expect("write");
        junction(&data.join("inner"), &outside);

        assert_eq!(purge_one(&data), Outcome::Removed);
        assert!(!data.exists());
        // 关键：联接指向的外部文件必须还在（NSIS RMDir /r 实测会删掉它）
        assert!(keep.exists(), "remove_dir_all followed the junction");
    }

    #[test]
    fn skips_top_level_junction() {
        let (root, outside, keep) = setup();
        let data = root.path().join("FluxGate");
        junction(&data, &outside);

        assert_eq!(purge_one(&data), Outcome::SkippedReparsePoint);
        assert!(data.exists());
        assert!(keep.exists());
    }

    #[test]
    fn refuses_directories_with_other_names() {
        let (_root, outside, keep) = setup();
        assert_eq!(purge_one(&outside), Outcome::SkippedUnexpectedName);
        assert_eq!(purge_one(Path::new(r"C:\")), Outcome::SkippedUnexpectedName);
        assert!(keep.exists());
    }

    #[test]
    fn missing_dir_is_fine_and_name_match_ignores_case() {
        let root = tempfile::tempdir().expect("tempdir");
        assert_eq!(purge_one(&root.path().join("FluxGate")), Outcome::Missing);
        let lower = root.path().join("fluxgate");
        std::fs::create_dir_all(&lower).expect("mkdir");
        assert_eq!(purge_one(&lower), Outcome::Removed);
    }
}
