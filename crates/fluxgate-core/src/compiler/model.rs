//! 覆盖规则模型与字段级校验（本任务 design.md §3.2、§4）。
//!
//! 字段级错误（正则、表达式、CIDR、YAML 语法、必填项）在保存时直接拒绝；
//! 目标是否真的存在于底里由编译期判断：机场更新后目标可能暂时消失，规则要留着等它恢复。

use std::net::IpAddr;

use serde::{Deserialize, Serialize};

use super::score;

/// 内核内置出站与全局出口：代理组（包括智能组）不能与它们重名。
pub const RESERVED_NAMES: &[&str] = &[
    "DIRECT",
    "REJECT",
    "REJECT-DROP",
    "PASS",
    "COMPATIBLE",
    "GLOBAL",
];

/// 名称正则编译后的大小上限，防止病态正则吃掉内存。
const REGEX_SIZE_LIMIT: usize = 1 << 20;

/// 覆盖规则的目标。节点同时存 id 和保存时的名称快照：id 能扛住跨订阅重名后缀的变化；
/// 节点被删后重新出现会换 id，这时编译期按名称再找一次，满足「目标恢复后自动生效」。
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Target {
    Direct,
    Reject,
    Group {
        name: String,
    },
    Node {
        id: i64,
        name: String,
    },
    /// 智能组按 id 引用：它和底的组共用命名空间，按名字引用的话，智能组因撞名没进配置时
    /// 规则会静默指向底里那个同名组。`name` 只是快照，智能组被删后界面还能显示原来指向谁。
    Smart {
        id: i64,
        name: String,
    },
}

