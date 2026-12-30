//! Cross-platform Node 24 `@leaf/desktop` sidecar supervisor & JSON-RPC 2.0 local IPC client.
//!
//! - macOS / Linux: `0600` Unix Domain Socket (`<dataDir>/run/desktop-sidecar.sock` with macOS
//!   `<= 88`-byte `sun_path` fallback).
//! - Windows: Named Pipe (`\\.\pipe\leaf-desktop-sidecar-<sha256_16>`) + Win32 Job Object
//!   (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) for guaranteed zero-orphan teardown.
//! - Automatic crash recovery with bounded exponential backoff + clean shutdown teardown.

use crate::local_runtime::{
    current_platform_name, log_desktop_process_event, minimum_node_version,
    parse_node_version_output, resolve_local_data_dir, resolve_local_data_dir_with,
    resolve_local_runtime_paths, MIN_NODE_VERSION,
};
use crate::platform_windows::WindowsJobObject;
use crate::tray_and_hotkeys::{
    refresh_tray_tooltip, resolve_window_close_effect, ActiveTaskState, QUIT_STATUS_POLL_TIMEOUT_MS,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot, watch, Mutex};
use tokio::time::{sleep, timeout, timeout_at, Duration, Instant};

pub const HOST_BRIDGE_EVENT_CHANNEL: &str = "leaf-desktop://event";
pub const SIDECAR_AUTH_TOKEN_ENV_VAR: &str = "LEAF_DESKTOP_SIDECAR_AUTH_TOKEN";
pub const SIDECAR_AUTH_STDIN_FLAG: &str = "--auth-stdin";
pub const SIDECAR_PID_FILENAME: &str = "desktop-sidecar.pid";
pub const SIDECAR_AUTH_METHOD: &str = "sidecar.auth";
const SIDECAR_AUTH_TOKEN_BYTES: usize = 32;
const WINDOWS_PIPE_BOOT_SUFFIX_BYTES: usize = 8;
pub const DEFAULT_RPC_TIMEOUT_MS: u64 = 15_000;
pub const PANIC_RPC_TIMEOUT_MS: u64 = 2_500;
pub const MAX_IPC_LINE_BYTES: usize = 2 * 1024 * 1024;
#[cfg(target_os = "windows")]
const NODE_PROBE_TIMEOUT_MS: u64 = 12_000;
#[cfg(target_os = "macos")]
const NODE_PROBE_TIMEOUT_MS: u64 = 8_000;
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
const NODE_PROBE_TIMEOUT_MS: u64 = 4_000;
const MAX_NODE_CANDIDATES_TO_PROBE: usize = 48;
const MAX_VERSIONED_NODES_PER_MANAGER: usize = 8;
const INITIAL_BACKOFF_MS: u64 = 250;
const MAX_BACKOFF_MS: u64 = 5_000;
const SIDECAR_STABLE_UPTIME_RESET_SECS: u64 = 15;
#[cfg(target_os = "windows")]
const CONNECT_WAIT_TIMEOUT_MS: u64 = 25_000;
#[cfg(not(target_os = "windows"))]
const CONNECT_WAIT_TIMEOUT_MS: u64 = 8_000;
const PANIC_CONNECT_WAIT_TIMEOUT_MS: u64 = 500;
// Remote-CAS completion delivery can outlive local inference by several seconds.
// Keep the sidecar's normal graceful drain aligned with the supervisor's 30s
// pending-completion handoff window so a finished turn is not cut off mid-upload.
const SIDECAR_GRACEFUL_EXIT_TIMEOUT_MS: u64 = 30_000;
const SIDECAR_KILL_REAP_TIMEOUT_MS: u64 = 2_000;
#[cfg(unix)]
const SIDECAR_PGID_SWEEP_GRACE_MS: u64 = 150;
#[cfg(unix)]
const STALE_SIDECAR_ORPHAN_REAP_GRACE_MS: u64 = 1_500;
pub const SIDECAR_STDERR_LOG_FILENAME: &str = "sidecar-stderr.log";
pub const SIDECAR_STDERR_LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;
pub const SIDECAR_STDERR_LOG_MAX_BACKUPS: usize = 3;
pub const SIDECAR_STDERR_MAX_LINE_BYTES: usize = 64 * 1024;

/// Supervises the Node 24 `@leaf/desktop` sidecar process and multiplexes JSON-RPC 2.0 traffic
/// over Unix Domain Socket (macOS/Linux) or Named Pipe (Windows).
pub struct SidecarSupervisor {
    endpoint: SidecarEndpoint,
    resource_dir: Option<PathBuf>,
    node_runtime_cache: NodeRuntimeCache,
    local_gateway_state: Arc<std::sync::RwLock<Option<LocalGatewayBinding>>>,
    #[allow(clippy::type_complexity)]
    registered_panic_hotkey: Arc<std::sync::RwLock<Option<(Option<String>, bool)>>>,
    tray_available: Arc<std::sync::RwLock<Option<bool>>>,
    app_handle: AppHandle,
    job_object: Option<WindowsJobObject>,
    connection: Arc<Mutex<Option<ActiveConnection>>>,
    connection_state_tx: watch::Sender<u64>,
    embedded_boot: watch::Sender<Option<(u32, String)>>,
    pending: PendingMap,
    lifecycle: Arc<SidecarLifecycleCoordinator>,
    tracked_pid_file: std::sync::Mutex<Option<(PathBuf, u32)>>,
    seq: AtomicU64,
    active_task_count: AtomicUsize,
    update_drain: UpdateDrainCoordinator,
    node_paused: AtomicBool,
}

mod bridge;
mod cli_paths;
mod connection;
mod endpoint;
mod environment;
mod lifecycle;
mod logging;
mod node_cache;
mod node_discovery;
mod orphan_cleanup;
#[cfg(test)]
mod path_tests;
mod rpc;
mod supervisor;
mod system_paths;
mod termination;
mod transport;
mod version_managers;

pub(crate) use cli_paths::*;
pub(crate) use connection::*;
pub use endpoint::*;
pub(crate) use environment::*;
pub use lifecycle::*;
pub(crate) use logging::*;
pub(crate) use node_cache::*;
pub(crate) use node_discovery::*;
pub use orphan_cleanup::*;
pub(crate) use system_paths::*;
pub(crate) use termination::*;
pub(crate) use transport::*;
use version_managers::*;
