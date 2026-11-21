//! 分享链接 → mihomo proxy 映射（本任务 design.md §5）。
//!
//! 手写拆分而不用 `url` crate：分享链接里的密码、路径常带未编码的特殊字符，标准 URL 解析器会整条拒收。
//! 拆分顺序固定为 `#` 片段 → `?` 查询 → 最后一个 `@` 分出 userinfo → `[IPv6]:port`。
//! 输出映射的键顺序是 name、type、server、port 在前（serde_json 开了 preserve_order），便于人读配置。

use base64::Engine;
use base64::alphabet;
use base64::engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig};
use percent_encoding::percent_decode_str;
use serde_json::{Map, Value, json};

pub type Proxy = Map<String, Value>;

pub fn parse(line: &str) -> Result<Proxy, String> {
    let (scheme, rest) = line
        .split_once("://")
        .ok_or_else(|| "不是分享链接".to_owned())?;
    match scheme.to_ascii_lowercase().as_str() {
        "ss" => ss(rest),
        "vmess" => vmess(rest),
        "vless" => vless_like("vless", rest),
        "trojan" => trojan(rest),
        "hysteria2" | "hy2" => hysteria2(rest),
        "tuic" => tuic(rest),
        other => Err(format!("不支持的协议 {other}")),
    }
}

/// 订阅内容和 ss / vmess 链接里的 Base64 写法五花八门：标准或 URL-safe 字母表、有无填充、夹带换行都有。
pub fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let compact: String = input.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.is_empty() {
        return None;
    }
    let config = GeneralPurposeConfig::new()
        .with_decode_padding_mode(DecodePaddingMode::Indifferent)
        .with_decode_allow_trailing_bits(true);
    let alphabet = if compact.contains(['-', '_']) {
        &alphabet::URL_SAFE
    } else {
        &alphabet::STANDARD
    };
    GeneralPurpose::new(alphabet, config).decode(compact).ok()
}

struct Parts<'a> {
    userinfo: Option<&'a str>,
    host: String,
    port: u16,
    query: Vec<(String, String)>,
    name: Option<String>,
}

impl Parts<'_> {
    fn q(&self, key: &str) -> Option<&str> {
        self.query
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_str())
            .filter(|v| !v.is_empty())
    }

    fn flag(&self, keys: &[&str]) -> bool {
        keys.iter()
            .any(|k| matches!(self.q(k), Some("1" | "true" | "True" | "TRUE")))
    }

    fn display_name(&self) -> String {
        self.name
            .clone()
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(|| format!("{}:{}", self.host, self.port))
    }
}

fn split(rest: &str) -> Result<Parts<'_>, String> {
    let (rest, fragment) = match rest.split_once('#') {
        Some((r, f)) => (r, Some(decode(f))),
        None => (rest, None),
    };
    let (main, query) = rest.split_once('?').unwrap_or((rest, ""));
    let (userinfo, hostpath) = match main.rsplit_once('@') {
        Some((u, h)) => (Some(u), h),
        None => (None, main),
    };
    let authority = hostpath.split('/').next().unwrap_or_default();
    let (host, port) = split_host_port(authority)?;
    Ok(Parts {
        userinfo,
        host,
        port,
        query: parse_query(query),
        name: fragment,
    })
}

fn split_host_port(authority: &str) -> Result<(String, u16), String> {
    let (host, port) = if let Some(inner) = authority.strip_prefix('[') {
        let (host, after) = inner
            .split_once(']')
            .ok_or_else(|| "IPv6 地址缺少 ]".to_owned())?;
        (host, after.strip_prefix(':').unwrap_or_default())
    } else {
        authority.rsplit_once(':').unwrap_or((authority, ""))
    };
    if host.is_empty() {
        return Err("缺少服务器地址".into());
    }
    let port = match port.parse::<u16>() {
        Ok(p) if p > 0 => p,
        _ => return Err(format!("端口 `{port}` 无效")),
    };
    Ok((host.to_owned(), port))
}

fn parse_query(query: &str) -> Vec<(String, String)> {
    query
        .split('&')
        .filter(|kv| !kv.is_empty())
        .map(|kv| {
            let (k, v) = kv.split_once('=').unwrap_or((kv, ""));
            (decode(k), decode(v))
        })
        .collect()
}