impl Target {
    /// 数据库 `target_kind` 列与前后端 `kind` 字段的取值。
    pub fn kind(&self) -> &'static str {
        match self {
            Target::Direct => "direct",
            Target::Reject => "reject",
            Target::Group { .. } => "group",
            Target::Node { .. } => "node",
            Target::Smart { .. } => "smart",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING-KEBAB-CASE")]
pub enum RuleType {
    Domain,
    DomainSuffix,
    DomainKeyword,
    DomainRegex,
    Geosite,
    Geoip,
    IpCidr,
    IpCidr6,
    SrcIpCidr,
    DstPort,
    SrcPort,
    ProcessName,
    ProcessPath,
    Network,
    RuleSet,
}

impl RuleType {
    pub const ALL: &[RuleType] = &[
        RuleType::Domain,
        RuleType::DomainSuffix,
        RuleType::DomainKeyword,
        RuleType::DomainRegex,
        RuleType::Geosite,
        RuleType::Geoip,
        RuleType::IpCidr,
        RuleType::IpCidr6,
        RuleType::SrcIpCidr,
        RuleType::DstPort,
        RuleType::SrcPort,
        RuleType::ProcessName,
        RuleType::ProcessPath,
        RuleType::Network,
        RuleType::RuleSet,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            RuleType::Domain => "DOMAIN",
            RuleType::DomainSuffix => "DOMAIN-SUFFIX",
            RuleType::DomainKeyword => "DOMAIN-KEYWORD",
            RuleType::DomainRegex => "DOMAIN-REGEX",
            RuleType::Geosite => "GEOSITE",
            RuleType::Geoip => "GEOIP",
            RuleType::IpCidr => "IP-CIDR",
            RuleType::IpCidr6 => "IP-CIDR6",
            RuleType::SrcIpCidr => "SRC-IP-CIDR",
            RuleType::DstPort => "DST-PORT",
            RuleType::SrcPort => "SRC-PORT",
            RuleType::ProcessName => "PROCESS-NAME",
            RuleType::ProcessPath => "PROCESS-PATH",
            RuleType::Network => "NETWORK",
            RuleType::RuleSet => "RULE-SET",
        }
    }

    pub fn parse(s: &str) -> Option<RuleType> {
        RuleType::ALL.iter().copied().find(|t| t.as_str() == s)
    }

    /// 支持 no-resolve 的类型：目标是 IP 的规则，不加 no-resolve 时内核会为了匹配先做一次 DNS 解析。
    /// RULE-SET 是否真的需要取决于规则集内容，统一放行，由用户决定。
    pub fn supports_no_resolve(self) -> bool {
        matches!(
            self,
            RuleType::Geoip | RuleType::IpCidr | RuleType::IpCidr6 | RuleType::RuleSet
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleInput {
    pub rule_type: RuleType,
    /// RULE-SET 存底里 `rule-providers` 的名称
    pub payload: String,
    pub target: Target,
    #[serde(default)]
    pub no_resolve: bool,
    #[serde(default = "enabled_default")]
    pub enabled: bool,
}

fn enabled_default() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rule {
    pub id: i64,
    #[serde(flatten)]
    pub input: RuleInput,
}

/// 手选池里的一个节点。和覆盖规则的节点目标一样存 id + 名称快照，节点换了 id 还能按名称找回。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PoolNode {
    pub id: i64,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Pool {
    /// 全部启用订阅里该地区的节点，每次编译重算
    Region {
        code: String,
    },
    Nodes {
        nodes: Vec<PoolNode>,
    },
}

/// 智能组：用户圈的一个节点池，由切换引擎在池内选优（本任务 design.md §2、§4）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartGroupInput {
    pub name: String,
    pub pool: Pool,
    /// None = 用全局测速地址
    #[serde(default)]
    pub probe_url: Option<String>,
    /// 只在当前节点故障或不可用时切换，不因为别的节点分数更好而换
    #[serde(default)]
    pub failover_only: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartGroup {
    pub id: i64,
    #[serde(flatten)]
    pub input: SmartGroupInput,
}

/// 链式代理：用户给落地节点设的前置（本任务 design.md §2）。
/// 落地按 id + 名称快照存，跟覆盖规则的节点目标一样，节点换了 id 还能按名称找回；
/// 目标只能是节点、智能组或代理组（direct / reject 在保存时就被拒）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeFront {
    pub node_id: i64,
    pub node_name: String,
    pub target: Target,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DnsMode {
    FakeIp,
    RedirHost,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Select {
    pub cooldown_sec: u32,
    pub min_improve_pct: u32,
    pub fail_switch_after: u32,
    /// 因故障切换时断开经旧节点的连接。V3 实测：select 组切换后已建立的连接继续走旧节点，
    /// 旧节点已经坏了，不断开的话这些连接只会挂着直到超时
    pub disconnect_on_failover: bool,
}

impl Default for Select {
    fn default() -> Self {
        Self {
            cooldown_sec: 300,
            min_improve_pct: 20,
            fail_switch_after: 3,
            disconnect_on_failover: true,
        }
    }
}

/// 智能切换引擎的全局参数（design §3.2）。打分和防抖全局一份，不做每组可调。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EngineSettings {
    /// 关闭后底里的 url-test / fallback 组保持原样，由 mihomo 自己选节点
    pub takeover: bool,
    pub score: String,
    pub interval_sec: u32,
    pub timeout_ms: u32,
    pub select: Select,
}

impl Default for EngineSettings {
    fn default() -> Self {
        Self {
            takeover: true,
            score: DEFAULT_SCORE.to_owned(),
            interval_sec: 60,
            timeout_ms: 5000,
            select: Select::default(),
        }
    }
}

/// 编排设置，存 `settings` 表的 `compiler.settings` 键。旧版本留下的未知字段 serde 会忽略。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CompilerSettings {
    /// 作为底的主订阅。为空、不存在或已停用时回退到 id 最小的启用订阅，不写回设置
    pub main_subscription_id: Option<i64>,
    pub ipv6: bool,
    pub dns_mode: DnsMode,
    pub override_yaml: String,
    /// 全局测速地址：接管组的 `url` 为空时用它
    pub probe_url: String,
    /// 识别连接所属进程（fg-stats）。开 = `find-process-mode: always`，统计页才有进程维度；
    /// 关 = `strict`（只在有 PROCESS-NAME 规则时查），不用 `off`，那样 PROCESS-NAME 规则会失效
    pub find_process: bool,
    /// TUN 模式下显式指定的出站网卡名（对应 mihomo 的 `interface-name`）。
    /// `None` 表示自动：由 FluxGate 探测在线且带默认路由的物理网卡，绕开 sing-tun 误选已断开网卡的问题。
    pub outbound_interface: Option<String>,
    pub engine: EngineSettings,
}

/// generate_204 只回一个空响应，测速流量最小；测速走节点出站，国内直连不通也不影响
pub const DEFAULT_PROBE_URL: &str = "https://www.gstatic.com/generate_204";

/// 默认接管组用的打分表达式。与前端 `defaultScore`（src/lib/engine.ts）一致
pub const DEFAULT_SCORE: &str = "fail_rate_1h * 1000 + latency_p50";

impl Default for CompilerSettings {
    fn default() -> Self {
        Self {
            main_subscription_id: None,
            ipv6: false,
            dns_mode: DnsMode::FakeIp,
            override_yaml: String::new(),
            probe_url: DEFAULT_PROBE_URL.to_owned(),
            find_process: true,
            outbound_interface: None,
            engine: EngineSettings::default(),
        }
    }
}

/// 保存编排设置前的校验，返回规范化后的值（测速地址、打分表达式、出站网卡去掉首尾空白）。
pub fn validate_settings(settings: &CompilerSettings) -> Result<CompilerSettings, String> {
    parse_override(&settings.override_yaml)?;
    let probe_url = settings.probe_url.trim().to_owned();
    validate_http_url(&probe_url, "全局测速地址")?;
    let outbound_interface = match settings.outbound_interface.as_deref() {
        None => None,
        Some(raw) => {
            if raw.chars().any(char::is_control) {
                return Err("出站网卡名称不能包含控制字符".into());
            }
            let trimmed = raw.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_owned())
        }
    };

    let mut engine = settings.engine.clone();
    engine.score = engine.score.trim().to_owned();
    score::validate(&engine.score)?;
    check_range("探测间隔（秒）", engine.interval_sec, 10, 3600)?;
    check_range("探测超时（毫秒）", engine.timeout_ms, 500, 30_000)?;
    check_range("冷却时间（秒）", engine.select.cooldown_sec, 0, 86_400)?;
    check_range("最小改善幅度（%）", engine.select.min_improve_pct, 0, 100)?;
    check_range("连续失败次数", engine.select.fail_switch_after, 1, 20)?;

    Ok(CompilerSettings {
        probe_url,
        outbound_interface,
        engine,
        ..settings.clone()
    })
}

fn check_range(label: &str, value: u32, min: u32, max: u32) -> Result<(), String> {
    if (min..=max).contains(&value) {
        Ok(())
    } else {
        Err(format!("{label}必须在 {min} 到 {max} 之间"))
    }
}

fn validate_http_url(url: &str, label: &str) -> Result<(), String> {
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .ok_or_else(|| format!("{label}必须以 http:// 或 https:// 开头"))?;
    if rest.is_empty() || rest.starts_with('/') || url.chars().any(char::is_whitespace) {
        return Err(format!("{label}不是有效的链接"));
    }
    Ok(())
}

/// 校验规则并返回规范化后的副本（payload 去空白）。
/// 目标是否存在不在这一步判断：机场更新后目标会暂时消失，规则要留着等它恢复（design §4.2）。
pub fn validate_rule(input: &RuleInput) -> Result<RuleInput, String> {
    let payload = input.payload.trim().to_owned();
    let t = input.rule_type;
    let label = t.as_str();
    if payload.is_empty() {
        return Err(format!("{label} 规则的匹配内容不能为空"));
    }
    if payload.contains(',') || payload.chars().any(char::is_control) {
        return Err(format!("{label} 规则的匹配内容不能包含逗号或控制字符"));
    }
    match t {
        RuleType::Domain | RuleType::DomainSuffix | RuleType::DomainKeyword => {
            if payload.chars().any(char::is_whitespace) {
                return Err(format!("{label} 规则的域名不能包含空白"));
            }
        }
        RuleType::DomainRegex => {
            regex::RegexBuilder::new(&payload)
                .size_limit(REGEX_SIZE_LIMIT)
                .build()
                .map_err(|e| format!("DOMAIN-REGEX 规则的正则有误：{e}"))?;
        }
        RuleType::Geosite | RuleType::Geoip => {
            if !payload
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '!' | '@'))
            {
                return Err(format!("{label} 规则的分类名只能包含字母、数字和 _ - ! @"));
            }
        }
        RuleType::IpCidr | RuleType::IpCidr6 | RuleType::SrcIpCidr => {
            let want_v6 = match t {
                RuleType::IpCidr => Some(false),
                RuleType::IpCidr6 => Some(true),
                _ => None,
            };
            validate_cidr(&payload, want_v6).map_err(|e| format!("{label} 规则：{e}"))?;
        }
        RuleType::DstPort | RuleType::SrcPort => {
            validate_ports(&payload).map_err(|e| format!("{label} 规则：{e}"))?;
        }
        // RULE-SET 的 payload 是底里规则集的名称，保存时无从判断它是否存在
        RuleType::ProcessName | RuleType::ProcessPath | RuleType::Network | RuleType::RuleSet => {}
    }
    if t == RuleType::Network && !matches!(payload.to_ascii_lowercase().as_str(), "tcp" | "udp") {
        return Err("NETWORK 规则只能是 tcp 或 udp".into());
    }
    if input.no_resolve && !t.supports_no_resolve() {
        return Err(format!("{label} 规则不支持 no-resolve"));
    }
    validate_target(&input.target)?;
    Ok(RuleInput {
        payload,
        ..input.clone()
    })
}

