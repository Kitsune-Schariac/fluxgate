//! 连接快照 → 流量增量（本任务 design.md §3）。纯函数，不碰网络和数据库。
//!
//! 两条独立的账：
//! - **总量**：内核全局累计计数的差值，完整、准确；
//! - **维度明细**：每条连接累计值的差值，按（小时, host, process, node, rule）累加。
//!   1 秒内开完又关的短连接不会出现在任何快照里，所以明细之和一般小于总量，差额由查询时算出「未归属」。

use std::collections::HashMap;

use crate::compiler::{FAST_NAME, GUARD_NAME, NODE_NAME};
use crate::core::api::{Connection, ConnectionsSnapshot, Endpoint};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Bytes {
    pub up: u64,
    pub down: u64,
}

impl Bytes {
    fn add(&mut self, other: Bytes) {
        self.up += other.up;
        self.down += other.down;
    }

    fn is_zero(self) -> bool {
        self.up == 0 && self.down == 0
    }
}

/// 统计维度。取不到的值为空串，界面显示为「未知」。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Dims {
    pub host: String,
    pub process: String,
    pub node: String,
    pub rule: String,
}

/// 待写库的增量。落库失败时整批合并回去，下一轮重试。
#[derive(Debug, Default)]
pub struct Pending {
    pub hourly: HashMap<(i64, Dims), Bytes>,
    pub hourly_total: HashMap<i64, Bytes>,
    pub minute_total: HashMap<i64, Bytes>,
}

impl Pending {
    pub fn is_empty(&self) -> bool {
        self.hourly.is_empty() && self.hourly_total.is_empty() && self.minute_total.is_empty()
    }

    pub fn merge(&mut self, other: Pending) {
        for (k, v) in other.hourly {
            self.hourly.entry(k).or_default().add(v);
        }
        for (k, v) in other.hourly_total {
            self.hourly_total.entry(k).or_default().add(v);
        }
        for (k, v) in other.minute_total {
            self.minute_total.entry(k).or_default().add(v);
        }
    }
}

struct Session {
    endpoint: Endpoint,
    /// 上一份快照的全局累计
    total: Bytes,
    /// 连接 id → 上一份快照里的累计值
    conns: HashMap<String, Bytes>,
}

#[derive(Default)]
pub struct Collector {
    session: Option<Session>,
    pending: Pending,
}

