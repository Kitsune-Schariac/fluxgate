//! FluxGate 主进程。
//!
//! 进程模型（父任务 design.md §1）：主逻辑全部在 Rust 后端，托盘常驻；
//! WebView 窗口只在打开时存在，关窗即销毁以释放 WebView2 进程，进程本身继续运行，
//! 只有托盘菜单的「退出」才真正退出。

mod commands;
mod db;
mod error;
mod logging;

use std::path::PathBuf;
use std::sync::Mutex;

use rusqlite::Connection;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent, WebviewWindowBuilder};
use tauri_plugin_autostart::MacosLauncher;

use crate::error::{AppError, AppResult};

/// 与 tauri.conf.json 里窗口配置的 label 保持一致。
const MAIN_WINDOW: &str = "main";
/// 开机自启时附带的参数：带这个参数启动就只进托盘，不弹窗口。
const AUTOSTART_ARG: &str = "--autostart";

pub struct AppState {
    pub data_dir: PathBuf,
    pub db_path: PathBuf,
    pub db: Mutex<Connection>,
}

pub fn run() {
    let app = tauri::Builder::default()
        // single-instance 必须第一个注册：第二个实例在这里被拦下并退出，后续插件不会再初始化
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec![AUTOSTART_ARG]),
        ))
        .setup(|app| {
            let data_dir = app.path().data_dir()?.join("FluxGate");
            // guard 必须活到进程结束，否则非阻塞写线程会提前退出、丢日志
            let log_guard = logging::init(&data_dir.join("logs"))?;
            app.manage(log_guard);
            tracing::info!(version = env!("CARGO_PKG_VERSION"), "FluxGate 启动");

            let state = init_state(data_dir).inspect_err(|e| {
                tracing::error!(error = %e, "初始化失败");
            })?;
            app.manage(state);

            build_tray(app.handle())?;

            let launched_by_autostart = std::env::args().any(|arg| arg == AUTOSTART_ARG);
            if !launched_by_autostart {
                show_main_window(app.handle());
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![commands::get_app_info])
        .build(tauri::generate_context!())
        .expect("构建 Tauri 应用失败");

    app.run(|_app, event| {
        // 最后一个窗口关闭时 Tauri 会发出 code 为 None 的退出请求，这里拦下以保持托盘常驻；
        // 托盘「退出」调用 app.exit(0) 时 code 为 Some(0)，放行
        if let RunEvent::ExitRequested {
            code: None, api, ..
        } = event
        {
            api.prevent_exit();
        }
    });
}

fn init_state(data_dir: PathBuf) -> AppResult<AppState> {
    let db_path = data_dir.join("fluxgate.db");
    let conn = db::open(&db_path)?;
    tracing::info!(path = %db_path.display(), version = db::SCHEMA_VERSION, "数据库就绪");
    Ok(AppState {
        data_dir,
        db_path,
        db: Mutex::new(conn),
    })
}

fn build_tray(app: &AppHandle) -> AppResult<()> {
    let open = MenuItem::with_id(app, "open", "打开主界面", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;
    let icon = app
        .default_window_icon()
        .cloned()
        .ok_or_else(|| AppError::Internal("缺少应用图标，无法创建托盘".into()))?;

    TrayIconBuilder::with_id("main")
        .icon(icon)
        .tooltip("FluxGate")
        .menu(&menu)
        // 左键直接开窗口，右键才弹菜单
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main_window(app),
            "quit" => {
                tracing::info!("用户从托盘退出");
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

/// 窗口在就前置，不在（关窗后已销毁）就按 tauri.conf.json 的配置重建。
///
/// 调用方都在主线程（托盘事件、single-instance 回调、setup）；
/// Windows 上从非主线程同步建窗会死锁，新增调用点时注意这一点。
fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }

    let Some(config) = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == MAIN_WINDOW)
    else {
        tracing::error!("tauri.conf.json 中缺少 main 窗口配置");
        return;
    };
    match WebviewWindowBuilder::from_config(app, config).and_then(|builder| builder.build()) {
        Ok(window) => {
            let _ = window.set_focus();
        }
        Err(e) => tracing::error!(error = %e, "创建主窗口失败"),
    }
}
