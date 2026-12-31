//! 组网的真内核验证：一边是跑着真实 mihomo 的 `Core`，一边是单独的内核当服务器兼「另一台设备」。
//!
//! 默认不跑，要先指定内核（文件名必须是 mihomo.exe，桌面靠进程名拦代理口）：
//! `FLUXGATE_MIHOMO=<路径> cargo test -p fluxgate-core --test mesh_kernel -- --ignored --nocapture`
//! 快速通道的端口是固定的，几个测试不能同时跑：逐个指定名字，或加 `--test-threads=1`。
//! 只用本机随机端口，不开 TUN、不设系统代理。

#![cfg(windows)]

use std::net::{Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use fluxgate_core::core::api::Endpoint;
use fluxgate_core::core::{Backend, Mode, SettingsPatch};
use fluxgate_core::error::AppResult;
use fluxgate_core::mesh::{MeshSettings, MeshStatus};
use fluxgate_core::stats::Dimension;
use fluxgate_core::{Core, Platform, SysProxyOp, runtime, transfer};
use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use svc_proto::CoreState;
use svc_proto::sanitize::{Policy, sanitize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UdpSocket};
use tokio::time::{Instant, timeout};

const SERVER_IP: Ipv4Addr = Ipv4Addr::new(10, 77, 0, 1);
const OWN_IP: Ipv4Addr = Ipv4Addr::new(10, 77, 0, 2);

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|l| l.local_addr())
        .expect("free port")
        .port()
}

/// 测试结束（含失败）一定结束自己起的内核。
struct Kernel(Child);

impl Drop for Kernel {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn start_kernel(exe: &PathBuf, dir: &std::path::Path) -> Kernel {
    let log = std::fs::File::create(dir.join("log")).expect("log");
    Kernel(
        Command::new(exe)
            .arg("-d")
            .arg(dir)
            .arg("-f")
            .arg(dir.join("config.json"))
            .stdout(Stdio::from(log))
            .stderr(Stdio::null())
            .spawn()
            .expect("start kernel"),
    )
}

/// 照桌面服务的做法托管内核：净化、落盘、热重载，每次启动换端点。
struct TestPlatform {
    exe: PathBuf,
    dir: PathBuf,
    source: Mutex<Option<String>>,
    kernel: Mutex<Option<(Kernel, Endpoint)>>,
}

impl TestPlatform {
    fn write(&self, yaml: &str, ep: &Endpoint) -> Result<(), String> {
        let policy = Policy {
            controller_port: ep.port,
            secret: ep.secret.clone(),
            force_tun_off: true,
            proxy_auth: None,
            skip_auth_prefixes: Vec::new(),
            dns_listen: None,
        };
        let text = sanitize(yaml, &policy).map_err(|e| e.to_string())?;
        std::fs::write(self.dir.join("config.json"), text).map_err(|e| e.to_string())
    }

    fn current(&self) -> Option<Endpoint> {
        let kernel = self.kernel.lock().expect("lock");
        kernel.as_ref().map(|(_, ep)| ep.clone())
    }
}

impl Platform for TestPlatform {
    fn backend(&self) -> Backend {
        Backend::User
    }
    fn ensure_connected(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }
    fn ping(&self) -> BoxFuture<'_, Result<CoreState, String>> {
        Box::pin(async {
            Ok(match self.kernel.lock().expect("lock").as_ref() {
                Some((k, _)) => CoreState::Running { pid: k.0.id() },
                None => CoreState::Stopped,
            })
        })
    }
    fn endpoint(&self) -> BoxFuture<'_, Result<Endpoint, String>> {
        Box::pin(async { self.current().ok_or_else(|| "内核未运行".to_owned()) })
    }
    fn apply_config(&self, yaml: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            *self.source.lock().expect("lock") = Some(yaml.clone());
            let Some(ep) = self.current() else {
                return Ok(());
            };
            self.write(&yaml, &ep)?;
            let resp = client()
                .put(format!("http://127.0.0.1:{}/configs?force=true", ep.port))
                .bearer_auth(&ep.secret)
                .json(&json!({ "path": self.dir.join("config.json") }))
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if resp.status().is_success() {
                Ok(())
            } else {
                Err(resp.text().await.unwrap_or_default())
            }
        })
    }
    fn start_core(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async {
            let source = self.source.lock().expect("lock").clone();
            let source = source.ok_or(svc_proto::NO_CONFIG_ERROR)?;
            let ep = Endpoint {
                port: free_port(),
                secret: format!("test-{}", free_port()),
            };
            self.write(&source, &ep)?;
            let kernel = start_kernel(&self.exe, &self.dir);
            tokio::time::sleep(Duration::from_millis(800)).await;
            *self.kernel.lock().expect("lock") = Some((kernel, ep));
            Ok(())
        })
    }
    fn restart_core(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async {
            *self.kernel.lock().expect("lock") = None;
            self.start_core().await
        })
    }
    fn system_proxy(&self, _core: &Core, _op: SysProxyOp) -> AppResult<()> {
        Ok(())
    }
    fn detect_outbound_interface(&self, _tun: &str) -> Option<String> {
        None
    }
}

struct StopKernel(Arc<TestPlatform>);

impl Drop for StopKernel {
    fn drop(&mut self) {
        if let Ok(mut kernel) = self.0.kernel.lock() {
            *kernel = None;
        }
    }
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(10))
        .build()
        .expect("client")
}

