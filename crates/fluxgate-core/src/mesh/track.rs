//! 从内核日志判断组网连没连上。纯逻辑，时间由参数传入。
//!
//! 密钥写错时内核照样会先报「加入了对端」再在几毫秒后断开（v1.19.34 实测），所以连接要保持一会儿才算数。

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use tokio::time::Instant;

use super::MeshStatus;

const STABLE: Duration = Duration::from_secs(2);
/// 同一种失败连着出现几次才显示，偶尔一次重试成功的不打扰
const REPEAT: usize = 2;

pub struct Tracker {
    prefix: String,
    /// 服务器端口，用来在内核的拨号日志里认出连服务器的那几条
    dial_mark: String,
    secret: String,
    seen: bool,
    connected: bool,
    conns: HashMap<String, Instant>,
    /// 听到过单条连接的事件，说明日志是调试级别，连没连上以 `conns` 为准
    conn_events: bool,
    peers: HashMap<String, Instant>,
    /// 连上马上又断开的连接
    rejected: HashSet<String>,
    errors: usize,
    dial_error: Option<&'static str>,
    reason: Option<String>,
}

impl Tracker {
    pub fn new(node: &str, server: &str, secret: &str) -> Self {
        let port = server.rsplit(':').next().unwrap_or_default();
        Self {
            prefix: format!("[EasyTier]({node}) "),
            dial_mark: format!(":{port} error: "),
            secret: secret.to_owned(),
            seen: false,
            connected: false,
            conns: HashMap::new(),
            conn_events: false,
            peers: HashMap::new(),
            rejected: HashSet::new(),
            errors: 0,
            dial_error: None,
            reason: None,
        }
    }

    /// 有没有听到过这个节点的任何日志。
    pub fn seen(&self) -> bool {
        self.seen
    }

    pub fn connected(&self) -> bool {
        self.connected
    }

    pub fn status(&self) -> MeshStatus {
        match (&self.reason, self.connected) {
            (_, true) => MeshStatus::Connected,
            (Some(reason), false) => MeshStatus::Failed {
                reason: reason.clone(),
            },
            (None, false) => MeshStatus::Connecting,
        }
    }

    /// 最早什么时候会有连接满足「保持了一会儿」。
    pub fn settles_at(&self) -> Option<Instant> {
        if self.connected {
            return None;
        }
        // 重载的那一刻收的还是信息级别的日志，只看得到对端进出
        let alive = if self.conn_events {
            &self.conns
        } else {
            &self.peers
        };
        alive.values().min().map(|at| *at + STABLE)
    }

    pub fn settle(&mut self, now: Instant) {
        if self.settles_at().is_some_and(|at| now >= at) {
            self.connected = true;
            self.reason = None;
            self.errors = 0;
            self.dial_error = None;
            self.rejected.clear();
        }
    }

    pub fn on_log(&mut self, message: &str, now: Instant) {
        // 限制访问时节点经本机监听出站，它自己只看得到握手超时，真正的原因在内核的拨号日志里
        if message.contains("dial DIRECT") && message.contains(&self.dial_mark) {
            self.dial_error = known_error(message);
            return;
        }
        let Some(event) = message.strip_prefix(&self.prefix) else {
            return;
        };
        self.seen = true;
        let (kind, detail) = event.split_once(": ").unwrap_or((event, ""));
        match kind {
            "peer_connection_added" => {
                self.conn_events = true;
                if let Some(id) = conn_id(detail) {
                    self.conns.entry(id).or_insert(now);
                }
            }
            "peer_connection_removed" => {
                self.conn_events = true;
                let Some(id) = conn_id(detail) else {
                    return;
                };
                let short = self.conns.remove(&id).is_some_and(|at| now - at < STABLE);
                if short && !self.connected {
                    self.rejected.insert(id);
                    if self.rejected.len() >= REPEAT {
                        self.reason = Some("服务器断开了连接，请检查网络名和网络密钥".into());
                    }
                }
            }
            "peer_added" => {
                self.peers.entry(peer_id(detail)).or_insert(now);
            }
            "peer_removed" => {
                self.peers.remove(&peer_id(detail));
                // 连上之后只收信息级别的日志，没有单条连接的事件，以对端全部离开为准
                if self.connected && self.peers.is_empty() {
                    self.connected = false;
                    self.conns.clear();
                }
            }
            "connect_error" => {
                self.errors += 1;
                if self.errors >= REPEAT {
                    let reason = match known_error(detail) {
                        Some(HANDSHAKE_TIMEOUT) | None => {
                            self.dial_error.unwrap_or(HANDSHAKE_TIMEOUT)
                        }
                        Some(reason) => reason,
                    };
                    self.reason = Some(reason.into());
                }
            }
            _ if kind.contains("start failed") => {
                let mut text = detail.to_owned();
                if !self.secret.is_empty() {
                    text = text.replace(&self.secret, "***");
                }
                let text: String = text.chars().take(120).collect();
                self.connected = false;
                self.conns.clear();
                self.peers.clear();
                self.reason = Some(format!("组网启动失败：{text}"));
            }
            // 实例自己退出、即将重建：之前的连接都没了
            _ if event.contains("; restarting in ") => {
                self.connected = false;
                self.conns.clear();
                self.peers.clear();
            }
            _ => {}
        }
    }
}

