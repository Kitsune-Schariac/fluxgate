//! App ↔ fluxgate-svc 命名管道协议（JSON 行协议，每行一个请求或响应）。
//!
//! 这是 App 与服务唯一共享的 crate（父任务 design.md §3）。同一个 fluxgate-svc 可执行文件有两种运行方式：
//! 作为 Windows 服务（SYSTEM，系统管道）或由 App 以用户权限拉起的降级模式（用户管道），协议完全相同。
//!
//! 另外收纳两个纯函数模块：配置净化 `sanitize` 与退避策略 `backoff`。它们原本只在服务里用，
//! Android 上没有服务、由 App 直接监管内核，也要执行同一套规则（fg-mobile-android design §4）。
//! 放在这里而不是核心 crate，是为了让 SYSTEM 服务继续只依赖这一个小 crate，不把数据库、HTTP、脚本引擎带进去。

pub mod backoff;
pub mod sanitize;

use serde::{Deserialize, Serialize};

/// 服务模式（SYSTEM）监听的命名管道名。
pub const PIPE_NAME: &str = r"\\.\pipe\fluxgate-svc";

/// 协议版本：请求/响应结构出现不兼容变更时递增，App 用 `ping` 的返回值判断服务是否需要升级。
pub const PROTOCOL_VERSION: u32 = 2;

/// `start_core` 在服务从未收到过配置时返回的错误消息前缀。App 据此判断要不要先下发一份最小配置
/// （模型编译失败时 App 不下发，服务用上次保存的配置启动；全新安装时没有「上次」）。
/// 已发布的服务用的就是这段文字，所以只增加常量、不改协议版本。
pub const NO_CONFIG_ERROR: &str = "尚未下发配置";

/// 降级模式（用户权限）的管道名。带上用户名，避免同一台机器的多个登录用户互相连错。
/// 非字母数字字符按码点编码（`汉` → `u6c49`），而不是统一替换成 `_`：中文用户名替换后会互相撞名。
pub fn user_pipe_name(user: &str) -> String {
    let mut safe = String::with_capacity(user.len());
    for c in user.chars() {
        if c.is_ascii_alphanumeric() {
            // Windows 用户名大小写不敏感
            safe.push(c.to_ascii_lowercase());
        } else {
            safe.push_str(&format!("u{:x}", c as u32));
        }
    }
    format!(r"\\.\pipe\fluxgate-svc-user-{safe}")
}

/// App 发给服务的请求，按 `op` 字段区分。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Request {
    Ping,
    /// 下发配置。服务净化后落盘；内核在运行就热重载，否则只落盘。
    ApplyConfig {
        yaml: String,
    },
    StartCore,
    StopCore,
    RestartCore,
    /// 获取当前内核 API 的地址与 secret。内核未运行时返回错误。
    CoreEndpoint,
}

/// 服务以什么身份运行。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServiceMode {
    /// Windows 服务，SYSTEM 权限，可用 TUN。
    System,
    /// App 拉起的降级模式，用户权限，TUN 被强制关闭。
    User,
}

/// 内核进程状态。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum CoreState {
    Stopped,
    Running {
        pid: u32,
    },
    /// 异常退出后等待拉起，`attempt` 从 1 开始。
    Restarting {
        attempt: u32,
        delay_ms: u64,
    },
    /// 短时间内连续崩溃，已停止自动拉起，需要用户手动启动。
    Faulted {
        reason: String,
    },
}

/// 服务返回给 App 的响应。失败统一走 `Error`，不在各操作里各自定义错误形状。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Response {
    Pong {
        service_version: String,
        protocol_version: u32,
        mode: ServiceMode,
        core: CoreState,
    },
    Ok,
    Endpoint {
        port: u16,
        secret: String,
    },
    Error {
        message: String,
    },
}

/// 编码为一行 JSON（含结尾换行），管道两端都按行读取。
pub fn encode_line<T: Serialize>(msg: &T) -> serde_json::Result<String> {
    let mut line = serde_json::to_string(msg)?;
    line.push('\n');
    Ok(line)
}

/// 解码一行 JSON，容忍行尾的 `\r\n` / `\n`。
pub fn decode_line<'a, T: Deserialize<'a>>(line: &'a str) -> serde_json::Result<T> {
    serde_json::from_str(line.trim_end_matches(['\r', '\n']))
}

/// 单行最大字节数。配置 YAML 走 `apply_config`，上限与服务端净化的输入上限一致，再留出 JSON 转义的余量。
pub const MAX_LINE_BYTES: usize = 20 * 1024 * 1024;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_wire_format_is_tagged_by_op() {
        assert_eq!(
            encode_line(&Request::Ping).expect("encode"),
            "{\"op\":\"ping\"}\n"
        );
        assert_eq!(
            encode_line(&Request::ApplyConfig {
                yaml: "a: 1\n".into()
            })
            .expect("encode"),
            "{\"op\":\"apply_config\",\"yaml\":\"a: 1\\n\"}\n"
        );
    }

    #[test]
    fn response_round_trips_through_a_line() {
        let samples = [
            Response::Pong {
                service_version: "0.1.0".into(),
                protocol_version: PROTOCOL_VERSION,
                mode: ServiceMode::User,
                core: CoreState::Restarting {
                    attempt: 2,
                    delay_ms: 2000,
                },
            },
            Response::Endpoint {
                port: 50123,
                secret: "ab".into(),
            },
            Response::Ok,
        ];
        for msg in samples {
            let line = encode_line(&msg).expect("encode");
            // 内嵌换行必须被转义，否则按行读取会把一条消息切成两条
            assert!(line.ends_with('\n') && !line[..line.len() - 1].contains('\n'));
            let back: Response = decode_line(&line).expect("decode");
            assert_eq!(back, msg);
        }
    }

    #[test]
    fn decode_accepts_crlf_and_rejects_unknown_op() {
        let req: Request = decode_line("{\"op\":\"ping\"}\r\n").expect("decode");
        assert_eq!(req, Request::Ping);
        assert!(decode_line::<Request>("{\"op\":\"format_disk\"}").is_err());
    }

    #[test]
    fn user_pipe_name_is_safe_and_collision_free() {
        assert_eq!(
            user_pipe_name("汉江"),
            r"\\.\pipe\fluxgate-svc-user-u6c49u6c5f"
        );
        assert_ne!(user_pipe_name("汉江"), user_pipe_name("王五"));
        assert_eq!(user_pipe_name("Alice"), user_pipe_name("alice"));
        assert_eq!(user_pipe_name(r"a\b"), r"\\.\pipe\fluxgate-svc-user-au5cb");
    }
}
