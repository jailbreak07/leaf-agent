use super::*;

pub(super) fn persist_ipc_selftest_report(
    data_dir: &std::path::Path,
    report: &Value,
) -> std::io::Result<()> {
    let path = data_dir.join("logs").join(IPC_SELFTEST_REPORT_FILENAME);
    local_runtime::write_private_state_file(&path, &format!("{report:#}\n"))
}

pub(super) fn write_ipc_selftest_report(report: &Value) {
    let data_dir = local_runtime::resolve_local_data_dir();
    if let Err(err) = persist_ipc_selftest_report(&data_dir, report) {
        local_runtime::log_desktop_process_event(&format!(
            "failed to save IPC selftest report: {err}"
        ));
    }
    local_runtime::log_desktop_process_event(&format!("webview_acl_selftest: {report}"));
}

pub(crate) fn persist_fatal_boot_log(
    data_dir: &std::path::Path,
    stage: &str,
    detail: &str,
) -> PathBuf {
    let log_path = data_dir.join("logs").join(BOOT_FATAL_LOG_FILENAME);
    let unix_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let payload = format!(
        "[{unix_secs}] stage={stage} pid={}\nerror={detail}\n",
        std::process::id()
    );
    let _ = local_runtime::write_private_state_file(&log_path, &payload);
    log_path
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn format_fatal_boot_dialog_message(
    stage: &str,
    detail: &str,
    log_path: &std::path::Path,
) -> String {
    format!(
        "未检测到可用的 Microsoft Edge WebView2 Runtime 或桌面窗口初始化失败（{stage}）。\n\n\
请确认系统已安装或修复 Microsoft Edge WebView2 Runtime（Evergreen），然后重新启动 Leaf Agent。\n\n\
错误详情：{detail}\n\
诊断日志：{}",
        log_path.display()
    )
}

pub(super) fn handle_fatal_boot_failure(stage: &str, detail: &str) -> ! {
    clear_webview_boot_inflight_marker();
    let data_dir = local_runtime::resolve_local_data_dir();
    let log_path = persist_fatal_boot_log(&data_dir, stage, detail);
    eprintln!(
        "[leaf-desktop] fatal desktop startup failure ({stage}): {detail} (log: {})",
        log_path.display()
    );
    local_runtime::log_desktop_process_event(&format!(
        "fatal_boot_failure stage={stage}: {detail}"
    ));
    #[cfg(target_os = "windows")]
    {
        let msg = format_fatal_boot_dialog_message(stage, detail, &log_path);
        platform_windows::show_fatal_boot_dialog("Leaf Agent 启动失败", &msg);
    }
    std::process::exit(1);
}

#[cfg(target_os = "macos")]
pub(super) fn macos_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, SubmenuBuilder, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID};

    // Use AppKit actions so standard shortcuts and the existing close/quit guards still apply.
    let application = SubmenuBuilder::new(app, "Leaf Agent")
        .about_with_text("关于 Leaf Agent", None)
        .separator()
        .services_with_text("服务")
        .separator()
        .hide_with_text("隐藏 Leaf Agent")
        .hide_others_with_text("隐藏其他应用")
        .show_all_with_text("显示全部")
        .separator()
        .quit_with_text(tray_and_hotkeys::DEFAULT_QUIT_MENU_LABEL)
        .build()?;
    let file = SubmenuBuilder::new(app, "文件")
        .close_window_with_text("关闭窗口")
        .build()?;
    let edit = SubmenuBuilder::new(app, "编辑")
        .undo_with_text("撤销")
        .redo_with_text("重做")
        .separator()
        .cut_with_text("剪切")
        .copy_with_text("复制")
        .paste_with_text("粘贴")
        .select_all_with_text("全选")
        .build()?;
    let view = SubmenuBuilder::new(app, "显示")
        .fullscreen_with_text("切换全屏幕")
        .build()?;
    let window = SubmenuBuilder::with_id(app, WINDOW_SUBMENU_ID, "窗口")
        .minimize_with_text("最小化")
        .maximize_with_text("缩放")
        .separator()
        .close_window_with_text("关闭窗口")
        .build()?;
    let help = SubmenuBuilder::with_id(app, HELP_SUBMENU_ID, "帮助").build()?;
    Menu::with_items(app, &[&application, &file, &edit, &view, &window, &help])
}