/// 目标名称会原样拼进 `TYPE,payload,目标`，含逗号会把规则行切错。
fn validate_target(target: &Target) -> Result<(), String> {
    match target {
        Target::Direct | Target::Reject => Ok(()),
        Target::Group { name } => check_target_name(name, "代理组"),
        Target::Node { id, name } => {
            if *id <= 0 {
                return Err("节点目标缺少有效的节点 id".into());
            }
            check_target_name(name, "节点")
        }
        Target::Smart { id, name } => {
            if *id <= 0 {
                return Err("智能组目标缺少有效的 id".into());
            }
            check_target_name(name, "智能组")
        }
    }
}

fn check_target_name(name: &str, what: &str) -> Result<(), String> {
    if name.trim().is_empty() {
        return Err(format!("{what}目标的名称不能为空"));
    }
    if name.contains(',') || name.chars().any(char::is_control) {
        return Err(format!("{what}目标的名称不能包含逗号或控制字符"));
    }
    Ok(())
}

/// 智能组的字段级校验，返回规范化后的副本（名称、地区、探测地址去空白，手选节点去重）。
/// 是否与当前底里的组或节点重名要看底，由调用方另行检查。
pub fn validate_smart_group(input: &SmartGroupInput) -> Result<SmartGroupInput, String> {
    let name = input.name.trim().to_owned();
    check_target_name(&name, "智能组")?;
    if RESERVED_NAMES.iter().any(|r| r.eq_ignore_ascii_case(&name)) {
        return Err(format!("「{name}」是内核保留的名称，换一个名字"));
    }
    let pool = match &input.pool {
        Pool::Region { code } => {
            let code = code.trim().to_owned();
            if code.is_empty() {
                return Err("请选择一个地区".into());
            }
            Pool::Region { code }
        }
        Pool::Nodes { nodes } => {
            let mut picked: Vec<PoolNode> = Vec::with_capacity(nodes.len());
            for node in nodes {
                if node.id <= 0 || node.name.trim().is_empty() {
                    return Err("手选的节点缺少有效的 id 或名称".into());
                }
                if !picked.iter().any(|p| p.id == node.id) {
                    picked.push(node.clone());
                }
            }
            if picked.is_empty() {
                return Err("至少选择一个节点".into());
            }
            Pool::Nodes { nodes: picked }
        }
    };
    let probe_url = match input.probe_url.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(url) => {
            validate_http_url(url, "探测地址")?;
            Some(url.to_owned())
        }
    };
    Ok(SmartGroupInput {
        name,
        pool,
        probe_url,
        failover_only: input.failover_only,
    })
}

