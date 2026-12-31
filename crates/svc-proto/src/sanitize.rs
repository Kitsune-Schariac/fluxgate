//! 配置净化（父任务 design.md §2，本任务 design.md §3）。
//!
//! 服务以 SYSTEM 身份运行内核，App 传来的配置一律视为不可信：
//! 控制接口只能落在本机、带服务生成的 secret；不能借内核读写工作目录以外的文件。
//! 这里是纯函数，所有规则都有单元测试。

use serde_json::{Map, Value};

/// 输入 YAML 的大小上限。正常的订阅合并配置在几 MiB 以内。
pub const MAX_INPUT_BYTES: usize = 8 * 1024 * 1024;

/// 一律删除的顶层字段：命名管道 / unix socket 上的控制接口不校验 secret；
/// TLS 控制接口、外部 UI、DoH 服务端都会额外监听端口或读写文件。
const FORBIDDEN_TOP_LEVEL_KEYS: &[&str] = &[
    "external-controller-pipe",
    "external-controller-unix",
    "external-controller-tls",
    "external-controller-cors",
    "external-ui",
    "external-ui-name",
    "external-ui-url",
    "external-doh-server",
];

/// 值为文件路径的键（出现在树的任意位置都要检查；节点传输层参数里的 URL 路径除外，见 `check_proxy`）。
/// `state-dir` 是 easytier / tailscale 节点存身份的目录，内核会往里写文件。
const PATH_KEYS: &[&str] = &["path", "state-dir"];
/// 值可能是路径、也可能是内嵌 PEM 内容的键。`ca` 是 hysteria 节点的自定义 CA 文件（内嵌内容用 `ca-str`）。
const CERT_KEYS: &[&str] = &["certificate", "private-key", "ech-key", "ca"];

