//! 拉取订阅（本任务 design.md §4）。
//!
//! 直连必须 `.no_proxy()`：reqwest 默认读 `HTTP(S)_PROXY`，开发机上它指向 FlClash，会让「直连」悄悄走了别的代理。
//! 错误消息一律用 `without_url()` 去掉 URL：订阅 URL 的路径和参数里通常就是 token，不能进日志和界面。

use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use percent_encoding::percent_decode_str;
use reqwest::header::HeaderMap;

/// 与服务端配置上限一致：再大的订阅合并后也下发不了。
pub const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const TOTAL_TIMEOUT: Duration = Duration::from_secs(30);

/// `subscription-userinfo` 头。字段缺失就是 None。
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct UserInfo {
    pub upload: Option<i64>,
    pub download: Option<i64>,
    pub total: Option<i64>,
    pub expire: Option<i64>,
}

#[derive(Debug)]
pub struct Fetched {
    pub body: Vec<u8>,
    pub userinfo: Option<UserInfo>,
    /// 用户没填名称时的默认名：profile-title → content-disposition 文件名 → 主机名
    pub suggested_name: String,
}

/// Android 的 TLS：ring + 编进程序的 Mozilla 根证书（fg-mobile-spike V7 方案②）。
/// 不认系统和用户安装的 CA，用私有 CA 签发证书的自建订阅在 Android 上会被拒绝。
#[cfg(target_os = "android")]
fn android_tls_config() -> Result<rustls::ClientConfig, String> {
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let provider = std::sync::Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| format!("无法初始化 TLS：{e}"))?
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(config)
}

/// 校验订阅 URL，返回主机名（用于日志和默认名称）。
pub fn validate_url(url: &str) -> Result<String, String> {
    let parsed = reqwest::Url::parse(url.trim()).map_err(|_| "订阅链接格式不正确".to_owned())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("订阅链接只支持 http 和 https".into());
    }
    parsed
        .host_str()
        .map(str::to_owned)
        .ok_or_else(|| "订阅链接缺少主机名".to_owned())
}

