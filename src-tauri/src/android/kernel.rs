//! Android 上的内核子进程：从 `nativeLibraryDir` 执行 mihomo，把 TUN fd 继承成 3 号。
//!
//! unsafe 只出现在这个模块里（照桌面 `win32.rs` 的先例）：fd 所有权交接、`pre_exec` 里的
//! `dup2` / `fcntl`、停内核的 `kill` 都离不开它。每处都写了 `// SAFETY:`。
//! 内核用官方 `linux-arm64` 静态二进制（V4）：Android 资产要读 `/data/system/packages.xml`，非 root 起不了 TUN。

#![allow(unsafe_code)]

use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::{FromRawFd, OwnedFd, RawFd};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use svc_proto::sanitize::MAX_INPUT_BYTES;
use tokio::process::{Child, Command};

/// 内核日志超过这个大小就在下次启动前轮转一份 `.1`。手机存储比桌面紧张，取桌面的一半。
const MIHOMO_LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;
/// 控制口的随机范围。不绑 `127.0.0.1:0`：Android 的动态端口段可能覆盖常用客户端端口，
/// 桌面服务也是在这个区间里随机试绑（service/src/core.rs）。
const CONTROLLER_PORTS: std::ops::Range<u16> = 20000..60000;

/// Kotlin `detachFd()` 之后这个 fd 不再由 JVM 持有，所有权整个交给 Rust。
pub fn adopt_fd(raw: RawFd) -> OwnedFd {
    // SAFETY: 调用方是 NativeBridge.nativeOnTun，Kotlin 只在这个值上调用一次 detachFd，
    // 之后 ParcelFileDescriptor 不再关闭它，满足 OwnedFd 的唯一所有权约定。
    unsafe { OwnedFd::from_raw_fd(raw) }
}

