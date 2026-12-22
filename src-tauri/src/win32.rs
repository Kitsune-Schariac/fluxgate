//! App 用到的 Win32 调用。本 crate 只有这个模块允许 unsafe，每个 unsafe 块都写明前提。
#![allow(unsafe_code)]

use std::collections::HashMap;
use std::io;
use std::os::windows::io::RawHandle;
use std::ptr;

use serde::{Deserialize, Serialize};
use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_BUFFER_OVERFLOW, ERROR_FILE_NOT_FOUND, ERROR_NO_DATA, ERROR_SUCCESS, FALSE,
    GlobalFree, HANDLE,
};
use windows_sys::Win32::NetworkManagement::IpHelper::{
    FreeMibTable, GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER, GAA_FLAG_SKIP_MULTICAST,
    GetAdaptersAddresses, GetIpForwardTable2, IF_TYPE_SOFTWARE_LOOPBACK, IP_ADAPTER_ADDRESSES_LH,
    MIB_IPFORWARD_ROW2, MIB_IPFORWARD_TABLE2,
};
use windows_sys::Win32::NetworkManagement::Ndis::IfOperStatusUp;
use windows_sys::Win32::Networking::WinInet::{
    INTERNET_OPTION_PER_CONNECTION_OPTION, INTERNET_OPTION_REFRESH,
    INTERNET_OPTION_SETTINGS_CHANGED, INTERNET_PER_CONN_AUTOCONFIG_URL, INTERNET_PER_CONN_FLAGS,
    INTERNET_PER_CONN_OPTION_LISTW, INTERNET_PER_CONN_OPTIONW, INTERNET_PER_CONN_PROXY_BYPASS,
    INTERNET_PER_CONN_PROXY_SERVER, InternetQueryOptionW, InternetSetOptionW,
};
use windows_sys::Win32::Networking::WinSock::{
    AF_INET, AF_INET6, AF_UNSPEC, SOCKADDR_IN, SOCKADDR_INET,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
    SetInformationJobObject,
};
use windows_sys::Win32::System::Registry::{
    HKEY_CURRENT_USER, REG_BINARY, RRF_RT_REG_BINARY, RegGetValueW, RegSetKeyValueW,
};
use windows_sys::Win32::UI::Shell::ShellExecuteW;
use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

/// 设置了 KILL_ON_JOB_CLOSE 的 Job 对象。降级模式下 App 拉起的 fluxgate-svc 放进来，
/// App 无论正常退出还是崩溃，句柄关闭时服务（以及它管理的内核）都会一并结束，不会残留一个监听端口的孤儿内核。
pub struct KillOnCloseJob {
    handle: HANDLE,
}

// SAFETY: Job 句柄是内核对象句柄，可以在任意线程使用
unsafe impl Send for KillOnCloseJob {}
// SAFETY: 只调用线程安全的 AssignProcessToJobObject
unsafe impl Sync for KillOnCloseJob {}

impl KillOnCloseJob {
    pub fn new() -> io::Result<Self> {
        // SAFETY: 两个参数都允许为空（匿名、默认安全属性）
        let handle = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = Self { handle };
        // SAFETY: 纯数据结构，全零是合法初始值
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: 指针与大小对应同一个结构体；handle 有效
        let ok = unsafe {
            SetInformationJobObject(
                job.handle,
                JobObjectExtendedLimitInformation,
                (&raw const info).cast(),
                u32::try_from(size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>()).unwrap_or(0),
            )
        };
        if ok == FALSE {
            return Err(io::Error::last_os_error());
        }
        Ok(job)
    }