fn decode(s: &str) -> String {
    percent_decode_str(s).decode_utf8_lossy().into_owned()
}

fn base(name: String, kind: &str, server: &str, port: u16) -> Proxy {
    let mut p = Map::new();
    p.insert("name".into(), name.into());
    p.insert("type".into(), kind.into());
    p.insert("server".into(), server.into());
    p.insert("port".into(), port.into());
    p
}

fn alpn(value: &str) -> Value {
    value
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .into()
}

fn ss(rest: &str) -> Result<Proxy, String> {
    // 旧式写法整段 Base64：ss://base64(method:password@host:port)#name，先还原成 SIP002 的明文形式再统一处理
    let (body, fragment) = rest.split_once('#').unwrap_or((rest, ""));
    let (main, query) = body.split_once('?').unwrap_or((body, ""));
    let legacy;
    let rest = if main.contains('@') {
        rest
    } else {
        let decoded = decode_base64(main.trim_end_matches('/'))
            .and_then(|b| String::from_utf8(b).ok())
            .ok_or_else(|| "ss 链接无法解码".to_owned())?;
        legacy = format!("{decoded}?{query}#{fragment}");
        legacy.as_str()
    };
    let parts = split(rest)?;
    let userinfo = parts
        .userinfo
        .ok_or_else(|| "ss 链接缺少加密方式和密码".to_owned())?;
    // SIP002：userinfo 是 Base64(method:password)；2022 系列加密改用百分号编码的明文，明文里一定有冒号
    let plain = decode(userinfo);
    let credentials = if plain.contains(':') {
        plain
    } else {
        decode_base64(userinfo)
            .and_then(|b| String::from_utf8(b).ok())
            .ok_or_else(|| "ss 加密方式和密码无法解码".to_owned())?
    };
    let (cipher, password) = credentials
        .split_once(':')
        .ok_or_else(|| "ss 缺少密码".to_owned())?;

    let mut p = base(parts.display_name(), "ss", &parts.host, parts.port);
    p.insert("cipher".into(), cipher.into());
    p.insert("password".into(), password.into());
    p.insert("udp".into(), true.into());

    if let Some(plugin) = parts.q("plugin") {
        let mut fields = plugin.split(';');
        let kind = fields.next().unwrap_or_default();
        let opts: Vec<(&str, &str)> = fields
            .map(|f| f.split_once('=').unwrap_or((f, "")))
            .collect();
        let get = |key: &str| opts.iter().find(|(k, _)| *k == key).map(|(_, v)| *v);
        match kind {
            "obfs-local" | "simple-obfs" | "obfs" => {
                let mut o = Map::new();
                o.insert("mode".into(), get("obfs").unwrap_or("http").into());
                if let Some(host) = get("obfs-host") {
                    o.insert("host".into(), host.into());
                }
                p.insert("plugin".into(), "obfs".into());
                p.insert("plugin-opts".into(), o.into());
            }
            "v2ray-plugin" => {
                let mut o = Map::new();
                o.insert("mode".into(), get("mode").unwrap_or("websocket").into());
                if get("tls").is_some() {
                    o.insert("tls".into(), true.into());
                }
                if let Some(host) = get("host") {
                    o.insert("host".into(), host.into());
                }
                if let Some(path) = get("path") {
                    o.insert("path".into(), path.into());
                }
                if get("mux").is_some_and(|v| v != "0" && v != "false") {
                    o.insert("mux".into(), true.into());
                }
                p.insert("plugin".into(), "v2ray-plugin".into());
                p.insert("plugin-opts".into(), o.into());
            }
            other => return Err(format!("不支持的 ss 插件 {other}")),
        }
    }
    Ok(p)
}

