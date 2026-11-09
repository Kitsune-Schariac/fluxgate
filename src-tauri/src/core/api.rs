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

/// 控制接口只在本机，必须 `no_proxy`：环境里的 HTTP(S)_PROXY 会把 127.0.0.1 的请求转给别的代理软件。
fn http() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(5))
        .build()
        .map_err(|e| e.to_string())
}

/// 组名可能含中文、空格、斜杠，放进路径前逐字节编码（只保留不需要编码的字符）。
fn path_segment(name: &str) -> String {
    percent_encoding::utf8_percent_encode(name, percent_encoding::NON_ALPHANUMERIC).to_string()
}

#[derive(Deserialize)]
struct ProxiesResponse {
    proxies: std::collections::HashMap<String, ProxyEntry>,
}

#[derive(Deserialize)]
struct ProxyEntry {
    now: Option<String>,
}

/// `GET /proxies`：各组当前选中的成员（组名 → 成员名）。节点和不可选择的条目没有 `now`，不返回。
pub async fn group_selections(
    ep: &Endpoint,
) -> Result<std::collections::HashMap<String, String>, String> {
    let resp = http()?
        .get(format!("http://127.0.0.1:{}/proxies", ep.port))
        .bearer_auth(&ep.secret)
        .send()
        .await
        .map_err(|e| format!("读取当前选择失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("读取当前选择失败：HTTP {}", resp.status()));
    }
    let body: ProxiesResponse = resp
        .json()
        .await
        .map_err(|e| format!("读取当前选择失败：{e}"))?;
    Ok(body
        .proxies
        .into_iter()
        .filter_map(|(name, entry)| entry.now.map(|now| (name, now)))
        .collect())
}

/// `PUT /proxies/{group}`：切换 select 组的当前成员。成员不在组里时内核返回 400。
pub async fn select_proxy(ep: &Endpoint, group: &str, member: &str) -> Result<(), String> {
    let resp = http()?
        .put(format!(
            "http://127.0.0.1:{}/proxies/{}",
            ep.port,
            path_segment(group)
        ))
        .bearer_auth(&ep.secret)
        .json(&serde_json::json!({ "name": member }))
        .send()
        .await
        .map_err(|e| format!("切换失败：{e}"))?;
    if resp.status().is_success() {
        Ok(())
    } else {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        Err(format!("切换失败：HTTP {status} {text}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn group_names_are_percent_encoded_in_path() {
        assert_eq!(path_segment("日本 / SG"), "%E6%97%A5%E6%9C%AC%20%2F%20SG");
        assert_eq!(path_segment("Proxy"), "Proxy");
    }
}