#[derive(Debug, Clone)]
pub struct Policy {
    /// 控制接口端口（服务生成，监听 127.0.0.1）。
    pub controller_port: u16,
    pub secret: String,
    /// 降级模式（用户权限）下强制关闭 TUN：没有管理员权限开不了，开了只会让内核反复启动失败。
    pub force_tun_off: bool,
    /// mixed-port 的鉴权凭据（`user:pass`）。
    ///
    /// Android 上本机任何应用都能连 127.0.0.1 的 mixed-port，必须加鉴权（父任务 design §4、V11）；
    /// 桌面没有这个暴露面，服务传 None，输出与加这个字段之前逐字节一致。
    pub proxy_auth: Option<String>,
    /// 设了 `proxy_auth` 时仍然免密码的来源网段。组网和局域网共享同时开着时用，局域网用户的用法不变；
    /// 空表示所有来源都要密码。
    pub skip_auth_prefixes: Vec<String>,
    /// Android 上给连接归属反查用的本机 DNS 监听端口（`127.0.0.1:<port>`）。
    ///
    /// fake-ip 模式下应用连的是假 IP，`/connections` 里的 `destinationIP` 要么为空要么是真实地址，
    /// 拼不出 `getConnectionOwnerUid` 要的四元组；App 向这个监听问 host 的 A 记录才能拿到假 IP（design §6）。
    /// 端口每次启动内核重新挑，所以由平台生成后传进来。桌面不需要，服务传 None，输出与加这个字段之前逐字节一致。
    pub dns_listen: Option<u16>,
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum SanitizeError {
    #[error("配置过大（{0} 字节），上限 {MAX_INPUT_BYTES} 字节")]
    TooLarge(usize),
    #[error("配置不是合法的 YAML：{0}")]
    Parse(String),
    #[error("配置顶层必须是映射")]
    NotAMapping,
    #[error("配置中 `{key}` 的路径 `{value}` 不允许：只能使用内核工作目录内的相对路径")]
    UnsafePath { key: String, value: String },
}

/// 净化配置，返回写给内核的配置文本（JSON 格式，是合法的 YAML，mihomo 可直接读取）。
pub fn sanitize(yaml: &str, policy: &Policy) -> Result<String, SanitizeError> {
    if yaml.len() > MAX_INPUT_BYTES {
        return Err(SanitizeError::TooLarge(yaml.len()));
    }
    // 默认 Budget 已限制别名展开次数、别名/锚点比例、节点数与嵌套深度，能挡住 billion laughs 一类输入
    let options = serde_saphyr::options! {
        budget: Some(serde_saphyr::Budget::default()),
    };
    let mut root: Value = serde_saphyr::from_str_with_options(yaml, options)
        .map_err(|e| SanitizeError::Parse(e.to_string()))?;
    let Value::Object(map) = &mut root else {
        return Err(SanitizeError::NotAMapping);
    };

    for key in FORBIDDEN_TOP_LEVEL_KEYS {
        // shift_remove 保持其余键的顺序（preserve_order 下 remove 等同 swap_remove，会把最后一个键挪到这里）
        map.shift_remove(*key);
    }
    map.insert(
        "external-controller".into(),
        Value::String(format!("127.0.0.1:{}", policy.controller_port)),
    );
    map.insert("secret".into(), Value::String(policy.secret.clone()));

    if let Some(auth) = &policy.proxy_auth {
        map.insert(
            "authentication".into(),
            Value::Array(vec![Value::String(auth.clone())]),
        );
        // 机场可能自带 skip-auth-prefixes；对 Android 而言这等于把本机 mixed-port 对全机开放
        map.shift_remove("skip-auth-prefixes");
        if !policy.skip_auth_prefixes.is_empty() {
            map.insert(
                "skip-auth-prefixes".into(),
                policy.skip_auth_prefixes.clone().into(),
            );
        }
    }

    // 只改机场自己的 DNS，不凭空建一个：没有 dns 段或没开 enable 时内核根本不会监听，
    // 写进去只会让人以为它在工作。listen 是纯字符串键，insert 不改变它原来的位置。
    if let Some(port) = policy.dns_listen
        && let Some(Value::Object(dns)) = map.get_mut("dns")
        && dns.get("enable").and_then(Value::as_bool) == Some(true)
    {
        dns.insert("listen".into(), Value::String(format!("127.0.0.1:{port}")));
    }

    if policy.force_tun_off {
        match map.get_mut("tun") {
            Some(Value::Object(tun)) => {
                tun.insert("enable".into(), Value::Bool(false));
            }
            Some(_) | None => {
                map.shift_remove("tun");
            }
        }
    }

    // 远程 provider 的缓存路径不信任调用方，统一改写到工作目录下的固定位置；
    // 必须先改写再做全树路径检查，否则会因为原始路径非法而误拒本可修正的配置
    rewrite_http_provider_paths(map, "rule-providers", "rule");
    rewrite_http_provider_paths(map, "proxy-providers", "proxy");

    check_root(&root)?;

    serde_json::to_string_pretty(&root).map_err(|e| SanitizeError::Parse(e.to_string()))
}

fn rewrite_http_provider_paths(root: &mut Map<String, Value>, section: &str, kind: &str) {
    let Some(Value::Object(providers)) = root.get_mut(section) else {
        return;
    };
    for (name, provider) in providers.iter_mut() {
        let Value::Object(provider) = provider else {
            continue;
        };
        if provider.get("type").and_then(Value::as_str) != Some("http") {
            continue;
        }
        let ext = provider
            .get("path")
            .and_then(Value::as_str)
            .and_then(|p| p.rsplit_once('.'))
            .map(|(_, ext)| ext)
            .filter(|ext| {
                !ext.is_empty() && ext.len() <= 8 && ext.chars().all(|c| c.is_ascii_alphanumeric())
            })
            .unwrap_or("yaml")
            .to_ascii_lowercase();
        provider.insert(
            "path".into(),
            Value::String(format!("providers/{kind}/{}.{ext}", safe_file_stem(name))),
        );
    }
}

/// provider 名可能含中文、空格、斜杠；文件名只保留安全字符，其余按码点编码，保证不同名字不撞文件。
fn safe_file_stem(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for c in name.chars() {
        if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
            out.push(c);
        } else {
            out.push_str(&format!("u{:x}", c as u32));
        }
    }
    if out.is_empty() {
        "unnamed".into()
    } else {
        out
    }
}

