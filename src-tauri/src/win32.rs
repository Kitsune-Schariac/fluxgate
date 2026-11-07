//! App 用到的 Win32 调用。本 crate 只有这个模块允许 unsafe，每个 unsafe 块都写明前提。
#![allow(unsafe_code)]

use std::io;
use std::os::windows::io::RawHandle;
use std::ptr;

use serde::{Deserialize, Serialize};
use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_FILE_NOT_FOUND, ERROR_SUCCESS, FALSE, GlobalFree, HANDLE,
};
use windows_sys::Win32::Networking::WinInet::{
    INTERNET_OPTION_PER_CONNECTION_OPTION, INTERNET_OPTION_REFRESH,
    INTERNET_OPTION_SETTINGS_CHANGED, INTERNET_PER_CONN_AUTOCONFIG_URL, INTERNET_PER_CONN_FLAGS,
    INTERNET_PER_CONN_OPTION_LISTW, INTERNET_PER_CONN_OPTIONW, INTERNET_PER_CONN_PROXY_BYPASS,
    INTERNET_PER_CONN_PROXY_SERVER, InternetQueryOptionW, InternetSetOptionW,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
    SetInformationJobObject,
};
use windows_sys::Win32::System::Registry::{
    HKEY_CURRENT_USER, REG_BINARY, RRF_RT_REG_BINARY, RegGetValueW, RegSetKeyValueW,
};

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