fn vmess(rest: &str) -> Result<Proxy, String> {
    let body = rest.split(['#', '?']).next().unwrap_or_default();
    let json = decode_base64(body)
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .filter(Value::is_object);
    // 少数机场用 vless 风格的 vmess://uuid@host:port?... 写法
    let Some(v) = json else {
        return vless_like("vmess", rest);
    };

    // v2rayN 格式里数字字段有时是字符串（"port": "443"），有时是数字
    let s = |key: &str| -> String {
        match v.get(key) {
            Some(Value::String(s)) => s.trim().to_owned(),
            Some(Value::Number(n)) => n.to_string(),
            _ => String::new(),
        }
    };
    let server = s("add");
    if server.is_empty() {
        return Err("vmess 缺少服务器地址".into());
    }
    let port = match s("port").parse::<u16>() {
        Ok(p) if p > 0 => p,
        _ => return Err(format!("端口 `{}` 无效", s("port"))),
    };
    let uuid = s("id");
    if uuid.is_empty() {
        return Err("vmess 缺少 uuid".into());
    }
    let name = Some(s("ps"))
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| format!("{server}:{port}"));

    let mut p = base(name, "vmess", &server, port);
    p.insert("uuid".into(), uuid.into());
    p.insert(
        "alterId".into(),
        s("aid").parse::<u32>().unwrap_or(0).into(),
    );
    let cipher = s("scy");
    p.insert(
        "cipher".into(),
        if cipher.is_empty() {
            "auto".into()
        } else {
            cipher
        }
        .into(),
    );
    p.insert("udp".into(), true.into());
    if s("tls") == "tls" {
        p.insert("tls".into(), true.into());
        if !s("sni").is_empty() {
            p.insert("servername".into(), s("sni").into());
        }
        if !s("alpn").is_empty() {
            p.insert("alpn".into(), alpn(&s("alpn")));
        }
        if !s("fp").is_empty() {
            p.insert("client-fingerprint".into(), s("fp").into());
        }
    }
    let net = s("net");
    let header = s("type");
    transport(&mut p, &net, &header, &s("host"), &s("path"), "", "")?;
    Ok(p)
}

/// vless 以及 vless 风格的 vmess：uuid@host:port?security=…&type=…
fn vless_like(kind: &str, rest: &str) -> Result<Proxy, String> {
    let parts = split(rest)?;
    let uuid = parts
        .userinfo
        .map(decode)
        .filter(|u| !u.is_empty())
        .ok_or_else(|| format!("{kind} 缺少 uuid"))?;
    let mut p = base(parts.display_name(), kind, &parts.host, parts.port);
    p.insert("uuid".into(), uuid.into());
    if kind == "vmess" {
        p.insert("alterId".into(), 0.into());
        p.insert(
            "cipher".into(),
            parts.q("encryption").unwrap_or("auto").into(),
        );
    }
    p.insert("udp".into(), true.into());

    let security = parts.q("security").unwrap_or("none");
    if matches!(security, "tls" | "reality") {
        p.insert("tls".into(), true.into());
        if let Some(sni) = parts.q("sni") {
            p.insert("servername".into(), sni.into());
        }
        tls_common(&mut p, &parts);
    }
    if security == "reality" {
        let mut reality = Map::new();
        if let Some(pbk) = parts.q("pbk") {
            reality.insert("public-key".into(), pbk.into());
        } else {
            return Err("reality 缺少 pbk".into());
        }
        if let Some(sid) = parts.q("sid") {
            reality.insert("short-id".into(), sid.into());
        }
        p.insert("reality-opts".into(), reality.into());
        // mihomo 的 reality 必须有 uTLS 指纹，链接没给就补一个最常见的
        if !p.contains_key("client-fingerprint") {
            p.insert("client-fingerprint".into(), "chrome".into());
        }
    }
    if let Some(flow) = parts.q("flow") {
        p.insert("flow".into(), flow.into());
    }
    let net = parts.q("type").unwrap_or("tcp");
    let header = parts.q("headerType").unwrap_or_default();
    transport(
        &mut p,
        net,
        header,
        parts.q("host").unwrap_or_default(),
        parts.q("path").unwrap_or_default(),
        parts.q("serviceName").unwrap_or_default(),
        parts.q("mode").unwrap_or_default(),
    )?;
    Ok(p)
}

fn trojan(rest: &str) -> Result<Proxy, String> {
    let parts = split(rest)?;
    let password = parts
        .userinfo
        .map(decode)
        .filter(|u| !u.is_empty())
        .ok_or_else(|| "trojan 缺少密码".to_owned())?;
    let mut p = base(parts.display_name(), "trojan", &parts.host, parts.port);
    p.insert("password".into(), password.into());
    p.insert("udp".into(), true.into());
    // trojan 在 mihomo 里用 sni 字段（vless / vmess 用 servername）；旧链接用 peer
    if let Some(sni) = parts.q("sni").or_else(|| parts.q("peer")) {
        p.insert("sni".into(), sni.into());
    }
    tls_common(&mut p, &parts);
    transport(
        &mut p,
        parts.q("type").unwrap_or("tcp"),
        "",
        parts.q("host").unwrap_or_default(),
        parts.q("path").unwrap_or_default(),
        parts.q("serviceName").unwrap_or_default(),
        "",
    )?;
    Ok(p)
}