const HANDSHAKE_TIMEOUT: &str = "连接服务器超时";

fn known_error(text: &str) -> Option<&'static str> {
    let text = text.to_ascii_lowercase();
    let has = |needles: &[&str]| needles.iter().any(|n| text.contains(n));
    if has(&["refused"]) {
        Some("服务器拒绝连接，请检查地址和端口")
    } else if has(&["dns_resolve", "no such host", "couldn't find ip"]) {
        Some("找不到服务器地址")
    } else if has(&["unreachable", "no route"]) {
        Some("当前网络到不了服务器")
    } else if has(&["timeout", "timed out", "timedout"]) {
        Some(HANDSHAKE_TIMEOUT)
    } else {
        None
    }
}

/// `PeerAdded(123)` / `PeerRemoved(123)` → `123`
fn peer_id(detail: &str) -> String {
    detail.chars().filter(char::is_ascii_digit).collect()
}

fn conn_id(detail: &str) -> Option<String> {
    let rest = detail.split_once("conn_id: \"")?.1;
    Some(rest.split_once('"')?.0.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Sim {
        tracker: Tracker,
        now: Instant,
    }

    impl Sim {
        fn new() -> Self {
            Self {
                tracker: Tracker::new("组网", "tcp://mesh.example:11010", "s3cret"),
                now: Instant::now(),
            }
        }

        fn after(&mut self, ms: u64, event: &str) -> &mut Self {
            self.now += Duration::from_millis(ms);
            self.tracker.settle(self.now);
            if !event.is_empty() {
                self.tracker.on_log(event, self.now);
            }
            self
        }

        fn conn(&mut self, ms: u64, kind: &str, id: &str) -> &mut Self {
            self.after(
                ms,
                &format!(
                    "[EasyTier](组网) peer_connection_{kind}: PeerConn(PeerConnInfo {{ conn_id: \"{id}\", my_peer_id: 1 }})"
                ),
            )
        }

        fn peer(&mut self, ms: u64, kind: &str) -> &mut Self {
            let name = if kind == "added" { "Added" } else { "Removed" };
            self.after(
                ms,
                &format!("[EasyTier](组网) peer_{kind}: Peer{name}(844671487)"),
            )
        }

        fn failed(&self) -> String {
            match self.tracker.status() {
                MeshStatus::Failed { reason } => reason,
                other => panic!("应当失败，实际 {other:?}"),
            }
        }
    }

    #[test]
    fn connects_only_after_the_connection_stays_up() {
        let mut sim = Sim::new();
        sim.conn(0, "added", "a").peer(0, "added");
        assert_eq!(sim.tracker.status(), MeshStatus::Connecting);
        sim.after(1900, "");
        assert_eq!(sim.tracker.status(), MeshStatus::Connecting);
        sim.after(200, "");
        assert_eq!(sim.tracker.status(), MeshStatus::Connected);
    }

    #[test]
    fn wrong_key_is_a_failure_and_never_looks_connected() {
        let mut sim = Sim::new();
        for i in 0..6 {
            sim.conn(1000, "added", &format!("c{i}")).peer(0, "added");
            sim.conn(2, "removed", &format!("c{i}"));
            assert_ne!(sim.tracker.status(), MeshStatus::Connected);
        }
        assert!(sim.failed().contains("网络密钥"));
        // 重试期间保持失败，不在「连接中」和「失败」之间来回跳
        sim.conn(1000, "added", "again");
        sim.failed();
    }

    #[test]
    fn losing_every_peer_falls_back_and_can_reconnect() {
        let mut sim = Sim::new();
        sim.conn(0, "added", "a").peer(0, "added").after(2100, "");
        assert!(sim.tracker.connected());
        sim.peer(60_000, "removed");
        assert_eq!(sim.tracker.status(), MeshStatus::Connecting);
        for _ in 0..2 {
            sim.after(
                1000,
                "[EasyTier](组网) connect_error: ManualConnectError { error: \"ConnectionRefused\" }",
            );
        }
        assert!(sim.failed().contains("拒绝连接"));
        sim.conn(1000, "added", "b")
            .peer(0, "added")
            .after(2100, "");
        assert!(sim.tracker.connected());
    }

    /// 重载时还在收信息级别的日志：没有单条连接的事件也要认得出连上了。
    #[test]
    fn info_level_logs_alone_are_enough_to_connect() {
        let mut sim = Sim::new();
        sim.peer(0, "added");
        assert_eq!(sim.tracker.status(), MeshStatus::Connecting);
        sim.after(2100, "");
        assert_eq!(sim.tracker.status(), MeshStatus::Connected);

        // 密钥写错时对端的离开可能报得晚，一旦有单条连接的事件就只信它
        let mut sim = Sim::new();
        sim.peer(0, "added").conn(5, "removed", "a").after(2100, "");
        assert_ne!(sim.tracker.status(), MeshStatus::Connected);
    }

    #[test]
    fn instance_restart_drops_the_connected_state() {
        let mut sim = Sim::new();
        sim.conn(0, "added", "a").peer(0, "added").after(2100, "");
        sim.after(0, "[EasyTier](组网) event stream closed; restarting in 1s");
        assert_eq!(sim.tracker.status(), MeshStatus::Connecting);
    }

    #[test]
    fn restricted_mode_takes_the_reason_from_the_kernel_dial_log() {
        let mut sim = Sim::new();
        let timeout = "[EasyTier](组网) connect_error: ManualConnectError { error: \"handshake timeout after 1.99s\" }";
        sim.after(0, timeout).after(1000, timeout);
        assert_eq!(sim.failed(), HANDSHAKE_TIMEOUT);
        sim.after(
            0,
            "[TCP] dial DIRECT (match Match/) 127.0.0.1:1 --> 203.0.113.9:11010 error: dial tcp 203.0.113.9:11010: connect: connection refused",
        )
        .after(1000, timeout);
        assert!(sim.failed().contains("拒绝连接"));
        let dns = "[EasyTier](组网) connect_error: ManualConnectError { error: \"host take_dns_resolve failed with code -3\" }";
        assert!(
            {
                sim.after(1000, dns);
                sim.failed()
            }
            .contains("找不到")
        );
    }

    #[test]
    fn other_nodes_and_traffic_are_ignored() {
        let mut sim = Sim::new();
        sim.after(0, "[EasyTier](别的) peer_added: PeerAdded(1)")
            .after(
                0,
                "[TCP] 127.0.0.1:1 --> example.com:443 match Match using DIRECT",
            );
        assert!(!sim.tracker.seen());
    }

    #[test]
    fn start_failure_hides_the_secret() {
        let mut sim = Sim::new();
        sim.after(
            0,
            "[EasyTier](组网) start failed: bad config s3cret; retry in 1s",
        );
        assert!(!sim.failed().contains("s3cret"));
        assert!(sim.failed().contains("bad config"));
    }
}
