//! 管道调用方校验（父任务 design.md §2）。
//!
//! 只允许「与服务 exe 同目录的 FluxGate.exe」连接。服务装在 Program Files 下，只有管理员可写，
//! 普通进程无法把自己放到那个路径上。比对是纯函数；取调用方路径的 Win32 调用在 `win32.rs`。

use std::path::{Path, PathBuf};

/// App 主程序文件名。Windows 文件名大小写不敏感，开发期的 `fluxgate.exe` 也能匹配。
pub const APP_EXE_NAME: &str = "FluxGate.exe";

/// 期望的调用方路径：服务 exe 同目录下的 App。
pub fn expected_caller(service_exe: &Path) -> Option<PathBuf> {
    service_exe.parent().map(|dir| dir.join(APP_EXE_NAME))
}

#[derive(Debug, PartialEq, Eq)]
pub enum Verdict {
    Allowed,
    /// 开发放宽：路径不符但仍放行（只在 `dev-relax-caller` feature 下出现），调用方应记 warn
    AllowedRelaxed,
    Denied,
}

/// 比较调用方真实路径与期望路径。`relaxed` 对应 cargo feature `dev-relax-caller`。
pub fn check(caller: &Path, expected: &Path, relaxed: bool) -> Verdict {
    if normalize(caller) == normalize(expected) {
        Verdict::Allowed
    } else if relaxed {
        Verdict::AllowedRelaxed
    } else {
        Verdict::Denied
    }
}

/// 规范化为可比较的形式：去掉 `\\?\` 前缀、统一分隔符、去掉末尾分隔符、转小写。
///
/// 不调用 `canonicalize`：调用方路径来自 `QueryFullProcessImageNameW`，本身就是完整路径；
/// 而且 canonicalize 会跟随符号链接，反而给了攻击者操纵比对结果的机会。
fn normalize(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let mut s = raw.replace('/', "\\");
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        s = format!(r"\\{rest}");
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        s = rest.to_string();
    }
    while s.ends_with('\\') {
        s.pop();
    }
    // Windows 文件系统大小写不敏感；Unicode 小写与 NTFS 的大小写折叠在常见字符上一致，中文不受影响
    s.to_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXPECTED: &str = r"C:\Program Files\FluxGate\FluxGate.exe";

    fn verdict(caller: &str, relaxed: bool) -> Verdict {
        check(Path::new(caller), Path::new(EXPECTED), relaxed)
    }

    #[test]
    fn expected_caller_is_sibling_of_service() {
        let svc = Path::new(r"C:\Program Files\FluxGate\fluxgate-svc.exe");
        assert_eq!(
            expected_caller(svc).expect("has parent"),
            PathBuf::from(EXPECTED)
        );
    }

    #[test]
    fn allows_exact_path_ignoring_case_prefix_and_separators() {
        for ok in [
            EXPECTED,
            r"c:\program files\fluxgate\fluxgate.exe",
            r"\\?\C:\Program Files\FluxGate\FluxGate.exe",
            "C:/Program Files/FluxGate/FluxGate.exe",
        ] {
            assert_eq!(verdict(ok, false), Verdict::Allowed, "{ok}");
        }
    }

    #[test]
    fn denies_other_processes() {
        for bad in [
            // 同名但不在安装目录：用户可写目录里放一个 FluxGate.exe 冒充
            r"C:\Users\u\Downloads\FluxGate.exe",
            r"C:\Program Files\FluxGate\sub\FluxGate.exe",
            r"C:\Program Files\FluxGate\FluxGate.exe.evil.exe",
            r"C:\Program Files\FluxGateX\FluxGate.exe",
            r"C:\Windows\System32\cmd.exe",
            r"C:\Program Files\FluxGate\fluxgate-svc.exe",
            "",
        ] {
            assert_eq!(verdict(bad, false), Verdict::Denied, "{bad}");
        }
    }

    #[test]
    fn dev_relax_allows_but_marks_mismatch() {
        assert_eq!(
            verdict(r"C:\Windows\System32\cmd.exe", true),
            Verdict::AllowedRelaxed
        );
        // 路径本来就匹配时仍然是 Allowed，不会被记成放宽
        assert_eq!(verdict(EXPECTED, true), Verdict::Allowed);
    }

    #[test]
    fn dev_build_layout_matches_without_relax() {
        // 开发期 target\debug 下 App 与服务同目录，文件名大小写不同
        let svc = Path::new(r"C:\work\FluxGate\target\debug\fluxgate-svc.exe");
        let expected = expected_caller(svc).expect("parent");
        assert_eq!(
            check(
                Path::new(r"C:\work\FluxGate\target\debug\fluxgate.exe"),
                &expected,
                false
            ),
            Verdict::Allowed
        );
    }
}
