//! Cross-platform local `leaf up` single-machine runtime launcher for Tauri v2 (macOS + Windows + Linux).
//!
//! Responsibilities:
//! - Preflight Node.js >= 24.15.0 before spawning the bundled runtime; report truthful detected
//!   version, platform install one-liner, and log path so the main window renders a friendly
//!   bilingual diagnostic screen instead of a blank screen or crash.
//! - Resolve the bundled `resources/runtime/` tree cleanly across macOS (.app/Contents/Resources),
//!   Windows, Linux (.deb/.AppImage), and local dev checkouts without polluting user directories.
//! - Launch `leaf up --mode local --process-model inline --host 127.0.0.1 --port 0 --json`
//!   (overridable via `LEAF_DESKTOP_GATEWAY_URL`, `LEAF_GATEWAY_HOST`, `LEAF_GATEWAY_PORT`,
//!   and `LEAF_DATA_DIR`), wait for the `leaf.ready` JSON event, wire `LEAF_GATEWAY_URL` into the
//!   sidecar, and navigate the main WebviewWindow to the full local `apps/console` interface.
//! - Coordinate bounded clean teardown (SIGTERM process group -> SIGKILL / Win32 Job Object) on exit.

use crate::platform_windows::WindowsJobObject;
use crate::sidecar::{
    build_enriched_runtime_path, format_probed_node_candidates, new_skip_missed_tick_interval,
    parse_nvm_version_tuple, ActiveChildProbe, BoundedLogLineReader, BoundedRollingLogWriter,
    HostBridgeRpcError, NodeRuntimeResolution, ProbedNodeCandidate, SidecarLifecycleCoordinator,
    SidecarSupervisor, TeardownState,
};
use crate::tray_and_hotkeys::{TrayMenuState, TRAY_ID};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use tauri::{AppHandle, Emitter, Manager, Url};
use tokio::io::BufReader;
use tokio::process::Command;
use tokio::time::{timeout, timeout_at, Duration, Instant};

pub const LOCAL_RUNTIME_BOOT_EVENT_CHANNEL: &str = "leaf-desktop://boot-status";
pub const LOCAL_RUNTIME_EXITED_EVENT_CHANNEL: &str = "leaf-desktop://runtime-exited";
pub const PREFERRED_LOCAL_GATEWAY_PORT_START: u16 = 17820;
pub const PREFERRED_LOCAL_GATEWAY_PORT_END: u16 = 17829;
pub(crate) const MIN_NODE_VERSION: (u64, u64, u64) = (24, 15, 0);

pub(crate) fn minimum_node_version() -> String {
    let (major, minor, patch) = MIN_NODE_VERSION;
    format!("{major}.{minor}.{patch}")
}

pub const DESKTOP_APP_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const DESKTOP_BUILD_SHA: &str = match option_env!("LEAF_DESKTOP_BUILD_SHA") {
    Some(s) => s,
    None => "dev",
};
pub const DESKTOP_BUILT_AT: &str = match option_env!("LEAF_DESKTOP_BUILT_AT") {
    Some(s) => s,
    None => "",
};
pub const DESKTOP_BUILD_SEQ: &str = match option_env!("LEAF_DESKTOP_BUILD_SEQ") {
    Some(s) => s,
    None => "",
};
#[cfg(target_os = "windows")]
const LOCAL_RUNTIME_STARTUP_TIMEOUT_MS: u64 = 60_000;
#[cfg(target_os = "macos")]
const LOCAL_RUNTIME_STARTUP_TIMEOUT_MS: u64 = 45_000;
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
const LOCAL_RUNTIME_STARTUP_TIMEOUT_MS: u64 = 25_000;
/// Shutdown budget passed to the in-process `leaf up` stack.  The inline runner uses this
/// budget to split its drain, abort, and SQLite close phases.  Keep the desktop host's graceful
/// wait above this value so an in-flight turn gets an AbortSignal before the process group is
/// escalated to SIGKILL.
pub const LOCAL_RUNTIME_SHUTDOWN_TIMEOUT_MS: u64 = 5_000;
const LOCAL_RUNTIME_SHUTDOWN_EXIT_MARGIN_MS: u64 = 500;
const LOCAL_RUNTIME_GRACEFUL_EXIT_TIMEOUT_MS: u64 =
    LOCAL_RUNTIME_SHUTDOWN_TIMEOUT_MS + LOCAL_RUNTIME_SHUTDOWN_EXIT_MARGIN_MS;
