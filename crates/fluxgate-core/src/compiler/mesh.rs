//! 组网注入：在编译好的配置上加组网节点、网段规则和访问限制。组网关着时不会被调用，输出和没有组网时一样。
//!
//! 放在合并用户覆写之后做：网段规则必须排在机场规则、覆盖规则和覆写的前面，节点也不能被它们收进别的组。

use std::net::Ipv4Addr;

use serde_json::{Map, Value, json};

use super::compile::TargetOs;
use crate::core::Mode;
use crate::mesh::{Guard, MeshSettings, Subnet};

pub const NODE_NAME: &str = "FluxGate 组网";
/// 限制节点和它对应的本机监听用同一个名字。统计按这个前缀认出组网自己的传输连接
pub const GUARD_NAME: &str = "FluxGate 限制组网";
const GUARD_RULE: &str = "fluxgate-mesh-guard";
/// 内核可执行文件名，与 `service/src/layout.rs` 的 `mihomo_exe` 一致
const KERNEL_PROCESS: &str = "mihomo.exe";
/// 局域网共享时免密码的来源。不含回环：组网设备连到本机时来源就是 127.0.0.1
const LAN_PREFIXES: &[&str] = &[
    "10.0.0.0/8",
    "100.64.0.0/10",
    "169.254.0.0/16",
    "172.16.0.0/12",
    "192.168.0.0/16",
];

/// EasyTier 内置的公共 STUN 服务器，内核没有关掉它们的选项。名单从 [`STUN_KERNEL`] 这一版内核里取出，
/// 升级内核后要重新核对：跑 `tests/mesh_kernel.rs` 的 `stun_stays_silent`，它会列出名单外的查询。
const STUN_HOSTS: &[&str] = &[
    // 前两个是 TXT 记录，里面写着更多服务器
    "stun.easytier.cn",
    "stun-v6.easytier.cn",
    "stun.miwifi.com",
    "stun.chat.bilibili.com",
    "stun.hitv.com",
    "stun.hot-chilli.net",
    "stun.fitauto.ru",
    "fwa.lifesizecloud.com",
    "global.turn.twilio.com",
    "turn.cloudflare.com",
    "stun.voip.blackberry.com",
    "stun.radiojar.com",
];
#[cfg(test)]
const STUN_KERNEL: &str = "v1.19.34";
const STUN_PORT: u16 = 3478;

/// 注入的结果，MeshManager 据此去内核里找对应的节点和日志。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MeshPlan {
    pub node: String,
    /// 限制访问时本机监听的端口
    pub guard_port: Option<u16>,
}

