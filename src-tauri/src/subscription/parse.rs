//! 订阅内容 → 统一的 mihomo proxy 映射列表（本任务 design.md §5）。纯函数，不碰网络和数据库。
//!
//! 识别顺序：Clash/mihomo YAML（有 `proxies`）→ Base64 → 逐行分享链接。
//! 单个节点的问题只跳过并计数；整份订阅识别不了、或一个可用节点都没有，才算失败（调用方据此保留旧节点）。

use serde_json::{Map, Value};

use super::uri;

#[derive(Debug, Default)]
pub struct Parsed {
    /// 每项都保证有字符串 name、字符串 type、字符串 server、合法 port
    pub proxies: Vec<Map<String, Value>>,
    /// 完整 Clash/mihomo 配置的根对象；纯节点订阅为 None
    pub source_config: Option<Map<String, Value>>,
    /// 无法解析、协议不支持、缺必填字段、引用本地文件的条目数
    pub skipped: u32,
    /// 被关键词过滤掉的信息节点数（剩余流量、到期时间……）
    pub filtered: u32,
}

/// 机场塞在节点列表里的「信息节点」关键词（老大 2026-11-08 定：内置过滤）。
/// 只收几乎不会出现在真节点名里的词；英文按小写比较。
const INFO_KEYWORDS: &[&str] = &[
    "剩余流量",
    "已用流量",
    "总流量",
    "到期",
    "过期",
    "有效期",
    "套餐",
    "官网",
    "网址",
    "重置",
    "距离下次",
    "客服",
    "expire",
    "remaining",
];

/// 值可能是本地文件路径的节点字段。路径指向的文件不在内核工作目录里，节点本来就用不了，
/// 留着只会让服务端净化拒掉整份配置（service/src/sanitize.rs）。
const FILE_KEYS: &[&str] = &["certificate", "private-key", "ca"];

pub fn parse(body: &[u8]) -> Result<Parsed, String> {
    let text = std::str::from_utf8(body).map_err(|_| "订阅内容不是 UTF-8 文本".to_owned())?;
    let text = text.trim_start_matches('\u{feff}').trim();
    if text.is_empty() {
        return Err("订阅内容为空".into());
    }

    let mut parsed = Parsed::default();
    match clash_config(text)? {
        Some((items, mut source_config)) => {
            for item in items {
                match clash_item(item) {
                    Some(proxy) => accept(&mut parsed, proxy),
                    None => parsed.skipped += 1,
                }
            }
            if let Some(config) = &mut source_config {
                // 机场常把剩余流量、到期时间等信息伪装成节点；配置托管也必须使用
                // 和节点库相同的过滤结果，否则规则引用的节点列表会再次引入坏节点。
                config.insert(
                    "proxies".into(),
                    Value::Array(parsed.proxies.iter().cloned().map(Value::Object).collect()),
                );
            }
            parsed.source_config = source_config;
        }
        None => uri_lines(text, &mut parsed)?,
    }

    if parsed.proxies.is_empty() {
        return Err(format!(
            "订阅里没有可用节点（跳过 {} 条，过滤 {} 条）",
            parsed.skipped, parsed.filtered
        ));
    }
    Ok(parsed)
}

/// 完整配置的这些段落包含机场的分流意图。只带 `proxies` 的 YAML 仍按纯节点订阅处理，
/// 这样不会因为某个机场返回了额外的非运行时字段就意外切换模式。
const MANAGED_CONFIG_KEYS: &[&str] = &["proxy-groups", "rules", "rule-providers", "dns", "tun"];

type ClashConfig = (Vec<Value>, Option<Map<String, Value>>);

/// 是 Clash 格式就返回节点列表和可选的完整配置；明显不是 YAML（纯链接、Base64）返回 None。
fn clash_config(text: &str) -> Result<Option<ClashConfig>, String> {
    // 默认 Budget 限制别名展开、节点数与嵌套深度，挡住 billion laughs 一类输入（与服务端净化同款）
    let options = serde_saphyr::options! {
        budget: Some(serde_saphyr::Budget::default()),
    };
    let looks_like_clash = text.lines().any(|l| {
        let key = l.trim_start();
        MANAGED_CONFIG_KEYS
            .iter()
            .chain(["proxies", "proxy-providers"].iter())
            .any(|name| key.starts_with(&format!("{name}:")))
    });
    let root = match serde_saphyr::from_str_with_options::<Value>(text, options) {
        Ok(root) => root,
        // 文本订阅（含 Base64）不一定是合法 YAML；只有看起来就是 Clash 配置时才把 YAML 错误报给用户
        Err(e) if looks_like_clash => return Err(format!("YAML 解析失败：{e}")),
        Err(_) => return Ok(None),
    };
    let Value::Object(mut map) = root else {
        return Ok(None);
    };
    let managed = MANAGED_CONFIG_KEYS.iter().any(|key| map.contains_key(*key));
    match map.shift_remove("proxies") {
        Some(Value::Array(items)) => Ok(Some((items, managed.then_some(map)))),
        Some(Value::Null) | None if map.contains_key("proxy-providers") => {
            Err("订阅只包含 proxy-providers，暂不支持".into())
        }
        Some(Value::Null) | None => Ok(None),
        Some(_) => Err("订阅里的 proxies 不是列表".into()),
    }
}