const LOCAL_RUNTIME_BOUNDED_GRACEFUL_EXIT_CAP_MS: u64 = LOCAL_RUNTIME_GRACEFUL_EXIT_TIMEOUT_MS;
pub const LOCAL_RUNTIME_LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;
pub const LOCAL_RUNTIME_LOG_MAX_BACKUPS: usize = 3;
#[cfg(unix)]
const STALE_ORPHAN_REAP_GRACE_MS: u64 = 1_500;
const MAX_RUNTIME_LOG_LINE_BYTES: usize = 256 * 1024;
const MAX_RECENT_STDERR_LINES: usize = 12;
pub const LOCAL_RUNTIME_RESTART_INITIAL_BACKOFF_MS: u64 = 500;
pub const LOCAL_RUNTIME_RESTART_MAX_BACKOFF_MS: u64 = 15_000;
pub const LOCAL_RUNTIME_RESTART_MAX_ATTEMPTS: u32 = 5;
pub const LOCAL_RUNTIME_STABLE_UPTIME_RESET_SECS: u64 = 30;

pub fn desktop_build_id() -> String {
    format!("{DESKTOP_APP_VERSION}+{DESKTOP_BUILD_SHA}")
}

/// Persisted Console theme/skin preference read from `<data_dir>/settings.json` (`uiPrefs`)
/// so the Tauri cold-start shell (`tauri://localhost`) paints the exact canvas palette before
/// first paint and stays in sync with the Console origin (`http://127.0.0.1:<port>`).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BootAppearance {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub theme: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skin: Option<String>,
}

/// Serializable boot & health status exposed to the Tauri boot splash/error screen.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalRuntimeBootStatus {
    pub phase: String,
    pub error_code: Option<String>,
    pub gateway_url: Option<String>,
    pub detected_node_version: Option<String>,
    pub node_binary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_source: Option<String>,
    pub required_node_version: String,
    pub install_command: String,
    pub log_path: String,
    pub detail: Option<String>,
    pub platform: String,
    pub app_version: String,
    pub build_sha: String,
    pub launch_generation: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_restarting: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restart_attempt: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_restart_attempts: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_retry_delay_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub circuit_open: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub theme: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skin: Option<String>,
}

impl LocalRuntimeBootStatus {
    pub fn with_boot_appearance(mut self, appearance: BootAppearance) -> Self {
        self.theme = appearance.theme;
        self.skin = appearance.skin;
        self
    }
}

/// Persisted PID/PGID metadata written to `<data_dir>/run/desktop-local-runtime.pid`
/// so a subsequent launch can strictly verify that the owning desktop process is gone
/// and reap any orphaned `desktop-runtime.mjs up` process left behind by a crash or `SIGKILL`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalRuntimePidRecord {
    pub desktop_pid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desktop_started_at: Option<String>,
    pub runtime_pid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_started_at: Option<String>,
    pub pgid: u32,
    pub entry_script: String,
    pub data_dir: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalRuntimePaths {
    pub runtime_root: PathBuf,
    pub entry_script: PathBuf,
    pub console_dist_dir: PathBuf,
    pub skills_dir: PathBuf,
}

/// Manages the local single-machine `leaf up` runtime child process for the Tauri desktop shell.
pub struct LocalRuntimeManager {
    resource_dir: Option<PathBuf>,
    app_handle: AppHandle,
    sidecar: Arc<SidecarSupervisor>,
    job_object: Option<WindowsJobObject>,
    lifecycle: Arc<SidecarLifecycleCoordinator>,
    state: Arc<LocalRuntimeStateCoordinator>,
    boot_lock: Arc<tokio::sync::Mutex<()>>,
    restart_tracker: Arc<Mutex<LocalRuntimeRestartTracker>>,
}

#[cfg(test)]
mod cleanup_tests;
mod diagnostics;
mod gateway;
#[cfg(test)]
mod gateway_tests;
#[cfg(test)]
mod handoff_tests;
mod launch;
mod logging;
#[cfg(test)]
mod logging_tests;
mod manager;
#[cfg(test)]
mod node_tests;
mod orphan_cleanup;
mod pid_record;
#[cfg(test)]
mod pid_tests;
mod process_identity;
mod restart;
#[cfg(test)]
mod restart_tests;
mod runtime_paths;
#[cfg(test)]
mod runtime_tests;
mod settings;
#[cfg(test)]
mod settings_tests;
mod state;
mod watcher;

pub use diagnostics::*;
pub use gateway::*;
use logging::*;
pub(crate) use manager::*;
pub(crate) use orphan_cleanup::*;
pub use pid_record::*;
pub(crate) use process_identity::*;
pub use restart::*;
pub use runtime_paths::*;
pub use settings::*;
pub(crate) use state::*;
use watcher::*;
