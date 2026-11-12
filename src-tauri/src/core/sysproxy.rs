//! 系统代理（WinINet）开关与恢复（本任务 design.md §4）。
//!
//! 开启前把用户原来的设置完整备份进 SQLite；关闭、退出、或下次启动发现残留时原样恢复。
//! 实际写系统代理属于 L2 测试，测试前需征得老大同意；这里的决策逻辑是纯函数，有单元测试。

use windows_sys::Win32::Networking::WinInet::{PROXY_TYPE_DIRECT, PROXY_TYPE_PROXY};

use crate::win32::{self, ProxySnapshot};

pub const BACKUP_KEY: &str = "sysproxy.backup";

/// 不走代理的地址：本机与私有网段。`<local>` 表示不含点的主机名。
const BYPASS: &str = "localhost;127.*;10.*;172.16.*;172.17.*;172.18.*;172.19.*;172.20.*;172.21.*;\
172.22.*;172.23.*;172.24.*;172.25.*;172.26.*;172.27.*;172.28.*;172.29.*;172.30.*;172.31.*;192.168.*;<local>";

/// FluxGate 开启系统代理时写入的设置。
pub fn ours(port: u16) -> ProxySnapshot {
    ProxySnapshot {
        flags: PROXY_TYPE_DIRECT | PROXY_TYPE_PROXY,
        server: Some(format!("127.0.0.1:{port}")),
        bypass: Some(BYPASS.into()),
        autoconfig_url: None,
        raw: Vec::new(),
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Restore {
    /// 当前仍是 FluxGate 写入的设置：写回备份
    WriteBackup,
    /// 用户在 FluxGate 开着代理期间手动改过系统代理：尊重用户的改动，只丢弃备份
    KeepCurrent,
}

/// 关闭 / 恢复时怎么处理备份。
pub fn restore_decision(current: &ProxySnapshot, port: u16) -> Restore {
    let ours = ours(port);
    if current.flags & PROXY_TYPE_PROXY != 0 && current.server == ours.server {
        Restore::WriteBackup
    } else {
        Restore::KeepCurrent
    }
}

/// 开启：备份仅在「还没有备份」时生成。已有备份说明上次没恢复就退出了，此时系统里是我们自己的设置，
/// 再备份一次会把用户真正的原始设置覆盖掉。
pub fn enable(existing_backup: Option<ProxySnapshot>, port: u16) -> std::io::Result<ProxySnapshot> {
    let backup = match existing_backup {
        Some(b) => b,
        None => {
            let mut b = win32::query_proxy()?;
            b.raw = win32::read_raw_connections()?;
            b
        }
    };
    win32::set_proxy(&ours(port))?;
    tracing::info!(port, "已开启系统代理");
    Ok(backup)
}

/// 混合端口改了之后，把系统代理改指向新端口。备份不动：之后关闭系统代理恢复的仍是用户最初的设置。
/// 用户在此期间手动改过系统代理的，尊重他的改动，不覆盖。
pub fn repoint(old_port: u16, new_port: u16) -> std::io::Result<()> {
    let current = win32::query_proxy()?;
    match restore_decision(&current, old_port) {
        Restore::WriteBackup => {
            win32::set_proxy(&ours(new_port))?;
            tracing::info!(port = new_port, "系统代理已指向新端口");
        }
        Restore::KeepCurrent => {
            tracing::info!("系统代理已被用户修改，改端口时保留当前设置");
        }
    }
    Ok(())
}

/// 关闭 / 恢复。返回 Ok 后备份即已处理完毕，调用方负责删除备份。
pub fn restore(backup: &ProxySnapshot, port: u16) -> std::io::Result<()> {
    let current = win32::query_proxy()?;
    match restore_decision(&current, port) {
        Restore::WriteBackup => {
            // 先走 API 让 WinINet 内存状态落到原设置，再按原始字节覆盖注册表，消除字符串转码带来的差异
            win32::set_proxy(backup)?;
            if !backup.raw.is_empty() {
                win32::write_raw_connections(&backup.raw)?;
            }
            tracing::info!(raw_values = backup.raw.len(), "已恢复原系统代理设置");
        }
        Restore::KeepCurrent => {
            tracing::info!("系统代理已被用户修改，保留当前设置");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn user_original() -> ProxySnapshot {
        // 与开发机实际情况同形：开着别的代理、存着一个未启用的 PAC 地址
        ProxySnapshot {
            flags: PROXY_TYPE_DIRECT | PROXY_TYPE_PROXY,
            server: Some("127.0.0.1:7890".into()),
            bypass: Some("*.zhihu.com;<local>".into()),
            autoconfig_url: Some("file://C:/x/proxy.pac".into()),
            raw: vec![win32::RawRegValue {
                name: "DefaultConnectionSettings".into(),
                hex: "46000000be10".into(),
            }],
        }
    }

    #[test]
    fn ours_points_to_mixed_port_and_bypasses_lan() {
        let s = ours(17890);
        assert_eq!(s.server.as_deref(), Some("127.0.0.1:17890"));
        assert_eq!(s.flags, PROXY_TYPE_DIRECT | PROXY_TYPE_PROXY);
        let bypass = s.bypass.expect("bypass");
        for needle in ["localhost", "127.*", "192.168.*", "172.31.*", "<local>"] {
            assert!(bypass.split(';').any(|p| p == needle), "{needle}");
        }
        assert!(s.autoconfig_url.is_none());
    }

    #[test]
    fn restores_backup_when_system_still_has_our_setting() {
        assert_eq!(restore_decision(&ours(17890), 17890), Restore::WriteBackup);
    }

    #[test]
    fn keeps_user_change_made_while_we_were_on() {
        // 用户在 FluxGate 开着代理时，手动切回了别的代理软件
        assert_eq!(
            restore_decision(&user_original(), 17890),
            Restore::KeepCurrent
        );
        // 或者手动关掉了代理
        let off = ProxySnapshot {
            flags: PROXY_TYPE_DIRECT,
            ..ours(17890)
        };
        assert_eq!(restore_decision(&off, 17890), Restore::KeepCurrent);
    }

    #[test]
    fn after_repoint_only_the_new_port_counts_as_ours() {
        // 改端口后系统里是指向新端口的设置：按新端口判断才会恢复备份，按旧端口判断会被当成「用户改过」
        let repointed = ours(17891);
        assert_eq!(restore_decision(&repointed, 17891), Restore::WriteBackup);
        assert_eq!(restore_decision(&repointed, 17890), Restore::KeepCurrent);
    }

    #[test]
    fn hex_round_trips_and_rejects_garbage() {
        let bytes = [0u8, 0x46, 0xbe, 0xff];
        assert_eq!(win32::to_hex(&bytes), "0046beff");
        assert_eq!(win32::from_hex("0046beff").as_deref(), Some(&bytes[..]));
        assert_eq!(win32::from_hex("abc"), None);
        assert_eq!(win32::from_hex("zz"), None);
    }

    #[test]
    fn old_backup_without_raw_field_still_loads() {
        // 本字段加入前存下的备份（只有四项字符串）也要能读出来并恢复
        let old = r#"{"flags":3,"server":"127.0.0.1:7890","bypass":null,"autoconfig_url":null}"#;
        let b: ProxySnapshot = serde_json::from_str(old).expect("parse");
        assert!(b.raw.is_empty());
    }

    #[test]
    fn backup_round_trips_through_json_with_all_fields() {
        let b = user_original();
        let json = serde_json::to_string(&b).expect("ser");
        let back: ProxySnapshot = serde_json::from_str(&json).expect("de");
        assert_eq!(back, b);
    }
}