impl Collector {
    /// 处理一份快照，返回与 `snap.connections` 一一对应的本次增量（连接页用来算速度）。
    ///
    /// 会话 = 一个内核实例，按 endpoint 识别：服务每次启动内核都换端口和 secret，热重载不换（V2）。
    pub fn observe(
        &mut self,
        endpoint: &Endpoint,
        now: i64,
        snap: &ConnectionsSnapshot,
    ) -> Vec<Bytes> {
        let conns = snap.connections.as_deref().unwrap_or_default();
        let total = Bytes {
            up: snap.upload_total,
            down: snap.download_total,
        };

        let session = match self.session.take() {
            // App 启动后的第一份快照只建基线：服务模式下内核比 App 活得久，这些累计值可能在上次运行时已经记过
            None => {
                self.session = Some(Session {
                    endpoint: endpoint.clone(),
                    total,
                    conns: conns.iter().map(|c| (c.id.clone(), bytes_of(c))).collect(),
                });
                return vec![Bytes::default(); conns.len()];
            }
            Some(s)
                if s.endpoint == *endpoint
                    && s.total.up <= total.up
                    && s.total.down <= total.down =>
            {
                s
            }
            Some(s) => {
                // endpoint 变了是内核重启；同一内核累计值变小不该发生，按同样方式处理但留个记录
                if s.endpoint == *endpoint {
                    tracing::warn!("内核累计流量变小，按新会话重新计数");
                }
                // 新内核的计数从 0 开始，快照里的连接都是新内核上的新连接，全额计入
                Session {
                    endpoint: endpoint.clone(),
                    total: Bytes::default(),
                    conns: HashMap::new(),
                }
            }
        };

        let mut global = Bytes {
            up: total.up - session.total.up,
            down: total.down - session.total.down,
        };
        // 组网的传输连接不是用户的流量，内核却把从监听进来的那些也算进了总量。
        // 内核自己拨出的（Inner）只列在连接里、不进总量，再减就把用户的流量减没了
        for c in conns
            .iter()
            .filter(|c| is_mesh_transport(c) && !c.is_inner())
        {
            let delta = delta_of(c, &session);
            global.up = global.up.saturating_sub(delta.up);
            global.down = global.down.saturating_sub(delta.down);
        }
        let hour = now - now.rem_euclid(3600);
        let minute = now - now.rem_euclid(60);
        if !global.is_zero() {
            self.pending
                .hourly_total
                .entry(hour)
                .or_default()
                .add(global);
            self.pending
                .minute_total
                .entry(minute)
                .or_default()
                .add(global);
        }

        let mut deltas = Vec::with_capacity(conns.len());
        let mut next = HashMap::with_capacity(conns.len());
        for c in conns {
            let delta = delta_of(c, &session);
            if !delta.is_zero() && !is_mesh_transport(c) {
                self.pending
                    .hourly
                    .entry((hour, dims_of(c)))
                    .or_default()
                    .add(delta);
            }
            deltas.push(delta);
            // 快照里没有的 id 不再带进下一轮，视为已关闭
            next.insert(c.id.clone(), bytes_of(c));
        }

        self.session = Some(Session {
            endpoint: endpoint.clone(),
            total,
            conns: next,
        });
        deltas
    }

    pub fn take_pending(&mut self) -> Pending {
        std::mem::take(&mut self.pending)
    }

    /// 落库失败时把取走的数据放回去。
    pub fn restore(&mut self, pending: Pending) {
        self.pending.merge(pending);
    }
}

fn delta_of(c: &Connection, session: &Session) -> Bytes {
    let cur = bytes_of(c);
    // 未知 id = 上一份快照之后新建的连接，累计值全部是新流量
    let prev = session.conns.get(&c.id).copied().unwrap_or_default();
    Bytes {
        up: cur.up.saturating_sub(prev.up),
        down: cur.down.saturating_sub(prev.down),
    }
}

/// 组网自己连服务器用的连接。限制访问时它先走限制节点、再从本机监听进来，同一份流量会出现两次，
/// 加上用户访问设备的那条就是三次。快速通道还会多一条 QUIC 自己的，由内核经组网节点拨出。
///
/// 别的设备经快速通道连进来的也不算：它们走普通通道时内核不会列出来，两种情况要一致。
pub fn is_mesh_transport(c: &Connection) -> bool {
    let first = |name: &str| c.chains.first().is_some_and(|n| n.starts_with(name));
    c.metadata.inbound_name.starts_with(GUARD_NAME)
        || c.metadata.inbound_name.starts_with(FAST_NAME)
        || first(GUARD_NAME)
        || (c.is_inner() && first(NODE_NAME))
}

fn bytes_of(c: &Connection) -> Bytes {
    Bytes {
        up: c.upload,
        down: c.download,
    }
}

/// host 依次取 `host` → `sniffHost` → `destinationIP` → `remoteDestination` 里第一个非空的（V1）。
pub fn host_of(c: &Connection) -> &str {
    let m = &c.metadata;
    [
        &m.host,
        &m.sniff_host,
        &m.destination_ip,
        &m.remote_destination,
    ]
    .into_iter()
    .find(|s| !s.is_empty())
    .map_or("", String::as_str)
}

/// `Match` 这类没有 payload 的规则只留规则名，其余写成 `RuleSet,geosite-cn` 的样子。
pub fn rule_of(c: &Connection) -> String {
    if c.rule_payload.is_empty() {
        c.rule.clone()
    } else {
        format!("{},{}", c.rule, c.rule_payload)
    }
}

