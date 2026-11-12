//! 编排模型类型与字段级校验（本任务 design.md §2–§4、§5）。
//!
//! 字段级错误（正则、表达式、CIDR、YAML 语法、必填项）在保存时直接拒绝；
//! 涉及多个对象的问题（节点池为空、循环引用、引用缺失）由 `compile.rs` 在编译时报告。
//! 引用一律是 id：成员和目标在 JSON 里写成 `node:12` / `group:3` / `DIRECT` / `REJECT` 这样的字符串，前后端处理起来都简单。

use std::fmt;
use std::net::IpAddr;

use serde::{Deserialize, Serialize};

use super::score;

/// 组名、规则集名的长度上限。名字会出现在托盘、规则文本里，过长没有意义。
const MAX_NAME_CHARS: usize = 64;
/// 名称正则编译后的大小上限，防止病态正则吃掉内存。
const REGEX_SIZE_LIMIT: usize = 1 << 20;
/// 规则集更新间隔上限 30 天：与订阅一致。
const MAX_PROVIDER_INTERVAL_SEC: i64 = 30 * 24 * 3600;
/// mihomo 内置的出站与组名，组不能与它们重名。
const RESERVED_NAMES: &[&str] = &[
    "DIRECT",
    "REJECT",
    "REJECT-DROP",
    "PASS",
    "COMPATIBLE",
    "GLOBAL",
];

/// 规则目标 / 规则集下载出站 / 兜底目标。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub enum Target {
    Direct,
    Reject,
    Group(i64),
}

impl fmt::Display for Target {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Target::Direct => f.write_str("DIRECT"),
            Target::Reject => f.write_str("REJECT"),
            Target::Group(id) => write!(f, "group:{id}"),
        }
    }
}

impl From<Target> for String {
    fn from(t: Target) -> Self {
        t.to_string()
    }
}

impl TryFrom<String> for Target {
    type Error = String;
    fn try_from(s: String) -> Result<Self, Self::Error> {
        s.parse()
    }
}

impl std::str::FromStr for Target {
    type Err = String;
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "DIRECT" => Ok(Target::Direct),
            "REJECT" => Ok(Target::Reject),
            _ => s
                .strip_prefix("group:")
                .and_then(|id| id.parse().ok())
                .map(Target::Group)
                .ok_or_else(|| format!("无法识别的目标：{s}")),
        }
    }
}

/// 手动组成员。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub enum Member {
    Node(i64),
    Group(i64),
    Direct,
    Reject,
}

impl fmt::Display for Member {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Member::Node(id) => write!(f, "node:{id}"),
            Member::Group(id) => write!(f, "group:{id}"),
            Member::Direct => f.write_str("DIRECT"),
            Member::Reject => f.write_str("REJECT"),
        }
    }
}

impl From<Member> for String {
    fn from(m: Member) -> Self {
        m.to_string()
    }
}

