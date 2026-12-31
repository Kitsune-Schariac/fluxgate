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

/// 订阅内核的一个 WebSocket 推送（`/logs`、`/connections`、`/traffic`、`/memory`），每条消息按 JSON 解析后回调；
/// 解析不了的消息跳过。连接断开（内核重启等）时返回，由调用方决定是否重连。
async fn stream_json<T: serde::de::DeserializeOwned>(
    ep: &Endpoint,
    path_and_query: &str,
    mut on_item: impl FnMut(T),
) -> Result<(), String> {
    let url = format!("ws://127.0.0.1:{}{path_and_query}", ep.port);
    let mut req = url.into_client_request().map_err(|e| e.to_string())?;
    let auth =
        HeaderValue::from_str(&format!("Bearer {}", ep.secret)).map_err(|e| e.to_string())?;
    req.headers_mut().insert("Authorization", auth);
    let (mut ws, _) = tokio_tungstenite::connect_async(req)
        .await
        .map_err(|e| format!("连接内核推送失败：{e}"))?;
    while let Some(msg) = ws.next().await {
        let text = match msg.map_err(|e| e.to_string())? {
            Message::Text(t) => t,
            Message::Close(_) => break,
            _ => continue,
        };
        if let Ok(item) = serde_json::from_str::<T>(&text) {
            on_item(item);
        }
    }
    Ok(())
}

/// 订阅 `/logs`，每收到一条就回调。
pub async fn stream_logs(
    ep: &Endpoint,
    level: LogLevel,
    mut on_entry: impl FnMut(LogEntry),
) -> Result<(), String> {
    stream_json(
        ep,
        &format!("/logs?level={}", level.as_query()),
        |raw: RawLog| {
            let time = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX));
            on_entry(LogEntry {
                level: raw.level,
                message: raw.payload,
                time,
            });
        },
    )
    .await
}

/// `/connections` 的一份快照（V1 实测结构，见父任务 research/tech-facts.md）。只声明用到的字段。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionsSnapshot {
    /// 内核启动以来的全局累计字节，内核重启归零
    pub upload_total: u64,
    pub download_total: u64,
    /// 没有连接时内核给的是 `null` 而不是 `[]`
    #[serde(default)]
    pub connections: Option<Vec<Connection>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub id: String,
    /// 该连接累计字节
    #[serde(default)]
    pub upload: u64,
    #[serde(default)]
    pub download: u64,
    /// RFC 3339，带时区
    #[serde(default)]
    pub start: String,
    /// 出站链，从最终节点到最外层的组，例如 `["节点A", "智能组"]`
    #[serde(default)]
    pub chains: Vec<String>,
    /// `Match` / `DomainSuffix` / `RuleSet` …（驼峰写法，不是配置里的 `DOMAIN-SUFFIX`）
    #[serde(default)]
    pub rule: String,
    #[serde(default)]
    pub rule_payload: String,
    #[serde(default)]
    pub metadata: Metadata,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Metadata {
    pub network: String,
    pub host: String,
    pub sniff_host: String,
    #[serde(rename = "destinationIP")]
    pub destination_ip: String,
    /// 实际连上的地址；经 HTTP 代理按域名访问时 `destinationIP` 为空，只有它有值
    pub remote_destination: String,
    /// 进程名；`find-process-mode: strict` 且没有 PROCESS-NAME 规则时为空串
    pub process: String,
    /// 本机端口 / 远端端口。内核给的是字符串；Android 反查应用归属要用（V5）
    pub source_port: String,
    pub destination_port: String,
    /// `normal` / `fake-ip`（内核字段名是 `dnsMode`）。fake-ip 时应用连的是假 IP，
    /// `destinationIP` 拼不出归属查询的四元组，要以 `host` 回问内核的 DNS（design §6）
    pub dns_mode: String,
    /// 从哪个监听进来的，只有配置里 `listeners` 的连接才有
    pub inbound_name: String,
    /// 入站类型，如 `Tun`、`Socks5`
    #[serde(rename = "type")]
    pub kind: String,
}

impl Connection {
    /// 内核自己发起的连接，例如某个节点经另一个节点拨号。
    pub fn is_inner(&self) -> bool {
        self.metadata.kind == "Inner"
    }
}

/// 订阅 `/connections?interval=1000`，每秒一份全量快照。
pub async fn stream_connections(
    ep: &Endpoint,
    on_snapshot: impl FnMut(ConnectionsSnapshot),
) -> Result<(), String> {
    stream_json(ep, "/connections?interval=1000", on_snapshot).await
}