/// 往配置里加组网。返回 Err 时配置没有被改动，组网不生效，其余功能照常。
pub fn inject(
    yaml: &mut String,
    mesh: &MeshSettings,
    guard: &Guard,
    mode: Mode,
    target: TargetOs,
) -> Result<MeshPlan, String> {
    let subnet = Subnet::parse(&mesh.virtual_ip)?;
    let mut root: Value =
        serde_json::from_str(yaml).map_err(|e| format!("读取编译结果失败：{e}"))?;
    let cfg = root
        .as_object_mut()
        .ok_or_else(|| "编译结果不是映射".to_owned())?;

    // 真实 IP 落在 fake-ip 网段里会被当成假 IP 反查域名，永远到不了组网
    let dns = cfg.get("dns");
    let fake_ip = dns.and_then(|d| d.get("enhanced-mode")) == Some(&json!("fake-ip"));
    let fake_range = dns
        .and_then(|d| d.get("fake-ip-range"))
        .and_then(Value::as_str)
        .unwrap_or("198.18.0.1/16");
    if fake_ip && Subnet::parse_any(fake_range).is_some_and(|r| r.overlaps(&subnet)) {
        return Err(format!(
            "虚拟 IP 的网段与 fake-ip 网段 {fake_range} 重叠，请换一个"
        ));
    }

    let node = free_name(cfg, NODE_NAME);
    let guard_name = free_name(cfg, GUARD_NAME);
    let cidr = subnet.to_string();
    exclude_from_groups(cfg, &[&node, &guard_name]);

    let mut proxy = json!({
        "name": node,
        "type": "easytier",
        "network-name": mesh.network_name,
        "network-secret": mesh.network_secret,
        "ipv4": mesh.virtual_ip,
        "peers": [mesh.server],
        "private-mode": true,
        "udp": true,
        "state-dir": "easytier/fluxgate",
    });
    let proxies = array(cfg, "proxies");
    if mesh.allow_access {
        proxies.push(proxy);
    } else {
        // EasyTier 把别的设备发来的连接转成连 127.0.0.1。让它的全部出站先经过本机这个带密码的监听，
        // 由子规则拒绝回环地址，入站就全部拦住了；连服务器的流量走最后一条直连
        proxy["dialer-proxy"] = json!(guard_name);
        proxies.push(proxy);
        proxies.push(json!({
            "name": guard_name,
            "type": "socks5",
            "server": "127.0.0.1",
            "port": guard.port,
            "username": guard.username,
            "password": guard.password,
            "udp": true,
        }));
        array(cfg, "listeners").push(json!({
            "name": guard_name,
            "type": "socks",
            "listen": "127.0.0.1",
            "port": guard.port,
            "udp": true,
            "users": [{ "username": guard.username, "password": guard.password }],
            "rule": GUARD_RULE,
        }));
        let mut guard_rules = vec![
            json!("IP-CIDR,127.0.0.0/8,REJECT,no-resolve"),
            json!("IP-CIDR,0.0.0.0/8,REJECT,no-resolve"),
            json!("IP-CIDR6,::1/128,REJECT,no-resolve"),
            json!("IP-CIDR6,::ffff:127.0.0.0/104,REJECT,no-resolve"),
            json!("DOMAIN-SUFFIX,localhost,REJECT"),
        ];
        // 限制访问时本来就不能打洞，公共 STUN 只会白白暴露公网 IP。DNS 那边管不到所有情况，这里再拦一道
        if !mesh.server.ends_with(&format!(":{STUN_PORT}")) {
            guard_rules.push(json!(format!("DST-PORT,{STUN_PORT},REJECT")));
        }
        guard_rules.push(json!("MATCH,DIRECT"));
        object(cfg, "sub-rules").insert(GUARD_RULE.into(), Value::Array(guard_rules));
        hide_stun_hosts(cfg);
    }

    let mut head = Vec::new();
    if mesh.allow_access {
        let block = block_proxy_ports(cfg, target);
        head.push(json!(block));
    }
    head.push(json!(format!("IP-CIDR,{cidr},{node},no-resolve")));
    // 内核的全局 / 直连模式根本不看规则，虚拟网段会跟着走代理或直连。改用规则模式等价地表达它们
    let rules = array(cfg, "rules");
    match mode {
        Mode::Rule => {}
        Mode::Global => *rules = vec![json!("MATCH,GLOBAL")],
        Mode::Direct => *rules = vec![json!("MATCH,DIRECT")],
    }
    rules.splice(0..0, head);
    cfg.insert("mode".into(), json!("rule"));

    // 机场的 sniffer 可能用嗅探到的域名改写目标，访问设备就会变成访问那个域名
    if let Some(Value::Object(sniffer)) = cfg.get_mut("sniffer") {
        array(sniffer, "skip-dst-address").push(json!(cidr));
    }

    *yaml = serde_json::to_string_pretty(&root).map_err(|e| format!("生成配置失败：{e}"))?;
    Ok(MeshPlan {
        node,
        guard_port: (!mesh.allow_access).then_some(guard.port),
    })
}

