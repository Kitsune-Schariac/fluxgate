//! mihomo 外部控制接口客户端。只连 127.0.0.1，必须带 secret。

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::Message;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Endpoint {
    pub port: u16,
    pub secret: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LogLevel {
    Debug,
    Info,
    Warning,
    Error,
}

impl LogLevel {
    fn as_query(self) -> &'static str {
        match self {
            LogLevel::Debug => "debug",
            LogLevel::Info => "info",
            LogLevel::Warning => "warning",
            LogLevel::Error => "error",
        }
    }
}

/// 推给前端的一条内核日志。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    pub level: String,
    pub message: String,
    /// Unix 毫秒，前端显示用
    pub time: u64,
}

#[derive(Deserialize)]
struct RawLog {
    #[serde(rename = "type")]
    level: String,
    payload: String,
}

/// 订阅 `/logs`，每收到一条就回调。连接断开（内核重启等）时返回，由调用方决定是否重连。
pub async fn stream_logs(
    ep: &Endpoint,
    level: LogLevel,
    mut on_entry: impl FnMut(LogEntry),
) -> Result<(), String> {
    let url = format!("ws://127.0.0.1:{}/logs?level={}", ep.port, level.as_query());
    let mut req = url.into_client_request().map_err(|e| e.to_string())?;
    let auth =
        HeaderValue::from_str(&format!("Bearer {}", ep.secret)).map_err(|e| e.to_string())?;
    req.headers_mut().insert("Authorization", auth);
    let (mut ws, _) = tokio_tungstenite::connect_async(req)
        .await
        .map_err(|e| format!("连接内核日志失败：{e}"))?;
    while let Some(msg) = ws.next().await {
        let text = match msg.map_err(|e| e.to_string())? {
            Message::Text(t) => t,
            Message::Close(_) => break,
            _ => continue,
        };
        if let Ok(raw) = serde_json::from_str::<RawLog>(&text) {
            let time = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX));
            on_entry(LogEntry {
                level: raw.level,
                message: raw.payload,
                time,
            });
        }
    }
    Ok(())
}
