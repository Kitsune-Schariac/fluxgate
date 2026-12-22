//! 访问外网的 HTTP 客户端：拉订阅、检查更新共用。
//!
//! 直连必须 `.no_proxy()`：reqwest 默认读 `HTTP(S)_PROXY`，开发机上它指向 FlClash，会让「直连」悄悄走了别的代理。

use std::time::Duration;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// 内核 mixed-port 的端口和鉴权凭据。凭据在 Android 上必须带（本机其他应用也能连这个端口，V11），桌面是 None。
pub type MixedPort = (u16, Option<(String, String)>);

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

/// `proxy` 为 Some 时经 FluxGate 自己的 mixed-port，否则直连。总超时由调用方按用途设。
pub fn client_builder(
    user_agent: &str,
    proxy: Option<MixedPort>,
) -> Result<reqwest::ClientBuilder, String> {
    let builder = reqwest::Client::builder()
        .user_agent(user_agent)
        .connect_timeout(CONNECT_TIMEOUT);
    // Android 上的 reqwest 既没有加密实现也没有根证书（rustls-no-provider），https 要靠这份配好的 rustls
    #[cfg(target_os = "android")]
    let builder = builder.tls_backend_preconfigured(android_tls_config()?);
    Ok(match proxy {
        Some((port, auth)) => {
            let mut proxy = reqwest::Proxy::all(format!("http://127.0.0.1:{port}"))
                .map_err(|e| format!("代理设置无效：{e}"))?;
            if let Some((user, pass)) = auth {
                proxy = proxy.basic_auth(&user, &pass);
            }
            builder.proxy(proxy)
        }
        None => builder.no_proxy(),
    })
}

/// 网络错误转成面向用户的一句话，不带 URL。
pub fn request_error(e: reqwest::Error) -> String {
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