fn hysteria2(rest: &str) -> Result<Proxy, String> {
    let parts = split(rest)?;
    let mut p = base(parts.display_name(), "hysteria2", &parts.host, parts.port);
    // hysteria2 的认证串就是整个 userinfo（可能本身含冒号）
    if let Some(auth) = parts.userinfo.map(decode).filter(|a| !a.is_empty()) {
        p.insert("password".into(), auth.into());
    }
    if let Some(ports) = parts.q("mport") {
        p.insert("ports".into(), ports.into());
    }
    if let Some(sni) = parts.q("sni") {
        p.insert("sni".into(), sni.into());
    }
    if parts.flag(&["insecure", "allowInsecure"]) {
        p.insert("skip-cert-verify".into(), true.into());
    }
    if let Some(obfs) = parts.q("obfs") {
        p.insert("obfs".into(), obfs.into());
        if let Some(pw) = parts.q("obfs-password") {
            p.insert("obfs-password".into(), pw.into());
        }
    }
    if let Some(pin) = parts.q("pinSHA256") {
        p.insert("fingerprint".into(), pin.into());
    }
    if let Some(v) = parts.q("alpn") {
        p.insert("alpn".into(), alpn(v));
    }
    Ok(p)
}

fn tuic(rest: &str) -> Result<Proxy, String> {
    let parts = split(rest)?;
    let userinfo = parts
        .userinfo
        .map(decode)
        .ok_or_else(|| "tuic 缺少 uuid 和密码".to_owned())?;
    let (uuid, password) = userinfo
        .split_once(':')
        .filter(|(u, p)| !u.is_empty() && !p.is_empty())
        .ok_or_else(|| "tuic 缺少密码（只支持 v5）".to_owned())?;
    let mut p = base(parts.display_name(), "tuic", &parts.host, parts.port);
    p.insert("uuid".into(), uuid.into());
    p.insert("password".into(), password.into());
    if let Some(cc) = parts.q("congestion_control") {
        p.insert("congestion-controller".into(), cc.into());
    }
    if let Some(mode) = parts.q("udp_relay_mode") {
        p.insert("udp-relay-mode".into(), mode.into());
    }
    if let Some(v) = parts.q("alpn") {
        p.insert("alpn".into(), alpn(v));
    }
    if let Some(sni) = parts.q("sni") {
        p.insert("sni".into(), sni.into());
    }
    if parts.flag(&["allow_insecure", "insecure", "allowInsecure"]) {
        p.insert("skip-cert-verify".into(), true.into());
    }
    if parts.flag(&["disable_sni"]) {
        p.insert("disable-sni".into(), true.into());
    }
    Ok(p)
}

fn tls_common(p: &mut Proxy, parts: &Parts<'_>) {
    if let Some(fp) = parts.q("fp") {
        p.insert("client-fingerprint".into(), fp.into());
    }
    if let Some(v) = parts.q("alpn") {
        p.insert("alpn".into(), alpn(v));
    }
    if parts.flag(&["allowInsecure", "insecure", "allow_insecure"]) {
        p.insert("skip-cert-verify".into(), true.into());
    }
}

