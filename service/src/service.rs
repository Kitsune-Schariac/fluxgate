//! Windows 服务入口与安装 / 卸载（L3：实际安装运行由 ZCode 按 l3-test-plan.md 验证）。

use std::ffi::OsString;
use std::sync::Arc;
use std::time::{Duration, Instant};

use svc_proto::ServiceMode;
use windows_service::service::{
    ServiceAccess, ServiceAction, ServiceActionType, ServiceControl, ServiceControlAccept,
    ServiceErrorControl, ServiceExitCode, ServiceFailureActions, ServiceFailureResetPeriod,
    ServiceInfo, ServiceStartType, ServiceState, ServiceStatus, ServiceType,
};
use windows_service::service_control_handler::{self, ServiceControlHandlerResult};
use windows_service::service_manager::{ServiceManager, ServiceManagerAccess};
use windows_service::{define_windows_service, service_dispatcher};

pub const SERVICE_NAME: &str = "fluxgate-svc";
const DISPLAY_NAME: &str = "FluxGate 提权服务";
const DESCRIPTION: &str = "为 FluxGate 以系统权限启停 mihomo 内核（TUN 模式需要）。停止后 FluxGate 会降级为用户权限运行。";
const ERROR_SERVICE_EXISTS: i32 = 1073;
const ERROR_SERVICE_DOES_NOT_EXIST: i32 = 1060;

define_windows_service!(ffi_service_main, service_main);

pub fn dispatch() -> windows_service::Result<()> {
    service_dispatcher::start(SERVICE_NAME, ffi_service_main)
}

fn service_main(_args: Vec<OsString>) {
    if let Err(e) = run_service() {
        tracing::error!(error = %e, "服务异常退出");
    }
}

fn run_service() -> Result<(), String> {
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
    let stop_tx = std::sync::Mutex::new(Some(stop_tx));
    let handler = move |control| match control {
        ServiceControl::Stop | ServiceControl::Shutdown => {
            if let Ok(mut tx) = stop_tx.lock()
                && let Some(tx) = tx.take()
            {
                let _ = tx.send(());
            }
            ServiceControlHandlerResult::NoError
        }
        ServiceControl::Interrogate => ServiceControlHandlerResult::NoError,
        _ => ServiceControlHandlerResult::NotImplemented,
    };
    let status = service_control_handler::register(SERVICE_NAME, handler)
        .map_err(|e| format!("注册服务控制回调失败：{e}"))?;
    let set = |state: ServiceState, accept: ServiceControlAccept, code: u32| {
        status.set_service_status(ServiceStatus {
            service_type: ServiceType::OWN_PROCESS,
            current_state: state,
            controls_accepted: accept,
            exit_code: ServiceExitCode::Win32(code),
            checkpoint: 0,
            wait_hint: Duration::from_secs(10),
            process_id: None,
        })
    };

    let (core, _guard) = match crate::bootstrap(ServiceMode::System) {
        Ok(v) => v,
        Err(e) => {
            // 启动失败也要上报 Stopped，否则 SCM 会一直显示「正在启动」
            let _ = set(ServiceState::Stopped, ServiceControlAccept::empty(), 1);
            return Err(e);
        }
    };
    set(
        ServiceState::Running,
        ServiceControlAccept::STOP | ServiceControlAccept::SHUTDOWN,
        0,
    )
    .map_err(|e| format!("上报服务状态失败：{e}"))?;

    let result = crate::runtime().and_then(|rt| {
        rt.block_on(async {
            let shutdown = async {
                let _ = stop_rx.await;
            };
            let served = crate::server::serve(Arc::clone(&core), shutdown).await;
            core.stop().await;
            served.map_err(|e| format!("管道服务异常：{e}"))
        })
    });
    tracing::info!("服务停止");
    let _ = set(
        ServiceState::Stopped,
        ServiceControlAccept::empty(),
        u32::from(result.is_err()),
    );
    result
}