fn validate_cidr(s: &str, want_v6: Option<bool>) -> Result<(), String> {
    let (addr, prefix) = s
        .split_once('/')
        .ok_or_else(|| format!("「{s}」缺少前缀长度，例如 10.0.0.0/8"))?;
    let addr: IpAddr = addr
        .parse()
        .map_err(|_| format!("「{s}」不是有效的 IP 地址段"))?;
    let max = if addr.is_ipv6() { 128 } else { 32 };
    prefix
        .parse::<u8>()
        .ok()
        .filter(|p| *p <= max)
        .ok_or_else(|| format!("「{s}」的前缀长度必须在 0 到 {max} 之间"))?;
    match want_v6 {
        Some(true) if !addr.is_ipv6() => Err("应填写 IPv6 地址段".into()),
        Some(false) if addr.is_ipv6() => Err("应填写 IPv4 地址段，IPv6 请用 IP-CIDR6".into()),
        _ => Ok(()),
    }
}

fn validate_ports(s: &str) -> Result<(), String> {
    let port = |p: &str| -> Result<u16, String> {
        p.parse::<u16>()
            .ok()
            .filter(|p| *p > 0)
            .ok_or_else(|| format!("「{p}」不是 1 到 65535 之间的端口"))
    };
    match s.split_once('-') {
        Some((a, b)) => {
            if port(a)? > port(b)? {
                return Err(format!("端口区间「{s}」的起点大于终点"));
            }
            Ok(())
        }
        None => port(s).map(|_| ()),
    }
}

