//! FluxGate 主进程。
//!
//! 进程模型（父任务 design.md §1）：主逻辑全部在 Rust 后端，托盘常驻；
//! WebView 窗口只在打开时存在，关窗即销毁以释放 WebView2 进程，进程本身继续运行，
//! 只有托盘菜单的「退出」才真正退出。
//!
//! 订阅、编译、引擎、统计等核心逻辑在 `fluxgate-core`（与 Android 共用）；这里只剩 Tauri 命令、托盘、
//! 窗口和桌面专属的内核托管（`desktop.rs`）。

mod commands;
mod logging;
// 桌面的内核托管（命名管道客户端、系统代理、网卡探测）依赖 Win32，只在 Windows 上编译
#[cfg(windows)]
mod desktop;
// 本 crate 里另一个允许 unsafe 的模块，只在 Windows 上编译
#[cfg(windows)]
mod win32;
// Android 的占位 Platform 和 Kotlin → Rust 的 JNI 入口（R2 补齐内核托管）
#[cfg(target_os = "android")]
mod android;

use std::sync::Arc;

use fluxgate_core::core::CoreManager;
#[cfg(windows)]
use fluxgate_core::core::{CoreStatus, CoreView, Mode, SettingsPatch};
use fluxgate_core::engine::EngineManager;
#[cfg(windows)]
use fluxgate_core::error::AppError;
use fluxgate_core::stats::StatsManager;
use fluxgate_core::{Core, EventSink, Platform};
#[cfg(windows)]
use tauri::Wry;
#[cfg(windows)]
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
#[cfg(windows)]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, RunEvent, WebviewWindowBuilder, WindowEvent};
#[cfg(windows)]
use tauri_plugin_autostart::MacosLauncher;

#[cfg(target_os = "android")]
use crate::android::AndroidPlatform;
#[cfg(windows)]
use crate::desktop::DesktopPlatform;

/// 与 tauri.conf.json 里窗口配置的 label 保持一致。
const MAIN_WINDOW: &str = "main";
/// 开机自启时附带的参数：带这个参数启动就只进托盘，不弹窗口。
#[cfg(windows)]
const AUTOSTART_ARG: &str = "--autostart";

/// 核心的事件转成 Tauri 事件。窗口关着时没有接收方，emit 只是空转。
struct TauriSink(AppHandle);

impl EventSink for TauriSink {
    fn emit(&self, event: &str, payload: serde_json::Value) {
        let _ = self.0.emit(event, payload);
    }
}

#[cfg(windows)]
struct TrayItems {
    tun: CheckMenuItem<Wry>,
    modes: Vec<(Mode, CheckMenuItem<Wry>)>,
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 运行时归核心所有（Android 上服务可能在没有 Tauri 时被拉起），Tauri、插件、命令都跑在它上面。
    // 必须在 Builder 之前调用，而且只能调一次，第二次会 panic
    tauri::async_runtime::set(fluxgate_core::runtime().handle().clone());

    let builder = tauri::Builder::default();