/// 拉起内核并让它继承 TUN fd。父进程的 fd 仍然保留，崩溃重启时还要用。
pub fn spawn(
    bin: &Path,
    home: &Path,
    config: &Path,
    tun_fd: RawFd,
    log_path: &Path,
) -> io::Result<Child> {
    rotate_log(log_path)?;
    let log = OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path)?;
    let mut cmd = Command::new(bin);
    cmd.arg("-d")
        .arg(home)
        .arg("-f")
        .arg(config)
        .current_dir(home)
        // linux 构建的回环检测靠 netlink 枚举网卡，Android 11+ 不许应用 bind NETLINK_ROUTE，
        // 不关掉 UDP 直连全部失败（V4 条件 4）。内核 UID 被排除在 VPN 外，出站不会回环进 TUN
        .env("DISABLE_LOOPBACK_DETECTOR", "true")
        .stdin(Stdio::null())
        .stdout(log.try_clone()?)
        .stderr(log);
    // SAFETY: 闭包在 fork 之后、exec 之前的子进程里执行，只调用 async-signal-safe 的 dup2 / fcntl，
    // 不分配内存、不取锁。tun_fd 由父进程持有到子进程 exec 完成。
    unsafe {
        cmd.as_std_mut().pre_exec(move || {
            if tun_fd == 3 {
                // dup2(3, 3) 是空操作，不会清掉 CLOEXEC；fd 恰好是 3 时要手动清，否则 exec 后就没有它
                let flags = libc::fcntl(3, libc::F_GETFD);
                if flags < 0 || libc::fcntl(3, libc::F_SETFD, flags & !libc::FD_CLOEXEC) < 0 {
                    return Err(io::Error::last_os_error());
                }
            } else if libc::dup2(tun_fd, 3) < 0 {
                // dup2 出来的新 fd 不带 CLOEXEC，exec 以后还在，配置里固定写 file-descriptor: 3
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    cmd.spawn()
}

/// 先 SIGTERM 让内核收尾，2 秒不退再 SIGKILL。调用方随后 `wait` 子进程。
pub fn terminate(pid: u32) {
    // SAFETY: kill 是异步信号安全的系统调用；pid 来自我们自己 spawn 的子进程，只做信号投递
    let _ = unsafe { libc::kill(pid as i32, libc::SIGTERM) };
}

pub fn kill(pid: u32) {
    // SAFETY: 同上；SIGKILL 不经过内核算尾，调用方负责 wait 回收
    let _ = unsafe { libc::kill(pid as i32, libc::SIGKILL) };
}

/// 内核每次启动换一个控制口，secret 也是每次重新生成（父任务 design §4）。
pub fn new_endpoint() -> Result<(u16, String), String> {
    let mut bytes = random_bytes(8)?;
    let mut port = None;
    for _ in 0..64 {
        let candidate = u16::from_le_bytes([bytes[0], bytes[1]])
            % (CONTROLLER_PORTS.end - CONTROLLER_PORTS.start)
            + CONTROLLER_PORTS.start;
        // 绑得上说明此刻空闲；被占用或落在系统保留区间时绑定失败，换下一个
        if std::net::TcpListener::bind(("127.0.0.1", candidate)).is_ok() {
            port = Some(candidate);
            break;
        }
        bytes = random_bytes(8)?;
    }
    let port = port.ok_or_else(|| "找不到空闲的控制端口".to_owned())?;
    Ok((port, random_hex(32)?))
}

/// mixed-port 每次启动随机生成一组凭据：只给 FluxGate 自己「经代理拉订阅」用，别的应用拿不到。
pub fn new_mixed_credentials() -> Result<(String, String), String> {
    Ok((format!("fg{}", random_hex(4)?), random_hex(16)?))
}

/// 归属反查用的 DNS 监听端口（design §6）：和控制器一样每次启动重新挑一个，
/// 与控制口占用同一个区间与同样的随机试绑写法。绑 UDP：内核的 `dns.listen` 是 UDP 监听。
pub fn new_dns_port() -> Result<u16, String> {
    let mut bytes = random_bytes(8)?;
    for _ in 0..64 {
        let candidate = u16::from_le_bytes([bytes[0], bytes[1]])
            % (CONTROLLER_PORTS.end - CONTROLLER_PORTS.start)
            + CONTROLLER_PORTS.start;
        // 绑得上说明此刻空闲；被占用或落在系统保留区间时绑定失败，换下一个
        if std::net::UdpSocket::bind(("127.0.0.1", candidate)).is_ok() {
            return Ok(candidate);
        }
        bytes = random_bytes(8)?;
    }
    Err("找不到空闲的 DNS 监听端口".to_owned())
}

fn random_bytes(len: usize) -> Result<Vec<u8>, String> {
    let mut buf = vec![0u8; len];
    File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut buf))
        .map_err(|e| format!("读取随机数失败：{e}"))?;
    Ok(buf)
}

fn random_hex(bytes: usize) -> Result<String, String> {
    Ok(random_bytes(bytes)?
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}

/// 内核日志只增不减会吃满用户存储；超过上限时保留一份上一轮，其余丢弃。
fn rotate_log(path: &Path) -> io::Result<()> {
    let too_big = std::fs::metadata(path).is_ok_and(|m| m.len() > MIHOMO_LOG_MAX_BYTES);
    if too_big {
        let rotated = rotated_log_path(path);
        let _ = std::fs::remove_file(&rotated);
        std::fs::rename(path, rotated)?;
    }
    Ok(())
}

fn rotated_log_path(path: &Path) -> PathBuf {
    PathBuf::from(format!("{}.1", path.display()))
}

/// 内核工作目录：配置、日志、geo 数据都在这里（父任务 design §2 要求和服务、核心同一个目录）。
pub fn core_dir(files_dir: &Path) -> PathBuf {
    files_dir.join("core")
}

pub fn config_path(files_dir: &Path) -> PathBuf {
    core_dir(files_dir).join("config.yaml")
}

/// 下发前的原始配置。内核每次启动会重新生成控制口 / secret / mixed-port 凭据，
/// 启动时要按新凭据重新净化这份原文，不能直接用上一次净化好的 config.yaml。
pub fn source_path(files_dir: &Path) -> PathBuf {
    core_dir(files_dir).join("config.source.yaml")
}

pub fn log_path(files_dir: &Path) -> PathBuf {
    core_dir(files_dir).join("mihomo.log")
}

/// 写入临时文件再 rename：内核可能在任意时刻读到一半的配置。
pub fn write_atomic(path: &Path, content: &str) -> io::Result<()> {
    if content.len() > MAX_INPUT_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "配置超过内核允许的上限",
        ));
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("tmp");
    {
        let mut file = File::create(&tmp)?;
        file.write_all(content.as_bytes())?;
        file.sync_all()?;
    }
    std::fs::rename(tmp, path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentials_have_the_expected_shape() {
        let (user, pass) = new_mixed_credentials().expect("credentials");
        assert!(user.starts_with("fg") && user.len() == 10, "{user}");
        assert_eq!(pass.len(), 32);
        assert!(pass.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn endpoint_uses_hex_secret_and_a_free_port() {
        let (port, secret) = new_endpoint().expect("endpoint");
        assert!(CONTROLLER_PORTS.contains(&port), "{port}");
        assert_eq!(secret.len(), 64);
        assert!(secret.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn dns_port_is_free_and_in_the_controller_range() {
        let port = new_dns_port().expect("dns port");
        assert!(CONTROLLER_PORTS.contains(&port), "{port}");
        // 能重新绑上说明这个端口确实空着
        std::net::UdpSocket::bind(("127.0.0.1", port)).expect("port is free");
    }

    #[test]
    fn write_atomic_replaces_and_leaves_no_tmp() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("core/config.yaml");
        write_atomic(&path, "a: 1\n").expect("write");
        write_atomic(&path, "b: 2\n").expect("write");
        assert_eq!(std::fs::read_to_string(&path).expect("read"), "b: 2\n");
        assert!(!path.with_extension("tmp").exists());
    }

    #[test]
    fn config_paths_live_under_core() {
        let dir = Path::new("/data/user/0/com.fluxgate.app/files");
        assert_eq!(core_dir(dir), dir.join("core"));
        assert_eq!(config_path(dir), dir.join("core/config.yaml"));
        assert_eq!(source_path(dir), dir.join("core/config.source.yaml"));
        assert_eq!(log_path(dir), dir.join("core/mihomo.log"));
    }
}