/// 解析覆写 YAML。空内容（含只有注释）返回 None；顶层必须是映射。
pub fn parse_override(
    yaml: &str,
) -> Result<Option<serde_json::Map<String, serde_json::Value>>, String> {
    if yaml.trim().is_empty() {
        return Ok(None);
    }
    // 与服务净化同样带默认 Budget，挡住 billion laughs 一类的输入
    let options = serde_saphyr::options! {
        budget: Some(serde_saphyr::Budget::default()),
    };
    let value: serde_json::Value = serde_saphyr::from_str_with_options(yaml, options)
        .map_err(|e| format!("覆写 YAML 语法有误：{e}"))?;
    match value {
        serde_json::Value::Null => Ok(None),
        serde_json::Value::Object(map) => Ok(Some(map)),
        _ => Err("覆写 YAML 的顶层必须是映射（键: 值）".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(t: RuleType, payload: &str) -> RuleInput {
        RuleInput {
            rule_type: t,
            payload: payload.into(),
            target: Target::Direct,
            no_resolve: false,
            enabled: true,
        }
    }

    #[test]
    fn target_json_shapes() {
        let cases = [
            (Target::Direct, r#"{"kind":"direct"}"#),
            (Target::Reject, r#"{"kind":"reject"}"#),
            (
                Target::Group {
                    name: "节点选择".into(),
                },
                r#"{"kind":"group","name":"节点选择"}"#,
            ),
            (
                Target::Node {
                    id: 12,
                    name: "香港 01".into(),
                },
                r#"{"kind":"node","id":12,"name":"香港 01"}"#,
            ),
        ];
        for (target, json) in cases {
            assert_eq!(serde_json::to_string(&target).expect("ser"), json);
            assert_eq!(
                serde_json::from_str::<Target>(json).expect("de"),
                target,
                "{json}"
            );
        }
        let smart = Target::Smart {
            id: 3,
            name: "美国稳定".into(),
        };
        let json = r#"{"kind":"smart","id":3,"name":"美国稳定"}"#;
        assert_eq!(serde_json::to_string(&smart).expect("ser"), json);
        assert_eq!(serde_json::from_str::<Target>(json).expect("de"), smart);
        assert!(serde_json::from_str::<Target>(r#"{"kind":"nowhere"}"#).is_err());
    }

    #[test]
    fn target_names_must_not_break_rule_lines() {
        let mut r = rule(RuleType::Domain, "a.com");
        r.target = Target::Group { name: "a,b".into() };
        assert!(validate_rule(&r).is_err());
        r.target = Target::Group { name: "  ".into() };
        assert!(validate_rule(&r).is_err());
        r.target = Target::Node {
            id: 0,
            name: "x".into(),
        };
        assert!(validate_rule(&r).is_err());
        r.target = Target::Node {
            id: 1,
            name: "香港 01".into(),
        };
        validate_rule(&r).expect("valid node target");
        r.target = Target::Smart {
            id: 0,
            name: "x".into(),
        };
        assert!(validate_rule(&r).is_err());
        r.target = Target::Smart {
            id: 2,
            name: "美国稳定".into(),
        };
        validate_rule(&r).expect("valid smart target");
    }

    fn smart(name: &str, pool: Pool) -> SmartGroupInput {
        SmartGroupInput {
            name: name.into(),
            pool,
            probe_url: None,
            failover_only: false,
        }
    }

    #[test]
    fn smart_group_json_shapes() {
        let group = SmartGroup {
            id: 2,
            input: SmartGroupInput {
                probe_url: Some("https://example.com/204".into()),
                failover_only: true,
                ..smart("美国稳定", Pool::Region { code: "US".into() })
            },
        };
        assert_eq!(
            serde_json::to_value(&group).expect("ser"),
            serde_json::json!({
                "id": 2,
                "name": "美国稳定",
                "pool": { "kind": "region", "code": "US" },
                "probeUrl": "https://example.com/204",
                "failoverOnly": true
            })
        );
        // 前端新建时可以不带两个可选参数
        let input: SmartGroupInput = serde_json::from_str(
            r#"{"name":"手选","pool":{"kind":"nodes","nodes":[{"id":4,"name":"香港 01"}]}}"#,
        )
        .expect("de");
        assert_eq!(
            input,
            smart(
                "手选",
                Pool::Nodes {
                    nodes: vec![PoolNode {
                        id: 4,
                        name: "香港 01".into()
                    }]
                }
            )
        );
    }

    #[test]
    fn smart_group_validation_normalizes_and_rejects() {
        let node = |id: i64, name: &str| PoolNode {
            id,
            name: name.into(),
        };
        let ok = validate_smart_group(&SmartGroupInput {
            probe_url: Some("  https://example.com/204 ".into()),
            ..smart(
                "  美国稳定 ",
                Pool::Nodes {
                    nodes: vec![node(4, "香港 01"), node(4, "香港 01"), node(5, "日本 01")],
                },
            )
        })
        .expect("ok");
        assert_eq!(ok.name, "美国稳定");
        assert_eq!(ok.probe_url.as_deref(), Some("https://example.com/204"));
        assert_eq!(
            ok.pool,
            Pool::Nodes {
                nodes: vec![node(4, "香港 01"), node(5, "日本 01")]
            },
            "重复选中的节点只留一个"
        );
        // 空白的探测地址等于没填
        let ok = validate_smart_group(&SmartGroupInput {
            probe_url: Some("   ".into()),
            ..smart(
                "a",
                Pool::Region {
                    code: " US ".into(),
                },
            )
        })
        .expect("ok");
        assert_eq!(ok.probe_url, None);
        assert_eq!(ok.pool, Pool::Region { code: "US".into() });

        let region = || Pool::Region { code: "US".into() };
        let bad = [
            smart("  ", region()),
            smart("a,b", region()),
            smart("direct", region()),
            smart("GLOBAL", region()),
            smart("a", Pool::Region { code: " ".into() }),
            smart("a", Pool::Nodes { nodes: vec![] }),
            smart(
                "a",
                Pool::Nodes {
                    nodes: vec![node(0, "x")],
                },
            ),
            SmartGroupInput {
                probe_url: Some("example.com".into()),
                ..smart("a", region())
            },
        ];
        for input in bad {
            assert!(validate_smart_group(&input).is_err(), "{input:?}");
        }
    }

    #[test]
    fn rule_type_strings_match_mihomo() {
        for t in RuleType::ALL {
            let json = serde_json::to_string(t).expect("ser");
            assert_eq!(json, format!("\"{}\"", t.as_str()));
            assert_eq!(RuleType::parse(t.as_str()), Some(*t));
        }
    }

    #[test]
    fn rule_payloads() {
        let ok = [
            (RuleType::Domain, "example.com"),
            (RuleType::DomainSuffix, "google.com"),
            (RuleType::DomainKeyword, "ads"),
            (RuleType::DomainRegex, r"^ad\d+\."),
            (RuleType::Geosite, "geolocation-!cn"),
            (RuleType::Geoip, "CN"),
            (RuleType::IpCidr, "10.0.0.0/8"),
            (RuleType::IpCidr6, "2001:db8::/32"),
            (RuleType::SrcIpCidr, "192.168.1.0/24"),
            (RuleType::DstPort, "443"),
            (RuleType::SrcPort, "1000-2000"),
            (RuleType::ProcessName, "chrome.exe"),
            (RuleType::ProcessPath, r"C:\Program Files\App\app.exe"),
            (RuleType::Network, "UDP"),
            // RULE-SET 的 payload 是底里的规则集名称，不要求是数字
            (RuleType::RuleSet, "广告"),
        ];
        for (t, p) in ok {
            validate_rule(&rule(t, p)).unwrap_or_else(|e| panic!("{t:?} {p}: {e}"));
        }
        let bad = [
            (RuleType::Domain, ""),
            (RuleType::Domain, "a b.com"),
            (RuleType::Domain, "a,b"),
            (RuleType::DomainRegex, "("),
            (RuleType::Geosite, "c n"),
            (RuleType::IpCidr, "10.0.0.0"),
            (RuleType::IpCidr, "10.0.0.0/33"),
            (RuleType::IpCidr, "2001:db8::/32"),
            (RuleType::IpCidr6, "10.0.0.0/8"),
            (RuleType::DstPort, "0"),
            (RuleType::DstPort, "70000"),
            (RuleType::SrcPort, "2000-1000"),
            (RuleType::Network, "icmp"),
            (RuleType::RuleSet, ""),
        ];
        for (t, p) in bad {
            assert!(validate_rule(&rule(t, p)).is_err(), "{t:?} {p} should fail");
        }
        assert_eq!(
            validate_rule(&rule(RuleType::Domain, "  example.com "))
                .expect("trim")
                .payload,
            "example.com"
        );
    }

    #[test]
    fn no_resolve_only_for_ip_rules() {
        let mut r = rule(RuleType::IpCidr, "1.1.1.0/24");
        r.no_resolve = true;
        validate_rule(&r).expect("ip-cidr no-resolve");
        let mut r = rule(RuleType::Domain, "a.com");
        r.no_resolve = true;
        assert!(validate_rule(&r).is_err());
    }

    #[test]
    fn override_parsing() {
        assert_eq!(parse_override("").expect("empty"), None);
        assert_eq!(parse_override("# 只有注释\n").expect("comment"), None);
        let map = parse_override("log-level: debug\ndns:\n  enable: false\n")
            .expect("ok")
            .expect("some");
        assert_eq!(map["log-level"], "debug");
        assert!(
            parse_override("- a\n- b\n")
                .expect_err("must fail")
                .contains("顶层必须是映射")
        );
        assert!(
            parse_override("a: [1, 2")
                .expect_err("must fail")
                .contains("语法有误")
        );
    }

    #[test]
    fn settings_validation_trims_and_checks_probe_url() {
        let ok = validate_settings(&CompilerSettings {
            probe_url: "  http://cp.cloudflare.com  ".into(),
            engine: EngineSettings {
                score: " latency_p50 ".into(),
                ..EngineSettings::default()
            },
            ..CompilerSettings::default()
        })
        .expect("ok");
        assert_eq!(ok.probe_url, "http://cp.cloudflare.com");
        assert_eq!(ok.engine.score, "latency_p50");
        for bad in ["", "cp.cloudflare.com", "https://"] {
            let e = validate_settings(&CompilerSettings {
                probe_url: bad.into(),
                ..CompilerSettings::default()
            })
            .expect_err(bad);
            assert!(e.contains("全局测速地址"), "{bad}: {e}");
        }
        assert!(
            validate_settings(&CompilerSettings {
                override_yaml: "- a".into(),
                ..CompilerSettings::default()
            })
            .is_err()
        );
    }

    #[test]
    fn engine_settings_ranges_are_checked() {
        let bad = [
            EngineSettings {
                score: "latency".into(),
                ..EngineSettings::default()
            },
            EngineSettings {
                interval_sec: 1,
                ..EngineSettings::default()
            },
            EngineSettings {
                timeout_ms: 100,
                ..EngineSettings::default()
            },
            EngineSettings {
                select: Select {
                    cooldown_sec: 90_000,
                    ..Select::default()
                },
                ..EngineSettings::default()
            },
            EngineSettings {
                select: Select {
                    min_improve_pct: 101,
                    ..Select::default()
                },
                ..EngineSettings::default()
            },
            EngineSettings {
                select: Select {
                    fail_switch_after: 0,
                    ..Select::default()
                },
                ..EngineSettings::default()
            },
        ];
        for engine in bad {
            assert!(
                validate_settings(&CompilerSettings {
                    engine,
                    ..CompilerSettings::default()
                })
                .is_err()
            );
        }
    }

    #[test]
    fn compiler_settings_default_and_partial() {
        // 旧版本存下的设置没有 mainSubscriptionId / engine，也不能读取失败
        let s: CompilerSettings = serde_json::from_str(
            r#"{"ipv6":true,"managedSubscriptionId":3,"routingMode":"managed"}"#,
        )
        .expect("de");
        assert_eq!(s.main_subscription_id, None);
        assert!(s.ipv6);
        assert!(s.find_process, "old saved settings get process lookup on");
        assert_eq!(s.outbound_interface, None);
        assert_eq!(s.probe_url, DEFAULT_PROBE_URL);
        assert_eq!(s.dns_mode, DnsMode::FakeIp);
        assert_eq!(s.engine, EngineSettings::default());
        assert!(s.engine.takeover, "takeover defaults to on");
        assert_eq!(s.engine.score, DEFAULT_SCORE);
        assert_eq!(
            serde_json::to_value(DnsMode::RedirHost).expect("ser"),
            "redir-host"
        );
        // 只给了引擎的部分字段时其余取默认值
        let s: CompilerSettings =
            serde_json::from_str(r#"{"engine":{"takeover":false,"select":{"cooldownSec":10}}}"#)
                .expect("de");
        assert!(!s.engine.takeover);
        assert_eq!(s.engine.interval_sec, 60);
        assert_eq!(s.engine.select.cooldown_sec, 10);
        assert!(s.engine.select.disconnect_on_failover);
    }

    #[test]
    fn outbound_interface_validation_trims_and_rejects_control_chars() {
        let ok = validate_settings(&CompilerSettings {
            outbound_interface: Some("  以太网 ".into()),
            ..CompilerSettings::default()
        })
        .expect("ok");
        assert_eq!(ok.outbound_interface.as_deref(), Some("以太网"));

        let empty = validate_settings(&CompilerSettings {
            outbound_interface: Some("   ".into()),
            ..CompilerSettings::default()
        })
        .expect("empty becomes None");
        assert_eq!(empty.outbound_interface, None);

        let bad = validate_settings(&CompilerSettings {
            outbound_interface: Some("eth0\n".into()),
            ..CompilerSettings::default()
        });
        assert!(bad.is_err());
    }
}
