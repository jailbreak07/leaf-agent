//! Leaf Agent cross-platform Tauri v2 desktop host library (macOS + Windows + Linux).
//!
//! Exposes `leaf_desktop_*` commands matching
//! `HOST_BRIDGE_COMMANDS`, and `LocalRuntimeBootScreen` in
//! `apps/console/`, backed by the Node 24 `@leaf/desktop` sidecar over Unix Domain Socket
//! (macOS/Linux) or Named Pipe (Windows) plus the in-process `LocalRuntimeManager`.

mod instance;
#[cfg(target_os = "linux")]
mod linux_drop;
pub mod local_runtime;
#[cfg(any(target_os = "macos", test))]
mod macos_upgrade;
mod notification;
pub mod platform_windows;
mod power;
pub mod sidecar;
pub mod tray_and_hotkeys;

use crate::local_runtime::LocalRuntimeManager;
use crate::sidecar::{HostBridgeRpcError, SidecarSupervisor};
use crate::tray_and_hotkeys::{
    format_quit_confirmation_message, refresh_quit_menu, ActiveTaskState, GlobalHotkeyRegistration,
    QuitDecision, QuitGuardState, WindowCloseEffect, QUIT_CONFIRMATION_EVENT_CHANNEL,
    QUIT_STATUS_POLL_TIMEOUT_MS,
};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::webview::{Color, DownloadEvent, NewWindowResponse, PageLoadEvent};
use tauri::{
    Emitter, Listener, Manager, RunEvent, State, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};

// desktop-runtime.mjs reserves 5.5s for its graceful drain. Keep one second of host-side
// headroom so Rust cannot SIGKILL the Node process before that contract completes.
const EXIT_SHUTDOWN_MAX_BLOCK_MS: u64 = 6_500;
pub const EXIT_FALLBACK_PROCESS_EXIT_WAIT_MS: u64 = EXIT_SHUTDOWN_MAX_BLOCK_MS + 1_000;
const PACKAGE_UPGRADE_DRAIN_POLL_INTERVAL_MS: u64 = 1_000;
const PACKAGE_UPGRADE_DRAIN_TIMEOUT_SECS: u64 = 180;
pub const MAX_INFLIGHT_EXTERNAL_BROWSER_OPENERS: usize = 2;
pub const EXTERNAL_BROWSER_COOLDOWN_MS: u64 = 500;
pub const EXTERNAL_BROWSER_REAP_TIMEOUT_MS: u64 = 10_000;
pub const MAX_WEBVIEW_DOWNLOADS_PER_WINDOW: usize = 2;
pub const MAX_WEBVIEW_DOWNLOADS_GLOBAL: usize = 4;
pub const MAX_WEBVIEW_DOWNLOAD_BYTES: u64 = 512 * 1024 * 1024;
const WINDOWS_SAFE_NON_VERBATIM_MAX_LEN: usize = 260;
const IPC_SELFTEST_ENV_VAR: &str = "LEAF_DESKTOP_IPC_SELFTEST";
const IPC_SELFTEST_RESULT_EVENT: &str = "leaf-desktop://ipc-selftest-result";
pub const DOWNLOAD_RESULT_EVENT_CHANNEL: &str = "leaf-desktop://download-result";
pub const DEEP_LINK_EVENT_CHANNEL: &str = "leaf-desktop://deep-link";
pub const MAX_PENDING_DEEP_LINKS: usize = 16;
const BOOT_FATAL_LOG_FILENAME: &str = "boot-fatal.log";
#[cfg(any(target_os = "linux", test))]
const WEBVIEW_BOOT_INFLIGHT_FILENAME: &str = "webview-boot-inflight";
const ALLOWED_DEEP_LINK_ACTIONS: &[&str] = &[
    "open",
    "workbench",
    "issue",
    "issues",
    "onboarding",
    "oauth",
    "pair",
    "pairing",
    "settings",
];
const IPC_SELFTEST_REPORT_FILENAME: &str = "webview-acl-selftest.json";
const IPC_SELFTEST_TIMEOUT_SECS: u64 = 45;
const MAIN_WINDOW_BOUNDS_FILENAME: &str = "window-bounds.json";

