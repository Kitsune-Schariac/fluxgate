//! 内核设置与最小静态配置生成（本任务 design.md §4）。节点、分组、规则由 fg-compiler 接手，这里只保证内核能跑。
//!
//! 输出是 JSON 文本：JSON 是合法的 YAML，服务端按 YAML 解析即可，App 不需要 YAML 序列化库。

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Rule,
    Global,
    Direct,
}

impl Mode {
    pub fn label(self) -> &'static str {
        match self {
            Mode::Rule => "规则",
            Mode::Global => "全局",
            Mode::Direct => "直连",
        }
    }
}

/// 用户可调的内核设置，整体以 JSON 存在 `settings` 表的 `core.settings` 键下。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CoreSettings {
    pub mode: Mode,
    pub tun: bool,
    pub allow_lan: bool,
    pub mixed_port: u16,
    pub system_proxy: bool,
}

impl Default for CoreSettings {
    fn default() -> Self {
        Self {
            mode: Mode::Rule,
            tun: false,
            allow_lan: false,
            // 不用 7890：开发机上 FlClash 占着 7890–7892（父任务 implement.md「测试隔离」）
            mixed_port: 17890,
            system_proxy: false,
        }
    }
}

/// TUN 网卡名与 FlClash 等其他客户端区分开，避免两个 TUN 争用同一张网卡。
const TUN_DEVICE: &str = "FluxGate";

/// 生成下发给服务的配置。`tun_allowed` 为 false（降级模式）时即使用户打开了 TUN 也不生成 tun 块。
pub fn build(settings: &CoreSettings, tun_allowed: bool) -> String {
    let mut cfg = json!({
        "mixed-port": settings.mixed_port,
        "allow-lan": settings.allow_lan,
        "mode": settings.mode,
        "log-level": "info",
        "ipv6": false,
        "profile": { "store-selected": true },
        "proxies": [],
        "proxy-groups": [
            { "name": "PROXY", "type": "select", "proxies": ["DIRECT"] }
        ],
        "rules": ["MATCH,PROXY"],
    });

    if settings.tun && tun_allowed {
        let Value::Object(map) = &mut cfg else {
            unreachable!("json! 对象字面量");
        };
        // 父任务 design.md §5：strict-route 防 DNS 泄露；dns-hijack 劫持所有 53 端口的查询交给内核
        map.insert(
            "tun".into(),
            json!({
                "enable": true,
                "device": TUN_DEVICE,
                "stack": "mixed",
                "auto-route": true,
                "auto-detect-interface": true,
                "strict-route": true,
                "dns-hijack": ["any:53", "tcp://any:53"],
            }),
        );
        // 不设 dns.listen：TUN 模式靠 dns-hijack 接管查询，不必额外占一个 53 端口
        map.insert(
            "dns".into(),
            json!({
                "enable": true,
                "ipv6": false,
                "enhanced-mode": "fake-ip",
                "fake-ip-range": "198.18.0.1/16",
                "fake-ip-filter": ["*.lan", "+.local", "+.msftconnecttest.com", "+.msftncsi.com"],
                "default-nameserver": ["223.5.5.5", "119.29.29.29"],
                "nameserver": ["https://doh.pub/dns-query", "https://dns.alidns.com/dns-query"],
            }),
        );
    }

    serde_json::to_string_pretty(&cfg).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(s: &str) -> Value {
        serde_json::from_str(s).expect("valid json")
    }

    #[test]
    fn default_config_is_isolated_and_direct() {
        let v = parse(&build(&CoreSettings::default(), true));
        assert_eq!(v["mixed-port"], 17890);
        assert_eq!(v["allow-lan"], false);
        assert_eq!(v["mode"], "rule");
        assert_eq!(v["rules"], json!(["MATCH,PROXY"]));
        assert_eq!(v["proxy-groups"][0]["proxies"], json!(["DIRECT"]));
        // 未开 TUN 时不带 tun / dns 块，也不声明任何控制接口（由服务注入）
        assert!(v.get("tun").is_none());
        assert!(v.get("dns").is_none());
        assert!(v.get("external-controller").is_none());
    }

    #[test]
    fn tun_adds_strict_route_and_fake_ip_dns() {
        let s = CoreSettings {
            tun: true,
            ..CoreSettings::default()
        };
        let v = parse(&build(&s, true));
        assert_eq!(v["tun"]["enable"], true);
        assert_eq!(v["tun"]["strict-route"], true);
        assert_eq!(v["tun"]["device"], "FluxGate");
        assert_eq!(v["tun"]["dns-hijack"], json!(["any:53", "tcp://any:53"]));
        assert_eq!(v["dns"]["enhanced-mode"], "fake-ip");
        assert!(v["dns"].get("listen").is_none());
    }

    #[test]
    fn tun_is_omitted_when_not_allowed() {
        let s = CoreSettings {
            tun: true,
            ..CoreSettings::default()
        };
        let v = parse(&build(&s, false));
        assert!(v.get("tun").is_none());
        assert!(v.get("dns").is_none());
    }

    #[test]
    fn mode_and_lan_follow_settings() {
        let s = CoreSettings {
            mode: Mode::Global,
            allow_lan: true,
            mixed_port: 27890,
            ..CoreSettings::default()
        };
        let v = parse(&build(&s, true));
        assert_eq!(v["mode"], "global");
        assert_eq!(v["allow-lan"], true);
        assert_eq!(v["mixed-port"], 27890);
    }

    #[test]
    fn settings_deserialize_with_missing_fields() {
        // 旧版本存下的设置缺字段时用默认值补齐，而不是读取失败
        let s: CoreSettings = serde_json::from_str(r#"{"mode":"direct"}"#).expect("parse");
        assert_eq!(s.mode, Mode::Direct);
        assert_eq!(s.mixed_port, 17890);
    }
}