pub fn dims_of(c: &Connection) -> Dims {
    Dims {
        host: host_of(c).to_owned(),
        process: c.metadata.process.clone(),
        node: c.chains.first().cloned().unwrap_or_default(),
        rule: rule_of(c),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::api::Metadata;

    const HOUR: i64 = 1_700_000_000 - 1_700_000_000 % 3600;

    fn ep(port: u16) -> Endpoint {
        Endpoint {
            port,
            secret: "s".into(),
        }
    }

    fn conn(id: &str, host: &str, up: u64, down: u64) -> Connection {
        Connection {
            id: id.into(),
            upload: up,
            download: down,
            start: String::new(),
            chains: vec!["节点A".into(), "智能组".into()],
            rule: "DomainSuffix".into(),
            rule_payload: "example.com".into(),
            metadata: Metadata {
                host: host.into(),
                process: "curl.exe".into(),
                ..Metadata::default()
            },
        }
    }

    fn snap(up_total: u64, down_total: u64, conns: Vec<Connection>) -> ConnectionsSnapshot {
        ConnectionsSnapshot {
            upload_total: up_total,
            download_total: down_total,
            connections: if conns.is_empty() { None } else { Some(conns) },
        }
    }

    fn dims(host: &str) -> Dims {
        Dims {
            host: host.into(),
            process: "curl.exe".into(),
            node: "节点A".into(),
            rule: "DomainSuffix,example.com".into(),
        }
    }

    fn hourly(p: &Pending, host: &str) -> Bytes {
        p.hourly
            .get(&(HOUR, dims(host)))
            .copied()
            .unwrap_or_default()
    }

    #[test]
    fn mesh_transport_counts_neither_as_detail_nor_in_the_total() {
        let mut c = Collector::default();
        c.observe(&ep(1), HOUR, &snap(0, 0, vec![]));
        // 总量按内核的算法给：dial 和 quic 是 Inner，不在里面
        let mut dial = conn("dial", "", 100, 100);
        dial.chains = vec![GUARD_NAME.into()];
        dial.metadata.kind = "Inner".into();
        let mut inbound = conn("inbound", "", 100, 100);
        inbound.chains = vec!["DIRECT".into()];
        inbound.metadata.inbound_name = GUARD_NAME.into();
        let mut quic = conn("quic", "", 100, 100);
        quic.chains = vec![NODE_NAME.into()];
        quic.metadata.kind = "Inner".into();
        let mut visitor = conn("visitor", "", 100, 100);
        visitor.chains = vec![NODE_NAME.into()];
        visitor.metadata.inbound_name = FAST_NAME.into();
        let user = conn("user", "example.com", 90, 80);
        let all = vec![dial, inbound, quic, visitor, user];
        let deltas = c.observe(&ep(1), HOUR, &snap(290, 280, all));
        assert_eq!(deltas.len(), 5);
        let p = c.take_pending();
        assert_eq!(total(&p), Bytes { up: 90, down: 80 });
        assert_eq!(p.hourly.len(), 1);
        assert_eq!(hourly(&p, "example.com"), Bytes { up: 90, down: 80 });
    }

    fn total(p: &Pending) -> Bytes {
        p.hourly_total
            .values()
            .fold(Bytes::default(), |mut acc, b| {
                acc.add(*b);
                acc
            })
    }

    #[test]
    fn first_snapshot_only_sets_baseline() {
        let mut c = Collector::default();
        let d = c.observe(
            &ep(1),
            HOUR,
            &snap(100, 1000, vec![conn("a", "x.com", 100, 1000)]),
        );
        assert_eq!(d, [Bytes::default()]);
        assert!(c.take_pending().is_empty());
    }

    #[test]
    fn continuing_connection_counts_only_the_difference() {
        let mut c = Collector::default();
        c.observe(
            &ep(1),
            HOUR,
            &snap(10, 100, vec![conn("a", "x.com", 10, 100)]),
        );
        let d = c.observe(
            &ep(1),
            HOUR + 1,
            &snap(15, 400, vec![conn("a", "x.com", 15, 400)]),
        );
        assert_eq!(d, [Bytes { up: 5, down: 300 }]);
        let p = c.take_pending();
        assert_eq!(hourly(&p, "x.com"), Bytes { up: 5, down: 300 });
        assert_eq!(total(&p), Bytes { up: 5, down: 300 });
    }

    #[test]
    fn new_connection_is_counted_in_full() {
        let mut c = Collector::default();
        c.observe(&ep(1), HOUR, &snap(0, 0, vec![]));
        c.observe(
            &ep(1),
            HOUR + 1,
            &snap(3, 50, vec![conn("b", "y.com", 3, 50)]),
        );
        assert_eq!(
            hourly(&c.take_pending(), "y.com"),
            Bytes { up: 3, down: 50 }
        );
    }

    #[test]
    fn closed_connection_is_dropped_and_a_reused_id_counts_from_zero() {
        let mut c = Collector::default();
        c.observe(&ep(1), HOUR, &snap(0, 0, vec![]));
        c.observe(
            &ep(1),
            HOUR + 1,
            &snap(0, 100, vec![conn("a", "x.com", 0, 100)]),
        );
        c.observe(&ep(1), HOUR + 2, &snap(0, 100, vec![]));
        c.take_pending();
        // 同一 id 再次出现（理论上不会，UUID 不复用）也不会拿旧值去减
        c.observe(
            &ep(1),
            HOUR + 3,
            &snap(0, 130, vec![conn("a", "x.com", 0, 30)]),
        );
        assert_eq!(
            hourly(&c.take_pending(), "x.com"),
            Bytes { up: 0, down: 30 }
        );
    }

    #[test]
    fn reconnecting_to_the_same_kernel_does_not_double_count() {
        let mut c = Collector::default();
        c.observe(&ep(1), HOUR, &snap(0, 0, vec![]));
        c.observe(
            &ep(1),
            HOUR + 1,
            &snap(0, 500, vec![conn("a", "x.com", 0, 500)]),
        );
        c.take_pending();
        // WebSocket 断开又连上：同一个 endpoint，连接还在，累计值继续增长；断线期间的流量计入一次
        let d = c.observe(
            &ep(1),
            HOUR + 30,
            &snap(0, 800, vec![conn("a", "x.com", 0, 800)]),
        );
        assert_eq!(d, [Bytes { up: 0, down: 300 }]);
        let p = c.take_pending();
        assert_eq!(hourly(&p, "x.com"), Bytes { up: 0, down: 300 });
        assert_eq!(total(&p), Bytes { up: 0, down: 300 });
    }

    #[test]
    fn new_kernel_counts_everything_from_zero() {
        let mut c = Collector::default();
        c.observe(
            &ep(1),
            HOUR,
            &snap(0, 9000, vec![conn("a", "x.com", 0, 9000)]),
        );
        // 内核重启：端口和 secret 都换了，累计值从 0 开始
        let d = c.observe(
            &ep(2),
            HOUR + 5,
            &snap(1, 70, vec![conn("n", "y.com", 1, 70)]),
        );
        assert_eq!(d, [Bytes { up: 1, down: 70 }]);
        let p = c.take_pending();
        assert_eq!(hourly(&p, "y.com"), Bytes { up: 1, down: 70 });
        assert_eq!(total(&p), Bytes { up: 1, down: 70 });
        assert_eq!(hourly(&p, "x.com"), Bytes::default());
    }

    #[test]
    fn shrinking_total_on_same_endpoint_starts_a_new_session() {
        let mut c = Collector::default();
        c.observe(&ep(1), HOUR, &snap(0, 9000, vec![]));
        c.observe(&ep(1), HOUR + 1, &snap(0, 40, vec![]));
        assert_eq!(total(&c.take_pending()), Bytes { up: 0, down: 40 });
    }

    #[test]
    fn global_total_includes_traffic_no_snapshot_saw() {
        let mut c = Collector::default();
        c.observe(&ep(1), HOUR, &snap(0, 0, vec![]));
        // 两次快照之间开完又关的短连接只体现在全局累计里
        c.observe(
            &ep(1),
            HOUR + 1,
            &snap(10, 1000, vec![conn("a", "x.com", 2, 200)]),
        );
        let p = c.take_pending();
        assert_eq!(hourly(&p, "x.com"), Bytes { up: 2, down: 200 });
        assert_eq!(total(&p), Bytes { up: 10, down: 1000 });
        assert_eq!(p.minute_total.len(), 1);
    }

    #[test]
    fn deltas_land_in_the_hour_and_minute_of_the_sample() {
        let mut c = Collector::default();
        c.observe(&ep(1), HOUR - 2, &snap(0, 0, vec![]));
        c.observe(
            &ep(1),
            HOUR - 1,
            &snap(0, 10, vec![conn("a", "x.com", 0, 10)]),
        );
        c.observe(
            &ep(1),
            HOUR + 61,
            &snap(0, 30, vec![conn("a", "x.com", 0, 30)]),
        );
        let p = c.take_pending();
        assert_eq!(
            p.hourly_total.get(&(HOUR - 3600)),
            Some(&Bytes { up: 0, down: 10 })
        );
        assert_eq!(p.hourly_total.get(&HOUR), Some(&Bytes { up: 0, down: 20 }));
        assert_eq!(
            p.minute_total.get(&(HOUR - 60)),
            Some(&Bytes { up: 0, down: 10 })
        );
        assert_eq!(
            p.minute_total.get(&(HOUR + 60)),
            Some(&Bytes { up: 0, down: 20 })
        );
        assert_eq!(hourly(&p, "x.com"), Bytes { up: 0, down: 20 });
    }

    #[test]
    fn restore_merges_back_into_newer_data() {
        let mut c = Collector::default();
        c.observe(&ep(1), HOUR, &snap(0, 0, vec![]));
        c.observe(
            &ep(1),
            HOUR + 1,
            &snap(0, 10, vec![conn("a", "x.com", 0, 10)]),
        );
        let failed = c.take_pending();
        c.observe(
            &ep(1),
            HOUR + 2,
            &snap(0, 15, vec![conn("a", "x.com", 0, 15)]),
        );
        c.restore(failed);
        let p = c.take_pending();
        assert_eq!(hourly(&p, "x.com"), Bytes { up: 0, down: 15 });
        assert_eq!(total(&p), Bytes { up: 0, down: 15 });
    }

    #[test]
    fn host_falls_back_through_sniff_host_and_ips() {
        let mut c = conn("a", "", 0, 0);
        c.metadata.remote_destination = "1.2.3.4".into();
        assert_eq!(host_of(&c), "1.2.3.4");
        c.metadata.destination_ip = "5.6.7.8".into();
        assert_eq!(host_of(&c), "5.6.7.8");
        c.metadata.sniff_host = "sniffed.com".into();
        assert_eq!(host_of(&c), "sniffed.com");
        c.metadata.host = "real.com".into();
        assert_eq!(host_of(&c), "real.com");
        c.metadata = Metadata::default();
        assert_eq!(host_of(&c), "");
    }

    #[test]
    fn rule_joins_payload_only_when_present() {
        let mut c = conn("a", "x.com", 0, 0);
        assert_eq!(rule_of(&c), "DomainSuffix,example.com");
        c.rule = "Match".into();
        c.rule_payload.clear();
        assert_eq!(rule_of(&c), "Match");
    }

    #[test]
    fn node_is_the_first_hop_or_empty() {
        let mut c = conn("a", "x.com", 0, 0);
        assert_eq!(dims_of(&c).node, "节点A");
        c.chains.clear();
        assert_eq!(dims_of(&c).node, "");
    }
}
