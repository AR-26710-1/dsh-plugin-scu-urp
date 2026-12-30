pub mod backend;
pub mod commands;
pub mod job_object;
pub mod updater;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent, WindowEvent};

use crate::backend::BackendManager;
use crate::updater::{resolve_compile_or_env_pubkey, AppQuittingFlag, DesktopUpdaterState};

fn show_and_focus_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn hide_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
}

pub fn run() {
    let backend = Arc::new(BackendManager::new().expect("failed to initialize BackendManager"));
    let is_quitting = Arc::new(AtomicBool::new(false));

    let backend_for_setup = Arc::clone(&backend);
    let backend_for_exit = Arc::clone(&backend);
    let quitting_for_window = Arc::clone(&is_quitting);
    let quitting_for_tray = Arc::clone(&is_quitting);
    let quitting_state = AppQuittingFlag(Arc::clone(&is_quitting));

    let app = tauri::Builder::default()
        .manage(Arc::clone(&backend))
        .manage(quitting_state)
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_and_focus_main_window(app);
        }))
        .plugin({
            let mut builder = tauri_plugin_updater::Builder::new();
            if let Some(pk) = resolve_compile_or_env_pubkey() {
                builder = builder.pubkey(pk);
            }
            builder.build()
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_backend_config,
            commands::issue_client_token,
            commands::get_mcp_config,
            commands::check_desktop_update,
            commands::get_desktop_update_progress,
            commands::install_desktop_update,
            commands::restart_backend,
            commands::open_external_url,
        ])
        .setup(move |app| {
            let cfg_pubkey = app
                .config()
                .plugins
                .0
                .get("updater")
                .and_then(|v| v.get("pubkey"))
                .and_then(|v| v.as_str())
                .map(str::to_owned);
            app.manage(Arc::new(DesktopUpdaterState::new(cfg_pubkey)));

            if let Ok(res_dir) = app.path().resource_dir() {
                backend_for_setup.set_resource_dir(res_dir);
            }

            // 应用启动时异步预热 Python 后端服务
            let startup_backend = Arc::clone(&backend_for_setup);
            tauri::async_runtime::spawn(async move {
                let _ = startup_backend.ensure_running().await;
            });

            let show_item = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
            let hide_item = MenuItem::with_id(app, "hide", "隐藏到托盘", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &hide_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                .menu(&menu)
                .tooltip("川大教务助手")
                .show_menu_on_left_click(false);

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }

            let tray_backend = Arc::clone(&backend_for_setup);
            tray_builder
                .on_menu_event(move |app_handle, event| match event.id.as_ref() {
                    "show" => show_and_focus_main_window(app_handle),
                    "hide" => hide_main_window(app_handle),
                    "quit" => {
                        if quitting_for_tray.swap(true, Ordering::SeqCst) {
                            return;
                        }
                        let handle = app_handle.clone();
                        let shutdown_backend = Arc::clone(&tray_backend);
                        tauri::async_runtime::spawn(async move {
                            shutdown_backend.shutdown().await;
                            handle.exit(0);
                        });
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
                        show_and_focus_main_window(tray.app_handle());
                    }
                })
                .build(app)?;

            Ok(())
        })
        .on_window_event(move |window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    if !quitting_for_window.load(Ordering::SeqCst) {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(move |_app_handle, event| {
        if let RunEvent::Exit = event {
            backend_for_exit.terminate_child_sync();
        }
    });
}