/// 允许被访问时，组网设备能连到本机所有端口，其中代理口不能让它们用：返回要放在最前面的拒绝规则。
///
/// 桌面的代理口没有密码（Windows 系统代理不支持凭据），靠「来自内核自己进程的回环连接」认出组网设备；
/// Android 查不到进程，只放行有密码的 mixed-port TCP，SOCKS 的 UDP 转发不查密码，一并拒绝。
fn block_proxy_ports(cfg: &mut Map<String, Value>, target: TargetOs) -> String {
    let block = if target == TargetOs::Desktop {
        // 关掉进程识别时进程规则恒不匹配，等于放行
        if cfg.get("find-process-mode") == Some(&json!("off")) {
            cfg.insert("find-process-mode".into(), json!("strict"));
        }
        format!("AND,((SRC-IP-CIDR,127.0.0.0/8),(PROCESS-NAME,{KERNEL_PROCESS})),REJECT")
    } else {
        let port = cfg.get("mixed-port").and_then(Value::as_u64).unwrap_or(0);
        format!(
            "AND,((SRC-IP-CIDR,127.0.0.0/8),(NOT,((AND,((NETWORK,TCP),(IN-PORT,{port})))))),REJECT"
        )
    };

    // 机场自带的监听如果指定了 proxy 或子规则，就不看主规则，要单独拦
    let mut fixed = Vec::new();
    if let Some(Value::Array(listeners)) = cfg.get_mut("listeners") {
        for (index, listener) in listeners.iter_mut().enumerate() {
            let Some(listener) = listener.as_object_mut() else {
                continue;
            };
            if let Some(Value::String(proxy)) = listener.shift_remove("proxy")
                && !proxy.is_empty()
            {
                let name = format!("fluxgate-mesh-listener-{index}");
                listener.insert("rule".into(), json!(name));
                fixed.push((name, format!("MATCH,{proxy}")));
            }
        }
    }
    if !fixed.is_empty() || cfg.get("sub-rules").is_some_and(Value::is_object) {
        let sub = object(cfg, "sub-rules");
        for (name, rule) in fixed {
            sub.insert(name, json!([rule]));
        }
        for rules in sub.values_mut().filter_map(Value::as_array_mut) {
            rules.insert(0, json!(block));
        }
    }
    block
}

/// 让 EasyTier 查不到公共 STUN 服务器。只动解析节点地址用的那套 DNS，别的程序访问这些域名不受影响。
fn hide_stun_hosts(cfg: &mut Map<String, Value>) {
    let Some(Value::Object(dns)) = cfg.get_mut("dns") else {
        return;
    };
    let filled = |dns: &Map<String, Value>, key: &str| {
        dns.get(key)
            .and_then(Value::as_array)
            .is_some_and(|servers| !servers.is_empty())
    };
    // 内核的 DNS 没开时用的是系统 DNS，没有地方可以设
    if dns.get("enable") != Some(&json!(true)) {
        return;
    }
    let mut policy = Map::new();
    for host in STUN_HOSTS {
        policy.insert((*host).into(), json!("rcode://name_error"));
    }
    // 没单独配节点 DNS 时内核用主 DNS，照抄一份结果不变。fallback 抄不过去，硬抄会让节点域名解析到被污染的地址
    let mut own = "proxy-server-nameserver-policy";
    if !filled(dns, "proxy-server-nameserver") {
        if !filled(dns, "nameserver") || filled(dns, "fallback") {
            return;
        }
        let servers = dns["nameserver"].clone();
        dns.insert("proxy-server-nameserver".into(), servers);
        own = "nameserver-policy";
    }
    // 内核按先后顺序匹配，自己的要排在前面
    if let Some(Value::Object(old)) = dns.get(own) {
        for (key, value) in old {
            policy.entry(key).or_insert_with(|| value.clone());
        }
    }
    dns.insert(
        "proxy-server-nameserver-policy".into(),
        Value::Object(policy),
    );
}

/// 不让组网节点进机场的「包含全部节点」组和内置的 GLOBAL 组。
fn exclude_from_groups(cfg: &mut Map<String, Value>, names: &[&str]) {
    let escaped: Vec<String> = names.iter().map(|n| regex::escape(n)).collect();
    let exclude = format!("^(?!(?:{})$)", escaped.join("|"));
    // GLOBAL 的成员顺序和内核默认的一样：内置出站、节点、代理组
    let mut members = vec![json!("DIRECT"), json!("REJECT")];
    members.extend(
        array(cfg, "proxies")
            .iter()
            .filter_map(|p| p.get("name").cloned()),
    );
    let groups = array(cfg, "proxy-groups");
    for group in groups.iter_mut().filter_map(Value::as_object_mut) {
        let all = ["include-all", "include-all-proxies"]
            .iter()
            .any(|key| group.get(*key) == Some(&json!(true)));
        if !all {
            continue;
        }
        // 多个表达式用反引号隔开，逐个加条件才能保持原来的筛选和排序
        let filter = match group.get("filter").and_then(Value::as_str) {
            Some(filter) if !filter.is_empty() => filter
                .split('`')
                .map(|part| format!("{exclude}(?=.*?(?:{part}))"))
                .collect::<Vec<_>>()
                .join("`"),
            _ => exclude.clone(),
        };
        group.insert("filter".into(), json!(filter));
    }
    if !groups
        .iter()
        .any(|g| g.get("name") == Some(&json!("GLOBAL")))
    {
        members.extend(groups.iter().filter_map(|g| g.get("name").cloned()));
        groups.push(json!({ "name": "GLOBAL", "type": "select", "proxies": members }));
    }
}