    // single-instance 必须第一个注册：第二个实例在这里被拦下并退出，后续插件不会再初始化。
    // 单实例和自启都是桌面专属：Android 上一个应用一个进程，启动由系统负责
    #[cfg(windows)]
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec![AUTOSTART_ARG]),
        ))
        // 选择导入 / 导出文件的对话框；Android 走系统文件选择器（fg-mobile-ui），不注册这个插件
        .plugin(tauri_plugin_dialog::init());

    // 内联 Tauri 插件：注册 app 模块里的 VpnPlugin，VPN 命令经它进 Kotlin
    #[cfg(target_os = "android")]
    let builder = builder.plugin(android::vpn_plugin());

    let app = builder
        .setup(|app| {
            // Android 上数据目录必须等于 Kotlin 的 filesDir（VpnService、内核和核心共用同一个目录，
            // 父任务 design §2）。拿不到就是 bug，不回退到 Tauri 的路径 API：那是个系统分配的缓存目录
            #[cfg(target_os = "android")]
            let data_dir = android::data_dir()?;
            #[cfg(windows)]
            let data_dir = app.path().data_dir()?.join("FluxGate");
            // guard 必须活到进程结束，否则非阻塞写线程会提前退出、丢日志
            let log_guard = logging::init(&data_dir.join("logs"))?;
            app.manage(log_guard);
            tracing::info!(version = env!("CARGO_PKG_VERSION"), "FluxGate 启动");

            // 启动顺序（编译器先于内核、引擎和统计在两者之后）由 Core::start 负责
            let sink: Arc<dyn EventSink> = Arc::new(TauriSink(app.handle().clone()));
            #[cfg(windows)]
            let platform: Arc<dyn Platform> = Arc::new(DesktopPlatform::default());
            #[cfg(target_os = "android")]
            let platform: Arc<dyn Platform> = {
                let platform = Arc::new(AndroidPlatform::new(
                    android::data_dir()?,
                    android::native_lib_dir()?,
                ));
                // JNI 回调和命令都靠这个单例找到托管方；必须在 Core::start 之前挂上
                android::init(app.handle(), Arc::clone(&platform));
                platform
            };
            let core = Core::start(data_dir, platform, Some(sink)).inspect_err(|e| {
                tracing::error!(error = %e, "初始化失败");
            })?;
            // 出站模式变化后刷新通知栏的文案（R3）：界面上改设置与通知栏按钮都走这条
            #[cfg(target_os = "android")]
            android::watch_mode(app.handle(), core.core());
            // 通知标题里的实时速率
            #[cfg(target_os = "android")]
            android::watch_rate(core.core());
            // 命令按类型从 managed state 取：各 Manager 自己，再加上 Core（应用信息要读数据目录）
            app.manage(Arc::clone(core.compiler()));
            app.manage(Arc::clone(core.core()));
            app.manage(Arc::clone(core.engine()));
            app.manage(Arc::clone(core.stats()));
            app.manage(Arc::clone(core.subscriptions()));
            app.manage(Arc::clone(core.updates()));
            #[cfg(windows)]
            build_tray(app.handle(), core.core())?;
            app.manage(core);

            // Windows 上开机自启那次只进托盘；Android 上窗口就是全部界面，每次启动都要建
            #[cfg(windows)]
            if !std::env::args().any(|arg| arg == AUTOSTART_ARG) {
                show_main_window(app.handle());
            }
            #[cfg(target_os = "android")]
            show_main_window(app.handle());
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
            commands::list_network_interfaces,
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
            commands::get_routing,
            commands::get_compile_status,
            commands::create_rule,
            commands::update_rule,
            commands::delete_rule,
            commands::move_rule,
            commands::move_rule_to,
            commands::create_quick_rule,
            commands::create_smart_group,
            commands::update_smart_group,
            commands::delete_smart_group,
            commands::set_node_front,
            commands::clear_node_front,
            commands::update_compiler_settings,
            commands::validate_score,
            commands::get_group_selections,
            commands::select_group_member,
            commands::get_delays,
            commands::test_delays,
            commands::get_global_group,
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
            commands::export_config,
            commands::import_config,
            commands::config_backup_dir,
            commands::get_update_status,
            commands::check_update,
            commands::set_update_auto_check,
            commands::download_update,
            commands::cancel_update_download,
            #[cfg(windows)]
            commands::install_update,
            #[cfg(windows)]
            commands::open_release_page,
            // Android 专属（src/android/commands.rs）：desktop 构建里这些模块不存在，match 分支按 cfg 去掉
            #[cfg(target_os = "android")]
            android::commands::vpn_prepare,
            #[cfg(target_os = "android")]
            android::commands::vpn_connect,
            #[cfg(target_os = "android")]
            android::commands::vpn_disconnect,
            #[cfg(target_os = "android")]
            android::commands::vpn_status,
            #[cfg(target_os = "android")]
            android::commands::per_app_get,
            #[cfg(target_os = "android")]
            android::commands::per_app_set,
            #[cfg(target_os = "android")]
            android::commands::list_apps,
            #[cfg(target_os = "android")]
            android::commands::app_icon,
            #[cfg(target_os = "android")]
            android::commands::app_list_permission,
            #[cfg(target_os = "android")]
            android::commands::request_app_list_permission,
            #[cfg(target_os = "android")]
            android::commands::notification_permission,
            #[cfg(target_os = "android")]
            android::commands::request_notification_permission,
            #[cfg(target_os = "android")]
            android::commands::battery_optimization,
            #[cfg(target_os = "android")]
            android::commands::request_ignore_battery_optimization,
            #[cfg(target_os = "android")]
            android::commands::set_system_bars,
            #[cfg(target_os = "android")]
            android::commands::screen_state,
            #[cfg(target_os = "android")]
            android::commands::import_config_text,
            #[cfg(target_os = "android")]
            android::commands::pick_import_text,
            #[cfg(target_os = "android")]
            android::commands::save_export_text,
            #[cfg(target_os = "android")]
            android::commands::take_pending_import,
            #[cfg(target_os = "android")]
            android::commands::install_update,
            #[cfg(target_os = "android")]
            android::commands::open_release_page,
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

#[cfg(windows)]
fn build_tray(app: &AppHandle, core: &Arc<CoreManager>) -> Result<(), Box<dyn std::error::Error>> {
    let open = MenuItem::with_id(app, "open", "打开主界面", true, None::<&str>)?;
    // 勾选状态的真实来源是内核设置，这里的初始值只是占位，下面的刷新任务一起来就会按真实状态改掉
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

    // 托盘建好之后再开始刷新（tooltip 要按 id 找到托盘）。订阅那一刻的值算已读，所以先刷一次；
    // 之后内核状态每次变化、以及托盘操作失败后的强制刷新（publish(true)）都会通知到这里
    let items = TrayItems { tun, modes };
    let mut rx = core.subscribe_status();
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            let status = rx.borrow_and_update().clone();
            refresh_tray(&handle, &items, &status);
            if rx.changed().await.is_err() {
                break;
            }
        }
    });
    Ok(())
}