/// Clash 节点原样保留，只校验必填字段；name 允许是数字（YAML 里 `name: 123`），统一转成字符串。
fn clash_item(item: Value) -> Option<Map<String, Value>> {
    let Value::Object(mut map) = item else {
        return None;
    };
    let name = match map.get("name") {
        Some(Value::String(s)) if !s.trim().is_empty() => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => return None,
    };
    map.insert("name".into(), name.into());
    let has_str = |key: &str| {
        map.get(key)
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
    };
    if !has_str("type") || !has_str("server") || port_of(&map).is_none() {
        return None;
    }
    Some(map)
}

fn uri_lines(text: &str, parsed: &mut Parsed) -> Result<(), String> {
    let decoded;
    let text = if text.contains("://") {
        text
    } else {
        decoded = uri::decode_base64(text)
            .and_then(|b| String::from_utf8(b).ok())
            .filter(|t| t.contains("://"))
            .ok_or_else(|| "无法识别的订阅格式".to_owned())?;
        decoded.as_str()
    };

    for (index, line) in text.lines().enumerate() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        match uri::parse(line) {
            Ok(proxy) => accept(parsed, proxy),
            Err(reason) => {
                // 链接里有密码和 uuid，日志只记行号和原因
                tracing::debug!(line = index + 1, reason, "跳过无法解析的订阅行");
                parsed.skipped += 1;
            }
        }
    }
    Ok(())
}

fn accept(parsed: &mut Parsed, proxy: Map<String, Value>) {
    let name = proxy
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let lower = name.to_lowercase();
    if INFO_KEYWORDS.iter().any(|k| lower.contains(k)) {
        parsed.filtered += 1;
        return;
    }
    if references_local_file(&proxy) {
        parsed.skipped += 1;
        return;
    }
    parsed.proxies.push(proxy);
}

fn references_local_file(proxy: &Map<String, Value>) -> bool {
    let wireguard = proxy.get("type").and_then(Value::as_str) == Some("wireguard");
    FILE_KEYS.iter().any(|key| {
        // WireGuard 的 private-key 是 base64 密钥内容，不是路径
        if wireguard && *key == "private-key" {
            return false;
        }
        proxy
            .get(*key)
            .and_then(Value::as_str)
            .is_some_and(|v| !v.is_empty() && !v.contains("-----BEGIN"))
    })
}