/// `/traffic` 的一条：当前每秒上下行字节。
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct TrafficRate {
    pub up: u64,
    pub down: u64,
}

pub async fn stream_traffic(ep: &Endpoint, on_rate: impl FnMut(TrafficRate)) -> Result<(), String> {
    stream_json(ep, "/traffic", on_rate).await
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct MemoryUsage {
    /// 字节
    pub inuse: u64,
}

pub async fn stream_memory(ep: &Endpoint, on_usage: impl FnMut(MemoryUsage)) -> Result<(), String> {
    stream_json(ep, "/memory", on_usage).await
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
    /// 组的全部成员；节点没有
    #[serde(default)]
    all: Vec<String>,
    /// 内核记的测速历史，每次 `/proxies/{name}/delay`（含引擎探测）都会追加一条
    #[serde(default)]
    history: Vec<DelayRecord>,
}

#[derive(Deserialize)]
struct DelayRecord {
    delay: u32,
}

/// 组的当前成员与全部成员（`GLOBAL` 这类内核内置组用）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupMembers {
    pub now: Option<String>,
    pub all: Vec<String>,
}

/// 每个代理最近一次测速：`Some(ms)` 成功，`None` 失败（内核记为 0）。没测过的不出现在表里。
fn last_delays(
    proxies: std::collections::HashMap<String, ProxyEntry>,
) -> std::collections::HashMap<String, Option<u32>> {
    proxies
        .into_iter()
        .filter_map(|(name, entry)| {
            let last = entry.history.last()?;
            Some((name, (last.delay > 0).then_some(last.delay)))
        })
        .collect()
}

