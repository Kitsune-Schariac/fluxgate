//! 服务用到的 Win32 调用。整个 crate 只有这个模块允许 unsafe，每个 unsafe 块都写明前提。
#![allow(unsafe_code)]

use std::io;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::io::RawHandle;
use std::path::{Path, PathBuf};
use std::ptr;

use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_SUCCESS, FALSE, HANDLE, HLOCAL, LocalFree, MAX_PATH,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1, SE_FILE_OBJECT,
    SetNamedSecurityInfoW,
};
use windows_sys::Win32::Security::{
    ACL, DACL_SECURITY_INFORMATION, GetSecurityDescriptorDacl, GetSecurityDescriptorOwner,
    OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID,
    SECURITY_ATTRIBUTES,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
    SetInformationJobObject,
};
use windows_sys::Win32::System::Pipes::GetNamedPipeClientProcessId;
use windows_sys::Win32::System::Threading::{
    OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};

fn wide(s: &std::ffi::OsStr) -> Vec<u16> {
    s.encode_wide().chain(std::iter::once(0)).collect()
}

/// 由 SDDL 字符串生成的安全描述符，Drop 时 LocalFree。
pub struct SecurityDescriptor {
    ptr: PSECURITY_DESCRIPTOR,
}

// SAFETY: 安全描述符创建后只读，不会被并发修改；裸指针本身可以安全地跨线程传递
unsafe impl Send for SecurityDescriptor {}
// SAFETY: 同上，所有使用方都只读
unsafe impl Sync for SecurityDescriptor {}

impl SecurityDescriptor {
    pub fn from_sddl(sddl: &str) -> io::Result<Self> {
        let w = wide(std::ffi::OsStr::new(sddl));
        let mut ptr: PSECURITY_DESCRIPTOR = ptr::null_mut();
        // SAFETY: w 以 NUL 结尾且在调用期间有效；ptr 是合法的输出位置；返回的内存由 Drop 里的 LocalFree 释放
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                w.as_ptr(),
                SDDL_REVISION_1,
                &mut ptr,
                ptr::null_mut(),
            )
        };
        if ok == FALSE {
            return Err(io::Error::last_os_error());
        }
        Ok(Self { ptr })
    }

    /// 生成给 `CreateNamedPipeW` 用的 SECURITY_ATTRIBUTES。返回值引用 self，必须在 self 存活期间使用。
    pub fn attributes(&self) -> SECURITY_ATTRIBUTES {
        SECURITY_ATTRIBUTES {
            nLength: u32::try_from(size_of::<SECURITY_ATTRIBUTES>()).unwrap_or(u32::MAX),
            lpSecurityDescriptor: self.ptr,
            bInheritHandle: FALSE,
        }
    }

    /// 把描述符里的属主和 DACL 写到目录上，DACL 设为受保护（不继承父目录的 ACE）。
    pub fn apply_to_path(&self, path: &Path) -> io::Result<()> {
        let mut owner: PSID = ptr::null_mut();
        let mut owner_defaulted = FALSE;
        let mut dacl_present = FALSE;
        let mut dacl: *mut ACL = ptr::null_mut();
        let mut dacl_defaulted = FALSE;
        // SAFETY: self.ptr 是 ConvertStringSecurityDescriptorToSecurityDescriptorW 返回的有效描述符；
        // 输出指针都指向本函数栈上的变量；得到的 owner / dacl 指向 self.ptr 内部，self 存活期间有效
        unsafe {
            if GetSecurityDescriptorOwner(self.ptr, &mut owner, &mut owner_defaulted) == FALSE {
                return Err(io::Error::last_os_error());
            }
            if GetSecurityDescriptorDacl(
                self.ptr,
                &mut dacl_present,
                &mut dacl,
                &mut dacl_defaulted,
            ) == FALSE
            {
                return Err(io::Error::last_os_error());
            }
        }
        if owner.is_null() || dacl_present == FALSE {
            return Err(io::Error::other("SDDL 必须同时包含属主和 DACL"));
        }
        let w = wide(path.as_os_str());
        // SAFETY: w 以 NUL 结尾；owner 与 dacl 来自上面的有效描述符；该 API 不会保留这些指针
        let rc = unsafe {
            SetNamedSecurityInfoW(
                w.as_ptr(),
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION
                    | DACL_SECURITY_INFORMATION
                    | PROTECTED_DACL_SECURITY_INFORMATION,
                owner,
                ptr::null_mut(),
                dacl,
                ptr::null(),
            )
        };
        if rc != ERROR_SUCCESS {
            return Err(io::Error::from_raw_os_error(
                i32::try_from(rc).unwrap_or(i32::MAX),
            ));
        }
        Ok(())
    }
}