impl TryFrom<String> for Member {
    type Error = String;
    fn try_from(s: String) -> Result<Self, Self::Error> {
        let parse_id = |prefix: &str| s.strip_prefix(prefix).and_then(|id| id.parse().ok());
        match s.as_str() {
            "DIRECT" => Ok(Member::Direct),
            "REJECT" => Ok(Member::Reject),
            _ => parse_id("node:")
                .map(Member::Node)
                .or_else(|| parse_id("group:").map(Member::Group))
                .ok_or_else(|| format!("无法识别的成员：{s}")),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Pool {
    /// 订阅 id；空 = 全部启用的订阅
    pub subscriptions: Vec<i64>,
    /// ISO 地区代码；空 = 不限
    pub regions: Vec<String>,
    pub name_include: String,
    pub name_exclude: String,
    /// 节点 type；空 = 不限
    pub types: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Probe {
    /// None = 用全局测速 URL
    pub url: Option<String>,
    pub interval_sec: u32,
    pub timeout_ms: u32,
}

impl Default for Probe {
    fn default() -> Self {
        Self {
            url: None,
            interval_sec: 60,
            timeout_ms: 5000,
        }
    }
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SmartDef {
    #[serde(default)]
    pub pool: Pool,
    #[serde(default)]
    pub probe: Probe,
    pub score: String,
    #[serde(default)]
    pub select: Select,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManualDef {
    #[serde(default)]
    pub members: Vec<Member>,
    /// 自动包含的节点池，排在固定成员之后。None = 不自动包含；Some(空条件) = 全部节点。
    /// 订阅新增的节点靠它自动进组，固定成员做不到
    #[serde(default)]
    pub pool: Option<Pool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum GroupDef {
    Smart(SmartDef),
    Manual(ManualDef),
}

impl GroupDef {
    pub fn kind(&self) -> &'static str {
        match self {
            GroupDef::Smart(_) => "smart",
            GroupDef::Manual(_) => "manual",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub id: i64,
    pub name: String,
    pub definition: GroupDef,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Behavior {
    Domain,
    Ipcidr,
    Classical,
}

impl Behavior {
    pub fn as_str(self) -> &'static str {
        match self {
            Behavior::Domain => "domain",
            Behavior::Ipcidr => "ipcidr",
            Behavior::Classical => "classical",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Yaml,
    Text,
    Mrs,
}

impl Format {
    pub fn as_str(self) -> &'static str {
        match self {
            Format::Yaml => "yaml",
            Format::Text => "text",
            Format::Mrs => "mrs",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInput {
    pub name: String,
    pub url: String,
    pub behavior: Behavior,
    pub format: Format,
    pub interval_sec: i64,
    /// None = DIRECT
    pub via: Option<Target>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    pub id: i64,
    #[serde(flatten)]
    pub input: ProviderInput,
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
    /// RULE-SET 存规则集 id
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DnsMode {
    FakeIp,
    RedirHost,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum RoutingMode {
    Managed,
    #[default]
    Custom,
}

/// 编排设置，存 `settings` 表的 `compiler.settings` 键。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CompilerSettings {
    /// 当前配置由机场完整配置托管，还是由 FluxGate 的本地编排生成
    pub routing_mode: RoutingMode,
    /// 机场托管模式使用的主订阅
    pub managed_subscription_id: Option<i64>,
    pub final_target: Target,
    pub ipv6: bool,
    pub dns_mode: DnsMode,
    pub override_yaml: String,
    /// 全局测速地址：智能组的 `probe.url` 留空时用它（fg-switch-engine）
    pub probe_url: String,
    /// 识别连接所属进程（fg-stats）。开 = `find-process-mode: always`，统计页才有进程维度；
    /// 关 = `strict`（只在有 PROCESS-NAME 规则时查），不用 `off`，那样 PROCESS-NAME 规则会失效
    pub find_process: bool,
}

/// generate_204 只回一个空响应，测速流量最小；测速走节点出站，国内直连不通也不影响
pub const DEFAULT_PROBE_URL: &str = "https://www.gstatic.com/generate_204";

/// 自动创建的智能组（默认模板、地区组）用的打分表达式。与前端 `defaultSmartDef()`（src/lib/orchestration.ts）一致
pub const DEFAULT_SCORE: &str = "fail_rate_1h * 1000 + latency_p50";

impl Default for CompilerSettings {
    fn default() -> Self {
        Self {
            routing_mode: RoutingMode::Custom,
            managed_subscription_id: None,
            final_target: Target::Direct,
            ipv6: false,
            dns_mode: DnsMode::FakeIp,
            override_yaml: String::new(),
            probe_url: DEFAULT_PROBE_URL.to_owned(),
            find_process: true,
        }
    }
}

/// 保存编排设置前的校验，返回规范化后的值（测速地址去掉首尾空白）。
pub fn validate_settings(settings: &CompilerSettings) -> Result<CompilerSettings, String> {
    parse_override(&settings.override_yaml)?;
    let probe_url = settings.probe_url.trim().to_owned();
    validate_http_url(&probe_url, "全局测速地址")?;
    Ok(CompilerSettings {
        probe_url,
        ..settings.clone()
    })
}

/// 组名 / 规则集名：去掉首尾空白、非空、不超长、不含逗号（会把规则文本 `TYPE,payload,目标` 切错）。
pub fn normalize_name(name: &str, what: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(format!("{what}名称不能为空"));
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(format!("{what}名称不能超过 {MAX_NAME_CHARS} 个字符"));
    }
    if name.contains(',') || name.chars().any(char::is_control) {
        return Err(format!("{what}名称不能包含逗号或控制字符"));
    }
    Ok(name.to_owned())
}

/// 组名额外不能与内核内置出站重名。与节点重名在落库层检查（要查 nodes 表）。
pub fn validate_group_name(name: &str) -> Result<String, String> {
    let name = normalize_name(name, "组")?;
    if RESERVED_NAMES.iter().any(|r| r.eq_ignore_ascii_case(&name)) {
        return Err(format!("「{name}」是内核内置的名称，请换一个组名"));
    }
    Ok(name)
}

/// 节点名正则。不区分大小写；空串表示不限，返回 None。
pub fn build_name_regex(pattern: &str) -> Result<Option<regex::Regex>, String> {
    if pattern.trim().is_empty() {
        return Ok(None);
    }
    regex::RegexBuilder::new(pattern)
        .case_insensitive(true)
        .size_limit(REGEX_SIZE_LIMIT)
        .build()
        .map(Some)
        .map_err(|e| format!("正则「{pattern}」有误：{e}"))
}

pub fn validate_group(def: &GroupDef) -> Result<(), String> {
    match def {
        GroupDef::Smart(s) => {
            build_name_regex(&s.pool.name_include).map_err(|e| format!("名称包含：{e}"))?;
            build_name_regex(&s.pool.name_exclude).map_err(|e| format!("名称排除：{e}"))?;
            score::validate(&s.score)?;
            if let Some(url) = s.probe.url.as_deref() {
                validate_http_url(url, "测速地址")?;
            }
            check_range("探测间隔（秒）", s.probe.interval_sec, 10, 3600)?;
            check_range("探测超时（毫秒）", s.probe.timeout_ms, 500, 30_000)?;
            check_range("冷却时间（秒）", s.select.cooldown_sec, 0, 86_400)?;
            check_range("最小改善幅度（%）", s.select.min_improve_pct, 0, 100)?;
            check_range("连续失败次数", s.select.fail_switch_after, 1, 20)?;
            Ok(())
        }
        GroupDef::Manual(m) => {
            let mut seen = std::collections::HashSet::new();
            for member in &m.members {
                if !seen.insert(member) {
                    return Err("手动组里有重复的成员".into());
                }
            }
            if let Some(pool) = &m.pool {
                build_name_regex(&pool.name_include).map_err(|e| format!("名称包含：{e}"))?;
                build_name_regex(&pool.name_exclude).map_err(|e| format!("名称排除：{e}"))?;
            }
            Ok(())
        }
    }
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

pub fn validate_provider(input: &ProviderInput) -> Result<ProviderInput, String> {
    let name = normalize_name(&input.name, "规则集")?;
    let url = input.url.trim().to_owned();
    validate_http_url(&url, "规则集链接")?;
    if !(0..=MAX_PROVIDER_INTERVAL_SEC).contains(&input.interval_sec) {
        return Err(format!(
            "规则集更新间隔必须在 0（不自动更新）到 {MAX_PROVIDER_INTERVAL_SEC} 秒之间"
        ));
    }
    if input.via == Some(Target::Reject) {
        return Err("规则集不能通过 REJECT 下载".into());
    }
    // mrs 是二进制格式，只支持 domain / ipcidr（mihomo 文档）
    if input.format == Format::Mrs && input.behavior == Behavior::Classical {
        return Err("mrs 格式不支持 classical 类型的规则集".into());
    }
    Ok(ProviderInput {
        name,
        url,
        via: input.via.filter(|v| *v != Target::Direct),
        ..input.clone()
    })
}

/// 校验规则并返回规范化后的副本（payload 去空白）。RULE-SET 的规则集是否存在由落库层检查。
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
        RuleType::ProcessName | RuleType::ProcessPath => {}
        RuleType::Network => {
            if !matches!(payload.to_ascii_lowercase().as_str(), "tcp" | "udp") {
                return Err("NETWORK 规则只能是 tcp 或 udp".into());
            }
        }
        RuleType::RuleSet => {
            payload
                .parse::<i64>()
                .map_err(|_| "RULE-SET 规则必须选择一个规则集".to_string())?;
        }
    }
    if input.no_resolve && !t.supports_no_resolve() {
        return Err(format!("{label} 规则不支持 no-resolve"));
    }
    Ok(RuleInput {
        payload,
        ..input.clone()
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
    fn target_and_member_round_trip_as_strings() {
        for t in [Target::Direct, Target::Reject, Target::Group(7)] {
            let json = serde_json::to_string(&t).expect("ser");
            assert_eq!(serde_json::from_str::<Target>(&json).expect("de"), t);
        }
        assert_eq!(
            serde_json::to_string(&Target::Group(7)).expect("ser"),
            "\"group:7\""
        );
        let members: Vec<Member> =
            serde_json::from_str(r#"["node:1","group:2","DIRECT","REJECT"]"#).expect("de");
        assert_eq!(
            members,
            [
                Member::Node(1),
                Member::Group(2),
                Member::Direct,
                Member::Reject
            ]
        );
        assert!(serde_json::from_str::<Target>("\"group:x\"").is_err());
        assert!(serde_json::from_str::<Member>("\"proxy:1\"").is_err());
    }

    #[test]
    fn group_def_is_tagged_by_kind_and_fills_defaults() {
        let def: GroupDef =
            serde_json::from_str(r#"{"kind":"smart","score":"latency_p50"}"#).expect("de");
        let GroupDef::Smart(s) = def else {
            panic!("expected smart");
        };
        assert_eq!(s.probe.interval_sec, 60);
        assert_eq!(s.select.fail_switch_after, 3);
        assert!(
            s.select.disconnect_on_failover,
            "groups saved before the field existed default to on"
        );
        assert!(s.pool.regions.is_empty());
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
    fn group_names() {
        assert_eq!(validate_group_name("  日本 ").expect("ok"), "日本");
        assert!(validate_group_name("").is_err());
        assert!(validate_group_name("a,b").is_err());
        assert!(validate_group_name("direct").is_err());
        assert!(validate_group_name("GLOBAL").is_err());
        assert!(validate_group_name(&"长".repeat(65)).is_err());
    }

    #[test]
    fn smart_group_field_errors() {
        let base = SmartDef {
            pool: Pool::default(),
            probe: Probe::default(),
            score: "latency_p50".into(),
            select: Select::default(),
        };
        validate_group(&GroupDef::Smart(base.clone())).expect("valid");

        let mut bad = base.clone();
        bad.pool.name_include = "(".into();
        assert!(
            validate_group(&GroupDef::Smart(bad))
                .expect_err("must fail")
                .contains("名称包含")
        );

        let mut bad = base.clone();
        bad.score = "latency".into();
        assert!(
            validate_group(&GroupDef::Smart(bad))
                .expect_err("must fail")
                .contains("latency")
        );

        let mut bad = base.clone();
        bad.probe.interval_sec = 1;
        assert!(
            validate_group(&GroupDef::Smart(bad))
                .expect_err("must fail")
                .contains("探测间隔")
        );

        let mut bad = base;
        bad.probe.url = Some("ftp://x".into());
        assert!(
            validate_group(&GroupDef::Smart(bad))
                .expect_err("must fail")
                .contains("测速地址")
        );
    }

    #[test]
    fn manual_group_rejects_duplicate_members() {
        let def = GroupDef::Manual(ManualDef {
            members: vec![Member::Node(1), Member::Node(1)],
            pool: None,
        });
        assert!(validate_group(&def).is_err());
        // 空成员是模型级问题，保存时放行
        validate_group(&GroupDef::Manual(ManualDef::default())).expect("empty ok");
    }

    #[test]
    fn manual_pool_defaults_to_none_and_validates_regex() {
        // 本字段加入前保存的手动组没有 pool 键
        let def: GroupDef =
            serde_json::from_str(r#"{"kind":"manual","members":["DIRECT"]}"#).expect("de");
        let GroupDef::Manual(m) = &def else {
            panic!("expected manual");
        };
        assert_eq!(m.pool, None);

        let def: GroupDef =
            serde_json::from_str(r#"{"kind":"manual","members":[],"pool":{"regions":["JP"]}}"#)
                .expect("de");
        let GroupDef::Manual(m) = &def else {
            panic!("expected manual");
        };
        assert_eq!(m.pool.as_ref().expect("pool").regions, ["JP"]);
        validate_group(&def).expect("valid");

        let bad = GroupDef::Manual(ManualDef {
            members: Vec::new(),
            pool: Some(Pool {
                name_exclude: "(".into(),
                ..Pool::default()
            }),
        });
        assert!(
            validate_group(&bad)
                .expect_err("must fail")
                .contains("名称排除")
        );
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
            (RuleType::RuleSet, "3"),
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
            (RuleType::RuleSet, "abc"),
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
    fn provider_validation() {
        let base = ProviderInput {
            name: " 广告 ".into(),
            url: "https://example.com/ads.yaml".into(),
            behavior: Behavior::Domain,
            format: Format::Yaml,
            interval_sec: 86400,
            via: Some(Target::Direct),
        };
        let v = validate_provider(&base).expect("valid");
        assert_eq!(v.name, "广告");
        // DIRECT 与「不设置」等价，统一存成 None
        assert_eq!(v.via, None);

        let mut bad = base.clone();
        bad.url = "file:///etc/passwd".into();
        assert!(validate_provider(&bad).is_err());
        let mut bad = base.clone();
        bad.via = Some(Target::Reject);
        assert!(validate_provider(&bad).is_err());
        let mut bad = base.clone();
        bad.interval_sec = -1;
        assert!(validate_provider(&bad).is_err());
        let mut bad = base;
        bad.format = Format::Mrs;
        bad.behavior = Behavior::Classical;
        assert!(validate_provider(&bad).is_err());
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
            ..CompilerSettings::default()
        })
        .expect("ok");
        assert_eq!(ok.probe_url, "http://cp.cloudflare.com");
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
    fn compiler_settings_default_and_partial() {
        let s: CompilerSettings = serde_json::from_str(r#"{"ipv6":true}"#).expect("de");
        assert_eq!(
            s.probe_url, DEFAULT_PROBE_URL,
            "old saved settings get the default"
        );
        assert!(s.ipv6);
        assert!(s.find_process, "old saved settings get process lookup on");
        assert_eq!(s.final_target, Target::Direct);
        assert_eq!(s.dns_mode, DnsMode::FakeIp);
        assert_eq!(
            serde_json::to_value(DnsMode::RedirHost).expect("ser"),
            "redir-host"
        );
    }
}