/// `GET /proxies`：各代理最近一次测速结果。窗口重新打开时靠它恢复延迟，不用后端另存一份。
pub async fn proxy_delays(
    ep: &Endpoint,
) -> Result<std::collections::HashMap<String, Option<u32>>, String> {
    let resp = http()?
        .get(format!("http://127.0.0.1:{}/proxies", ep.port))
        .bearer_auth(&ep.secret)
        .send()
        .await
        .map_err(|e| format!("读取延迟失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("读取延迟失败：HTTP {}", resp.status()));
    }
    let body: ProxiesResponse = resp
        .json()
        .await
        .map_err(|e| format!("读取延迟失败：{e}"))?;
    Ok(last_delays(body.proxies))
}

/// `GET /proxies/{name}`：组的当前成员与全部成员。
pub async fn proxy_group(ep: &Endpoint, name: &str) -> Result<GroupMembers, String> {
    let resp = http()?
        .get(format!(
            "http://127.0.0.1:{}/proxies/{}",
            ep.port,
            path_segment(name)
        ))
        .bearer_auth(&ep.secret)
        .send()
        .await
        .map_err(|e| format!("读取代理组失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("读取代理组失败：HTTP {}", resp.status()));
    }
    let entry: ProxyEntry = resp
        .json()
        .await
        .map_err(|e| format!("读取代理组失败：{e}"))?;
    Ok(GroupMembers {
        now: entry.now,
        all: entry.all,
    })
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
#[serde(rename_all = "PascalCase")]
struct DnsReply {
    #[serde(default)]
    answer: Vec<DnsAnswer>,
}

#[derive(Deserialize)]
struct DnsAnswer {
    data: String,
}

/// `GET /dns/query`：反查地址对应的域名，查不到是 `Ok(None)`。
pub async fn reverse_lookup(
    client: &reqwest::Client,
    ep: &Endpoint,
    ip: std::net::Ipv4Addr,
) -> Result<Option<String>, String> {
    let [a, b, c, d] = ip.octets();
    let resp = client
        .get(format!(
            "http://127.0.0.1:{}/dns/query?name={d}.{c}.{b}.{a}.in-addr.arpa&type=PTR",
            ep.port
        ))
        .bearer_auth(&ep.secret)
        .timeout(std::time::Duration::from_secs(5))
        .send()
        .await
        .map_err(|e| format!("反查失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("反查失败：HTTP {}", resp.status()));
    }
    let reply: DnsReply = resp.json().await.map_err(|e| format!("反查失败：{e}"))?;
    Ok(reply.answer.into_iter().next().map(|answer| answer.data))
}

/// `GET /connections`：当前的全部连接。
pub async fn connections(
    client: &reqwest::Client,
    ep: &Endpoint,
) -> Result<Vec<Connection>, String> {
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
    let snapshot: ConnectionsSnapshot = resp
        .json()
        .await
        .map_err(|e| format!("读取连接列表失败：{e}"))?;
    Ok(snapshot.connections.unwrap_or_default())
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

/// `DELETE /connections/{id}`：断开一条连接（连接页）。
pub async fn close_connection(ep: &Endpoint, id: &str) -> Result<(), String> {
    // id 原样拼进路径，所以先校验字符集（见 close_connections_via）
    if !is_connection_id(id) {
        return Err("连接 id 不合法".into());
    }
    send_delete(ep, &format!("/connections/{id}")).await
}

/// `DELETE /connections`：断开全部连接。
pub async fn close_all_connections(ep: &Endpoint) -> Result<(), String> {
    send_delete(ep, "/connections").await
}

async fn send_delete(ep: &Endpoint, path: &str) -> Result<(), String> {
    let resp = http()?
        .delete(format!("http://127.0.0.1:{}{path}", ep.port))
        .bearer_auth(&ep.secret)
        .send()
        .await
        .map_err(|e| format!("断开连接失败：{e}"))?;
    if resp.status().is_success() {
        Ok(())
    } else {
        Err(format!("断开连接失败：HTTP {}", resp.status()))
    }
}

fn is_connection_id(id: &str) -> bool {
    !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn last_delay_comes_from_the_end_of_history_and_zero_means_failed() {
        let body: ProxiesResponse = serde_json::from_str(
            r#"{"proxies":{
                "东京 01":{"type":"Vless","history":[{"time":"t1","delay":80},{"time":"t2","delay":62}]},
                "台北 01":{"type":"Vmess","history":[{"time":"t1","delay":0}]},
                "伦敦 01":{"type":"Vless","history":[]},
                "节点选择":{"type":"Selector","now":"东京 01","all":["东京 01","台北 01"]}
            }}"#,
        )
        .expect("测速历史样例应能解析");
        let delays = last_delays(body.proxies);
        assert_eq!(delays.get("东京 01"), Some(&Some(62)));
        assert_eq!(delays.get("台北 01"), Some(&None));
        assert!(!delays.contains_key("伦敦 01"));
        assert!(!delays.contains_key("节点选择"));
    }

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

    /// V1 实测时内核返回的原文（只删了与解析无关的几个字段）。
    const SNAPSHOT: &str = r#"{
        "downloadTotal": 713964, "uploadTotal": 672,
        "connections": [{
            "id": "999d2262-acba-4b46-af89-bc9f62c9ddf0",
            "metadata": {
                "network": "tcp", "type": "HTTPS", "sourceIP": "127.0.0.1", "destinationIP": "",
                "sourceGeoIP": null, "destinationGeoIP": null, "sourcePort": "6654", "destinationPort": "443",
                "host": "mirrors.aliyun.com", "dnsMode": "normal", "uid": 0, "process": "", "processPath": "",
                "remoteDestination": "36.136.90.155", "dscp": 0, "sniffHost": ""
            },
            "upload": 672, "download": 713964, "start": "2026-11-09T17:20:24.0461956+08:00",
            "chains": ["DIRECT"], "providerChains": [""], "rule": "Match", "rulePayload": ""
        }],
        "memory": 0
    }"#;

    #[test]
    fn parses_connections_snapshot_from_kernel() {
        let snap: ConnectionsSnapshot = serde_json::from_str(SNAPSHOT).expect("parse snapshot");
        assert_eq!(snap.download_total, 713_964);
        assert_eq!(snap.upload_total, 672);
        let conns = snap.connections.expect("connections");
        let c = &conns[0];
        assert_eq!(c.id, "999d2262-acba-4b46-af89-bc9f62c9ddf0");
        assert_eq!((c.upload, c.download), (672, 713_964));
        assert_eq!(c.chains, ["DIRECT"]);
        assert_eq!(c.rule, "Match");
        assert_eq!(c.metadata.host, "mirrors.aliyun.com");
        assert_eq!(c.metadata.destination_ip, "");
        assert_eq!(c.metadata.remote_destination, "36.136.90.155");
        assert_eq!(c.metadata.network, "tcp");
        assert_eq!(c.metadata.source_port, "6654");
        assert_eq!(c.metadata.destination_port, "443");
    }

    #[test]
    fn null_connections_parse_as_none() {
        let snap: ConnectionsSnapshot = serde_json::from_str(
            r#"{"downloadTotal":0,"uploadTotal":0,"connections":null,"memory":0}"#,
        )
        .expect("parse");
        assert!(snap.connections.is_none());
    }
}