impl Drop for SecurityDescriptor {
    fn drop(&mut self) {
        // SAFETY: ptr 由 ConvertStringSecurityDescriptorToSecurityDescriptorW 分配，只释放一次
        unsafe {
            LocalFree(self.ptr as HLOCAL);
        }
    }
}

/// 用显式安全属性创建命名管道服务端实例。
pub fn create_pipe_with_attributes(
    opts: &tokio::net::windows::named_pipe::ServerOptions,
    name: &str,
    attrs: &mut SECURITY_ATTRIBUTES,
) -> io::Result<tokio::net::windows::named_pipe::NamedPipeServer> {
    // SAFETY: attrs 指向有效的 SECURITY_ATTRIBUTES，其中的描述符由调用方的 SecurityDescriptor 持有，
    // 在本次调用期间有效；CreateNamedPipeW 会复制安全信息，不保留指针
    unsafe {
        opts.create_with_security_attributes_raw(name, (attrs as *mut SECURITY_ATTRIBUTES).cast())
    }
}

/// 取命名管道另一端（客户端）进程的可执行文件完整路径。
pub fn pipe_client_exe(pipe: RawHandle) -> io::Result<PathBuf> {
    let mut pid = 0u32;
    // SAFETY: pipe 是仍然打开的命名管道服务端句柄（调用方持有 NamedPipeServer）；pid 是有效输出位置
    if unsafe { GetNamedPipeClientProcessId(pipe as HANDLE, &mut pid) } == FALSE {
        return Err(io::Error::last_os_error());
    }
    process_exe(pid)
}

fn process_exe(pid: u32) -> io::Result<PathBuf> {
    // SAFETY: 只请求查询权限；返回的句柄在下面统一关闭
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid) };
    if process.is_null() {
        return Err(io::Error::last_os_error());
    }
    // 长路径可能超过 MAX_PATH，给足 32K 宽字符
    let mut buf = vec![0u16; 32 * 1024];
    let mut len = u32::try_from(buf.len()).unwrap_or(MAX_PATH);
    // SAFETY: buf 长度与 len 一致；process 是有效句柄
    let ok = unsafe {
        QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, buf.as_mut_ptr(), &mut len)
    };
    let err = io::Error::last_os_error();
    // SAFETY: process 由 OpenProcess 返回，只关闭一次
    unsafe {
        CloseHandle(process);
    }
    if ok == FALSE {
        return Err(err);
    }
    buf.truncate(len as usize);
    Ok(PathBuf::from(std::ffi::OsString::from_wide(&buf)))
}

/// 设置了 KILL_ON_JOB_CLOSE 的 Job 对象：句柄关闭（包括本进程崩溃）时，Job 内所有进程一并结束。
/// 用来保证服务挂掉时 SYSTEM 权限的内核不会成为孤儿进程。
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
        // SAFETY: JOBOBJECT_EXTENDED_LIMIT_INFORMATION 是纯数据结构，全零是合法的初始值
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: 传入的指针与大小对应同一个结构体；handle 有效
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
        // SAFETY: process 是调用方持有的子进程句柄（tokio Child 未被 wait 回收前有效）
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