fn service_info() -> std::io::Result<ServiceInfo> {
    Ok(ServiceInfo {
        name: SERVICE_NAME.into(),
        display_name: DISPLAY_NAME.into(),
        service_type: ServiceType::OWN_PROCESS,
        start_type: ServiceStartType::AutoStart,
        error_control: ServiceErrorControl::Normal,
        executable_path: std::env::current_exe()?,
        launch_arguments: vec!["run".into()],
        dependencies: vec![],
        // None 表示 LocalSystem
        account_name: None,
        account_password: None,
    })
}

/// 注册并启动服务。已存在时更新配置后重启（覆盖安装 / 升级）。
pub fn install() -> Result<(), String> {
    let manager = ServiceManager::local_computer(
        None::<&str>,
        ServiceManagerAccess::CONNECT | ServiceManagerAccess::CREATE_SERVICE,
    )
    .map_err(|e| format!("连接服务管理器失败（需要管理员权限）：{e}"))?;
    let info = service_info().map_err(|e| e.to_string())?;
    let access = ServiceAccess::CHANGE_CONFIG
        | ServiceAccess::START
        | ServiceAccess::STOP
        | ServiceAccess::QUERY_STATUS;

    let service = match manager.create_service(&info, access) {
        Ok(s) => s,
        Err(windows_service::Error::Winapi(e))
            if e.raw_os_error() == Some(ERROR_SERVICE_EXISTS) =>
        {
            let s = manager
                .open_service(SERVICE_NAME, access)
                .map_err(|e| format!("打开已有服务失败：{e}"))?;
            stop_and_wait(&s)?;
            s.change_config(&info)
                .map_err(|e| format!("更新服务配置失败：{e}"))?;
            s
        }
        Err(e) => return Err(format!("创建服务失败：{e}")),
    };
    service
        .set_description(DESCRIPTION)
        .map_err(|e| e.to_string())?;
    // 服务进程崩溃时由 SCM 拉起（内核在 Job 里会随服务一起结束，拉起后由 App 重新启动内核）
    service
        .update_failure_actions(ServiceFailureActions {
            reset_period: ServiceFailureResetPeriod::After(Duration::from_secs(24 * 3600)),
            reboot_msg: None,
            command: None,
            actions: Some(vec![
                ServiceAction {
                    action_type: ServiceActionType::Restart,
                    delay: Duration::from_secs(5),
                };
                3
            ]),
        })
        .map_err(|e| format!("设置失败重启策略失败：{e}"))?;
    service
        .start::<&str>(&[])
        .map_err(|e| format!("启动服务失败：{e}"))?;
    println!("服务 {SERVICE_NAME} 已安装并启动");
    Ok(())
}

/// 停止并删除服务。服务不存在视为成功（卸载钩子可能被重复执行）。
pub fn uninstall() -> Result<(), String> {
    let manager = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT)
        .map_err(|e| format!("连接服务管理器失败（需要管理员权限）：{e}"))?;
    let service = match manager.open_service(
        SERVICE_NAME,
        ServiceAccess::QUERY_STATUS | ServiceAccess::STOP | ServiceAccess::DELETE,
    ) {
        Ok(s) => s,
        Err(windows_service::Error::Winapi(e))
            if e.raw_os_error() == Some(ERROR_SERVICE_DOES_NOT_EXIST) =>
        {
            println!("服务 {SERVICE_NAME} 不存在，无需卸载");
            return Ok(());
        }
        Err(e) => return Err(format!("打开服务失败：{e}")),
    };
    stop_and_wait(&service)?;
    service.delete().map_err(|e| format!("删除服务失败：{e}"))?;
    println!("服务 {SERVICE_NAME} 已删除");
    Ok(())
}

fn stop_and_wait(service: &windows_service::service::Service) -> Result<(), String> {
    let state = service
        .query_status()
        .map_err(|e| format!("查询服务状态失败：{e}"))?
        .current_state;
    if state == ServiceState::Stopped {
        return Ok(());
    }
    service.stop().map_err(|e| format!("停止服务失败：{e}"))?;
    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline {
        if service
            .query_status()
            .is_ok_and(|s| s.current_state == ServiceState::Stopped)
        {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    Err("等待服务停止超时".into())
}