#[cfg(windows)]
fn refresh_tray(app: &AppHandle, items: &TrayItems, status: &CoreStatus) {
    let _ = items.tun.set_checked(status.settings.tun);
    let _ = items.tun.set_enabled(status.tun_available);
    for (mode, item) in &items.modes {
        let _ = item.set_checked(*mode == status.settings.mode);
    }
    if let Some(tray) = app.tray_by_id("main") {
        let state = match &status.core {
            CoreView::Running { .. } => "运行中",
            CoreView::Restarting { .. } => "重启中",
            CoreView::Faulted { .. } => "内核故障",
            CoreView::Stopped => "未运行",
        };
        let _ = tray.set_tooltip(Some(format!(
            "FluxGate · {} · {state}",
            status.settings.mode.label()
        )));
    }
}

#[cfg(windows)]
fn mode_menu_id(mode: Mode) -> &'static str {
    match mode {
        Mode::Rule => "mode:rule",
        Mode::Global => "mode:global",
        Mode::Direct => "mode:direct",
    }
}

/// 托盘发起的设置修改。失败时强制刷新托盘，把被原生控件自动翻转的勾选状态拉回来。
#[cfg(windows)]
fn tray_update(
    app: &AppHandle,
    make: impl FnOnce(&fluxgate_core::core::CoreSettings) -> SettingsPatch + Send + 'static,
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
#[cfg(windows)]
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

/// Android 上的窗口就是界面本身，没有托盘、最小化和置顶。
/// 直接按 URL 建窗（fg-mobile-spike V1 验证的就是这条路径）：tauri.conf.json 里的尺寸、最小尺寸、居中都只对桌面有意义。
#[cfg(target_os = "android")]
fn show_main_window(app: &AppHandle) {
    if app.get_webview_window(MAIN_WINDOW).is_some() {
        return;
    }
    let builder = WebviewWindowBuilder::new(
        app,
        MAIN_WINDOW,
        tauri::WebviewUrl::App("index.html".into()),
    );
    if let Err(e) = builder.build() {
        tracing::error!(error = %e, "创建主窗口失败");
    }
}
