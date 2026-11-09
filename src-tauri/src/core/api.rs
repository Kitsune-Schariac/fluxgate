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

/// 切换引擎长期持有的客户端：探测频繁，每次新建客户端会重复初始化 TLS 与连接池。
/// 不设全局超时，由每个请求按自己的测速超时设置。
pub fn controller_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .no_proxy()
        .build()
        .map_err(|e| e.to_string())
}

#[derive(Deserialize)]
struct DelayResponse {
    delay: u32,
}

/// `GET /proxies/{name}/delay`：单节点测速。不用组测速接口，它会清除自动组的 fixed 选择。
///
/// - `Ok(Some(ms))`：成功
/// - `Ok(None)`：内核正常回应了失败（超时 504、测速出错 503、节点不存在 404 等），记为节点失败
/// - `Err`：控制接口本身不可达（内核重启、热重载中），**不能**记成节点失败
pub async fn proxy_delay(
    client: &reqwest::Client,
    ep: &Endpoint,
    name: &str,
    url: &str,
    timeout_ms: u32,
) -> Result<Option<u32>, String> {
    let resp = client
        .get(format!(
            "http://127.0.0.1:{}/proxies/{}/delay?url={}&timeout={timeout_ms}",
            ep.port,
            path_segment(name),
            path_segment(url)
        ))
        .bearer_auth(&ep.secret)
        // 比测速超时多留 2 秒：内核自己的超时先到，返回 504，才能和「控制接口卡住」区分开
        .timeout(std::time::Duration::from_millis(
            u64::from(timeout_ms) + 2000,
        ))
        .send()
        .await
        .map_err(|e| format!("连接内核控制接口失败：{e}"))?;
    if !resp.status().is_success() {
        return Ok(None);
    }
    // 2xx 却解析不出 delay：内核行为变了，按失败记，不能当成控制接口不可达而无限重试
    Ok(resp.json::<DelayResponse>().await.ok().map(|d| d.delay))
}

/// `GET /proxies/{group}`：组当前选中的成员。
pub async fn proxy_now(
    client: &reqwest::Client,
    ep: &Endpoint,
    group: &str,
) -> Result<Option<String>, String> {
    let resp = client
        .get(format!(
            "http://127.0.0.1:{}/proxies/{}",
            ep.port,
            path_segment(group)
        ))
        .bearer_auth(&ep.secret)
        .timeout(std::time::Duration::from_secs(5))
        .send()
        .await
        .map_err(|e| format!("读取当前选择失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("读取当前选择失败：HTTP {}", resp.status()));
    }
    let entry: ProxyEntry = resp
        .json()
        .await
        .map_err(|e| format!("读取当前选择失败：{e}"))?;
    Ok(entry.now)
}

#[derive(Deserialize)]
struct ConnectionsResponse {
    #[serde(default)]
    connections: Option<Vec<ConnectionEntry>>,
}

#[derive(Deserialize)]
struct ConnectionEntry {
    id: String,
    /// 出站链，从最终节点到最外层的组，例如 `["节点A", "智能组"]`
    chains: Vec<String>,
}

/// 断开出站链里同时经过 `group` 和 `node` 的连接，返回断开的条数。V3 实测：select 组切换后，
/// 已建立的连接继续走旧节点，切换引擎因故障切走时用它把这些连接断掉。
pub async fn close_connections_via(
    client: &reqwest::Client,
    ep: &Endpoint,
    group: &str,
    node: &str,
) -> Result<usize, String> {
    let resp = client
        .get(format!("http://127.0.0.1:{}/connections", ep.port))
        .bearer_auth(&ep.secret)
        .timeout(std::time::Duration::from_secs(5))
        .send()
        .await
        .map_err(|e| format!("读取连接列表失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("读取连接列表失败：HTTP {}", resp.status()));
    }
    let body: ConnectionsResponse = resp
        .json()
        .await
        .map_err(|e| format!("读取连接列表失败：{e}"))?;
    let ids: Vec<String> = body
        .connections
        .unwrap_or_default()
        .into_iter()
        .filter(|c| c.chains.iter().any(|x| x == group) && c.chains.iter().any(|x| x == node))
        .map(|c| c.id)
        // id 原样放进路径：内核按原始路径参数比对，不做解码，编码后的 `%2D` 永远对不上（L1 实测踩过）。
        // id 是 UUID，只放行 [0-9A-Za-z-]，别的字符不该出现，出现就跳过而不是拼进 URL
        .filter(|id| is_connection_id(id))
        .collect();
    let mut requested = 0;
    for id in ids {
        // 内核对不存在的 id 也回 204，所以这里只能统计「请求了几条」，不代表都真的断开了；
        // 单条失败（连接恰好自己结束了）不影响其他
        let ok = client
            .delete(format!("http://127.0.0.1:{}/connections/{id}", ep.port))
            .bearer_auth(&ep.secret)
            .timeout(std::time::Duration::from_secs(5))
            .send()
            .await
            .is_ok_and(|r| r.status().is_success());
        if ok {
            requested += 1;
        }
    }
    Ok(requested)
}

fn is_connection_id(id: &str) -> bool {
    !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn group_names_are_percent_encoded_in_path() {
        assert_eq!(path_segment("日本 / SG"), "%E6%97%A5%E6%9C%AC%20%2F%20SG");
        assert_eq!(path_segment("Proxy"), "Proxy");
    }

    #[test]
    fn connection_ids_must_be_plain_uuid_characters() {
        assert!(is_connection_id("73502845-1f2a-4c1b-9a7e-0123456789ab"));
        assert!(!is_connection_id(""));
        assert!(!is_connection_id("../configs"));
        assert!(!is_connection_id("a?b"));
    }
}