/// 「本机服务」：同一个端口上的 TCP 和 UDP 都把收到的内容前面加 ok 发回来。只监听 127.0.0.1。
async fn echo_service() -> u16 {
    let tcp = TcpListener::bind("127.0.0.1:0").await.expect("tcp");
    let port = tcp.local_addr().expect("addr").port();
    let udp = UdpSocket::bind(("127.0.0.1", port)).await.expect("udp");
    tokio::spawn(async move {
        while let Ok((mut s, _)) = tcp.accept().await {
            tokio::spawn(async move {
                let mut buf = [0; 64];
                if let Ok(n) = s.read(&mut buf).await {
                    let _ = s.write_all(&[b"ok", &buf[..n]].concat()).await;
                }
            });
        }
    });
    tokio::spawn(async move {
        let mut buf = [0; 256];
        while let Ok((n, from)) = udp.recv_from(&mut buf).await {
            let _ = udp.send_to(&[b"ok", &buf[..n]].concat(), from).await;
        }
    });
    port
}

fn socks_addr(target: SocketAddr) -> Vec<u8> {
    let SocketAddr::V4(v4) = target else {
        unreachable!("测试只用 IPv4");
    };
    [&[1], &v4.ip().octets()[..], &v4.port().to_be_bytes()[..]].concat()
}

/// 在一条连接上做 SOCKS5 握手并请求连 `target`。
async fn socks_connect(s: &mut TcpStream, target: SocketAddr) -> std::io::Result<()> {
    s.write_all(&[5, 1, 0]).await?;
    let mut reply = [0; 2];
    s.read_exact(&mut reply).await?;
    s.write_all(&[&[5, 1, 0], &socks_addr(target)[..]].concat())
        .await?;
    let mut reply = [0; 10];
    s.read_exact(&mut reply).await?;
    if reply[1] == 0 {
        Ok(())
    } else {
        Err(std::io::Error::other("socks refused"))
    }
}

async fn says_ok(s: &mut TcpStream) -> std::io::Result<bool> {
    s.write_all(b"ping").await?;
    let mut buf = [0; 6];
    s.read_exact(&mut buf).await?;
    Ok(&buf == b"okping")
}

async fn within(f: impl Future<Output = std::io::Result<bool>>) -> bool {
    matches!(timeout(Duration::from_secs(5), f).await, Ok(Ok(true)))
}

/// 经代理口 `proxy` 访问 `target` 的 TCP 服务。
async fn tcp(proxy: u16, target: SocketAddr) -> bool {
    within(async {
        let mut s = TcpStream::connect(("127.0.0.1", proxy)).await?;
        socks_connect(&mut s, target).await?;
        says_ok(&mut s).await
    })
    .await
}

/// 经代理口的 SOCKS5 UDP 转发访问 `target`。`hop` 是中间再套的一个代理口（对方设备上的）。
async fn udp(proxy: u16, hop: Option<SocketAddr>, target: SocketAddr) -> bool {
    let mut packet = [&[0, 0, 0], &socks_addr(target)[..], b"ping"].concat();
    if let Some(hop) = hop {
        packet = [&[0, 0, 0], &socks_addr(hop)[..], &packet[..]].concat();
    }
    let socket = UdpSocket::bind("127.0.0.1:0").await.expect("udp");
    for _ in 0..3 {
        let _ = socket.send_to(&packet, ("127.0.0.1", proxy)).await;
        let mut buf = [0; 256];
        if let Ok(Ok((n, _))) =
            timeout(Duration::from_millis(1200), socket.recv_from(&mut buf)).await
            && buf[..n].ends_with(b"okping")
        {
            return true;
        }
    }
    false
}

/// 从另一台设备经组网连到本机的代理口，再让它代为访问 `target`。
async fn abuse_socks(peer: u16, port: u16, target: SocketAddr) -> bool {
    within(async {
        let mut s = TcpStream::connect(("127.0.0.1", peer)).await?;
        socks_connect(&mut s, (OWN_IP, port).into()).await?;
        socks_connect(&mut s, target).await?;
        says_ok(&mut s).await
    })
    .await
}

