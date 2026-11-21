//! 用户可调的内核设置。配置文本由 fg-compiler 编译（`compiler/compile.rs`），DNS / TUN 模板也在那里。

use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::time::Duration;

use serde::{Deserialize, Serialize};

/// 1024 以下是系统保留端口，普通权限的降级模式绑不上
pub const MIN_MIXED_PORT: u16 = 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Rule,
    Global,
    Direct,
}

impl Mode {
    pub fn label(self) -> &'static str {
        match self {
            Mode::Rule => "规则",
            Mode::Global => "全局",
            Mode::Direct => "直连",
        }
    }
}

/// 用户可调的内核设置，整体以 JSON 存在 `settings` 表的 `core.settings` 键下。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CoreSettings {
    pub mode: Mode,
    pub tun: bool,
    pub allow_lan: bool,
    pub mixed_port: u16,
    pub system_proxy: bool,
}

impl Default for CoreSettings {
    fn default() -> Self {
        Self {
            mode: Mode::Rule,
            tun: false,
            allow_lan: false,
            // 各家客户端惯用的端口：从别的客户端换过来时，浏览器插件、终端代理的配置不用改。
            // 和还开着的旧客户端撞端口由启动前的 `port_available` 检查拦住
            mixed_port: 7890,
            system_proxy: false,
        }
    }
}

/// 混合端口现在能不能用（没有别的程序在监听）。只在内核没占着这个端口时调用才有意义。
///
/// 先连后绑两步都做：Windows 上别人绑了通配地址（0.0.0.0）时，自己再绑回环地址能否成功取决于对方的套接字选项，
/// 只靠试绑定会漏判；而只连不绑又查不出「绑了但还没开始 accept」的情况。
pub fn port_available(port: u16, allow_lan: bool) -> bool {
    let loopback = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    // 超时给短一点：Windows 连一个没人监听的本机端口会重试约 2 秒才返回拒绝
    if TcpStream::connect_timeout(&loopback, Duration::from_millis(200)).is_ok() {
        return false;
    }
    let host = if allow_lan {
        Ipv4Addr::UNSPECIFIED
    } else {
        Ipv4Addr::LOCALHOST
    };
    TcpListener::bind((host, port)).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_deserialize_with_missing_fields() {
        // 旧版本存下的设置缺字段时用默认值补齐，而不是读取失败
        let s: CoreSettings = serde_json::from_str(r#"{"mode":"direct"}"#).expect("parse");
        assert_eq!(s.mode, Mode::Direct);
        assert_eq!(s.mixed_port, 7890);
    }

    #[test]
    fn saved_port_wins_over_default() {
        // 默认端口改过一次（17890 → 7890）：已保存的设置不能被新默认值顶掉
        let s: CoreSettings = serde_json::from_str(r#"{"mixedPort":17890}"#).expect("parse");
        assert_eq!(s.mixed_port, 17890);
    }

    #[test]
    fn port_held_by_a_loopback_listener_is_unavailable() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("bind");
        let port = listener.local_addr().expect("addr").port();
        assert!(!port_available(port, false));
        assert!(!port_available(port, true));
        drop(listener);
        assert!(port_available(port, false));
    }

    #[test]
    fn port_held_by_a_wildcard_listener_is_unavailable() {
        // 别的客户端开了局域网共享时就是这种绑法
        let listener = TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0)).expect("bind");
        let port = listener.local_addr().expect("addr").port();
        assert!(!port_available(port, false));
        assert!(!port_available(port, true));
    }
}
