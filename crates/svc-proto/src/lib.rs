//! App ↔ fluxgate-svc 命名管道协议（JSON 行协议，每行一个请求或响应）。
//!
//! 这是 App 与服务唯一共享的 crate（design.md §3）。骨架阶段只有 `ping`，
//! `apply_config` / `start_core` 等操作由 fg-core-runtime 在此扩展。

use serde::{Deserialize, Serialize};

/// 服务监听的命名管道名。
pub const PIPE_NAME: &str = r"\\.\pipe\fluxgate-svc";

/// 协议版本：请求/响应结构出现不兼容变更时递增，App 用 `ping` 的返回值判断服务是否需要升级。
pub const PROTOCOL_VERSION: u32 = 1;

/// App 发给服务的请求，按 `op` 字段区分。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Request {
    Ping,
}

/// 服务返回给 App 的响应。失败统一走 `Error`，不在各操作里各自定义错误形状。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Response {
    Pong {
        service_version: String,
        protocol_version: u32,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_wire_format_is_tagged_by_op() {
        let line = encode_line(&Request::Ping).expect("encode");
        assert_eq!(line, "{\"op\":\"ping\"}\n");
    }

    #[test]
    fn response_round_trips_through_a_line() {
        let pong = Response::Pong {
            service_version: "0.1.0".into(),
            protocol_version: PROTOCOL_VERSION,
        };
        let line = encode_line(&pong).expect("encode");
        assert!(line.ends_with('\n') && !line[..line.len() - 1].contains('\n'));
        let back: Response = decode_line(&line).expect("decode");
        assert_eq!(back, pong);
    }

    #[test]
    fn decode_accepts_crlf_and_rejects_unknown_op() {
        let req: Request = decode_line("{\"op\":\"ping\"}\r\n").expect("decode");
        assert_eq!(req, Request::Ping);
        assert!(decode_line::<Request>("{\"op\":\"format_disk\"}").is_err());
    }
}