/// 传输层：`net` 是 v2ray 的 network 名，`header` 是 tcp 伪装类型（http 时转成 mihomo 的 http 传输）。
fn transport(
    p: &mut Proxy,
    net: &str,
    header: &str,
    host: &str,
    path: &str,
    service_name: &str,
    mode: &str,
) -> Result<(), String> {
    match net {
        "" | "tcp" | "raw" if header == "http" => {
            p.insert("network".into(), "http".into());
            let mut opts = Map::new();
            opts.insert(
                "path".into(),
                json!([if path.is_empty() { "/" } else { path }]),
            );
            if !host.is_empty() {
                opts.insert("headers".into(), json!({ "Host": [host] }));
            }
            p.insert("http-opts".into(), opts.into());
        }
        "" | "tcp" | "raw" => {}
        "ws" | "httpupgrade" => {
            p.insert("network".into(), "ws".into());
            let mut opts = Map::new();
            if !path.is_empty() {
                opts.insert("path".into(), path.into());
            }
            if !host.is_empty() {
                opts.insert("headers".into(), json!({ "Host": host }));
            }
            if net == "httpupgrade" {
                opts.insert("v2ray-http-upgrade".into(), true.into());
            }
            p.insert("ws-opts".into(), opts.into());
        }
        "grpc" => {
            p.insert("network".into(), "grpc".into());
            // vmess 的 v2rayN JSON 把 serviceName 放在 path 里
            let name = if service_name.is_empty() {
                path
            } else {
                service_name
            };
            p.insert("grpc-opts".into(), json!({ "grpc-service-name": name }));
        }
        "h2" | "http" => {
            p.insert("network".into(), "h2".into());
            let mut opts = Map::new();
            if !host.is_empty() {
                opts.insert(
                    "host".into(),
                    host.split(',').map(str::trim).collect::<Vec<_>>().into(),
                );
            }
            if !path.is_empty() {
                opts.insert("path".into(), path.into());
            }
            p.insert("h2-opts".into(), opts.into());
        }
        "xhttp" | "splithttp" => {
            p.insert("network".into(), "xhttp".into());
            let mut opts = Map::new();
            if !path.is_empty() {
                opts.insert("path".into(), path.into());
            }
            if !host.is_empty() {
                opts.insert("host".into(), host.into());
            }
            if !mode.is_empty() {
                opts.insert("mode".into(), mode.into());
            }
            p.insert("xhttp-opts".into(), opts.into());
        }
        other => return Err(format!("不支持的传输层 {other}")),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};

    fn ok(line: &str) -> Value {
        Value::Object(parse(line).unwrap_or_else(|e| panic!("{line}: {e}")))
    }

    #[test]
    fn ss_sip002_with_base64_userinfo() {
        let userinfo = URL_SAFE_NO_PAD.encode("aes-256-gcm:p@ss:word");
        let v = ok(&format!(
            "ss://{userinfo}@1.2.3.4:8388#%E9%A6%99%E6%B8%AF%2001"
        ));
        assert_eq!(v["name"], "香港 01");
        assert_eq!(v["type"], "ss");
        assert_eq!(v["server"], "1.2.3.4");
        assert_eq!(v["port"], 8388);
        assert_eq!(v["cipher"], "aes-256-gcm");
        assert_eq!(v["password"], "p@ss:word");
        assert_eq!(v["udp"], true);
    }

    #[test]
    fn ss_2022_plaintext_userinfo_and_ipv6() {
        let v =
            ok("ss://2022-blake3-aes-128-gcm:YWJjZGVmZ2hpamtsbW5vcA%3D%3D@[2001:db8::1]:443#v6");
        assert_eq!(v["server"], "2001:db8::1");
        assert_eq!(v["cipher"], "2022-blake3-aes-128-gcm");
        assert_eq!(v["password"], "YWJjZGVmZ2hpamtsbW5vcA==");
    }

    #[test]
    fn ss_legacy_whole_base64() {
        let body = STANDARD.encode("chacha20-ietf-poly1305:secret@example.com:443");
        let v = ok(&format!("ss://{body}#legacy"));
        assert_eq!(v["server"], "example.com");
        assert_eq!(v["port"], 443);
        assert_eq!(v["cipher"], "chacha20-ietf-poly1305");
        assert_eq!(v["password"], "secret");
        assert_eq!(v["name"], "legacy");
    }

    #[test]
    fn ss_plugins_map_to_mihomo_opts() {
        let userinfo = STANDARD.encode("aes-128-gcm:pw");
        let obfs = ok(&format!(
            "ss://{userinfo}@example.com:80/?plugin=obfs-local%3Bobfs%3Dhttp%3Bobfs-host%3Dbing.com#o"
        ));
        assert_eq!(obfs["plugin"], "obfs");
        assert_eq!(
            obfs["plugin-opts"],
            json!({ "mode": "http", "host": "bing.com" })
        );

        let v2 = ok(&format!(
            "ss://{userinfo}@example.com:443?plugin=v2ray-plugin%3Btls%3Bhost%3Dcdn.example.com%3Bpath%3D%2Fws#v"
        ));
        assert_eq!(v2["plugin"], "v2ray-plugin");
        assert_eq!(
            v2["plugin-opts"],
            json!({ "mode": "websocket", "tls": true, "host": "cdn.example.com", "path": "/ws" })
        );

        assert!(parse(&format!("ss://{userinfo}@example.com:443?plugin=kcptun#x")).is_err());
    }

    #[test]
    fn vmess_v2rayn_json_with_ws_tls() {
        let json = r#"{"v":"2","ps":"🇯🇵 日本 01","add":"jp.example.com","port":"443","id":"11111111-2222-3333-4444-555555555555","aid":"0","scy":"","net":"ws","type":"none","host":"cdn.example.com","path":"/ray","tls":"tls","sni":"jp.example.com","alpn":"h2,http/1.1","fp":"chrome"}"#;
        let v = ok(&format!("vmess://{}", STANDARD.encode(json)));
        assert_eq!(v["name"], "🇯🇵 日本 01");
        assert_eq!(v["port"], 443);
        assert_eq!(v["uuid"], "11111111-2222-3333-4444-555555555555");
        assert_eq!(v["alterId"], 0);
        assert_eq!(v["cipher"], "auto");
        assert_eq!(v["tls"], true);
        assert_eq!(v["servername"], "jp.example.com");
        assert_eq!(v["alpn"], json!(["h2", "http/1.1"]));
        assert_eq!(v["client-fingerprint"], "chrome");
        assert_eq!(v["network"], "ws");
        assert_eq!(
            v["ws-opts"],
            json!({ "path": "/ray", "headers": { "Host": "cdn.example.com" } })
        );
    }

    #[test]
    fn vmess_grpc_h2_and_http_header() {
        let mk = |net: &str, kind: &str| {
            let json = format!(
                r#"{{"ps":"n","add":"e.com","port":8443,"id":"u","aid":2,"net":"{net}","type":"{kind}","host":"h.com","path":"svc","tls":""}}"#
            );
            ok(&format!("vmess://{}", STANDARD.encode(json)))
        };
        let grpc = mk("grpc", "none");
        assert_eq!(grpc["network"], "grpc");
        assert_eq!(grpc["grpc-opts"], json!({ "grpc-service-name": "svc" }));
        assert_eq!(grpc["alterId"], 2);
        assert!(grpc.get("tls").is_none());

        let h2 = mk("h2", "none");
        assert_eq!(h2["h2-opts"], json!({ "host": ["h.com"], "path": "svc" }));

        let http = mk("tcp", "http");
        assert_eq!(http["network"], "http");
        assert_eq!(
            http["http-opts"],
            json!({ "path": ["svc"], "headers": { "Host": ["h.com"] } })
        );

        assert!(
            parse(&format!(
                "vmess://{}",
                STANDARD.encode(r#"{"add":"e.com","port":1,"id":"u","net":"kcp"}"#)
            ))
            .is_err()
        );
    }

    #[test]
    fn vless_reality_vision() {
        let v = ok(
            "vless://11111111-2222-3333-4444-555555555555@sg.example.com:443?encryption=none&security=reality&sni=www.microsoft.com&pbk=PUBKEY_abc-123&sid=6ba85179e30d4fc2&type=tcp&flow=xtls-rprx-vision#%E6%96%B0%E5%8A%A0%E5%9D%A1%20IPLC",
        );
        assert_eq!(v["name"], "新加坡 IPLC");
        assert_eq!(v["type"], "vless");
        assert_eq!(v["tls"], true);
        assert_eq!(v["servername"], "www.microsoft.com");
        assert_eq!(
            v["reality-opts"],
            json!({ "public-key": "PUBKEY_abc-123", "short-id": "6ba85179e30d4fc2" })
        );
        assert_eq!(v["client-fingerprint"], "chrome");
        assert_eq!(v["flow"], "xtls-rprx-vision");
        assert!(v.get("network").is_none());
    }

    #[test]
    fn vless_ws_tls_grpc_and_xhttp() {
        let ws = ok(
            "vless://uuid@e.com:443?security=tls&sni=e.com&fp=firefox&type=ws&host=cdn.e.com&path=%2Fws%3Fed%3D2048&allowInsecure=1#ws",
        );
        assert_eq!(ws["client-fingerprint"], "firefox");
        assert_eq!(ws["skip-cert-verify"], true);
        assert_eq!(
            ws["ws-opts"],
            json!({ "path": "/ws?ed=2048", "headers": { "Host": "cdn.e.com" } })
        );

        let grpc = ok("vless://uuid@e.com:443?security=tls&type=grpc&serviceName=gun#g");
        assert_eq!(grpc["grpc-opts"], json!({ "grpc-service-name": "gun" }));

        let xhttp =
            ok("vless://uuid@e.com:443?security=tls&type=xhttp&path=%2Fx&host=e.com&mode=auto#x");
        assert_eq!(xhttp["network"], "xhttp");
        assert_eq!(
            xhttp["xhttp-opts"],
            json!({ "path": "/x", "host": "e.com", "mode": "auto" })
        );

        assert!(parse("vless://uuid@e.com:443?security=reality#no-pbk").is_err());
    }

    #[test]
    fn trojan_with_sni_and_ws() {
        let v = ok(
            "trojan://pa%23ss@us.example.com:443?sni=us.example.com&type=ws&path=%2Ftj&host=cdn.example.com&allowInsecure=0#US%2001",
        );
        assert_eq!(v["password"], "pa#ss");
        assert_eq!(v["sni"], "us.example.com");
        assert!(v.get("skip-cert-verify").is_none());
        assert_eq!(v["network"], "ws");
        assert_eq!(v["name"], "US 01");

        let peer = ok("trojan://pw@e.com:443?peer=old.e.com&type=grpc&serviceName=s");
        assert_eq!(peer["sni"], "old.e.com");
        assert_eq!(peer["grpc-opts"], json!({ "grpc-service-name": "s" }));
        assert_eq!(peer["name"], "e.com:443");
    }

    #[test]
    fn hysteria2_with_obfs_and_ports() {
        let v = ok(
            "hysteria2://auth:str@hy.example.com:443/?sni=hy.example.com&obfs=salamander&obfs-password=ob&insecure=1&pinSHA256=AB%3ACD&mport=20000-30000#hy",
        );
        assert_eq!(v["type"], "hysteria2");
        assert_eq!(v["password"], "auth:str");
        assert_eq!(v["sni"], "hy.example.com");
        assert_eq!(v["obfs"], "salamander");
        assert_eq!(v["obfs-password"], "ob");
        assert_eq!(v["skip-cert-verify"], true);
        assert_eq!(v["fingerprint"], "AB:CD");
        assert_eq!(v["ports"], "20000-30000");

        let short = ok("hy2://pw@e.com:8443#s");
        assert_eq!(short["type"], "hysteria2");
    }

    #[test]
    fn tuic_v5() {
        let v = ok(
            "tuic://uuid-1:pw@tuic.example.com:443?congestion_control=bbr&udp_relay_mode=native&alpn=h3&sni=tuic.example.com&allow_insecure=1&disable_sni=1#t",
        );
        assert_eq!(v["uuid"], "uuid-1");
        assert_eq!(v["password"], "pw");
        assert_eq!(v["congestion-controller"], "bbr");
        assert_eq!(v["udp-relay-mode"], "native");
        assert_eq!(v["alpn"], json!(["h3"]));
        assert_eq!(v["skip-cert-verify"], true);
        assert_eq!(v["disable-sni"], true);

        assert!(parse("tuic://onlytoken@e.com:443#v4").is_err());
    }

    #[test]
    fn rejects_broken_links() {
        assert!(parse("vless://uuid@e.com#no-port").is_err());
        assert!(parse("vless://uuid@e.com:70000#big-port").is_err());
        assert!(parse("vless://uuid@e.com:0#zero").is_err());
        assert!(parse("trojan://@e.com:443").is_err());
        assert!(parse("ss://not-base64!!#x").is_err());
        assert!(parse("vmess://e30=").is_err());
        assert!(parse("ssr://abc").is_err());
    }

    #[test]
    fn base64_variants_decode() {
        let text = "ss://a\nvless://b";
        for encoded in [
            STANDARD.encode(text),
            STANDARD.encode(text).trim_end_matches('=').to_owned(),
            URL_SAFE_NO_PAD.encode(text),
            STANDARD
                .encode(text)
                .chars()
                .fold(String::new(), |mut s, c| {
                    if s.len() % 10 == 9 {
                        s.push('\n');
                    }
                    s.push(c);
                    s
                }),
        ] {
            assert_eq!(decode_base64(&encoded).as_deref(), Some(text.as_bytes()));
        }
    }
}