    pub fn assign(&self, process: RawHandle) -> io::Result<()> {
        // SAFETY: process 是调用方持有、尚未回收的子进程句柄
        if unsafe { AssignProcessToJobObject(self.handle, process as HANDLE) } == FALSE {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

impl Drop for KillOnCloseJob {
    fn drop(&mut self) {
        // SAFETY: handle 由 CreateJobObjectW 返回，只关闭一次
        unsafe {
            CloseHandle(self.handle);
        }
    }
}

/// 当前用户「局域网设置」里的 WinINet 代理配置快照，四项全部保存，恢复时原样写回。
///
/// 只改注册表的 ProxyServer 值不够：WinINet 以 `Connections\DefaultConnectionSettings` 为准，
/// 而且用户机器上可能还存着未启用的 PAC 地址（autoconfig_url），必须一起还原。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProxySnapshot {
    pub flags: u32,
    pub server: Option<String>,
    pub bypass: Option<String>,
    pub autoconfig_url: Option<String>,
    /// `Connections` 下二进制值的原始字节（十六进制）。只在备份里有，FluxGate 自己写入的设置为空。
    ///
    /// L2 实测：WinINet 字符串 API 对非 ASCII 内容的读写不对称（同一份字节，缓存里按 UTF-8 解码、
    /// 从注册表重新加载时按 GBK 解码，后者还会产生无法还原的替换字符）。只靠四项字符串恢复，
    /// 中文路径的 PAC 地址可能被改写；按原始字节写回才能保证与开启前逐字节一致
    #[serde(default)]
    pub raw: Vec<RawRegValue>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RawRegValue {
    pub name: String,
    pub hex: String,
}

const CONNECTIONS_KEY: &str =
    r"Software\Microsoft\Windows\CurrentVersion\Internet Settings\Connections";
const RAW_VALUE_NAMES: [&str; 2] = ["DefaultConnectionSettings", "SavedLegacySettings"];

pub fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn from_hex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok())
        .collect()
}

/// 读取 `Connections` 下的原始二进制值；不存在的值跳过。
pub fn read_raw_connections() -> io::Result<Vec<RawRegValue>> {
    let key = wide(CONNECTIONS_KEY);
    let mut out = Vec::new();
    for name in RAW_VALUE_NAMES {
        let value = wide(name);
        let mut size = 0u32;
        // SAFETY: 先以空缓冲查询所需大小；key、value 以 NUL 结尾且在调用期间有效
        let rc = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                key.as_ptr(),
                value.as_ptr(),
                RRF_RT_REG_BINARY,
                ptr::null_mut(),
                ptr::null_mut(),
                &mut size,
            )
        };
        if rc == ERROR_FILE_NOT_FOUND {
            continue;
        }
        if rc != ERROR_SUCCESS {
            return Err(io::Error::from_raw_os_error(
                i32::try_from(rc).unwrap_or(i32::MAX),
            ));
        }
        let mut buf = vec![0u8; size as usize];
        // SAFETY: buf 的长度等于上一步返回的 size
        let rc = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                key.as_ptr(),
                value.as_ptr(),
                RRF_RT_REG_BINARY,
                ptr::null_mut(),
                buf.as_mut_ptr().cast(),
                &mut size,
            )
        };
        if rc != ERROR_SUCCESS {
            return Err(io::Error::from_raw_os_error(
                i32::try_from(rc).unwrap_or(i32::MAX),
            ));
        }
        buf.truncate(size as usize);
        out.push(RawRegValue {
            name: name.into(),
            hex: to_hex(&buf),
        });
    }
    Ok(out)
}

/// 按原始字节写回 `Connections` 下的二进制值，并通知 WinINet 从注册表重新加载。
pub fn write_raw_connections(values: &[RawRegValue]) -> io::Result<()> {
    let key = wide(CONNECTIONS_KEY);
    for v in values {
        // 只写我们备份过的那两个值，防止备份数据被篡改后借此改写别的注册表项
        if !RAW_VALUE_NAMES.contains(&v.name.as_str()) {
            continue;
        }
        let bytes = from_hex(&v.hex).ok_or_else(|| io::Error::other("备份的注册表数据已损坏"))?;
        let name = wide(&v.name);
        // SAFETY: key、name 以 NUL 结尾；bytes 的指针与长度一致，调用期间有效
        let rc = unsafe {
            RegSetKeyValueW(
                HKEY_CURRENT_USER,
                key.as_ptr(),
                name.as_ptr(),
                REG_BINARY,
                bytes.as_ptr().cast(),
                u32::try_from(bytes.len()).unwrap_or(u32::MAX),
            )
        };
        if rc != ERROR_SUCCESS {
            return Err(io::Error::from_raw_os_error(
                i32::try_from(rc).unwrap_or(i32::MAX),
            ));
        }
    }
    notify_settings_changed();
    Ok(())
}