/// 节点和组共用命名空间，撞名会让内核拒绝整份配置。
fn free_name(cfg: &Map<String, Value>, base: &str) -> String {
    let taken = |name: &str| {
        ["proxies", "proxy-groups"].iter().any(|key| {
            cfg.get(*key)
                .and_then(Value::as_array)
                .is_some_and(|items| items.iter().any(|i| i.get("name") == Some(&json!(name))))
        })
    };
    let mut name = base.to_owned();
    let mut n = 2;
    while taken(&name) {
        name = format!("{base} {n}");
        n += 1;
    }
    name
}

/// 取数组字段，没有或类型不对时换成空数组。
fn array<'a>(map: &'a mut Map<String, Value>, key: &str) -> &'a mut Vec<Value> {
    let slot = map.entry(key).or_insert(Value::Null);
    if !slot.is_array() {
        *slot = Value::Array(Vec::new());
    }
    match slot {
        Value::Array(items) => items,
        _ => unreachable!("上面刚换成数组"),
    }
}

fn object<'a>(map: &'a mut Map<String, Value>, key: &str) -> &'a mut Map<String, Value> {
    let slot = map.entry(key).or_insert(Value::Null);
    if !slot.is_object() {
        *slot = Value::Object(Map::new());
    }
    match slot {
        Value::Object(items) => items,
        _ => unreachable!("上面刚换成映射"),
    }
}

/// 代理口要不要密码（Android 用，桌面的代理口没有密码）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProxyAuth {
    /// 用户主动开了局域网共享，和桌面一样不设密码
    Open,
    /// 要密码，这些来源除外
    Required { skip: Vec<String> },
}

/// 按下发的配置决定代理口的密码。组网开着时局域网共享也不能整个放开：
/// 组网设备连过来的来源是 127.0.0.1，只有局域网来源可以继续免密码。
pub fn proxy_auth_for(source: &str) -> ProxyAuth {
    let required = |skip| ProxyAuth::Required { skip };
    let Ok(cfg) = serde_json::from_str::<Value>(source) else {
        return required(Vec::new());
    };
    if cfg.get("allow-lan").and_then(Value::as_bool) != Some(true) {
        return required(Vec::new());
    }
    let mesh: Vec<Subnet> = cfg
        .get("proxies")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|p| p.get("type") == Some(&json!("easytier")))
        // 地址认不出来（机场自带的、用 DHCP 的）时按 0.0.0.0/0 处理：排除全部，也就是谁都要密码
        .map(|p| {
            p.get("ipv4")
                .and_then(Value::as_str)
                .and_then(Subnet::parse_any)
                .unwrap_or(Subnet::ALL)
        })
        .collect();
    if mesh.is_empty() {
        return ProxyAuth::Open;
    }
    let mut lan: Vec<Subnet> = LAN_PREFIXES
        .iter()
        .filter_map(|p| Subnet::parse_any(p))
        .collect();
    for hole in &mesh {
        lan = lan.iter().flat_map(|net| net.without(hole)).collect();
    }
    let mut skip: Vec<String> = lan.iter().map(Subnet::to_string).collect();
    if !skip.is_empty() {
        skip.extend(["fc00::/7".into(), "fe80::/10".into()]);
    }
    required(skip)
}

impl Subnet {
    const ALL: Subnet = Subnet {
        addr: Ipv4Addr::UNSPECIFIED,
        prefix: 0,
    };