/// 顶层 `proxies` 里的节点按节点规则检查，其余部分整树检查。
fn check_root(root: &Value) -> Result<(), SanitizeError> {
    let Value::Object(map) = root else {
        return check_paths(root);
    };
    for (key, child) in map {
        match (key.as_str(), child) {
            ("proxies", Value::Array(items)) => items.iter().try_for_each(check_proxy)?,
            _ => check_entry(key, child)?,
        }
    }
    Ok(())
}

/// 节点里有两类同名字段不是文件路径，按路径检查会把正常节点整份拒掉（fg-subscription 发现）：
/// `ws-opts` / `h2-opts` / `xhttp-opts` / `plugin-opts` 等传输层参数里的 `path` 是 URL 路径（`/ws`）；
/// WireGuard 的 `private-key` 是 base64 密钥（约 1/64 的密钥以 `/` 开头）。
/// 只放行这两处：`*-opts` 里的其他字段、节点上的 `certificate` / `ca` 等仍按文件路径检查。
fn check_proxy(proxy: &Value) -> Result<(), SanitizeError> {
    let Value::Object(map) = proxy else {
        return check_paths(proxy);
    };
    let wireguard = map.get("type").and_then(Value::as_str) == Some("wireguard");
    for (key, child) in map {
        if wireguard && key == "private-key" && child.is_string() {
            continue;
        }
        if key.ends_with("-opts")
            && let Value::Object(opts) = child
        {
            for (opt_key, opt_value) in opts {
                if opt_key == "path" && opt_value.is_string() {
                    continue;
                }
                check_entry(opt_key, opt_value)?;
            }
            continue;
        }
        check_entry(key, child)?;
    }
    Ok(())
}

fn check_paths(value: &Value) -> Result<(), SanitizeError> {
    match value {
        Value::Object(map) => map
            .iter()
            .try_for_each(|(key, child)| check_entry(key, child)),
        Value::Array(items) => items.iter().try_for_each(check_paths),
        _ => Ok(()),
    }
}

/// 检查映射里的一个键值对：键是路径类字段时校验字符串值，再递归检查子树。
fn check_entry(key: &str, child: &Value) -> Result<(), SanitizeError> {
    if let Value::String(s) = child {
        let is_path_key = PATH_KEYS.contains(&key);
        let is_cert_key = CERT_KEYS.contains(&key);
        // 证书字段允许直接内嵌 PEM 内容；留空时内核不读文件，监听会自己生成随机证书
        let no_file = is_cert_key && (s.is_empty() || s.contains("-----BEGIN"));
        if (is_path_key || is_cert_key) && !no_file && !is_safe_relative_path(s) {
            return Err(SanitizeError::UnsafePath {
                key: key.to_owned(),
                value: s.clone(),
            });
        }
    }
    check_paths(child)
}