fn notify_settings_changed() {
    // SAFETY: 这两个选项不需要缓冲区
    unsafe {
        InternetSetOptionW(
            ptr::null(),
            INTERNET_OPTION_SETTINGS_CHANGED,
            ptr::null(),
            0,
        );
        InternetSetOptionW(ptr::null(), INTERNET_OPTION_REFRESH, ptr::null(), 0);
    }
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// 打开网址或运行程序。程序要求管理员权限时会弹确认框，这里一直阻塞到用户选完；
/// 用户点「否」返回 `ERROR_CANCELLED`。
pub fn shell_open(target: &str, args: &str) -> io::Result<()> {
    let (verb, target, args) = (wide("open"), wide(target), wide(args));
    // SAFETY: 三个字符串都以 0 结尾，活到调用返回；窗口句柄和工作目录允许为空
    let result = unsafe {
        ShellExecuteW(
            ptr::null_mut(),
            verb.as_ptr(),
            target.as_ptr(),
            args.as_ptr(),
            ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    // 返回值大于 32 才算成功，具体原因在 GetLastError 里
    if result as usize <= 32 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub fn query_proxy() -> io::Result<ProxySnapshot> {
    let mut options = [
        INTERNET_PER_CONN_OPTIONW {
            dwOption: INTERNET_PER_CONN_FLAGS,
            ..Default::default()
        },
        INTERNET_PER_CONN_OPTIONW {
            dwOption: INTERNET_PER_CONN_PROXY_SERVER,
            ..Default::default()
        },
        INTERNET_PER_CONN_OPTIONW {
            dwOption: INTERNET_PER_CONN_PROXY_BYPASS,
            ..Default::default()
        },
        INTERNET_PER_CONN_OPTIONW {
            dwOption: INTERNET_PER_CONN_AUTOCONFIG_URL,
            ..Default::default()
        },
    ];
    let mut list = INTERNET_PER_CONN_OPTION_LISTW {
        dwSize: u32::try_from(size_of::<INTERNET_PER_CONN_OPTION_LISTW>()).unwrap_or(0),
        // 空连接名 = 局域网（默认）连接
        pszConnection: ptr::null_mut(),
        dwOptionCount: u32::try_from(options.len()).unwrap_or(0),
        dwOptionError: 0,
        pOptions: options.as_mut_ptr(),
    };
    let mut size = list.dwSize;
    // SAFETY: list 与 options 在调用期间有效，size 与 list 的大小一致
    let ok = unsafe {
        InternetQueryOptionW(
            ptr::null(),
            INTERNET_OPTION_PER_CONNECTION_OPTION,
            (&raw mut list).cast(),
            &mut size,
        )
    };
    if ok == FALSE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: 查询成功后，FLAGS 项的联合体有效成员是 dwValue，其余三项是 pszValue（可能为空）；
    // 字符串由 WinINet 用 GlobalAlloc 分配，读取后必须 GlobalFree
    unsafe {
        Ok(ProxySnapshot {
            flags: options[0].Value.dwValue,
            server: take_string(options[1].Value.pszValue),
            bypass: take_string(options[2].Value.pszValue),
            autoconfig_url: take_string(options[3].Value.pszValue),
            raw: Vec::new(),
        })
    }
}

/// 读取 WinINet 返回的宽字符串并释放它。
///
/// # Safety
/// `p` 必须为空，或是 InternetQueryOptionW 返回的、以 NUL 结尾且尚未释放的字符串。
unsafe fn take_string(p: *mut u16) -> Option<String> {
    if p.is_null() {
        return None;
    }
    // SAFETY: 由调用方保证 p 是以 NUL 结尾的有效字符串
    let s = unsafe {
        let mut len = 0usize;
        while *p.add(len) != 0 {
            len += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(p, len))
    };
    // SAFETY: p 由 WinINet 以 GlobalAlloc 分配，只释放一次
    unsafe {
        GlobalFree(p.cast());
    }
    if s.is_empty() { None } else { Some(s) }
}

pub fn set_proxy(snapshot: &ProxySnapshot) -> io::Result<()> {
    // 宽字符串缓冲必须活到 InternetSetOptionW 返回
    let server = snapshot.server.as_deref().map(wide);
    let bypass = snapshot.bypass.as_deref().map(wide);
    let pac = snapshot.autoconfig_url.as_deref().map(wide);
    let ptr_of = |v: &Option<Vec<u16>>| {
        v.as_ref()
            .map_or(ptr::null_mut(), |w| w.as_ptr().cast_mut())
    };

    let mut options = [
        INTERNET_PER_CONN_OPTIONW {
            dwOption: INTERNET_PER_CONN_FLAGS,
            ..Default::default()
        },
        INTERNET_PER_CONN_OPTIONW {
            dwOption: INTERNET_PER_CONN_PROXY_SERVER,
            ..Default::default()
        },
        INTERNET_PER_CONN_OPTIONW {
            dwOption: INTERNET_PER_CONN_PROXY_BYPASS,
            ..Default::default()
        },
        INTERNET_PER_CONN_OPTIONW {
            dwOption: INTERNET_PER_CONN_AUTOCONFIG_URL,
            ..Default::default()
        },
    ];
    options[0].Value.dwValue = snapshot.flags;
    options[1].Value.pszValue = ptr_of(&server);
    options[2].Value.pszValue = ptr_of(&bypass);
    options[3].Value.pszValue = ptr_of(&pac);
    let list = INTERNET_PER_CONN_OPTION_LISTW {
        dwSize: u32::try_from(size_of::<INTERNET_PER_CONN_OPTION_LISTW>()).unwrap_or(0),
        pszConnection: ptr::null_mut(),
        dwOptionCount: u32::try_from(options.len()).unwrap_or(0),
        dwOptionError: 0,
        pOptions: options.as_mut_ptr(),
    };
    // SAFETY: list、options 与各字符串缓冲在调用期间有效；WinINet 只读这些内容
    let ok = unsafe {
        InternetSetOptionW(
            ptr::null(),
            INTERNET_OPTION_PER_CONNECTION_OPTION,
            (&raw const list).cast(),
            list.dwSize,
        )
    };
    if ok == FALSE {
        return Err(io::Error::last_os_error());
    }
    // 通知已运行的程序重新读取代理设置，否则浏览器要重启才生效
    notify_settings_changed();
    Ok(())
}

/// 系统网络适配器视图（给设置页「出站网卡」下拉框与 TUN 自动选卡用）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkInterface {
    /// Windows 网卡友好名，直接对应 mihomo 的 `interface-name`（如「以太网」「WLAN」）。
    pub name: String,
    /// 硬件/驱动描述（如「Realtek PCIe GbE Family Controller」）。
    pub description: String,
    /// 当前是否处于已连接（`IfOperStatusUp`）状态。
    pub up: bool,
    /// 是否持有非 TUN 的 IPv4/IPv6 默认路由。
    pub has_default_route: bool,
    /// 有效跃点数（`RouteMetric + InterfaceMetric`），越小优先级越高。
    #[serde(skip_serializing)]
    pub effective_metric: Option<u64>,
    #[serde(skip_serializing)]
    pub has_ipv4_default_route: bool,
    #[serde(skip_serializing)]
    pub if_index: u32,
}

/// 枚举本机可用的网络适配器（排除 Loopback、FluxGate 自身 TUN 网卡以及 198.18.0.0/15 Fake-IP 虚拟网卡），
/// 按「在线且带默认路由优先 → 在线 → 跃点数从小到大」排序。
pub fn list_network_interfaces(own_tun_name: &str) -> io::Result<Vec<NetworkInterface>> {
    let default_routes = query_default_routes()?;
    let mut interfaces = query_adapters(&default_routes, own_tun_name)?;
    sort_interfaces(&mut interfaces);
    Ok(interfaces)
}

/// 自动探测当前最优的在线出站网卡名。
///
/// mihomo v1.19 的 `sing-tun` 在 Windows 上启用 `auto-detect-interface` 时，若存在已断开（Disconnected）
/// 但路由表仍残留 `0.0.0.0/0` 的网卡（常见于未连接的 WLAN），会误把该断开网卡选成默认出站接口，
/// 导致内核自身 DNS 与代理拨号全部超时。由 FluxGate 显式过滤 `IfOperStatusUp` 并按有效跃点数择优可彻底绕开。
pub fn detect_outbound_interface(own_tun_name: &str) -> Option<String> {
    let interfaces = list_network_interfaces(own_tun_name).ok()?;
    select_best_outbound(&interfaces)
}

/// 从已收集的网卡列表中选出最优在线出站网卡（纯函数，便于单元测试）。
pub fn select_best_outbound(interfaces: &[NetworkInterface]) -> Option<String> {
    interfaces
        .iter()
        .filter(|iface| iface.up && iface.has_default_route)
        .min_by_key(|iface| {
            (
                !iface.has_ipv4_default_route,
                iface.effective_metric.unwrap_or(u64::MAX),
                iface.if_index,
            )
        })
        .map(|iface| iface.name.clone())
}

fn sort_interfaces(interfaces: &mut [NetworkInterface]) {
    interfaces.sort_by(|a, b| {
        let key = |i: &NetworkInterface| {
            (
                !(i.up && i.has_default_route),
                !i.up,
                !i.has_ipv4_default_route,
                i.effective_metric.unwrap_or(u64::MAX),
                i.if_index,
            )
        };
        key(a).cmp(&key(b)).then_with(|| a.name.cmp(&b.name))
    });
}

#[derive(Debug, Default, Clone, Copy)]
struct DefaultRouteMetrics {
    ipv4_min_metric: Option<u32>,
    ipv6_min_metric: Option<u32>,
}

/// RAII 释放 `GetIpForwardTable2` 分配的内核缓冲。
struct MibForwardTable(*mut MIB_IPFORWARD_TABLE2);

impl Drop for MibForwardTable {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: 指针由 GetIpForwardTable2 成功返回，只释放一次
            unsafe {
                FreeMibTable(self.0.cast());
            }
        }
    }
}

/// 读取系统默认路由（IPv4 `0.0.0.0/0` 与 IPv6 `::/0`），排除 Loopback 与 198.18.0.0/15 TUN 路由。
fn query_default_routes() -> io::Result<HashMap<u32, DefaultRouteMetrics>> {
    let mut raw: *mut MIB_IPFORWARD_TABLE2 = ptr::null_mut();
    // SAFETY: AF_UNSPEC 同时返回 IPv4/IPv6 路由表；成功后由 MibForwardTable 负责 FreeMibTable
    let rc = unsafe { GetIpForwardTable2(AF_UNSPEC, &mut raw) };
    if rc != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(
            i32::try_from(rc).unwrap_or(i32::MAX),
        ));
    }
    let table = MibForwardTable(raw);
    if table.0.is_null() {
        return Ok(HashMap::new());
    }

    // SAFETY: GetIpForwardTable2 返回的变长数组包含 NumEntries 个 MIB_IPFORWARD_ROW2，
    // 从 `Table` 首元素起在内存中连续排布
    let rows: &[MIB_IPFORWARD_ROW2] = unsafe {
        let count = (*table.0).NumEntries as usize;
        std::slice::from_raw_parts((*table.0).Table.as_ptr(), count)
    };

    let mut by_if: HashMap<u32, DefaultRouteMetrics> = HashMap::new();
    for row in rows {
        if row.Loopback || row.DestinationPrefix.PrefixLength != 0 {
            continue;
        }
        // SAFETY: `si_family` 是联合体 SOCKADDR_INET 共同的首字段，读取它判断激活成员
        let family = unsafe { row.DestinationPrefix.Prefix.si_family };
        let entry = by_if.entry(row.InterfaceIndex).or_default();
        match family {
            AF_INET => {
                // 排除 Clash/mihomo 等 TUN 网卡在 198.18.0.0/15 上写入的默认路由
                if let Some(octets) = ipv4_octets_of_inet(&row.NextHop)
                    && is_tun_benchmark_ipv4(octets)
                {
                    continue;
                }
                entry.ipv4_min_metric = Some(
                    entry
                        .ipv4_min_metric
                        .map_or(row.Metric, |cur| cur.min(row.Metric)),
                );
            }
            AF_INET6 => {
                entry.ipv6_min_metric = Some(
                    entry
                        .ipv6_min_metric
                        .map_or(row.Metric, |cur| cur.min(row.Metric)),
                );
            }
            _ => {}
        }
    }
    Ok(by_if)
}