async fn abuse_http(peer: u16, port: u16, target: SocketAddr) -> bool {
    within(async {
        let mut s = TcpStream::connect(("127.0.0.1", peer)).await?;
        socks_connect(&mut s, (OWN_IP, port).into()).await?;
        s.write_all(format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n").as_bytes())
            .await?;
        let mut buf = [0; 256];
        let n = s.read(&mut buf).await?;
        if !String::from_utf8_lossy(&buf[..n]).contains(" 200 ") {
            return Ok(false);
        }
        says_ok(&mut s).await
    })
    .await
}

struct Lab {
    core: Arc<Core>,
}

impl Lab {
    async fn wait(&self, secs: u64, want: impl Fn(&MeshStatus) -> bool) -> MeshStatus {
        let start = Instant::now();
        loop {
            let status = self.core.mesh().view().status;
            if want(&status) {
                println!("  {status:?}，用时 {:.1}s", start.elapsed().as_secs_f32());
                return status;
            }
            assert!(
                start.elapsed() < Duration::from_secs(secs),
                "等不到想要的状态，现在是 {status:?}"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    async fn save(&self, change: impl FnOnce(&mut MeshSettings)) {
        let mut settings = self.core.mesh().settings();
        change(&mut settings);
        self.core.mesh().save(&settings).expect("save");
        // 等防抖和下发，再看新状态
        tokio::time::sleep(Duration::from_millis(1500)).await;
    }
}

fn is_failed(s: &MeshStatus) -> bool {
    matches!(s, MeshStatus::Failed { .. })
}

/// 组网服务器兼「另一台设备」：从它的混合口 `peer` 出去的连接就是组网里别的设备发起的。
fn server_config(peer: u16, listen: u16) -> Value {
    json!({
        "mixed-port": peer,
        "log-level": "debug",
        "proxies": [{
            "name": "m", "type": "easytier", "network-name": "lab", "network-secret": "right",
            "ipv4": format!("{SERVER_IP}/24"), "listeners": [format!("tcp://0.0.0.0:{listen}")],
            "private-mode": true, "udp": true
        }],
        "rules": ["IP-CIDR,10.77.0.0/24,m,no-resolve", "MATCH,DIRECT"],
        "external-controller": format!("127.0.0.1:{}", free_port())
    })
}

/// 只为知道本机的局域网地址，UDP connect 不发包。限制访问时回环是被拒绝的，服务器要用这个地址
fn lan_ip() -> std::net::IpAddr {
    let s = std::net::UdpSocket::bind("0.0.0.0:0").expect("socket");
    s.connect("192.0.2.1:9").expect("route");
    s.local_addr().expect("addr").ip()
}

#[test]
#[ignore = "要真实内核，见文件头"]
fn real_kernels() {
    runtime().block_on(run());
}

async fn run() {
    let exe = PathBuf::from(std::env::var("FLUXGATE_MIHOMO").expect("FLUXGATE_MIHOMO"));
    let lan = lan_ip();
    let (server_dir, own_dir, data_dir) = (
        tempfile::tempdir().expect("dir"),
        tempfile::tempdir().expect("dir"),
        tempfile::tempdir().expect("dir"),
    );
    let service = echo_service().await;
    let local: SocketAddr = (Ipv4Addr::LOCALHOST, service).into();
    // own 是本机的混合代理口；从 peer 出去的连接就是「组网里别的设备」发起的
    let (listen, peer, own) = (free_port(), free_port(), free_port());
    let (http, socks, fixed) = (free_port(), free_port(), free_port());

    let server = server_config(peer, listen);
    std::fs::write(server_dir.path().join("config.json"), server.to_string()).expect("write");
    let mut server = Some(start_kernel(&exe, server_dir.path()));
    tokio::time::sleep(Duration::from_secs(1)).await;
    // 服务器的节点同样要碰一下才启动
    tcp(peer, (SERVER_IP, 9).into()).await;

    let platform = Arc::new(TestPlatform {
        exe: exe.clone(),
        dir: own_dir.path().to_owned(),
        source: Mutex::new(None),
        kernel: Mutex::new(None),
    });
    let core = Core::start(
        data_dir.path().to_owned(),
        Arc::clone(&platform) as Arc<dyn Platform>,
        None,
    )
    .expect("core");
    // Core 活到进程结束，断言失败时要另外停掉它的内核
    let _stop = StopKernel(Arc::clone(&platform));
    let lab = Lab { core };
    // 机场配置带着各种额外的代理口，还有「包含全部节点」的组
    let airport = json!({
        "proxies": [{ "name": "节点", "type": "http", "server": "192.0.2.1", "port": 1 }],
        "proxy-groups": [
            { "name": "全部", "type": "select", "include-all": true },
            { "name": "筛选", "type": "select", "include-all": true, "filter": "节点|组网" }
        ],
        "listeners": [
            { "name": "h", "type": "http", "listen": "127.0.0.1", "port": http },
            { "name": "s", "type": "socks", "listen": "127.0.0.1", "port": socks, "udp": true },
            { "name": "f", "type": "mixed", "listen": "127.0.0.1", "port": fixed, "udp": true, "proxy": "DIRECT" }
        ],
        "rules": ["MATCH,DIRECT"]
    });
    let file = json!({
        "format": "fluxgate-config", "version": 1,
        "data": {
            "subscriptions": [{ "name": "本地", "kind": "local", "main": true, "content": airport.to_string() }],
            "coreSettings": { "mode": "rule", "allowLan": false, "mixedPort": own }
        }
    });
    let report = transfer::import(&lab.core, &file.to_string())
        .await
        .expect("import");
    assert!(report.warnings.is_empty(), "{:?}", report.warnings);

    println!("限制访问：能连上，本机能访问别人，别人访问不了本机");
    lab.save(|s| {
        *s = MeshSettings {
            enabled: true,
            server: format!("tcp://{lan}:{listen}"),
            network_name: "lab".into(),
            network_secret: "right".into(),
            virtual_ip: format!("{OWN_IP}/24"),
            allow_access: false,
        }
    })
    .await;
    lab.wait(30, |s| *s == MeshStatus::Connected).await;
    assert!(tcp(own, (SERVER_IP, service).into()).await, "出站 TCP");
    assert!(
        udp(own, None, (SERVER_IP, service).into()).await,
        "出站 UDP"
    );
    assert!(!tcp(peer, (OWN_IP, service).into()).await, "入站 TCP");
    assert!(!udp(peer, None, (OWN_IP, service).into()).await, "入站 UDP");
    for port in [own, http, socks, fixed] {
        assert!(!abuse_socks(peer, port, local).await, "代理口 {port}");
        assert!(!abuse_http(peer, port, local).await, "代理口 {port}");
    }

    println!("组网节点不进机场的动态组和 GLOBAL");
    let ep = platform.current().expect("endpoint");
    for group in ["全部", "筛选", "GLOBAL"] {
        let resp = client()
            .get(format!("http://127.0.0.1:{}/proxies/{group}", ep.port))
            .bearer_auth(&ep.secret)
            .send()
            .await
            .expect("group");
        let body: Value = resp.json().await.expect("json");
        println!("  {group}: {}", body["all"]);
        assert!(body["all"].to_string().contains("节点"));
        assert!(!body["all"].to_string().contains("FluxGate"));
    }

    println!("全局、直连模式下虚拟网段仍走组网，重载前还开着的连接不拖住旧节点");
    // 切换期间一直有程序在访问组网，像轮询的客户端
    let polling = tokio::spawn(async move {
        loop {
            let _ = tcp(own, (SERVER_IP, service).into()).await;
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    });
    for mode in [Mode::Global, Mode::Direct, Mode::Rule] {
        // 像 SSH 那样不断开的连接会让内核不关旧节点，前面的 UDP 会话也会（保留约一分钟）。
        // 这里不验 UDP：对方按源端口记着旧节点，重载后头几个会话不通是 EasyTier 的已知问题
        let mut held = TcpStream::connect(("127.0.0.1", own)).await.expect("own");
        socks_connect(&mut held, (SERVER_IP, service).into())
            .await
            .expect("held");
        lab.core
            .core()
            .update_settings(SettingsPatch {
                mode: Some(mode),
                ..SettingsPatch::default()
            })
            .await
            .expect("mode");
        lab.wait(30, |s| *s != MeshStatus::Connected).await;
        lab.wait(30, |s| *s == MeshStatus::Connected).await;
        assert!(tcp(own, (SERVER_IP, service).into()).await, "{mode:?}");
        assert!(!tcp(peer, (OWN_IP, service).into()).await, "{mode:?}");
        drop(held);
    }
    polling.abort();

    println!("重启内核：本机监听换端口和密码，自动重新连上");
    let guard = |platform: &TestPlatform| {
        let source = platform.source.lock().expect("lock").clone();
        let cfg: Value = serde_json::from_str(&source.expect("source")).expect("json");
        let items = cfg["listeners"].as_array().expect("listeners");
        items.last().expect("guard").clone()
    };
    let before = guard(&platform);
    lab.core.core().restart().await.expect("restart");
    let after = guard(&platform);
    assert_ne!(before["port"], after["port"]);
    assert_ne!(before["users"], after["users"]);
    lab.wait(30, |s| *s != MeshStatus::Connected).await;
    lab.wait(30, |s| *s == MeshStatus::Connected).await;

    println!("开放访问：别人能访问本机的服务，但用不了任何代理口");
    lab.save(|s| s.allow_access = true).await;
    lab.wait(30, |s| *s == MeshStatus::Connected).await;
    assert!(tcp(peer, (OWN_IP, service).into()).await, "入站 TCP");
    assert!(udp(peer, None, (OWN_IP, service).into()).await, "入站 UDP");
    for port in [own, http, socks, fixed] {
        assert!(!abuse_socks(peer, port, local).await, "SOCKS TCP {port}");
        assert!(!abuse_http(peer, port, local).await, "HTTP {port}");
        assert!(
            !udp(peer, Some((OWN_IP, port).into()), local).await,
            "SOCKS UDP {port}"
        );
    }
    // 对照：本机自己用这些口都正常，上面的「不通」才说明问题
    assert!(tcp(own, local).await && tcp(socks, local).await && tcp(fixed, local).await);
    assert!(udp(own, None, local).await && udp(socks, None, local).await);
    let control = within(async {
        let ep = platform.current().expect("endpoint");
        let mut s = TcpStream::connect(("127.0.0.1", peer)).await?;
        socks_connect(&mut s, (OWN_IP, ep.port).into()).await?;
        s.write_all(b"GET /configs HTTP/1.1\r\nHost: x\r\n\r\n")
            .await?;
        let mut buf = [0; 64];
        let n = s.read(&mut buf).await?;
        let line = String::from_utf8_lossy(&buf[..n]).into_owned();
        println!("  控制口没带密码：{}", line.lines().next().unwrap_or(""));
        Ok(line.contains("401"))
    });
    assert!(control.await, "控制口必须要密码");

    println!("关回限制：立即拦住");
    lab.save(|s| s.allow_access = false).await;
    lab.wait(30, |s| *s == MeshStatus::Connected).await;
    assert!(!tcp(peer, (OWN_IP, service).into()).await);

    println!("密钥写错：失败，而且从头到尾没显示过已连接");
    lab.save(|s| s.network_secret = "wrong".into()).await;
    let until = Instant::now() + Duration::from_secs(12);
    while Instant::now() < until {
        assert_ne!(lab.core.mesh().view().status, MeshStatus::Connected);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let status = lab.wait(1, is_failed).await;
    assert!(format!("{status:?}").contains("网络密钥"));
    lab.save(|s| s.network_secret = "right".into()).await;
    lab.wait(30, |s| *s == MeshStatus::Connected).await;

    println!("服务器停掉：状态退回，服务器回来后自动恢复");
    drop(server.take());
    lab.wait(30, |s| *s != MeshStatus::Connected).await;
    let status = lab.wait(30, is_failed).await;
    assert!(format!("{status:?}").contains("服务器"));
    server = Some(start_kernel(&exe, server_dir.path()));
    tokio::time::sleep(Duration::from_secs(1)).await;
    tcp(peer, (SERVER_IP, 9).into()).await;
    lab.wait(90, |s| *s == MeshStatus::Connected).await;
    assert!(tcp(own, (SERVER_IP, service).into()).await);

    println!("关掉组网：配置里不留痕迹");
    lab.save(|s| s.enabled = false).await;
    lab.wait(5, |s| *s == MeshStatus::Disabled).await;
    let source = platform.source.lock().expect("lock").clone();
    assert!(!source.expect("source").contains("easytier"));
    drop(server);
}

/// 记下查过的域名再转给真实 DNS，这样 TXT 里写的服务器也会被用上。
async fn recording_dns(seen: Arc<Mutex<Vec<String>>>) -> u16 {
    let socket = Arc::new(UdpSocket::bind("127.0.0.1:0").await.expect("dns"));
    let port = socket.local_addr().expect("addr").port();
    tokio::spawn(async move {
        let mut buf = [0; 2048];
        loop {
            let Ok((n, from)) = socket.recv_from(&mut buf).await else {
                continue;
            };
            let query = buf[..n].to_vec();
            let (mut labels, mut at) = (Vec::new(), 12);
            while let Some(&len) = query.get(at).filter(|len| **len > 0) {
                let end = at + 1 + usize::from(len);
                labels.push(String::from_utf8_lossy(&query[at + 1..end]).into_owned());
                at = end;
            }
            if !labels.is_empty() {
                seen.lock().expect("lock").push(labels.join("."));
            }
            let socket = Arc::clone(&socket);
            tokio::spawn(async move {
                let up = UdpSocket::bind("0.0.0.0:0").await?;
                up.send_to(&query, "223.5.5.5:53").await?;
                let mut buf = [0; 2048];
                if let Ok(Ok(n)) = timeout(Duration::from_secs(5), up.recv(&mut buf)).await {
                    socket.send_to(&buf[..n], from).await?;
                }
                std::io::Result::Ok(())
            });
        }
    });
    port
}

#[test]
#[ignore = "要真实内核，见文件头；会查公共 DNS，约 5 分钟"]
fn stun_stays_silent() {
    runtime().block_on(stun());
}

async fn stun() {
    let exe = PathBuf::from(std::env::var("FLUXGATE_MIHOMO").expect("FLUXGATE_MIHOMO"));
    let (server_dir, own_dir, data_dir) = (
        tempfile::tempdir().expect("dir"),
        tempfile::tempdir().expect("dir"),
        tempfile::tempdir().expect("dir"),
    );
    let (listen, peer, own) = (free_port(), free_port(), free_port());
    std::fs::write(
        server_dir.path().join("config.json"),
        server_config(peer, listen).to_string(),
    )
    .expect("write");
    let _server = start_kernel(&exe, server_dir.path());
    tokio::time::sleep(Duration::from_secs(1)).await;
    tcp(peer, (SERVER_IP, 9).into()).await;

    let seen = Arc::new(Mutex::new(Vec::new()));
    let dns = recording_dns(Arc::clone(&seen)).await;
    let nameserver = json!([format!("127.0.0.1:{dns}")]);
    let platform = Arc::new(TestPlatform {
        exe: exe.clone(),
        dir: own_dir.path().to_owned(),
        source: Mutex::new(None),
        kernel: Mutex::new(None),
    });
    let core = Core::start(
        data_dir.path().to_owned(),
        Arc::clone(&platform) as Arc<dyn Platform>,
        None,
    )
    .expect("core");
    let _stop = StopKernel(Arc::clone(&platform));
    let lab = Lab { core };

    // 限制访问时：配置有 DNS 的，连域名都不该查；没有的（桌面没开 TUN）至少不能连出去
    for (name, dns, allow) in [
        (
            "限制",
            json!({ "enable": true, "nameserver": nameserver }),
            false,
        ),
        (
            "限制，有 fallback",
            json!({ "enable": true, "nameserver": nameserver, "fallback": nameserver, "fallback-filter": { "geoip": false } }),
            false,
        ),
        ("限制，没有 DNS", Value::Null, false),
        (
            "开放",
            json!({ "enable": true, "nameserver": nameserver }),
            true,
        ),
    ] {
        let mut airport = json!({
            "proxies": [{ "name": "节点", "type": "http", "server": "192.0.2.1", "port": 1 }],
            "proxy-groups": [{ "name": "全部", "type": "select", "proxies": ["节点"] }],
            "rules": ["MATCH,DIRECT"]
        });
        if !dns.is_null() {
            airport["dns"] = dns;
        }
        let file = json!({
            "format": "fluxgate-config", "version": 1,
            "data": {
                "subscriptions": [{ "name": "本地", "kind": "local", "main": true, "content": airport.to_string() }],
                "coreSettings": { "mode": "rule", "allowLan": false, "mixedPort": own }
            }
        });
        lab.save(|s| s.enabled = false).await;
        transfer::import(&lab.core, &file.to_string())
            .await
            .expect("import");
        // 节点一起来就会查，要在打开之前开始记
        let log = own_dir.path().join("log");
        let skip = std::fs::read_to_string(&log).map_or(0, |text| text.len());
        seen.lock().expect("lock").clear();
        lab.save(|s| {
            *s = MeshSettings {
                enabled: true,
                server: format!("tcp://{}:{listen}", lan_ip()),
                network_name: "lab".into(),
                network_secret: "right".into(),
                virtual_ip: format!("{OWN_IP}/24"),
                allow_access: allow,
            }
        })
        .await;
        lab.wait(30, |s| *s == MeshStatus::Connected).await;
        tokio::time::sleep(Duration::from_secs(60)).await;

        let mut asked = seen.lock().expect("lock").clone();
        asked.sort();
        asked.dedup();
        let text = std::fs::read_to_string(&log).expect("log");
        let dials: Vec<&str> = text[skip..]
            .lines()
            .filter(|l| l.contains("[TCP]") && !l.contains(&format!(":{listen} ")))
            .collect();
        let passed = dials.iter().filter(|l| l.contains("using DIRECT")).count();
        println!(
            "{name}：查了 {asked:?}；经监听的其他连接 {} 条，放行 {passed} 条",
            dials.len()
        );
        for line in &dials {
            println!("    {}", line.split_once("msg=").map_or(*line, |(_, m)| m));
        }
        if allow {
            assert!(
                !asked.is_empty(),
                "开放时应该照常联系，否则这个测试看不出东西"
            );
        } else {
            assert_eq!(passed, 0, "{name}");
        }
        if name == "限制" {
            assert!(asked.is_empty(), "名单外的服务器：{asked:?}");
        }
    }
}

const FAST_IP: Ipv4Addr = Ipv4Addr::new(10, 77, 0, 3);
const BROKEN_IP: Ipv4Addr = Ipv4Addr::new(10, 77, 0, 4);
const VISITOR_IP: Ipv4Addr = Ipv4Addr::new(10, 77, 0, 5);

/// 往返多加 100ms 的 TCP 中继，模拟远处的服务器。
async fn far_away(target: u16) -> u16 {
    async fn pipe(mut from: impl AsyncReadExt + Unpin, mut to: impl AsyncWriteExt + Unpin) {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<(Instant, Vec<u8>)>();
        let write = async {
            while let Some((at, data)) = rx.recv().await {
                tokio::time::sleep_until(at).await;
                if to.write_all(&data).await.is_err() {
                    return;
                }
            }
        };
        let read = async move {
            let mut buf = vec![0; 65536];
            while let Ok(n @ 1..) = from.read(&mut buf).await {
                let _ = tx.send((
                    Instant::now() + Duration::from_millis(50),
                    buf[..n].to_vec(),
                ));
            }
        };
        tokio::join!(read, write);
    }
    let listener = TcpListener::bind("0.0.0.0:0").await.expect("relay");
    let port = listener.local_addr().expect("addr").port();
    tokio::spawn(async move {
        while let Ok((client, _)) = listener.accept().await {
            let Ok(server) = TcpStream::connect(("127.0.0.1", target)).await else {
                continue;
            };
            let _ = (client.set_nodelay(true), server.set_nodelay(true));
            let ((cr, cw), (sr, sw)) = (client.into_split(), server.into_split());
            tokio::spawn(pipe(cr, sw));
            tokio::spawn(pipe(sr, cw));
        }
    });
    port
}

/// 收到第一个字节后一直发数据的「本机服务」。
async fn source_service() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("source");
    let port = listener.local_addr().expect("addr").port();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = listener.accept().await {
            tokio::spawn(async move {
                // 先收到要多少字节，0 是一直发
                let size = s.read_u64().await.unwrap_or_default();
                if size == 0 {
                    while s.write_all(&[0; 16384]).await.is_ok() {}
                } else {
                    let _ = s.write_all(&vec![0; size as usize]).await;
                    let _ = s.read(&mut [0; 1]).await;
                }
            });
        }
    });
    port
}

/// 单条连接在几秒内下载了多少字节。
async fn download(proxy: u16, target: SocketAddr, secs: u64) -> u64 {
    let mut s = TcpStream::connect(("127.0.0.1", proxy))
        .await
        .expect("proxy");
    socks_connect(&mut s, target).await.expect("socks");
    s.write_u64(0).await.expect("go");
    let (until, mut total, mut buf) = (
        Instant::now() + Duration::from_secs(secs),
        0,
        vec![0; 65536],
    );
    while let Ok(Ok(n @ 1..)) = tokio::time::timeout_at(until, s.read(&mut buf)).await {
        total += n as u64;
    }
    total
}

/// 下载正好 `size` 字节，然后让连接再开一会儿：连接列表一秒一份快照，马上断开的话最后一段进不了明细。
async fn download_exact(proxy: u16, target: SocketAddr, size: u64) {
    let mut s = TcpStream::connect(("127.0.0.1", proxy))
        .await
        .expect("proxy");
    socks_connect(&mut s, target).await.expect("socks");
    s.write_u64(size).await.expect("go");
    let mut data = vec![0; size as usize];
    timeout(Duration::from_secs(20), s.read_exact(&mut data))
        .await
        .expect("timeout")
        .expect("read");
    tokio::time::sleep(Duration::from_secs(3)).await;
}

/// 组网里的另一台设备，手写配置，不经过编译器：两端约定的端口、主机名、密码在这里再写一遍，改了一边会测出来。
fn device_config(ip: Ipv4Addr, listen: u16, mixed: u16, control: u16) -> Value {
    json!({
        "mixed-port": mixed,
        "log-level": "debug",
        "dns": {
            "enable": true, "nameserver": ["127.0.0.1:1"],
            "nameserver-policy": { "+.0.77.10.in-addr.arpa": "easytier://m" }
        },
        "proxies": [{
            "name": "m", "type": "easytier", "network-name": "lab", "network-secret": "right",
            "ipv4": format!("{ip}/24"), "peers": [format!("tcp://127.0.0.1:{listen}")],
            "private-mode": true, "udp": true
        }],
        "rules": ["IP-CIDR,10.77.0.0/24,m,no-resolve", "MATCH,DIRECT"],
        "external-controller": format!("127.0.0.1:{control}"),
        "secret": "lab"
    })
}

fn start_device(exe: &PathBuf, config: &Value) -> (Kernel, tempfile::TempDir) {
    let dir = tempfile::tempdir().expect("dir");
    std::fs::write(dir.path().join("config.json"), config.to_string()).expect("write");
    (start_kernel(exe, dir.path()), dir)
}

async fn get(ep: &Endpoint, path: &str) -> Value {
    let resp = client()
        .get(format!("http://127.0.0.1:{}{path}", ep.port))
        .bearer_auth(&ep.secret)
        .send()
        .await
        .expect("api");
    resp.json().await.expect("json")
}

/// 从 `ep` 这台设备反查组网里 `ip` 的主机名。
async fn hostname(ep: &Endpoint, ip: Ipv4Addr) -> Option<String> {
    let last = ip.octets()[3];
    // 查过的结果内核会缓存一分钟，这里要看实时的
    let flush = client()
        .post(format!("http://127.0.0.1:{}/cache/dns/flush", ep.port))
        .bearer_auth(&ep.secret)
        .send()
        .await
        .expect("flush");
    assert!(flush.status().is_success());
    let path = format!("/dns/query?name={last}.0.77.10.in-addr.arpa&type=PTR");
    let reply = get(ep, &path).await;
    reply["Answer"][0]["data"].as_str().map(str::to_owned)
}

#[test]
#[ignore = "要真实内核，见文件头"]
fn fast_path() {
    runtime().block_on(fast());
}

async fn fast() {
    let exe = PathBuf::from(std::env::var("FLUXGATE_MIHOMO").expect("FLUXGATE_MIHOMO"));
    let password = {
        use sha2::Digest;
        let digest = sha2::Sha256::digest(b"fluxgate-mesh-fast-1\0lab\0right\0");
        digest
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    };
    let (service, source) = (echo_service().await, source_service().await);
    let (listen, own) = (free_port(), free_port());
    let far = far_away(listen).await;

    let mut server = server_config(free_port(), listen);
    server["dns"] = device_config(SERVER_IP, 1, 1, 1)["dns"].clone();
    server["secret"] = json!("lab");
    let server_ep = Endpoint {
        port: free_port(),
        secret: "lab".into(),
    };
    server["external-controller"] = json!(format!("127.0.0.1:{}", server_ep.port));
    let server_mixed = u16::try_from(server["mixed-port"].as_u64().expect("port")).expect("u16");
    let _server = start_device(&exe, &server);
    tokio::time::sleep(Duration::from_secs(1)).await;
    tcp(server_mixed, (SERVER_IP, 9).into()).await;

    // 一台有快速通道；一台报了主机名但监听没起来（端口被占）
    let (fast_mixed, broken_mixed) = (free_port(), free_port());
    let mut config = device_config(FAST_IP, listen, fast_mixed, free_port());
    config["proxies"][0]["hostname"] = json!("fluxgate-1");
    let broken = {
        let mut c = config.clone();
        c["mixed-port"] = json!(broken_mixed);
        c["external-controller"] = json!(format!("127.0.0.1:{}", free_port()));
        c["proxies"][0]["ipv4"] = json!(format!("{BROKEN_IP}/24"));
        c
    };
    config["listeners"] = json!([
        { "name": "f", "type": "hysteria2", "listen": "127.0.0.1", "port": 18202, "users": { "mesh": password },
          "certificate": "", "private-key": "", "rule": "f" },
        { "name": "t", "type": "http", "listen": "127.0.0.1", "port": 18202,
          "users": [{ "username": "u", "password": "p" }], "rule": "t" }
    ]);
    config["sub-rules"] = json!({
        "f": [format!("IP-CIDR,{FAST_IP}/32,m,no-resolve"), "MATCH,REJECT"], "t": ["MATCH,REJECT"]
    });
    let device = start_device(&exe, &config);
    let _broken = start_device(&exe, &broken);
    tokio::time::sleep(Duration::from_secs(1)).await;
    tokio::join!(
        tcp(fast_mixed, (SERVER_IP, 9).into()),
        tcp(broken_mixed, (SERVER_IP, 9).into())
    );

    let (own_dir, data_dir) = (
        tempfile::tempdir().expect("dir"),
        tempfile::tempdir().expect("dir"),
    );
    let platform = Arc::new(TestPlatform {
        exe: exe.clone(),
        dir: own_dir.path().to_owned(),
        source: Mutex::new(None),
        kernel: Mutex::new(None),
    });
    let core = Core::start(
        data_dir.path().to_owned(),
        Arc::clone(&platform) as Arc<dyn Platform>,
        None,
    )
    .expect("core");
    let _stop = StopKernel(Arc::clone(&platform));
    let lab = Lab { core };
    let airport = json!({
        "dns": { "enable": true, "nameserver": ["127.0.0.1:1"] },
        "proxies": [{ "name": "节点", "type": "http", "server": "192.0.2.1", "port": 1 }],
        "proxy-groups": [{ "name": "全部", "type": "select", "include-all": true }],
        "rules": ["MATCH,DIRECT"]
    });
    let file = json!({
        "format": "fluxgate-config", "version": 1,
        "data": {
            "subscriptions": [{ "name": "本地", "kind": "local", "main": true, "content": airport.to_string() }],
            "coreSettings": { "mode": "rule", "allowLan": false, "mixedPort": own }
        }
    });
    transfer::import(&lab.core, &file.to_string())
        .await
        .expect("import");

    println!("自动找到设备，测通的切到快速通道，测不通的留在普通通道");
    lab.save(|s| {
        *s = MeshSettings {
            enabled: true,
            server: format!("tcp://{}:{far}", lan_ip()),
            network_name: "lab".into(),
            network_secret: "right".into(),
            virtual_ip: format!("{OWN_IP}/24"),
            allow_access: false,
        }
    })
    .await;
    lab.wait(30, |s| *s == MeshStatus::Connected).await;
    let start = Instant::now();
    let chosen = async |ip: Ipv4Addr| {
        let ep = platform.current().expect("endpoint");
        let group = format!("/proxies/FluxGate%E7%BB%84%E7%BD%91%E8%AE%BE%E5%A4%87%20{ip}");
        get(&ep, &group).await["now"].as_str().map(str::to_owned)
    };
    let fast_node = format!("FluxGate组网加速 {FAST_IP}");
    while chosen(FAST_IP).await.as_ref() != Some(&fast_node) {
        assert!(
            start.elapsed() < Duration::from_secs(40),
            "没有切到快速通道"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    println!("  用时 {:.1}s", start.elapsed().as_secs_f32());
    // 等测不通的那台也测完
    tokio::time::sleep(Duration::from_secs(6)).await;
    assert_eq!(chosen(BROKEN_IP).await.as_deref(), Some("FluxGate组网"));
    assert_eq!(chosen(SERVER_IP).await, None, "没报主机名的不该有快速通道");
    for ip in [FAST_IP, BROKEN_IP, SERVER_IP] {
        assert!(tcp(own, (ip, service).into()).await, "TCP {ip}");
    }
    assert!(udp(own, None, (FAST_IP, service).into()).await, "UDP");

    println!("单连接速度");
    let slow = download(own, (BROKEN_IP, source).into(), 4).await;
    let fast = download(own, (FAST_IP, source).into(), 4).await;
    println!("  普通 {} KB/s，快速 {} KB/s", slow / 4096, fast / 4096);
    assert!(fast >= slow * 5);

    println!("同一份流量只统计一次");
    let counted = async || {
        let top = lab.core.stats().top(0, 1 << 40, Dimension::Node, 10).await;
        let top = top.expect("top");
        let items: u64 = top.items.iter().map(|i| i.download).sum();
        (top.total.download, items)
    };
    tokio::time::sleep(Duration::from_secs(3)).await;
    for (ip, size) in [(BROKEN_IP, 400_000), (FAST_IP, 10_000_000)] {
        let before = counted().await;
        download_exact(own, (ip, source).into(), size).await;
        let after = counted().await;
        println!("  下载 {size}，统计 {before:?} → {after:?}");
        for counted in [after.0 - before.0, after.1 - before.1] {
            let ratio = counted as f64 / size as f64;
            assert!((0.95..1.05).contains(&ratio), "{ratio}");
        }
    }

    println!("被访问的一方：经快速通道能用本机的服务，借不了代理口，也去不了别处");
    drop(device);
    let (http, visitor) = (free_port(), free_port());
    let mut airport = airport.clone();
    airport["listeners"] =
        json!([{ "name": "h", "type": "http", "listen": "127.0.0.1", "port": http }]);
    let subs = lab.core.subscriptions().list().expect("subs");
    lab.core
        .subscriptions()
        .replace_local(subs[0].id, airport.to_string())
        .await
        .expect("replace");
    lab.save(|s| s.allow_access = true).await;
    lab.wait(30, |s| *s == MeshStatus::Connected).await;
    let visitor_ep = Endpoint {
        port: free_port(),
        secret: "lab".into(),
    };
    let mut config = device_config(VISITOR_IP, listen, visitor, visitor_ep.port);
    config["proxies"]
        .as_array_mut()
        .expect("proxies")
        .push(json!({
            "name": "f", "type": "hysteria2", "server": OWN_IP, "port": 18202, "password": password,
            "sni": "fluxgate", "skip-cert-verify": true, "alpn": ["h3"], "dialer-proxy": "m"
        }));
    // 全部 TCP 都强制走快速通道，测的才是它
    config["rules"] = json!([
        "NETWORK,TCP,f",
        "IP-CIDR,10.77.0.0/24,m,no-resolve",
        "MATCH,DIRECT"
    ]);
    let _visitor = start_device(&exe, &config);
    let start = Instant::now();
    while !tcp(visitor, (OWN_IP, service).into()).await {
        assert!(start.elapsed() < Duration::from_secs(30), "连不上本机");
    }
    let local: SocketAddr = (Ipv4Addr::LOCALHOST, service).into();
    for port in [own, http] {
        assert!(!abuse_socks(visitor, port, local).await, "SOCKS {port}");
        assert!(!abuse_http(visitor, port, local).await, "HTTP {port}");
    }
    // 服务器的中继口监听在局域网地址上，本机够得着
    let elsewhere = SocketAddr::from((lan_ip(), far));
    let reach = async |proxy: u16| {
        within(async {
            let mut s = TcpStream::connect(("127.0.0.1", proxy)).await?;
            socks_connect(&mut s, elsewhere).await?;
            // 被拒绝的连接会马上断开；中继接了就一直等着
            let read = timeout(Duration::from_secs(2), s.read(&mut [0; 1])).await;
            Ok(read.is_err())
        })
        .await
    };
    assert!(reach(own).await, "对照：本机自己到得了");
    assert!(!reach(visitor).await, "快速通道只能到本机");

    println!("对照：去掉拦截规则，代理口就能借用");
    let source = platform
        .source
        .lock()
        .expect("lock")
        .clone()
        .expect("source");
    let mut open: Value = serde_json::from_str(&source).expect("json");
    let rules = open["rules"].as_array_mut().expect("rules");
    assert!(rules.remove(0).to_string().contains("PROCESS-NAME"));
    // 直接下发，绕过了核心：和核心一样重载两次，旧的组网节点才会马上退出
    for _ in 0..2 {
        platform
            .apply_config(open.to_string())
            .await
            .expect("apply");
    }
    let start = Instant::now();
    while !abuse_socks(visitor, own, local).await {
        assert!(start.elapsed() < Duration::from_secs(40), "对照不成立");
    }
    for _ in 0..2 {
        let restored = platform.apply_config(source.clone()).await;
        restored.expect("restore");
    }

    println!("关掉访问：监听没了，别的设备也查不到主机名");
    let start = Instant::now();
    while hostname(&visitor_ep, OWN_IP).await.as_deref() != Some("fluxgate-1.et.net.") {
        assert!(
            start.elapsed() < Duration::from_secs(20),
            "对照：开着时查得到"
        );
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
    lab.save(|s| s.allow_access = false).await;
    lab.wait(30, |s| *s == MeshStatus::Connected).await;
    assert!(!tcp(visitor, (OWN_IP, service).into()).await);
    let free = UdpSocket::bind(("127.0.0.1", 18202)).await;
    assert!(free.is_ok(), "监听还在");
    // 旧的路由信息要过一会儿才更新
    let start = Instant::now();
    while hostname(&server_ep, OWN_IP).await.is_some() {
        assert!(start.elapsed() < Duration::from_secs(90), "主机名还在");
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    println!("  主机名 {:.0}s 后消失", start.elapsed().as_secs_f32());
    assert!(hostname(&server_ep, BROKEN_IP).await.is_some(), "对照");
}