const IPC_SELFTEST_SCRIPT: &str = include_str!("ipc-selftest.js");

pub struct AppState {
    // Swap the session on navigation, without waiting on disk writes in the old one.
    downloads: Mutex<Arc<DownloadStreams>>,
    webview_downloads: Mutex<WebviewDownloads>,
    pending_deep_links: Mutex<DeepLinkQueueState>,
    pub sidecar: Arc<SidecarSupervisor>,
    pub local_runtime: Arc<LocalRuntimeManager>,
    pub quit_guard: Arc<QuitGuardState>,
    pub windows_upgrade: Arc<platform_windows::WindowsUpgradeCoordinator>,
    pub package_upgrade: Arc<PackageUpgradeDrainCoordinator>,
    pub tray_available: bool,
    pub hotkey_registration: GlobalHotkeyRegistration,
}

fn desktop_commands() -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        leaf_desktop_scan_local_tools,
        leaf_desktop_get_capability_config,
        leaf_desktop_save_capability_config,
        leaf_desktop_pause_node,
        leaf_desktop_panic_stop,
        leaf_desktop_get_node_status,
        leaf_desktop_open_quick_dispatch,
        leaf_desktop_pick_workspace_directory,
        leaf_desktop_get_local_runtime_status,
        leaf_desktop_retry_local_runtime,
        leaf_desktop_confirm_quit,
        leaf_desktop_cancel_quit,
        leaf_desktop_upgrade_pending,
        leaf_desktop_restart_after_upgrade,
        leaf_desktop_save_text_file,
        leaf_desktop_send_notification,
        leaf_desktop_set_unread_count,
        leaf_desktop_focus_main_window,
        leaf_desktop_take_pending_deep_links,
    ]
}

#[path = "app/app_run.rs"]
mod app_run;
#[path = "app/browser.rs"]
mod browser;
#[cfg(test)]
#[path = "app/browser_tests.rs"]
mod browser_tests;
#[cfg(test)]
#[path = "app/capability_tests.rs"]
mod capability_tests;
#[path = "app/commands.rs"]
mod commands;
#[cfg(test)]
#[path = "app/deep_link_tests.rs"]
mod deep_link_tests;
#[path = "app/deep_links.rs"]
mod deep_links;
#[cfg(test)]
#[path = "app/download_tests.rs"]
mod download_tests;
#[path = "app/downloads.rs"]
mod downloads;
#[path = "app/file_save.rs"]
mod file_save;
#[path = "app/login_shell.rs"]
mod login_shell;
#[cfg(test)]
#[path = "app/login_shell_tests.rs"]
mod login_shell_tests;
#[path = "app/navigation.rs"]
mod navigation;
#[cfg(test)]
#[path = "app/navigation_tests.rs"]
mod navigation_tests;
#[path = "app/shutdown.rs"]
mod shutdown;
#[path = "app/startup.rs"]
mod startup;
#[cfg(test)]
#[path = "app/startup_tests.rs"]
mod startup_tests;
#[path = "app/upgrade.rs"]
mod upgrade;
#[path = "app/viewer.rs"]
mod viewer;
#[path = "app/webkit.rs"]
mod webkit;
#[path = "app/window_bounds.rs"]
mod window_bounds;
#[cfg(test)]
#[path = "app/window_tests.rs"]
mod window_tests;
#[path = "app/workspace.rs"]
mod workspace;
#[cfg(test)]
#[path = "app/workspace_tests.rs"]
mod workspace_tests;

pub use app_run::*;
pub use browser::*;
use commands::*;
pub use deep_links::*;
pub use downloads::*;
use file_save::*;
pub use login_shell::*;
pub use navigation::*;
use shutdown::*;
pub(crate) use startup::*;
pub use upgrade::*;
use viewer::*;
pub(crate) use webkit::*;
use window_bounds::*;
pub use workspace::*;
