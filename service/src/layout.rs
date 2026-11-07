//! 运行目录布局与准备（本任务 design.md §1、§2「home.rs」）。

use std::io;
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};

use svc_proto::ServiceMode;

use crate::win32::SecurityDescriptor;

/// 服务模式下 FluxGate 数据目录与内核工作目录的 ACL：属主 SYSTEM，只有 SYSTEM 和管理员可访问，不继承父目录。
/// ProgramData 默认允许普通用户新建子目录，攻击者可以抢先建好目录并占为己有，所以必须强制改属主和 DACL。
const PROTECTED_DIR_SDDL: &str = "O:SYG:SYD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";

const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;

/// 随包内置、需要复制进工作目录的 geo 数据：(resources 里的文件名, 工作目录里 mihomo 默认读取的文件名)。
const GEO_FILES: &[(&str, &str)] = &[
    ("geosite.dat", "GeoSite.dat"),
    ("country.mmdb", "Country.mmdb"),
];

#[derive(Debug, Clone)]
pub struct Layout {
    pub mode: ServiceMode,
    pub pipe_name: String,
    /// 服务自身 exe 的路径，用来推导期望的调用方。
    pub service_exe: PathBuf,
    /// 内核工作目录（mihomo -d）。
    pub home: PathBuf,
    /// 内置资源目录（mihomo.exe、geo 数据）。
    pub resources: PathBuf,
}

impl Layout {
    pub fn resolve(mode: ServiceMode) -> io::Result<Self> {
        let service_exe = std::env::current_exe()?;
        let exe_dir = service_exe
            .parent()
            .ok_or_else(|| io::Error::other("无法确定服务所在目录"))?
            .to_path_buf();

        let (pipe_name, home) = match mode {
            ServiceMode::System => {
                // SYSTEM 账户的 %ProgramData% 恒为 C:\ProgramData；不读调用方可控的配置
                let base = std::env::var_os("ProgramData")
                    .map(PathBuf::from)
                    .ok_or_else(|| io::Error::other("缺少 ProgramData 环境变量"))?;
                (
                    svc_proto::PIPE_NAME.to_string(),
                    base.join("FluxGate").join("core"),
                )
            }
            ServiceMode::User => {
                let base = std::env::var_os("LOCALAPPDATA")
                    .map(PathBuf::from)
                    .ok_or_else(|| io::Error::other("缺少 LOCALAPPDATA 环境变量"))?;
                let user = std::env::var("USERNAME").unwrap_or_else(|_| "unknown".into());
                (
                    svc_proto::user_pipe_name(&user),
                    base.join("FluxGate").join("core"),
                )
            }
        };

        Ok(Self {
            mode,
            pipe_name,
            resources: resolve_resources(&exe_dir),
            service_exe,
            home,
        })
    }

    pub fn mihomo_exe(&self) -> PathBuf {
        self.resources.join("mihomo.exe")
    }

    pub fn config_path(&self) -> PathBuf {
        self.home.join("config.yaml")
    }

    /// App 下发的原始配置（净化前）。端口和 secret 每次启动都会重新生成，需要用它重新净化。
    pub fn source_path(&self) -> PathBuf {
        self.home.join("config.source.yaml")
    }

    pub fn log_dir(&self) -> PathBuf {
        self.home.join("logs")
    }

    /// 创建并加固工作目录，复制 geo 数据。
    pub fn prepare(&self) -> io::Result<()> {
        if self.mode == ServiceMode::System {
            let sd = SecurityDescriptor::from_sddl(PROTECTED_DIR_SDDL)?;
            // 先加固上层的 FluxGate 目录，再处理 core：否则普通用户可以在两步之间往 FluxGate 里塞东西
            if let Some(parent) = self.home.parent() {
                secure_dir(parent, &sd)?;
            }
            secure_dir(&self.home, &sd)?;
        } else {
            std::fs::create_dir_all(&self.home)?;
        }
        std::fs::create_dir_all(self.log_dir())?;

        for (src_name, dst_name) in GEO_FILES {
            let src = self.resources.join(src_name);
            let dst = self.home.join(dst_name);
            let Ok(src_meta) = std::fs::metadata(&src) else {
                tracing::warn!(file = %src.display(), "内置 geo 数据缺失，内核可能会尝试联网下载");
                continue;
            };
            let same = std::fs::metadata(&dst).is_ok_and(|m| m.len() == src_meta.len());
            if !same {
                std::fs::copy(&src, &dst)?;
                tracing::info!(file = %dst_name, "已复制内置 geo 数据");
            }
        }
        Ok(())
    }
}

/// 发布布局：服务 exe 同目录下的 `resources\`（安装在 Program Files，只有管理员可写）。
/// debug 构建额外回退到仓库根的 `resources\`（`pnpm fetch-resources` 的输出位置）。
fn resolve_resources(exe_dir: &Path) -> PathBuf {
    let installed = exe_dir.join("resources");
    if cfg!(debug_assertions) && !installed.join("mihomo.exe").exists() {
        // 用 parent() 而不是 join("..")：日志与进程列表里的路径保持干净，便于按路径核对进程
        if let Some(repo) = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .map(|root| root.join("resources"))
            && repo.join("mihomo.exe").exists()
        {
            return repo;
        }
    }
    installed
}

/// 创建目录（如不存在），拒绝重解析点（符号链接 / 目录联接），然后强制设置属主与受保护 DACL。
fn secure_dir(dir: &Path, sd: &SecurityDescriptor) -> io::Result<()> {
    match std::fs::symlink_metadata(dir) {
        Ok(meta) => {
            // 攻击者可以预先把目录做成指向 C:\Windows 之类位置的联接，诱导 SYSTEM 往那里写文件
            if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(io::Error::other(format!(
                    "{} 是符号链接或目录联接，拒绝使用",
                    dir.display()
                )));
            }
            if !meta.is_dir() {
                return Err(io::Error::other(format!("{} 不是目录", dir.display())));
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => std::fs::create_dir_all(dir)?,
        Err(e) => return Err(e),
    }
    sd.apply_to_path(dir)
}
