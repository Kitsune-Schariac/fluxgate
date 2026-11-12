//! FluxGate 主进程。
//!
//! 进程模型（父任务 design.md §1）：主逻辑全部在 Rust 后端，托盘常驻；
//! WebView 窗口只在打开时存在，关窗即销毁以释放 WebView2 进程，进程本身继续运行，
//! 只有托盘菜单的「退出」才真正退出。

mod commands;
mod compiler;
mod core;
mod db;
mod engine;
mod error;
mod logging;
mod stats;
mod subscription;
mod win32;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use rusqlite::Connection;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::MacosLauncher;

use crate::compiler::CompilerManager;
use crate::core::{CoreManager, Mode, SettingsPatch, TrayItems};
use crate::engine::EngineManager;
use crate::error::{AppError, AppResult};
use crate::stats::StatsManager;
use crate::subscription::SubscriptionManager;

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

            // 编译器要先于内核注册：内核首次轮询拉起内核时就要向它要编译结果
            let compiler = CompilerManager::new(app.handle().clone());
            app.manage(Arc::clone(&compiler));
            compiler.spawn();

            let core = CoreManager::new(app.handle().clone());
            app.manage(Arc::clone(&core));
            build_tray(app.handle(), &core)?;
            core.spawn();

            // 引擎的调度任务要用到编译器和内核管理器，所以放在两者之后
            let engine = EngineManager::new(app.handle().clone())?;
            app.manage(Arc::clone(&engine));
            engine.spawn();

            // 统计采集要向内核管理器要 endpoint，放在它之后；用自己的数据库连接，所以要在 AppState 之后（库已迁移）
            let db_path = app.state::<AppState>().db_path.clone();
            let stats = StatsManager::new(app.handle().clone(), &db_path)?;
            app.manage(Arc::clone(&stats));
            stats.spawn();

            let subscriptions = SubscriptionManager::new(app.handle().clone());
            app.manage(Arc::clone(&subscriptions));
            subscriptions.spawn();

            let launched_by_autostart = std::env::args().any(|arg| arg == AUTOSTART_ARG);
            if !launched_by_autostart {
                show_main_window(app.handle());
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // 日志、连接列表、实时速率的推送只服务于窗口；窗口销毁后不再占用内核 WebSocket
            if let WindowEvent::Destroyed = event {
                window.app_handle().state::<Arc<CoreManager>>().stop_logs();
                window
                    .app_handle()
                    .state::<Arc<StatsManager>>()
                    .on_window_destroyed();
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_app_info,
            commands::get_core_status,
            commands::update_core_settings,
            commands::restart_core,
            commands::start_core_logs,
            commands::stop_core_logs,
            commands::list_subscriptions,
            commands::list_nodes,
            commands::add_remote_subscription,
            commands::add_local_subscription,
            commands::edit_subscription,
            commands::replace_local_content,
            commands::refresh_subscription,
            commands::delete_subscription,
            commands::get_orchestration,
            commands::set_routing_mode,
            commands::get_compile_status,
            commands::create_group,
            commands::update_group,
            commands::delete_group,
            commands::move_group,
            commands::create_rule_provider,
            commands::update_rule_provider,
            commands::delete_rule_provider,
            commands::create_rule,
            commands::update_rule,
            commands::delete_rule,
            commands::move_rule,
            commands::create_quick_rule,
            commands::apply_default_template,
            commands::update_compiler_settings,
            commands::preview_pool,
            commands::validate_score,
            commands::get_group_selections,
            commands::select_group_member,
            commands::get_smart_group_status,
            commands::list_switch_events,
            commands::start_connections_feed,
            commands::stop_connections_feed,
            commands::close_connection,
            commands::close_all_connections,
            commands::start_realtime,
            commands::stop_realtime,
            commands::get_traffic_trend,
            commands::get_traffic_top,
        ])
        .build(tauri::generate_context!())
        .expect("构建 Tauri 应用失败");

    app.run(|app, event| match event {
        // 最后一个窗口关闭时 Tauri 会发出 code 为 None 的退出请求，这里拦下以保持托盘常驻；
        // 托盘「退出」调用 app.exit(0) 时 code 为 Some(0)，放行
        RunEvent::ExitRequested {
            code: None, api, ..
        } => api.prevent_exit(),
        // 真正退出前把系统代理还给用户。降级模式的服务与内核在 Job 里，随进程退出自动结束；
        // 服务模式下内核继续运行（父任务 design.md §10）
        // 探测样本、流量统计平时 60 秒落库一次，退出前补写最后一批，重启后指标才连续
        RunEvent::Exit => {
            app.state::<Arc<EngineManager>>().flush();
            app.state::<Arc<StatsManager>>().flush();
            app.state::<Arc<CoreManager>>().on_exit();
        }
        _ => {}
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

fn build_tray(app: &AppHandle, core: &Arc<CoreManager>) -> AppResult<()> {
    let open = MenuItem::with_id(app, "open", "打开主界面", true, None::<&str>)?;
    // 勾选状态的真实来源是内核设置，这里的初始值只是占位，CoreManager 首次推送状态时会刷新
    let tun = CheckMenuItem::with_id(app, "tun", "TUN 模式", false, false, None::<&str>)?;
    let modes = [Mode::Rule, Mode::Global, Mode::Direct]
        .into_iter()
        .map(|m| {
            CheckMenuItem::with_id(
                app,
                mode_menu_id(m),
                m.label(),
                true,
                m == Mode::Rule,
                None::<&str>,
            )
            .map(|item| (m, item))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let mode_refs: Vec<&dyn tauri::menu::IsMenuItem<tauri::Wry>> = modes
        .iter()
        .map(|(_, item)| item as &dyn tauri::menu::IsMenuItem<tauri::Wry>)
        .collect();
    let mode_menu = Submenu::with_items(app, "出站模式", true, &mode_refs)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &open,
            &PredefinedMenuItem::separator(app)?,
            &tun,
            &mode_menu,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;
    core.set_tray(TrayItems { tun, modes });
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
            "tun" => tray_update(app, |s| SettingsPatch {
                tun: Some(!s.tun),
                ..SettingsPatch::default()
            }),
            id => {
                if let Some(mode) = [Mode::Rule, Mode::Global, Mode::Direct]
                    .into_iter()
                    .find(|m| mode_menu_id(*m) == id)
                {
                    tray_update(app, move |_| SettingsPatch {
                        mode: Some(mode),
                        ..SettingsPatch::default()
                    });
                }
            }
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

fn mode_menu_id(mode: Mode) -> &'static str {
    match mode {
        Mode::Rule => "mode:rule",
        Mode::Global => "mode:global",
        Mode::Direct => "mode:direct",
    }
}

/// 托盘发起的设置修改。失败时强制刷新托盘，把被原生控件自动翻转的勾选状态拉回来。
fn tray_update(
    app: &AppHandle,
    make: impl FnOnce(&core::CoreSettings) -> SettingsPatch + Send + 'static,
) {
    let core = Arc::clone(&app.state::<Arc<CoreManager>>());
    tauri::async_runtime::spawn(async move {
        let patch = make(&core.status().await.settings);
        if let Err(e) = core.update_settings(patch).await {
            tracing::warn!(error = %e, "托盘操作失败");
            core.publish(true).await;
        }
    });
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