    /// 去掉 `hole` 之后剩下的网段。
    fn without(&self, hole: &Subnet) -> Vec<Subnet> {
        if !self.overlaps(hole) {
            return vec![*self];
        }
        if hole.prefix <= self.prefix {
            return Vec::new();
        }
        let prefix = self.prefix + 1;
        let low = Subnet {
            addr: self.network(),
            prefix,
        };
        let high = Subnet {
            addr: Ipv4Addr::from(u32::from(self.network()) | (1 << (32 - prefix))),
            prefix,
        };
        [low.without(hole), high.without(hole)].concat()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(allow_access: bool) -> MeshSettings {
        MeshSettings {
            enabled: true,
            server: "tcp://mesh.example:11010".into(),
            network_name: "home".into(),
            network_secret: "test-secret".into(),
            virtual_ip: "10.144.77.3/24".into(),
            allow_access,
        }
    }

    fn guard() -> Guard {
        Guard {
            port: 23456,
            username: "u".into(),
            password: "p".into(),
        }
    }

    fn base() -> Value {
        json!({
            "mixed-port": 17890,
            "mode": "rule",
            "find-process-mode": "always",
            "dns": { "enable": true, "enhanced-mode": "fake-ip" },
            "sniffer": { "enable": true },
            "proxies": [{ "name": "东京", "type": "ss" }],
            "proxy-groups": [
                { "name": "全部", "type": "select", "include-all": true },
                { "name": "筛选", "type": "select", "include-all-proxies": true, "filter": "日|东`港" },
                { "name": "手选", "type": "select", "proxies": ["东京"] }
            ],
            "rules": ["IP-CIDR,10.0.0.0/8,DIRECT", "MATCH,手选"]
        })
    }

    fn run(cfg: Value, allow: bool, mode: Mode, target: TargetOs) -> (Value, MeshPlan) {
        let mut yaml = cfg.to_string();
        let plan = inject(&mut yaml, &settings(allow), &guard(), mode, target).expect("inject");
        (serde_json::from_str(&yaml).expect("json"), plan)
    }

    #[test]
    fn restricted_mesh_dials_through_a_listener_that_rejects_loopback() {
        let (v, plan) = run(base(), false, Mode::Rule, TargetOs::Desktop);
        assert_eq!(plan.guard_port, Some(23456));
        assert_eq!(v["proxies"][1]["dialer-proxy"], GUARD_NAME);
        assert_eq!(v["proxies"][2]["port"], 23456);
        assert_eq!(v["listeners"][0]["rule"], GUARD_RULE);
        assert_eq!(v["listeners"][0]["users"][0]["password"], "p");
        let sub = v["sub-rules"][GUARD_RULE].as_array().expect("sub");
        assert_eq!(sub[0], "IP-CIDR,127.0.0.0/8,REJECT,no-resolve");
        assert_eq!(sub.last(), Some(&json!("MATCH,DIRECT")));
        assert_eq!(
            v["rules"][0],
            "IP-CIDR,10.144.77.0/24,FluxGate 组网,no-resolve"
        );
        assert_eq!(v["rules"][1], "IP-CIDR,10.0.0.0/8,DIRECT");
        assert_eq!(v["sniffer"]["skip-dst-address"], json!(["10.144.77.0/24"]));
    }

    #[test]
    fn restricted_mesh_cannot_reach_public_stun() {
        let mut cfg = base();
        cfg["dns"]["nameserver"] = json!(["223.5.5.5"]);
        cfg["dns"]["nameserver-policy"] = json!({ "geosite:cn": "119.29.29.29" });
        let (v, _) = run(cfg.clone(), false, Mode::Rule, TargetOs::Desktop);
        let dns = &v["dns"];
        assert_eq!(dns["proxy-server-nameserver"], json!(["223.5.5.5"]));
        let policy = dns["proxy-server-nameserver-policy"]
            .as_object()
            .expect("policy");
        let keys: Vec<_> = policy.keys().map(String::as_str).collect();
        assert_eq!(keys, [STUN_HOSTS, &["geosite:cn"]].concat());
        assert!(
            STUN_HOSTS
                .iter()
                .all(|h| policy[*h] == "rcode://name_error")
        );
        // 其他程序用的 DNS 原样不动
        assert_eq!(dns["nameserver"], cfg["dns"]["nameserver"]);
        assert_eq!(dns["nameserver-policy"], cfg["dns"]["nameserver-policy"]);
        let sub = v["sub-rules"][GUARD_RULE].as_array().expect("sub");
        assert_eq!(sub[sub.len() - 2], "DST-PORT,3478,REJECT");

        // 允许访问时要靠它们打洞
        let (v, _) = run(cfg.clone(), true, Mode::Rule, TargetOs::Desktop);
        assert_eq!(v["dns"], cfg["dns"]);
    }

    #[test]
    fn stun_blocking_keeps_the_airport_node_dns() {
        let mut cfg = base();
        cfg["dns"]["nameserver"] = json!(["223.5.5.5"]);
        cfg["dns"]["fallback"] = json!(["tls://8.8.8.8"]);
        let (v, _) = run(cfg.clone(), false, Mode::Rule, TargetOs::Desktop);
        assert_eq!(v["dns"], cfg["dns"], "有 fallback 时不照抄");

        cfg["dns"]["proxy-server-nameserver"] = json!(["1.1.1.1"]);
        cfg["dns"]["proxy-server-nameserver-policy"] = json!({ "+.example": "2.2.2.2" });
        let (v, _) = run(cfg.clone(), false, Mode::Rule, TargetOs::Desktop);
        assert_eq!(v["dns"]["proxy-server-nameserver"], json!(["1.1.1.1"]));
        let policy = &v["dns"]["proxy-server-nameserver-policy"];
        assert_eq!(policy["+.example"], "2.2.2.2");
        assert_eq!(policy["stun.miwifi.com"], "rcode://name_error");

        for off in [
            json!({ "enable": false, "nameserver": ["223.5.5.5"] }),
            json!(null),
        ] {
            cfg["dns"] = off.clone();
            let (v, _) = run(cfg.clone(), false, Mode::Rule, TargetOs::Desktop);
            assert_eq!(v["dns"], off);
        }
    }

    #[test]
    fn stun_list_is_checked_again_on_every_kernel_upgrade() {
        let script = include_str!("../../../../scripts/fetch-resources.mjs");
        assert!(
            script.contains(&format!("const MIHOMO_VERSION = '{STUN_KERNEL}';")),
            "内核版本变了：先跑 tests/mesh_kernel.rs 的 stun_stays_silent 核对 STUN_HOSTS，再改 STUN_KERNEL"
        );
    }

    #[test]
    fn open_mesh_blocks_every_proxy_port_before_other_rules() {
        let mut cfg = base();
        cfg["find-process-mode"] = json!("off");
        cfg["listeners"] = json!([
            { "name": "a", "type": "http", "port": 1, "proxy": "东京" },
            { "name": "b", "type": "socks", "port": 2, "rule": "own" }
        ]);
        cfg["sub-rules"] = json!({ "own": ["MATCH,东京"] });
        let (v, plan) = run(cfg, true, Mode::Rule, TargetOs::Desktop);
        assert_eq!(plan.guard_port, None);
        let block = "AND,((SRC-IP-CIDR,127.0.0.0/8),(PROCESS-NAME,mihomo.exe)),REJECT";
        assert_eq!(v["rules"][0], block);
        assert_eq!(v["find-process-mode"], "strict");
        // 指定了出站或子规则的监听不看主规则，也要拦
        assert!(v["listeners"][0].get("proxy").is_none());
        assert_eq!(
            v["sub-rules"]["fluxgate-mesh-listener-0"],
            json!([block, "MATCH,东京"])
        );
        assert_eq!(v["sub-rules"]["own"], json!([block, "MATCH,东京"]));
        assert!(v["proxies"][1].get("dialer-proxy").is_none());
    }

    #[test]
    fn open_mesh_on_android_only_leaves_the_password_protected_port() {
        let (v, _) = run(base(), true, Mode::Rule, TargetOs::Android);
        assert_eq!(
            v["rules"][0],
            "AND,((SRC-IP-CIDR,127.0.0.0/8),(NOT,((AND,((NETWORK,TCP),(IN-PORT,17890)))))),REJECT"
        );
    }

    #[test]
    fn global_and_direct_modes_still_route_the_subnet_to_the_mesh() {
        for (mode, last) in [
            (Mode::Global, "MATCH,GLOBAL"),
            (Mode::Direct, "MATCH,DIRECT"),
        ] {
            let (v, _) = run(base(), false, mode, TargetOs::Desktop);
            assert_eq!(v["mode"], "rule");
            assert_eq!(
                v["rules"],
                json!(["IP-CIDR,10.144.77.0/24,FluxGate 组网,no-resolve", last])
            );
        }
    }

    #[test]
    fn mesh_nodes_stay_out_of_dynamic_groups_and_global() {
        let (v, _) = run(base(), false, Mode::Rule, TargetOs::Desktop);
        let groups = v["proxy-groups"].as_array().expect("groups");
        let exclude = "^(?!(?:FluxGate 组网|FluxGate 限制组网)$)";
        assert_eq!(groups[0]["filter"], exclude);
        assert_eq!(
            groups[1]["filter"],
            format!("{exclude}(?=.*?(?:日|东))`{exclude}(?=.*?(?:港))")
        );
        assert!(groups[2].get("filter").is_none());
        assert_eq!(
            groups[3]["proxies"],
            json!(["DIRECT", "REJECT", "东京", "全部", "筛选", "手选"])
        );
    }

    #[test]
    fn name_clash_gets_a_suffix_and_own_global_is_kept() {
        let mut cfg = base();
        cfg["proxies"][0]["name"] = json!(NODE_NAME);
        cfg["proxy-groups"] =
            json!([{ "name": "GLOBAL", "type": "select", "proxies": ["DIRECT"] }]);
        let (v, plan) = run(cfg, false, Mode::Rule, TargetOs::Desktop);
        assert_eq!(plan.node, "FluxGate 组网 2");
        assert_eq!(v["proxy-groups"].as_array().map(Vec::len), Some(1));
    }

    #[test]
    fn overlapping_fake_ip_range_leaves_the_config_untouched() {
        let mut cfg = base();
        cfg["dns"]["fake-ip-range"] = json!("10.144.0.1/16");
        let mut yaml = cfg.to_string();
        let before = yaml.clone();
        let err = inject(
            &mut yaml,
            &settings(false),
            &guard(),
            Mode::Rule,
            TargetOs::Desktop,
        )
        .expect_err("overlap");
        assert!(err.contains("10.144.0.1/16"));
        assert_eq!(yaml, before);
    }

    #[test]
    fn lan_exemption_never_covers_loopback_or_the_mesh_subnet() {
        let cfg = json!({
            "allow-lan": true,
            "proxies": [{ "type": "easytier", "ipv4": "10.144.77.3/24" }]
        });
        let ProxyAuth::Required { skip } = proxy_auth_for(&cfg.to_string()) else {
            panic!("组网开着时必须有密码");
        };
        let covers = |ip: &str| {
            let ip = Subnet::parse_any(&format!("{ip}/32")).expect("ip");
            skip.iter()
                .filter_map(|s| Subnet::parse_any(s))
                .any(|s| s.overlaps(&ip))
        };
        for blocked in [
            "127.0.0.1",
            "127.255.0.1",
            "10.144.77.0",
            "10.144.77.255",
            "8.8.8.8",
        ] {
            assert!(!covers(blocked), "{blocked}");
        }
        for lan in [
            "10.144.76.255",
            "10.144.78.0",
            "10.0.0.1",
            "192.168.1.2",
            "172.16.0.9",
        ] {
            assert!(covers(lan), "{lan}");
        }
    }

    #[test]
    fn password_is_dropped_only_for_lan_sharing_without_a_mesh() {
        let required = ProxyAuth::Required { skip: Vec::new() };
        assert_eq!(proxy_auth_for(r#"{"allow-lan":false}"#), required);
        assert_eq!(proxy_auth_for("not json"), required);
        assert_eq!(
            proxy_auth_for(r#"{"allow-lan":true,"proxies":[]}"#),
            ProxyAuth::Open
        );
        // 不知道对方网段的组网节点：谁都要密码
        assert_eq!(
            proxy_auth_for(r#"{"allow-lan":true,"proxies":[{"type":"easytier"}]}"#),
            required
        );
    }
}