fn query_adapters(
    routes: &HashMap<u32, DefaultRouteMetrics>,
    own_tun_name: &str,
) -> io::Result<Vec<NetworkInterface>> {
    let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
    // 用 Vec<u64> 保证 8 字节对齐，满足 IP_ADAPTER_ADDRESSES_LH 的对齐要求
    let mut buf_bytes = 32 * 1024usize;
    let mut words: Vec<u64> = Vec::new();
    let mut ok = false;

    for _ in 0..4 {
        words.resize(buf_bytes.div_ceil(size_of::<u64>()), 0);
        let mut size = u32::try_from(words.len() * size_of::<u64>()).unwrap_or(u32::MAX);
        // SAFETY: words 对齐到 8 字节且长度至少为 size 字节，GetAdaptersAddresses 只写入 [0..size]
        let rc = unsafe {
            GetAdaptersAddresses(
                AF_UNSPEC as u32,
                flags,
                ptr::null(),
                words.as_mut_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>(),
                &mut size,
            )
        };
        if rc == ERROR_SUCCESS {
            ok = true;
            break;
        }
        if rc == ERROR_NO_DATA {
            return Ok(Vec::new());
        }
        if rc == ERROR_BUFFER_OVERFLOW {
            buf_bytes = (size as usize).max(buf_bytes * 2);
            continue;
        }
        return Err(io::Error::from_raw_os_error(
            i32::try_from(rc).unwrap_or(i32::MAX),
        ));
    }
    if !ok {
        return Err(io::Error::other("查询网络适配器列表失败：缓冲区持续溢出"));
    }

    let mut out = Vec::new();
    let mut cur = words.as_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>();
    while !cur.is_null() {
        // SAFETY: GetAdaptersAddresses 成功返回由 Next 串联的链表，所有节点位于 words 缓冲内
        let adapter = unsafe { &*cur };
        cur = adapter.Next;

        if adapter.IfType == IF_TYPE_SOFTWARE_LOOPBACK {
            continue;
        }
        // SAFETY: FriendlyName / Description 由 GetAdaptersAddresses 填充，要么为空要么以 NUL 结尾
        let name = unsafe { read_pwstr(adapter.FriendlyName) };
        if name.is_empty() || name.eq_ignore_ascii_case(own_tun_name) {
            continue;
        }
        // 网卡自身 IP 落在 198.18.0.0/15 时视为代理 TUN 网卡（如 FlClash / Mihomo），不作为物理出站候选
        if adapter_has_tun_benchmark_ip(adapter) {
            continue;
        }
        // SAFETY: Description 同上
        let description = unsafe { read_pwstr(adapter.Description) };
        let up = adapter.OperStatus == IfOperStatusUp;
        // SAFETY: Anonymous1.Anonymous 存放 Length 与 IPv4 IfIndex
        let ipv4_index = unsafe { adapter.Anonymous1.Anonymous.IfIndex };
        let ipv6_index = adapter.Ipv6IfIndex;

        let ipv4_route = (ipv4_index != 0)
            .then(|| routes.get(&ipv4_index).and_then(|r| r.ipv4_min_metric))
            .flatten();
        let ipv6_route = (ipv6_index != 0)
            .then(|| routes.get(&ipv6_index).and_then(|r| r.ipv6_min_metric))
            .flatten();

        let (has_default_route, has_ipv4_default_route, effective_metric) =
            if let Some(m) = ipv4_route {
                (
                    true,
                    true,
                    Some(u64::from(m) + u64::from(adapter.Ipv4Metric)),
                )
            } else if let Some(m) = ipv6_route {
                (
                    true,
                    false,
                    Some(u64::from(m) + u64::from(adapter.Ipv6Metric)),
                )
            } else {
                (false, false, None)
            };

        out.push(NetworkInterface {
            name,
            description,
            up,
            has_default_route,
            effective_metric,
            has_ipv4_default_route,
            if_index: if ipv4_index != 0 {
                ipv4_index
            } else {
                ipv6_index
            },
        });
    }
    Ok(out)
}