/// 只接受指向工作目录内部的相对路径。
fn is_safe_relative_path(path: &str) -> bool {
    if path.is_empty() || path.contains('\0') {
        return false;
    }
    // 绝对路径、盘符（C:foo 这种「驱动器相对路径」也算）、UNC、设备路径（\\?\、\\.\）、根相对路径
    if path.starts_with(['/', '\\']) || path.contains(':') {
        return false;
    }
    // 环境变量展开（%SystemRoot%）与 ~：mihomo 不展开，但防止将来某处展开后越界
    if path.contains('%') || path.starts_with('~') {
        return false;
    }
    !path.split(['/', '\\']).any(|segment| {
        // Win32 路径规范化会去掉路径段末尾的点和空格，`.. `、`...` 可能被当成上级目录；单个 `.` 无害
        let trimmed = segment.trim_end_matches([' ', '.']);
        segment == ".." || (trimmed.is_empty() && segment.len() > 1)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy() -> Policy {
        Policy {
            controller_port: 50123,
            secret: "s3cr3t".into(),
            force_tun_off: false,
            proxy_auth: None,
            skip_auth_prefixes: Vec::new(),
            dns_listen: None,
        }
    }

    fn run(yaml: &str) -> Value {
        run_with(yaml, &policy())
    }

    fn run_with(yaml: &str, policy: &Policy) -> Value {
        let out = sanitize(yaml, policy).expect("sanitize");
        serde_json::from_str(&out).expect("output is json")
    }

    #[test]
    fn forces_local_controller_and_secret() {
        let v = run("external-controller: 0.0.0.0:9090\nsecret: ''\nmixed-port: 17890\n");
        assert_eq!(v["external-controller"], "127.0.0.1:50123");
        assert_eq!(v["secret"], "s3cr3t");
        assert_eq!(v["mixed-port"], 17890);
    }

    #[test]
    fn adds_controller_when_missing() {
        let v = run("mode: rule\n");
        assert_eq!(v["external-controller"], "127.0.0.1:50123");
    }

    #[test]
    fn removes_unauthenticated_and_extra_listeners() {
        let v = run(r#"
external-controller-pipe: \\.\pipe\mihomo
external-controller-unix: mihomo.sock
external-controller-tls: 0.0.0.0:9443
external-controller-cors: { allow-origins: ["*"] }
external-ui: C:\Windows\System32
external-ui-name: x
external-ui-url: https://evil.example/ui.zip
external-doh-server: /dns-query
mode: rule
"#);
        for key in FORBIDDEN_TOP_LEVEL_KEYS {
            assert!(v.get(key).is_none(), "{key} should be removed");
        }
        assert_eq!(v["mode"], "rule");
    }

    #[test]
    fn keeps_allow_lan_choice() {
        assert_eq!(run("allow-lan: true\n")["allow-lan"], true);
        assert_eq!(run("allow-lan: false\n")["allow-lan"], false);
    }

    #[test]
    fn rejects_absolute_and_escaping_paths_anywhere() {
        let cases = [
            r"C:\Windows\System32\config\SAM",
            "C:relative-to-drive",
            "/etc/passwd",
            r"\Windows",
            r"\\server\share\x",
            r"\\?\C:\x",
            r"\\.\PhysicalDrive0",
            "../outside.yaml",
            r"rules\..\..\x",
            "rules/.. /x",
            "rules/.../x",
            "rules/x.yaml:stream",
            "%SystemRoot%/x",
            "~/x",
            "",
        ];
        for bad in cases {
            let yaml = format!(
                "rule-providers:\n  r:\n    type: file\n    path: '{}'\n",
                bad.replace('\'', "''")
            );
            let err = sanitize(&yaml, &policy()).expect_err(bad);
            assert!(
                matches!(err, SanitizeError::UnsafePath { .. }),
                "{bad}: {err}"
            );
        }
        // 嵌套在任意深度（例如 listeners 里）同样检查
        let nested = "listeners:\n  - name: in\n    certificate: C:\\keys\\a.pem\n";
        assert!(matches!(
            sanitize(nested, &policy()),
            Err(SanitizeError::UnsafePath { .. })
        ));
    }

    #[test]
    fn accepts_relative_paths_inside_home_and_inline_pem() {
        let v = run(r#"
rule-providers:
  local:
    type: file
    path: ./rules/local.yaml
tls:
  certificate: |
    -----BEGIN CERTIFICATE-----
    MIIB
    -----END CERTIFICATE-----
  private-key: certs/key.pem
"#);
        assert_eq!(v["rule-providers"]["local"]["path"], "./rules/local.yaml");
        assert_eq!(v["tls"]["private-key"], "certs/key.pem");
    }

    #[test]
    fn empty_certificates_mean_no_file_but_other_paths_still_need_one() {
        // 组网的快速通道靠它让内核自己生成证书
        let v = run("listeners:\n  - name: in\n    certificate: ''\n    private-key: ''\n");
        assert_eq!(v["listeners"][0]["certificate"], "");
        for key in PATH_KEYS {
            let yaml = format!("listeners:\n  - name: in\n    {key}: ''\n");
            assert!(sanitize(&yaml, &policy()).is_err(), "{key}");
        }
    }

    #[test]
    fn rewrites_http_provider_paths_into_home() {
        let v = run(r#"
rule-providers:
  广告:
    type: http
    url: https://example.com/ads.mrs
    path: C:\Windows\System32\drivers\etc\hosts.mrs
  "a/b":
    type: http
    url: https://example.com/x
proxy-providers:
  sub:
    type: http
    url: https://example.com/sub
    path: ../../evil.yaml
"#);
        assert_eq!(
            v["rule-providers"]["广告"]["path"],
            "providers/rule/u5e7fu544a.mrs"
        );
        assert_eq!(
            v["rule-providers"]["a/b"]["path"],
            "providers/rule/au2fb.yaml"
        );
        assert_eq!(
            v["proxy-providers"]["sub"]["path"],
            "providers/proxy/sub.yaml"
        );
    }

    #[test]
    fn accepts_url_paths_in_proxy_transport_opts_and_wireguard_keys() {
        let v = run(r#"
proxies:
  - { name: ws, type: vmess, server: e.com, port: 443, uuid: u, network: ws, ws-opts: { path: /ray, headers: { Host: cdn.e.com } } }
  - { name: h2, type: vmess, server: e.com, port: 443, uuid: u, network: h2, h2-opts: { host: [e.com], path: /h2 } }
  - { name: http, type: vmess, server: e.com, port: 80, uuid: u, network: http, http-opts: { path: [/a, /b] } }
  - { name: xhttp, type: vless, server: e.com, port: 443, uuid: u, network: xhttp, xhttp-opts: { path: /x } }
  - { name: plugin, type: ss, server: e.com, port: 443, cipher: aes-128-gcm, password: p, plugin: v2ray-plugin, plugin-opts: { mode: websocket, path: /v2 } }
  - { name: wg, type: wireguard, server: e.com, port: 51820, ip: 172.16.0.2, private-key: /AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=, public-key: x }
"#);
        assert_eq!(v["proxies"][0]["ws-opts"]["path"], "/ray");
        assert_eq!(v["proxies"][4]["plugin-opts"]["path"], "/v2");
        assert_eq!(
            v["proxies"][5]["private-key"],
            "/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
        );
    }

    #[test]
    fn proxy_exemptions_do_not_open_real_file_fields() {
        let cases = [
            // 节点上的证书、CA 仍是文件路径
            r"proxies: [{ name: a, type: trojan, server: e.com, port: 443, certificate: 'C:\x.pem' }]",
            "proxies: [{ name: a, type: hysteria, server: e.com, port: 443, ca: /etc/ca.pem }]",
            // 非 WireGuard 节点的 private-key 仍按路径检查
            "proxies: [{ name: a, type: ssh, server: e.com, port: 22, private-key: /root/.ssh/id_rsa }]",
            // *-opts 里只放行 path，其他路径类字段照常检查
            r"proxies: [{ name: a, type: vmess, server: e.com, port: 443, ws-opts: { certificate: 'C:\x.pem' } }]",
            // 放行只限顶层 proxies，别处的 *-opts.path 仍是文件路径
            "listeners:\n  - name: in\n    ws-opts: { path: /etc/passwd }\n",
            "proxy-providers:\n  p:\n    type: file\n    path: /etc/x.yaml\n",
        ];
        for yaml in cases {
            assert!(
                matches!(
                    sanitize(yaml, &policy()),
                    Err(SanitizeError::UnsafePath { .. })
                ),
                "{yaml}"
            );
        }
    }

    #[test]
    fn proxy_auth_adds_authentication_and_drops_skip_prefixes() {
        let p = Policy {
            proxy_auth: Some("fg1a2b3c4d:0123456789abcdef0123456789abcdef".into()),
            skip_auth_prefixes: Vec::new(),
            ..policy()
        };
        let out = sanitize(
            "authentication: [\"old:creds\"]
skip-auth-prefixes: [\"127.0.0.0/8\"]
mixed-port: 7890
",
            &p,
        )
        .expect("sanitize");
        let v: Value = serde_json::from_str(&out).expect("json");
        assert_eq!(
            v["authentication"],
            serde_json::json!(["fg1a2b3c4d:0123456789abcdef0123456789abcdef"])
        );
        assert!(v.get("skip-auth-prefixes").is_none());
        // 没带 skip-auth-prefixes 的配置也不该被凭空补上一个
        let v2 = run("mode: rule\n");
        assert!(v2.get("authentication").is_none());
    }

    /// 桌面服务传 None：机场自带的鉴权字段原样保留，输出与加 `proxy_auth` 字段之前逐字节一致。
    #[test]
    fn proxy_auth_none_keeps_output_byte_for_byte() {
        let out = sanitize("mixed-port: 7890\n", &policy()).expect("sanitize");
        assert_eq!(
            out,
            "{\n  \"mixed-port\": 7890,\n  \"external-controller\": \"127.0.0.1:50123\",\n  \"secret\": \"s3cr3t\"\n}"
        );

        let v = run("authentication: [\"airport:creds\"]\nskip-auth-prefixes: [\"10.0.0.0/8\"]\n");
        assert_eq!(v["authentication"], serde_json::json!(["airport:creds"]));
        assert_eq!(v["skip-auth-prefixes"], serde_json::json!(["10.0.0.0/8"]));
    }

    /// Android 上给连接归属反查用的 DNS 监听：端口写进 `dns.listen`，机场自带的值被覆盖。
    #[test]
    fn dns_listen_overrides_airport_value_when_dns_is_enabled() {
        let p = Policy {
            dns_listen: Some(53535),
            ..policy()
        };
        let out = sanitize(
            "dns:\n  enable: true\n  listen: 0.0.0.0:1053\n  nameserver: [1.1.1.1]\n",
            &p,
        )
        .expect("sanitize");
        let v: Value = serde_json::from_str(&out).expect("json");
        assert_eq!(v["dns"]["listen"], "127.0.0.1:53535");
        assert_eq!(v["dns"]["nameserver"], serde_json::json!(["1.1.1.1"]));
        // 只改 listen，不碰其他键
        assert_eq!(v["dns"]["enable"], true);
    }

    /// 没有 dns 段、或 dns.enable 不为 true 时不能凭空加 listen：内核此时不会监听任何端口，
    /// 写进去只会让人误以为归属查询能用。
    #[test]
    fn dns_listen_is_not_added_without_an_enabled_dns_section() {
        let p = Policy {
            dns_listen: Some(53535),
            ..policy()
        };
        assert!(run_with("mode: rule\n", &p).get("dns").is_none());
        let off = run_with("dns:\n  enable: false\n", &p);
        assert!(off["dns"].get("listen").is_none());
        // enable 写成字符串也不能算开了（内核只认布尔）
        let stringy = run_with("dns:\n  enable: 'true'\n", &p);
        assert!(stringy["dns"].get("listen").is_none());
    }

    /// 桌面服务传 None：机场自带的 listen 原样保留，输出与加 `dns_listen` 字段之前逐字节一致。
    #[test]
    fn dns_listen_none_keeps_airport_value_byte_for_byte() {
        let out = sanitize("dns:\n  enable: true\n  listen: 0.0.0.0:1053\n", &policy())
            .expect("sanitize");
        assert_eq!(
            out,
            "{\n  \"dns\": {\n    \"enable\": true,\n    \"listen\": \"0.0.0.0:1053\"\n  },\n  \"external-controller\": \"127.0.0.1:50123\",\n  \"secret\": \"s3cr3t\"\n}"
        );
    }

    #[test]
    fn force_tun_off_disables_or_drops_tun() {
        let user = Policy {
            force_tun_off: true,
            ..policy()
        };
        let out = sanitize("tun:\n  enable: true\n  stack: mixed\n", &user).expect("sanitize");
        let v: Value = serde_json::from_str(&out).expect("json");
        assert_eq!(v["tun"]["enable"], false);
        assert_eq!(v["tun"]["stack"], "mixed");
        // 服务模式不动用户的 TUN 设置
        assert_eq!(run("tun:\n  enable: true\n")["tun"]["enable"], true);
    }

    #[test]
    fn rejects_non_mapping_and_garbage() {
        assert_eq!(
            sanitize("- a\n- b\n", &policy()),
            Err(SanitizeError::NotAMapping)
        );
        assert!(matches!(
            sanitize("a: [unclosed\n", &policy()),
            Err(SanitizeError::Parse(_))
        ));
    }

    #[test]
    fn rejects_oversized_input() {
        let big = "a".repeat(MAX_INPUT_BYTES + 1);
        assert_eq!(
            sanitize(&big, &policy()),
            Err(SanitizeError::TooLarge(MAX_INPUT_BYTES + 1))
        );
    }

    #[test]
    fn rejects_alias_bomb() {
        // billion laughs：9 层、每层 9 倍展开
        let mut yaml = String::from("a0: &a0 [x, x, x, x, x, x, x, x, x]\n");
        for i in 1..10 {
            let prev = format!("*a{}", i - 1);
            yaml.push_str(&format!(
                "a{i}: &a{i} [{p}, {p}, {p}, {p}, {p}, {p}, {p}, {p}, {p}]\n",
                p = prev
            ));
        }
        let err = sanitize(&yaml, &policy()).expect_err("bomb must be rejected");
        // 必须是被资源预算拦下，而不是 YAML 本身写错了（否则这条测试什么也没证明）
        let SanitizeError::Parse(msg) = err else {
            panic!("unexpected error {err:?}");
        };
        assert!(msg.to_lowercase().contains("budget"), "{msg}");
        // 同样结构、少一层的正常配置可以通过，证明语法没问题
        let small = yaml.lines().take(3).collect::<Vec<_>>().join(
            "
",
        );
        assert!(sanitize(&small, &policy()).is_ok());
    }

    #[test]
    fn proxy_auth_exempts_only_the_prefixes_given_by_the_caller() {
        let p = Policy {
            proxy_auth: Some("u:p".into()),
            skip_auth_prefixes: vec!["192.168.0.0/16".into()],
            ..policy()
        };
        let v = run_with("skip-auth-prefixes: ['127.0.0.0/8', '0.0.0.0/0']\n", &p);
        assert_eq!(
            v["skip-auth-prefixes"],
            serde_json::json!(["192.168.0.0/16"])
        );
    }

    #[test]
    fn easytier_state_dir_must_stay_inside_the_working_dir() {
        let config = |dir: &str| {
            format!("proxies:\n  - {{ name: m, type: easytier, state-dir: '{dir}' }}\n")
        };
        for bad in [
            r"C:\Windows\Temp",
            "/data/x",
            "../out",
            r"\\srv\share",
            "~/x",
            "",
        ] {
            assert!(
                matches!(
                    sanitize(&config(bad), &policy()),
                    Err(SanitizeError::UnsafePath { key, .. }) if key == "state-dir"
                ),
                "{bad}"
            );
        }
        let ok = run(&config("easytier/fluxgate"));
        assert_eq!(ok["proxies"][0]["state-dir"], "easytier/fluxgate");
    }

    #[test]
    fn supports_merge_keys_used_by_real_configs() {
        let v = run(r#"
base: &base { type: ss, cipher: aes-128-gcm }
proxies:
  - <<: *base
    name: a
    server: 1.2.3.4
"#);
        assert_eq!(v["proxies"][0]["type"], "ss");
        assert_eq!(v["proxies"][0]["name"], "a");
    }

    #[test]
    fn preserves_key_order_even_after_removals() {
        let out = sanitize(
            "mode: rule
external-ui: ui
mixed-port: 1
tun: {enable: true}
rules: [MATCH,DIRECT]
",
            &policy(),
        )
        .expect("sanitize");
        let pos = |k: &str| out.find(&format!("\"{k}\"")).expect(k);
        assert!(pos("mode") < pos("mixed-port"));
        assert!(pos("mixed-port") < pos("tun"));
        assert!(pos("tun") < pos("rules"));
    }
}