/// `proxy` 为 Some 时经 FluxGate 自己的 mixed-port 拉取；第二个元素是 mixed-port 的鉴权凭据，
/// Android 上必须带（本机其他应用也能连这个端口，V11）。
pub async fn fetch(
    url: &str,
    user_agent: &str,
    proxy: Option<(u16, Option<(String, String)>)>,
) -> Result<Fetched, String> {
    let host = validate_url(url)?;
    let builder = reqwest::Client::builder()
        .user_agent(user_agent)
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(TOTAL_TIMEOUT);
    // Android 上的 reqwest 既没有加密实现也没有根证书（rustls-no-provider），https 要靠这份配好的 rustls
    #[cfg(target_os = "android")]
    let builder = builder.tls_backend_preconfigured(android_tls_config()?);
    let builder = match proxy {
        Some((port, auth)) => {
            let mut proxy = reqwest::Proxy::all(format!("http://127.0.0.1:{port}"))
                .map_err(|e| format!("代理设置无效：{e}"))?;
            if let Some((user, pass)) = auth {
                proxy = proxy.basic_auth(&user, &pass);
            }
            builder.proxy(proxy)
        }
        None => builder.no_proxy(),
    };
    let client = builder
        .build()
        .map_err(|e| format!("无法创建 HTTP 客户端：{}", e.without_url()))?;

    let mut resp = client.get(url.trim()).send().await.map_err(request_error)?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("服务器返回 HTTP {}", status.as_u16()));
    }
    if resp
        .content_length()
        .is_some_and(|len| len > MAX_BODY_BYTES as u64)
    {
        return Err(too_large());
    }
    let userinfo = resp
        .headers()
        .get("subscription-userinfo")
        .and_then(|v| v.to_str().ok())
        .and_then(parse_userinfo);
    let suggested_name = suggested_name(resp.headers()).unwrap_or(host);

    // 流式读取并在超限时中止：Content-Length 可能缺失或不实
    let mut body = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(request_error)? {
        if body.len() + chunk.len() > MAX_BODY_BYTES {
            return Err(too_large());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(Fetched {
        body,
        userinfo,
        suggested_name,
    })
}

fn too_large() -> String {
    format!("订阅内容超过 {} MiB 上限", MAX_BODY_BYTES / 1024 / 1024)
}

fn request_error(e: reqwest::Error) -> String {
    if e.is_timeout() {
        return "请求超时".into();
    }
    let e = e.without_url();
    if e.is_connect() {
        return format!("连接失败：{}", root_cause(&e));
    }
    format!("请求失败：{}", root_cause(&e))
}

/// reqwest 的顶层消息只有「error sending request」，真正有用的原因（DNS、证书、拒绝连接）在 source 链末端。
fn root_cause(e: &(dyn std::error::Error + 'static)) -> String {
    let mut cur = e;
    while let Some(next) = cur.source() {
        cur = next;
    }
    cur.to_string()
}

/// 解析 `upload=1; download=2; total=3; expire=4`。键大小写不敏感，容忍空格、缺项、小数；
/// expire 为 0 视为不过期。一个字段都没有就返回 None。
pub fn parse_userinfo(header: &str) -> Option<UserInfo> {
    let mut info = UserInfo::default();
    let mut any = false;
    for part in header.split([';', ',']) {
        let Some((key, value)) = part.split_once('=') else {
            continue;
        };
        let Some(value) = value
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|v| v.is_finite() && *v >= 0.0)
        else {
            continue;
        };
        let value = value as i64;
        let slot = match key.trim().to_ascii_lowercase().as_str() {
            "upload" => &mut info.upload,
            "download" => &mut info.download,
            "total" => &mut info.total,
            "expire" => &mut info.expire,
            _ => continue,
        };
        *slot = Some(value);
        any = true;
    }
    if info.expire == Some(0) {
        info.expire = None;
    }
    any.then_some(info)
}

pub fn suggested_name(headers: &HeaderMap) -> Option<String> {
    let header = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    if let Some(title) = header("profile-title") {
        let title = match title.strip_prefix("base64:") {
            Some(encoded) => STANDARD
                .decode(encoded.trim())
                .ok()
                .and_then(|b| String::from_utf8(b).ok())?,
            None => title.to_owned(),
        };
        let title = title.trim();
        if !title.is_empty() {
            return Some(title.to_owned());
        }
    }
    header("content-disposition").and_then(filename_from_disposition)
}

fn filename_from_disposition(value: &str) -> Option<String> {
    let mut plain = None;
    for part in value.split(';').map(str::trim) {
        // RFC 5987：filename*=UTF-8''%E6%9C%BA%E5%9C%BA 优先于 filename=
        if let Some(v) = part.strip_prefix("filename*=") {
            let encoded = v.split_once("''").map_or(v, |(_, rest)| rest);
            let name = percent_decode_str(encoded).decode_utf8_lossy().into_owned();
            return Some(strip_extension(&name)).filter(|n| !n.is_empty());
        }
        if let Some(v) = part.strip_prefix("filename=") {
            plain = Some(strip_extension(v.trim_matches('"')));
        }
    }
    plain.filter(|n| !n.is_empty())
}

fn strip_extension(name: &str) -> String {
    let lower = name.to_ascii_lowercase();
    for ext in [".yaml", ".yml", ".txt", ".conf"] {
        if lower.ends_with(ext) {
            return name[..name.len() - ext.len()].trim().to_owned();
        }
    }
    name.trim().to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest::header::HeaderValue;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn userinfo_parsing_is_tolerant() {
        assert_eq!(
            parse_userinfo("upload=1024; download=2048; total=10737418240; expire=1798732800"),
            Some(UserInfo {
                upload: Some(1024),
                download: Some(2048),
                total: Some(10_737_418_240),
                expire: Some(1_798_732_800),
            })
        );
        assert_eq!(
            parse_userinfo("Upload=1.5e3;Download=0;Total=100;Expire=0"),
            Some(UserInfo {
                upload: Some(1500),
                download: Some(0),
                total: Some(100),
                expire: None,
            })
        );
        assert_eq!(
            parse_userinfo("total=100; expire="),
            Some(UserInfo {
                total: Some(100),
                ..UserInfo::default()
            })
        );
        assert_eq!(parse_userinfo("nonsense"), None);
        assert_eq!(parse_userinfo("upload=-5"), None);
    }

    #[test]
    fn suggested_name_sources() {
        let mut h = HeaderMap::new();
        assert_eq!(suggested_name(&h), None);
        h.insert(
            "content-disposition",
            HeaderValue::from_static("attachment; filename=\"airport.yaml\""),
        );
        assert_eq!(suggested_name(&h).as_deref(), Some("airport"));
        h.insert(
            "content-disposition",
            HeaderValue::from_static(
                "attachment; filename=x.yaml; filename*=UTF-8''%E6%9C%BA%E5%9C%BA.yaml",
            ),
        );
        assert_eq!(suggested_name(&h).as_deref(), Some("机场"));
        // 「我的机场」的 Base64
        h.insert(
            "profile-title",
            HeaderValue::from_static("base64:5oiR55qE5py65Zy6"),
        );
        assert_eq!(suggested_name(&h).as_deref(), Some("我的机场"));
    }

    #[test]
    fn validates_url_scheme_and_host() {
        assert_eq!(
            validate_url(" https://sub.example.com/a?token=x ").as_deref(),
            Ok("sub.example.com")
        );
        assert!(validate_url("ftp://example.com/x").is_err());
        assert!(validate_url("not a url").is_err());
    }

    /// 在 127.0.0.1 随机端口起一个只回一次固定响应的假服务器，不访问外网。
    async fn serve_once(response: Vec<u8>) -> (String, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let handle = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.expect("accept");
            let mut buf = vec![0u8; 4096];
            let n = sock.read(&mut buf).await.expect("read");
            let _ = sock.write_all(&response).await;
            let _ = sock.shutdown().await;
            String::from_utf8_lossy(&buf[..n]).into_owned()
        });
        (format!("http://{addr}/sub?token=SECRET"), handle)
    }

    fn http(status: &str, headers: &str, body: &[u8]) -> Vec<u8> {
        let mut r = format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n{headers}\r\n",
            body.len()
        )
        .into_bytes();
        r.extend_from_slice(body);
        r
    }

    #[tokio::test]
    async fn fetches_body_headers_and_sends_user_agent() {
        let (url, server) = serve_once(http(
            "200 OK",
            "subscription-userinfo: upload=1; download=2; total=3; expire=4\r\n",
            b"trojan://pw@e.com:443#a",
        ))
        .await;

        let fetched = fetch(&url, "clash.meta", None).await.expect("fetch");

        assert_eq!(fetched.body, b"trojan://pw@e.com:443#a");
        assert_eq!(fetched.userinfo.and_then(|u| u.total), Some(3));
        assert_eq!(fetched.suggested_name, "127.0.0.1");
        let request = server.await.expect("server").to_ascii_lowercase();
        // 直连时请求行是 origin-form（只有路径）；发给 HTTP 代理才会是带主机的 absolute-form
        assert!(request.starts_with("get /sub?token=secret "), "{request}");
        assert!(request.contains("user-agent: clash.meta"), "{request}");
    }

    #[tokio::test]
    async fn via_proxy_sends_absolute_form_request_to_mixed_port() {
        // 假服务器扮演内核的 mixed-port；目标主机不存在也没关系，请求只会到达代理
        let (proxy_url, proxy) = serve_once(http("200 OK", "", b"trojan://pw@e.com:443#a")).await;
        let port: u16 = proxy_url
            .trim_start_matches("http://127.0.0.1:")
            .split('/')
            .next()
            .and_then(|p| p.parse().ok())
            .expect("port");

        fetch("http://sub.example.invalid/sub", "ua", Some((port, None)))
            .await
            .expect("fetch via proxy");

        let request = proxy.await.expect("proxy").to_ascii_lowercase();
        assert!(
            request.starts_with("get http://sub.example.invalid/sub "),
            "{request}"
        );
    }

    #[tokio::test]
    async fn via_proxy_carries_mixed_port_credentials() {
        let (proxy_url, proxy) = serve_once(http("200 OK", "", b"trojan://pw@e.com:443#a")).await;
        let port: u16 = proxy_url
            .trim_start_matches("http://127.0.0.1:")
            .split('/')
            .next()
            .and_then(|p| p.parse().ok())
            .expect("port");

        fetch(
            "http://sub.example.invalid/sub",
            "ua",
            Some((port, Some(("fg12345678".into(), "secret".into())))),
        )
        .await
        .expect("fetch via proxy");

        let request = proxy.await.expect("proxy").to_ascii_lowercase();
        // 内核跑在 Android 上时 127.0.0.1 不在免鉴权名单里，不带凭据会拿到 407（V11）
        assert!(request.contains("proxy-authorization: basic "), "{request}");
    }

    #[tokio::test]
    async fn non_success_status_is_an_error_without_url() {
        let (url, _server) = serve_once(http("403 Forbidden", "", b"no")).await;
        let err = fetch(&url, "clash.meta", None).await.expect_err("403");
        assert_eq!(err, "服务器返回 HTTP 403");
    }

    #[tokio::test]
    async fn oversized_body_is_rejected() {
        let body = vec![b'a'; MAX_BODY_BYTES + 1];
        let (url, _server) = serve_once(http("200 OK", "", &body)).await;
        let err = fetch(&url, "clash.meta", None)
            .await
            .expect_err("too large");
        assert!(err.contains("上限"), "{err}");
    }

    #[tokio::test]
    async fn connection_errors_do_not_leak_url() {
        // 绑定后立刻释放，得到一个大概率无人监听的端口
        let port = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind")
            .local_addr()
            .expect("addr")
            .port();
        let err = fetch(
            &format!("http://127.0.0.1:{port}/sub?token=SECRET"),
            "ua",
            None,
        )
        .await
        .expect_err("refused");
        assert!(!err.contains("SECRET"), "{err}");
        assert!(err.starts_with("连接失败"), "{err}");
    }
}