fn adapter_has_tun_benchmark_ip(adapter: &IP_ADAPTER_ADDRESSES_LH) -> bool {
    let mut unicast = adapter.FirstUnicastAddress;
    while !unicast.is_null() {
        // SAFETY: FirstUnicastAddress 链表节点均位于 GetAdaptersAddresses 缓冲内
        let node = unsafe { &*unicast };
        unicast = node.Next;
        let sa = node.Address.lpSockaddr;
        if sa.is_null() {
            continue;
        }
        // SAFETY: lpSockaddr 指向有效的 SOCKADDR，先读 sa_family 再按 AF_INET 转成 SOCKADDR_IN
        let is_tun_ip = unsafe {
            if (*sa).sa_family != AF_INET {
                false
            } else {
                let sin = &*sa.cast::<SOCKADDR_IN>();
                let b = sin.sin_addr.S_un.S_un_b;
                is_tun_benchmark_ipv4([b.s_b1, b.s_b2, b.s_b3, b.s_b4])
            }
        };
        if is_tun_ip {
            return true;
        }
    }
    false
}

fn ipv4_octets_of_inet(addr: &SOCKADDR_INET) -> Option<[u8; 4]> {
    // SAFETY: si_family 是 SOCKADDR_INET 共同首字段；仅在 AF_INET 时读 Ipv4 成员
    unsafe {
        if addr.si_family != AF_INET {
            return None;
        }
        let b = addr.Ipv4.sin_addr.S_un.S_un_b;
        Some([b.s_b1, b.s_b2, b.s_b3, b.s_b4])
    }
}