/// 端口可能是数字，也可能是字符串（`port: "443"`），mihomo 两种都接受。
pub fn port_of(proxy: &Map<String, Value>) -> Option<u16> {
    let port = match proxy.get("port")? {
        Value::Number(n) => u16::try_from(n.as_u64()?).ok()?,
        Value::String(s) => s.trim().parse().ok()?,
        _ => return None,
    };
    (port > 0).then_some(port)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;

    const CLASH: &str = include_str!("fixtures/clash.yaml");
    const URI_PLAIN: &str = include_str!("fixtures/uri-plain.txt");
    const MIXED_BAD: &str = include_str!("fixtures/mixed-bad-lines.txt");
    const PROVIDER_ONLY: &str = include_str!("fixtures/provider-only.yaml");

    fn names(p: &Parsed) -> Vec<&str> {
        p.proxies
            .iter()
            .map(|m| m["name"].as_str().expect("name"))
            .collect()
    }

    #[test]
    fn clash_yaml_keeps_proxies_verbatim() {
        let p = parse(CLASH.as_bytes()).expect("parse");
        assert_eq!(
            names(&p),
            [
                "🇯🇵 日本 01",
                "JP-Tokyo",
                "新加坡 IPLC",
                "123",
                "WG",
                "香港 01"
            ]
        );
        // 未知字段、嵌套结构原样保留
        let jp = &p.proxies[0];
        assert_eq!(jp["ws-opts"]["path"], "/ray");
        assert_eq!(jp["x-unknown-field"], "kept");
        // 剩余流量、到期两条信息节点被过滤；缺 server、端口越界、引用本地证书的三条被跳过
        assert_eq!(p.filtered, 2);
        assert_eq!(p.skipped, 3);
        let config = p.source_config.as_ref().expect("managed config");
        assert_eq!(config["rules"][0], "MATCH,PROXY");
        assert_eq!(config["proxies"].as_array().map(Vec::len), Some(6));
    }

    #[test]
    fn plain_and_base64_uri_lists_are_equivalent() {
        let plain = parse(URI_PLAIN.as_bytes()).expect("plain");
        assert_eq!(plain.proxies.len(), 6);
        assert_eq!(plain.skipped, 0);
        let types: Vec<&str> = plain
            .proxies
            .iter()
            .map(|m| m["type"].as_str().expect("type"))
            .collect();
        assert_eq!(
            types,
            ["ss", "vmess", "vless", "trojan", "hysteria2", "tuic"]
        );

        let encoded = STANDARD.encode(URI_PLAIN);
        let b64 = parse(encoded.as_bytes()).expect("base64");
        assert_eq!(b64.proxies, plain.proxies);
    }

    #[test]
    fn bad_lines_are_skipped_and_counted() {
        let p = parse(MIXED_BAD.as_bytes()).expect("parse");
        assert_eq!(names(&p), ["好节点 A", "好节点 B"]);
        // ssr、缺端口、坏 Base64、乱码行
        assert_eq!(p.skipped, 4);
        assert_eq!(p.filtered, 1);
    }

    #[test]
    fn info_filter_does_not_hit_real_node_names() {
        let lines = [
            "trojan://pw@e.com:443#香港 IPLC 01",
            "trojan://pw@e.com:443#Traffic-Free 美国",
            "trojan://pw@e.com:443#剩余流量：100 GB",
            "trojan://pw@e.com:443#套餐到期：2026-12-01",
            "trojan://pw@e.com:443#低倍率 日本 0.5x",
        ]
        .join("\n");
        let p = parse(lines.as_bytes()).expect("parse");
        // 不收单独的 traffic：「Traffic-Free」这类真节点名会被误伤
        assert_eq!(
            names(&p),
            ["香港 IPLC 01", "Traffic-Free 美国", "低倍率 日本 0.5x"]
        );
        assert_eq!(p.filtered, 2);
    }

    #[test]
    fn provider_only_yaml_is_rejected_with_reason() {
        let err = parse(PROVIDER_ONLY.as_bytes()).expect_err("must fail");
        assert!(err.contains("proxy-providers"), "{err}");
    }

    #[test]
    fn whole_subscription_failures() {
        assert!(parse(b"").is_err());
        assert!(parse(&[0xff, 0xfe, 0x00]).is_err());
        assert_eq!(
            parse(b"just some words").expect_err("unknown"),
            "无法识别的订阅格式"
        );
        assert!(
            parse(b"ssr://abc\nfoo://bar")
                .expect_err("no usable node")
                .contains("没有可用节点")
        );
        assert!(
            parse(b"proxies: []")
                .expect_err("empty")
                .contains("没有可用节点")
        );
        assert!(parse(b"proxies:\n  - name: [unclosed").is_err());
    }

    #[test]
    fn billion_laughs_is_stopped_by_budget() {
        let mut yaml =
            String::from("a: &a [\"x\",\"x\",\"x\",\"x\",\"x\",\"x\",\"x\",\"x\",\"x\"]\n");
        let mut prev = 'a';
        for c in 'b'..='j' {
            yaml.push_str(&format!(
                "{c}: &{c} [*{prev},*{prev},*{prev},*{prev},*{prev},*{prev},*{prev},*{prev},*{prev}]\n"
            ));
            prev = c;
        }
        yaml.push_str("proxies: *j\n");
        let err = parse(yaml.as_bytes()).expect_err("bomb must be rejected");
        // 必须是被资源预算拦下，而不是 YAML 写错了（否则这条测试什么也没证明）
        assert!(err.to_lowercase().contains("budget"), "{err}");
    }

    #[test]
    fn local_file_references_are_skipped_but_inline_pem_and_wireguard_keys_kept() {
        let yaml = r#"
proxies:
  - { name: a, type: trojan, server: e.com, port: 443, password: p, certificate: "C:\\certs\\c.pem" }
  - { name: b, type: trojan, server: e.com, port: 443, password: p, certificate: "-----BEGIN CERTIFICATE-----\nMII\n-----END CERTIFICATE-----" }
  - { name: c, type: wireguard, server: e.com, port: 51820, private-key: "/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=", public-key: x }
  - { name: d, type: hysteria, server: e.com, port: 443, ca: ./ca.pem }
"#;
        let p = parse(yaml.as_bytes()).expect("parse");
        assert_eq!(names(&p), ["b", "c"]);
        assert_eq!(p.skipped, 2);
    }

    #[test]
    fn bom_and_string_ports_are_accepted() {
        let yaml = "\u{feff}proxies:\n  - { name: a, type: ss, server: e.com, port: \"8388\", cipher: aes-128-gcm, password: p }\n";
        let p = parse(yaml.as_bytes()).expect("parse");
        assert_eq!(port_of(&p.proxies[0]), Some(8388));
    }
}