/// 198.18.0.0/15（RFC 2544）是 mihomo / Clash / sing-box 默认的 TUN 与 fake-ip 网段。
fn is_tun_benchmark_ipv4(octets: [u8; 4]) -> bool {
    octets[0] == 198 && (octets[1] == 18 || octets[1] == 19)
}

/// 读取以 NUL 结尾的只读宽字符串（不释放）。
///
/// # Safety
/// `p` 必须为空，或指向以 NUL 结尾的有效 UTF-16 字符串。
unsafe fn read_pwstr(p: *const u16) -> String {
    if p.is_null() {
        return String::new();
    }
    // SAFETY: 由调用方保证以 NUL 结尾
    unsafe {
        let mut len = 0usize;
        while *p.add(len) != 0 {
            len += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(p, len))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn iface(
        name: &str,
        up: bool,
        has_default_route: bool,
        has_ipv4_default_route: bool,
        effective_metric: Option<u64>,
        if_index: u32,
    ) -> NetworkInterface {
        NetworkInterface {
            name: name.into(),
            description: String::new(),
            up,
            has_default_route,
            effective_metric,
            has_ipv4_default_route,
            if_index,
        }
    }

    #[test]
    fn skips_disconnected_wlan_with_stale_default_route_and_picks_up_ethernet() {
        // 复现真实故障现场：WLAN 已断开但残留默认路由（甚至跃点数更小），以太网在线
        let list = vec![
            iface("WLAN", false, true, true, Some(10), 15),
            iface("vEthernet (WSL)", true, false, false, None, 84),
            iface("以太网", true, true, true, Some(25), 13),
        ];
        assert_eq!(select_best_outbound(&list).as_deref(), Some("以太网"));
    }

    #[test]
    fn picks_lowest_metric_among_multiple_up_default_routes_and_prefers_ipv4() {
        let list = vec![
            iface("WLAN", true, true, true, Some(30), 15),
            iface("纯 IPv6 网卡", true, true, false, Some(5), 20),
            iface("以太网", true, true, true, Some(25), 13),
        ];
        assert_eq!(select_best_outbound(&list).as_deref(), Some("以太网"));

        // 只有纯 IPv6 默认路由在线时也能选出
        let v6_only = vec![
            iface("WLAN", false, true, true, Some(10), 15),
            iface("纯 IPv6 网卡", true, true, false, Some(15), 20),
        ];
        assert_eq!(
            select_best_outbound(&v6_only).as_deref(),
            Some("纯 IPv6 网卡")
        );
    }

    #[test]
    fn returns_none_when_no_up_interface_has_default_route() {
        let list = vec![
            iface("WLAN", false, true, true, Some(30), 15),
            iface("vEthernet (WSL)", true, false, false, None, 84),
        ];
        assert_eq!(select_best_outbound(&list), None);
    }

    #[test]
    fn sort_puts_active_default_routes_first_then_up_then_disconnected() {
        let mut list = vec![
            iface("WLAN", false, true, true, Some(10), 15),
            iface("vEthernet (WSL)", true, false, false, None, 84),
            iface("备用有线", true, true, true, Some(40), 14),
            iface("以太网", true, true, true, Some(25), 13),
        ];
        sort_interfaces(&mut list);
        let names: Vec<&str> = list.iter().map(|i| i.name.as_str()).collect();
        assert_eq!(names, ["以太网", "备用有线", "vEthernet (WSL)", "WLAN"]);
    }

    #[test]
    fn detects_benchmark_tun_ipv4_range() {
        assert!(is_tun_benchmark_ipv4([198, 18, 0, 1]));
        assert!(is_tun_benchmark_ipv4([198, 18, 0, 2]));
        assert!(is_tun_benchmark_ipv4([198, 19, 255, 254]));
        assert!(!is_tun_benchmark_ipv4([198, 17, 0, 1]));
        assert!(!is_tun_benchmark_ipv4([198, 20, 0, 1]));
        assert!(!is_tun_benchmark_ipv4([192, 168, 1, 1]));
    }

    #[test]
    fn queries_real_windows_interfaces_read_only() {
        let list = list_network_interfaces("FluxGate").expect("query windows adapters");
        assert!(
            list.iter()
                .all(|i| !i.name.eq_ignore_ascii_case("FluxGate"))
        );
        if let Some(best) = select_best_outbound(&list) {
            let picked = list
                .iter()
                .find(|i| i.name == best)
                .expect("best must be in list");
            assert!(picked.up && picked.has_default_route);
        }
    }
}
