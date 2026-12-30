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

pub fn current_platform_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

pub fn default_node_install_command_for(platform: &str) -> &'static str {
    match platform {
        "macos" => "brew install node@24",
        "windows" => "winget install OpenJS.NodeJS.LTS",
        _ => "fnm install 24 && fnm default 24",
    }
}

// Node reports the address inline, e.g. "listen EACCES: permission denied ::1:17820".
// Ignore unrelated access errors (files, pipes, privileged ports and stack frames).
fn is_nonprivileged_listen_denied(lower: &str) -> bool {
    lower.lines().any(|line| {
        let Some((_, message)) = line.split_once("listen eacces:") else {
            return false;
        };
        let message = message.trim_start();
        // leaf up --json wraps the same message in a cli.fatal error string.
        let endpoint = message
            .strip_prefix("permission denied ")
            .unwrap_or(message)
            .trim_start()
            .split([' ', '\t', '"'])
            .next()
            .unwrap_or_default();
        let Some((host, port)) = endpoint.rsplit_once(':') else {
            return false;
        };
        let host = host.trim_start_matches('[').trim_end_matches(']');
        (host == "localhost" || host.parse::<IpAddr>().is_ok())
            && matches!(port.parse::<u16>(), Ok(1024..))
    })
}

fn unwrap_cli_json_error_line(line: &str) -> String {
    let line_no_cr = line.strip_suffix('\r').unwrap_or(line);
    let trimmed = line_no_cr.trim();
    if trimmed.is_empty() || !trimmed.ends_with('}') {
        return line_no_cr.to_string();
    }
    let Some(brace_idx) = line_no_cr.find('{') else {
        return line_no_cr.to_string();
    };
    let candidate = line_no_cr[brace_idx..].trim();
    if let Ok(val) = serde_json::from_str::<Value>(candidate) {
        let is_cli_err = matches!(
            val.get("event").and_then(Value::as_str),
            Some("cli.fatal" | "cli.error")
        );
        if is_cli_err {
            if let Some(err_msg) = val
                .get("error")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let prefix = &line_no_cr[..brace_idx];
                return if prefix.trim().is_empty() {
                    err_msg.to_string()
                } else {
                    format!("{prefix}{err_msg}")
                };
            }
        }
    }
    line_no_cr.to_string()
}

pub(crate) fn unwrap_cli_json_error_stderr(stderr_tail: &str) -> String {
    let trimmed = stderr_tail.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    trimmed
        .lines()
        .map(unwrap_cli_json_error_line)
        .collect::<Vec<_>>()
        .join("\n")
}

/// Classifies local runtime startup stderr output into truthful, actionable error codes so
/// IPC conflicts (`ipc_in_use`) or port conflicts (`port_in_use`) are never misdiagnosed as
/// missing Node.js installations.
pub fn classify_local_runtime_boot_error(stderr_tail: &str) -> (&'static str, String) {
    let cleaned = unwrap_cli_json_error_stderr(stderr_tail);
    let trimmed = cleaned.trim();
    let lower = trimmed.to_ascii_lowercase();
    let has_in_use = lower.contains("already in use") || lower.contains("eaddrinuse");
    let mentions_ipc_endpoint = lower.contains("kernel.sock")
        || lower.contains(r"\\.\pipe\")
        || lower.contains("//./pipe/")
        || lower.contains("named pipe");
    if lower.contains("already running in")
        || lower.contains("ipc endpoint already in use")
        || lower.contains("already in use by a live server")
        || lower.contains("state db already in use")
        || (mentions_ipc_endpoint && has_in_use)
    {
        return (
            "ipc_in_use",
            format!(
                "检测到另一个 Leaf Agent 或终端 leaf up 实例正在使用同一数据目录，请先停止该实例后点击重试。\n{trimmed}"
            ),
        );
    }
    if is_nonprivileged_listen_denied(&lower) {
        return (
            "port_in_use",
            format!(
                "本地服务端口被占用或被系统保留（例如 Windows 上的 Hyper-V），请改用空闲端口后重试。\n{trimmed}"
            ),
        );
    }
    if has_in_use {
        return (
            "port_in_use",
            format!("本地服务监听端口已被占用，请释放端口后重试。\n{trimmed}"),
        );
    }
    if trimmed.is_empty() {
        (
            "boot_failed",
            "本地 Leaf Agent 服务在就绪前意外退出，请查看日志文件。".to_string(),
        )
    } else {
        (
            "boot_failed",
            format!("本地 Leaf Agent 启动失败：{trimmed}"),
        )
    }
}

pub fn parse_node_version_output(stdout: &str) -> Option<(u64, u64, u64)> {
    let first_line = stdout.lines().map(str::trim).find(|l| !l.is_empty())?;
    parse_nvm_version_tuple(first_line)
}

pub(crate) fn format_node_too_old_detail(version: &str, probed: &[ProbedNodeCandidate]) -> String {
    let summary = format_probed_node_candidates(probed);
    format!(
        "检测到本机最高 Node.js 版本为 {version}，低于要求（已探测：{summary}），Leaf Agent 需要 Node.js >= {}。",
        minimum_node_version()
    )
}

pub fn resolve_local_data_dir_with(
    explicit_data_dir: Option<&str>,
    local_app_data: Option<&str>,
    xdg_data_home: Option<&str>,
    home_dir: Option<&str>,
    platform: &str,
) -> PathBuf {
    if let Some(raw) = explicit_data_dir.map(str::trim).filter(|s| !s.is_empty()) {
        return PathBuf::from(raw);
    }
    if platform == "windows" {
        if let Some(lad) = local_app_data.map(str::trim).filter(|s| !s.is_empty()) {
            return PathBuf::from(lad).join("leaf");
        }
        if let Some(home) = home_dir.map(str::trim).filter(|s| !s.is_empty()) {
            return PathBuf::from(home)
                .join("AppData")
                .join("Local")
                .join("leaf");
        }
        return PathBuf::from(".leaf");
    }
    if platform == "linux" {
        if let Some(xdg) = xdg_data_home
            .map(str::trim)
            .filter(|s| !s.is_empty() && (s.starts_with('/') || Path::new(s).is_absolute()))
        {
            return PathBuf::from(xdg).join("leaf");
        }
    }
    if platform == "macos" {
        if let Some(xdg) = xdg_data_home
            .map(str::trim)
            .filter(|s| !s.is_empty() && (s.starts_with('/') || Path::new(s).is_absolute()))
        {
            let xdg_leaf = PathBuf::from(xdg).join("leaf");
            let legacy_leaf = home_dir
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|home| PathBuf::from(home).join(".leaf"));
            let legacy_exists = legacy_leaf.as_ref().is_some_and(|p| p.exists());
            if xdg_leaf.exists() || !legacy_exists {
                return xdg_leaf;
            }
            if let Some(legacy) = legacy_leaf {
                return legacy;
            }
        }
    }
    if let Some(home) = home_dir.map(str::trim).filter(|s| !s.is_empty()) {
        return PathBuf::from(home).join(".leaf");
    }
    PathBuf::from(".leaf")
}

pub(crate) fn resolve_local_data_dir() -> PathBuf {
    std::env::var("LEAF_DATA_DIR")
        .ok()
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(default_data_dir)
}

pub(crate) fn default_data_dir() -> PathBuf {
    let local_app_data = std::env::var("LOCALAPPDATA").ok();
    let xdg_data_home = std::env::var("XDG_DATA_HOME").ok();
    let home = if cfg!(target_os = "windows") {
        std::env::var("USERPROFILE")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| std::env::var("HOME").ok().filter(|s| !s.trim().is_empty()))
    } else {
        std::env::var("HOME")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                std::env::var("USERPROFILE")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
            })
    };
    resolve_local_data_dir_with(
        None,
        local_app_data.as_deref(),
        xdg_data_home.as_deref(),
        home.as_deref(),
        current_platform_name(),
    )
}

pub fn resolve_local_runtime_log_path(data_dir: &Path) -> PathBuf {
    data_dir.join("logs").join("desktop-local-runtime.log")
}

pub fn resolve_local_runtime_pid_path(data_dir: &Path) -> PathBuf {
    data_dir.join("run").join("desktop-local-runtime.pid")
}

pub fn resolve_desktop_port_path(data_dir: &Path) -> PathBuf {
    data_dir.join("desktop-port")
}

pub fn resolve_desktop_lan_bind_path(data_dir: &Path) -> PathBuf {
    data_dir.join("desktop-lan-bind.json")
}

pub fn resolve_desktop_lan_auth_passphrase_path(data_dir: &Path) -> PathBuf {
    data_dir.join("desktop-lan-auth-passphrase")
}

pub fn normalize_boot_theme(raw: Option<&str>) -> Option<String> {
    match raw.map(str::trim) {
        Some(t @ ("system" | "light" | "dark")) => Some(t.to_string()),
        _ => None,
    }
}

pub fn normalize_boot_skin(raw: Option<&str>) -> Option<String> {
    match raw.map(str::trim) {
        Some(s @ ("estuary" | "linen" | "slate" | "iris")) => Some(s.to_string()),
        _ => None,
    }
}

pub fn resolve_local_settings_path_with(
    data_dir: &Path,
    explicit_data_dir: Option<&str>,
    explicit_settings_path: Option<&str>,
) -> PathBuf {
    let has_explicit_data_dir = explicit_data_dir
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());
    if !has_explicit_data_dir {
        if let Some(raw) = explicit_settings_path
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return PathBuf::from(raw);
        }
    }
    data_dir.join("settings.json")
}

pub fn resolve_local_settings_path(data_dir: &Path) -> PathBuf {
    let explicit_data_dir = std::env::var("LEAF_DATA_DIR").ok();
    let explicit_settings_path = std::env::var("LEAF_SETTINGS_PATH").ok();
    resolve_local_settings_path_with(
        data_dir,
        explicit_data_dir.as_deref(),
        explicit_settings_path.as_deref(),
    )
}

pub fn parse_boot_appearance_from_settings_json(raw: &str) -> BootAppearance {
    let Ok(val) = serde_json::from_str::<Value>(raw.trim()) else {
        return BootAppearance::default();
    };
    let Some(prefs) = val.get("uiPrefs").and_then(Value::as_object) else {
        return BootAppearance::default();
    };
    BootAppearance {
        theme: normalize_boot_theme(prefs.get("theme").and_then(Value::as_str)),
        skin: normalize_boot_skin(prefs.get("skin").and_then(Value::as_str)),
    }
}

pub fn read_persisted_boot_appearance_from_path(settings_path: &Path) -> BootAppearance {
    let Ok(raw) = std::fs::read_to_string(settings_path) else {
        return BootAppearance::default();
    };
    parse_boot_appearance_from_settings_json(&raw)
}

pub fn read_persisted_boot_appearance_for_data_dir(data_dir: &Path) -> BootAppearance {
    read_persisted_boot_appearance_from_path(&resolve_local_settings_path(data_dir))
}

pub fn read_persisted_boot_appearance() -> BootAppearance {
    let data_dir = resolve_local_data_dir();
    read_persisted_boot_appearance_for_data_dir(&data_dir)
}

/// Resolve the Console canvas color without running external tools. Explicit preferences
/// take precedence over the window theme. Use the light palette if no theme is available.
pub fn boot_window_background_rgb(
    appearance: &BootAppearance,
    native_theme: Option<tauri::Theme>,
) -> (u8, u8, u8) {
    let is_dark = match appearance.theme.as_deref() {
        Some("dark") => true,
        Some("light") => false,
        _ => matches!(native_theme, Some(tauri::Theme::Dark)),
    };
    match (appearance.skin.as_deref(), is_dark) {
        (Some("linen"), false) => (242, 239, 233),
        (Some("linen"), true) => (21, 20, 19),
        (Some("slate"), false) => (243, 244, 246),
        (Some("slate"), true) => (19, 20, 22),
        (Some("iris"), false) => (239, 241, 246),
        (Some("iris"), true) => (23, 26, 33),
        (_, false) => (242, 245, 243),
        (_, true) => (20, 23, 23),
    }
}

/// Builds a synchronous pre-DOM script injected via `WebviewWindowBuilder::initialization_script`
/// so `tauri://localhost` (and fallback Console origins with empty `localStorage`) paint the
/// persisted theme/skin on Frame 0 before any CSS/JS executes.
pub fn build_boot_appearance_init_script(appearance: &BootAppearance) -> Option<String> {
    let theme = normalize_boot_theme(appearance.theme.as_deref());
    let skin = normalize_boot_skin(appearance.skin.as_deref());
    if theme.is_none() && skin.is_none() {
        return None;
    }
    let sanitized = BootAppearance { theme, skin };
    let json = serde_json::to_string(&sanitized).ok()?;
    Some(format!("window.__LEAF_BOOT_APPEARANCE__={json};"))
}

pub fn is_loopback_bind_host(host: &str) -> bool {
    let normalized = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    normalized == "127.0.0.1"
        || normalized == "::1"
        || normalized == "localhost"
        || normalized.starts_with("127.")
}

fn is_truthy_env_flag(raw: Option<&str>) -> bool {
    raw.map(|s| {
        let lower = s.trim().to_ascii_lowercase();
        lower == "1" || lower == "true" || lower == "yes"
    })
    .unwrap_or(false)
}

pub fn read_persisted_lan_bind_enabled(data_dir: &Path) -> bool {
    let Ok(raw) = std::fs::read_to_string(resolve_desktop_lan_bind_path(data_dir)) else {
        return false;
    };
    serde_json::from_str::<Value>(raw.trim())
        .ok()
        .and_then(|v| v.get("enabled").and_then(Value::as_bool))
        .unwrap_or(false)
}

pub fn read_persisted_lan_auth_passphrase(data_dir: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(resolve_desktop_lan_auth_passphrase_path(data_dir)).ok()?;
    let trimmed = raw.trim();
    if trimmed.len() >= 16 {
        Some(trimmed.to_string())
    } else {
        None
    }
}

/// Resolves the effective Gateway bind host and auth passphrase for local desktop runtime.
/// Security invariant:
/// - Defaults to loopback `127.0.0.1`.
/// - Opt-in LAN exposure (`LEAF_DESKTOP_LAN_PAIRING=1`, `<data_dir>/desktop-lan-bind.json`,
///   or explicit non-loopback `LEAF_GATEWAY_HOST`) is ONLY allowed when an authentication
///   passphrase is configured (`LEAF_AUTH_PASSPHRASE` or `<data_dir>/desktop-lan-auth-passphrase`
///   with >= 16 chars). Otherwise fails closed back to `127.0.0.1` so Gateway is never exposed
///   unauthenticated on `0.0.0.0`.
pub fn resolve_local_gateway_lan_bind_policy(
    host_env: Option<&str>,
    lan_pairing_env: Option<&str>,
    auth_passphrase_env: Option<&str>,
    data_dir: &Path,
) -> (String, Option<String>, bool) {
    let explicit_host = host_env
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let lan_requested =
        is_truthy_env_flag(lan_pairing_env) || read_persisted_lan_bind_enabled(data_dir);
    let candidate_host = explicit_host.unwrap_or_else(|| {
        if lan_requested {
            "0.0.0.0".to_string()
        } else {
            "127.0.0.1".to_string()
        }
    });
    let env_passphrase = auth_passphrase_env
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    if is_loopback_bind_host(&candidate_host) {
        return (candidate_host, env_passphrase, false);
    }

    let effective_passphrase =
        env_passphrase.or_else(|| read_persisted_lan_auth_passphrase(data_dir));
    match effective_passphrase {
        Some(pass) => (candidate_host, Some(pass), true),
        None => ("127.0.0.1".to_string(), None, false),
    }
}

pub fn read_persisted_desktop_port(data_dir: &Path) -> Option<u16> {
    let raw = std::fs::read_to_string(resolve_desktop_port_path(data_dir)).ok()?;
    let port = raw.trim().parse::<u16>().ok()?;
    if port >= 1024 {
        Some(port)
    } else {
        None
    }
}

pub(crate) fn ensure_private_state_parent_dir(path: &Path) -> std::io::Result<&Path> {
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    let parent = path.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    std::fs::create_dir_all(parent)?;
    #[cfg(unix)]
    let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
    Ok(parent)
}

pub(crate) fn write_private_state_file(path: &Path, contents: &str) -> std::io::Result<()> {
    use std::io::Write;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    let parent = ensure_private_state_parent_dir(path)?;

    // Create an exclusive sibling (0600 on Unix) and remove it on any error before persist.
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    #[cfg(unix)]
    tmp.as_file()
        .set_permissions(std::fs::Permissions::from_mode(0o600))?;
    tmp.write_all(contents.as_bytes())?;
    tmp.as_file().sync_all()?;
    tmp.persist(path)?;
    Ok(())
}

pub fn write_persisted_desktop_port(data_dir: &Path, port: u16) -> std::io::Result<()> {
    if port < 1024 {
        return Ok(());
    }
    write_private_state_file(&resolve_desktop_port_path(data_dir), &format!("{port}\n"))
}

/// Persists `ready_port` to `<dataDir>/desktop-port` ONLY when no valid port is persisted yet
/// and the launch did not explicitly request ephemeral port `0`.
///
/// Never overwrites an existing persisted `desktop-port` when a transient conflict forces
/// fallback to another port, so the next restart returns to the original WebView Origin and
/// preserves all `localStorage` drafts, attachments, and layout preferences.
pub fn persist_desktop_port_if_unset(
    data_dir: &Path,
    ready_port: u16,
    explicit_port_env: Option<&str>,
) -> std::io::Result<bool> {
    if ready_port < 1024 {
        return Ok(false);
    }
    let explicitly_zero = explicit_port_env.map(str::trim).is_some_and(|v| v == "0");
    if explicitly_zero {
        return Ok(false);
    }
    if read_persisted_desktop_port(data_dir).is_some() {
        return Ok(false);
    }
    write_persisted_desktop_port(data_dir, ready_port)?;
    Ok(true)
}

fn is_loopback_port_available(host: &str, port: u16) -> bool {
    use socket2::{Domain, Socket, Type};
    use std::net::ToSocketAddrs;

    let trimmed = host.trim();
    let bind_host = if trimmed.eq_ignore_ascii_case("localhost") {
        "127.0.0.1"
    } else if trimmed.starts_with('[') && trimmed.ends_with(']') && trimmed.len() > 2 {
        &trimmed[1..trimmed.len() - 1]
    } else if trimmed.contains('[') || trimmed.contains(']') {
        return false;
    } else {
        trimmed
    };
    if bind_host.is_empty() {
        return false;
    }
    // Avoid std::net::TcpListener::bind (which enables SO_REUSEADDR on Unix and
    // lets 127.0.0.1:<port> bind on macOS even while 0.0.0.0:<port> is listening).
    // On Windows, SO_EXCLUSIVEADDRUSE must precede bind for the same reason.
    (bind_host, port).to_socket_addrs().is_ok_and(|mut addrs| {
        addrs.any(|addr| {
            // The probe socket must be dropped before checking the corresponding wildcard
            // address. On Windows, an existing default wildcard listener can coexist with an
            // exclusive bind to 127.0.0.1/[::1], so the specific-address probe alone is not
            // sufficient to detect the conflict.
            let specific_probe_ok = Socket::new(Domain::for_address(addr), Type::STREAM, None)
                .and_then(|socket| {
                    #[cfg(windows)]
                    socket.set_exclusive_address(true)?;
                    socket.bind(&addr.into())?;
                    #[cfg(windows)]
                    if addr.ip().is_unspecified() {
                        // Never call listen() on a non-loopback wildcard on Windows. Winsock's
                        // firewall authorization layer can show a desktop prompt for it.
                        return Ok(());
                    }
                    socket.listen(1)
                })
                .is_ok();
            if !specific_probe_ok {
                return false;
            }

            #[cfg(windows)]
            if port != 0 && !addr.ip().is_unspecified() {
                use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};

                let wildcard_ip = if addr.is_ipv4() {
                    IpAddr::V4(Ipv4Addr::UNSPECIFIED)
                } else {
                    IpAddr::V6(Ipv6Addr::UNSPECIFIED)
                };
                let wildcard = SocketAddr::new(wildcard_ip, port);
                // Bind only for the wildcard probe. In particular, do not listen() here on
                // Windows because a non-loopback wildcard listener can trigger a firewall
                // authorization dialog during desktop cold start.
                return Socket::new(Domain::for_address(wildcard), Type::STREAM, None)
                    .and_then(|socket| {
                        socket.set_exclusive_address(true)?;
                        socket.bind(&wildcard.into())
                    })
                    .is_ok();
            }

            true
        })
    })
}

/// Selects a deterministic, stable local Gateway port so browser `localStorage` (theme, drafts,
/// starred issues, unread position) survives desktop restarts:
///   1. Honors explicit `LEAF_GATEWAY_PORT` when valid.
///   2. Reuses `<dataDir>/desktop-port` if still free on loopback.
///   3. Probes preferred range `17820..=17829` for the first free port.
///   4. Falls back to ephemeral `0` only if all 10 preferred ports are occupied.
pub fn select_stable_local_gateway_port_with_probe<F>(
    data_dir: &Path,
    port_env: Option<&str>,
    mut is_available: F,
) -> u16
where
    F: FnMut(u16) -> bool,
{
    if let Some(explicit_port) = port_env
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| s.parse::<u16>().ok())
    {
        return explicit_port;
    }
    let saved_port = read_persisted_desktop_port(data_dir);
    if let Some(saved) = saved_port {
        if is_available(saved) {
            return saved;
        }
    }
    for candidate in PREFERRED_LOCAL_GATEWAY_PORT_START..=PREFERRED_LOCAL_GATEWAY_PORT_END {
        if Some(candidate) == saved_port {
            continue;
        }
        if is_available(candidate) {
            return candidate;
        }
    }
    0
}

pub fn resolve_local_gateway_bind_for_data_dir(
    host_env: Option<&str>,
    port_env: Option<&str>,
    data_dir: &Path,
) -> (String, String) {
    let host = host_env
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("127.0.0.1")
        .to_string();
    let port = select_stable_local_gateway_port_with_probe(data_dir, port_env, |candidate| {
        is_loopback_port_available(&host, candidate)
    });
    (host, port.to_string())
}

pub fn parse_local_runtime_pid_file(contents: &str) -> Option<LocalRuntimePidRecord> {
    let trimmed = contents.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed: LocalRuntimePidRecord = serde_json::from_str(trimmed).ok()?;
    if parsed.desktop_pid <= 1 || parsed.runtime_pid <= 1 {
        return None;
    }
    Some(parsed)
}

pub fn write_local_runtime_pid_file(
    pid_path: &Path,
    record: &LocalRuntimePidRecord,
) -> std::io::Result<()> {
    let payload = serde_json::to_string_pretty(record)
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
    write_private_state_file(pid_path, &format!("{payload}\n"))
}

pub fn remove_local_runtime_pid_file_if_matches(
    pid_path: &Path,
    expected_runtime_pid: Option<u32>,
) {
    let Ok(contents) = std::fs::read_to_string(pid_path) else {
        return;
    };
    let should_remove = match expected_runtime_pid {
        None => true,
        Some(target) => match parse_local_runtime_pid_file(&contents) {
            Some(rec) => rec.runtime_pid == target,
            None => true,
        },
    };
    if should_remove {
        let _ = std::fs::remove_file(pid_path);
    }
}

fn is_leaf_entry_token(token: &str) -> bool {
    let cleaned = token.trim().trim_matches('"').trim_matches('\'');
    let normalized = cleaned.replace('\\', "/");
    normalized == "desktop-runtime.mjs"
        || normalized.ends_with("/desktop-runtime.mjs")
        || normalized == "leaf.mjs"
        || normalized.ends_with("/leaf.mjs")
        || normalized == "packages/cli/dist/leaf.js"
        || normalized.ends_with("/packages/cli/dist/leaf.js")
}

pub(crate) fn is_node_executable_token(token: &str) -> bool {
    let cleaned = token.trim().trim_matches('"').trim_matches('\'');
    let normalized = cleaned.replace('\\', "/");
    let basename = normalized.rsplit('/').next().unwrap_or("");
    matches!(
        basename.to_ascii_lowercase().as_str(),
        "node" | "nodejs" | "node.exe"
    )
}

pub(crate) fn has_flag_value(tokens: &[&str], flag: &str, expected: &str) -> bool {
    let inline_form = format!("{flag}={expected}");
    for (idx, tok) in tokens.iter().enumerate() {
        if *tok == inline_form {
            return true;
        }
        if *tok == flag && tokens.get(idx + 1).copied() == Some(expected) {
            return true;
        }
    }
    false
}

pub(crate) fn normalize_path_for_compare(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"').trim_matches('\'');
    let replaced = trimmed.replace('\\', "/");
    if replaced.len() > 1 {
        replaced.trim_end_matches('/').to_string()
    } else {
        replaced
    }
}

/// Extracts a specific environment variable value from Linux `/proc/<pid>/environ` bytes
/// (NUL-separated `KEY=VALUE` entries).
pub fn extract_proc_environ_var(environ_bytes: &[u8], key: &str) -> Option<String> {
    let prefix = format!("{key}=");
    for entry in environ_bytes.split(|b| *b == 0) {
        if entry.is_empty() {
            continue;
        }
        let text = String::from_utf8_lossy(entry);
        if let Some(value) = text.strip_prefix(&prefix) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

/// Extracts the entry script token from a strictly verified Leaf Agent local inline
/// runtime command line (`node .../desktop-runtime.mjs up --mode local --process-model inline ...`).
pub fn extract_verified_leaf_runtime_entry_script(cmdline: &str) -> Option<String> {
    let trimmed = cmdline.trim();
    if trimmed.is_empty() {
        return None;
    }

    // Linux `/proc/<pid>/cmdline` format: NUL-separated exact argv tokens.
    if cmdline.contains('\0') {
        let tokens: Vec<&str> = cmdline.split('\0').filter(|s| !s.is_empty()).collect();
        if tokens.len() < 3 {
            return None;
        }
        if !is_node_executable_token(tokens[0]) {
            return None;
        }
        if !is_leaf_entry_token(tokens[1]) {
            return None;
        }
        if tokens[2] != "up" {
            return None;
        }
        let flags = &tokens[3..];
        if has_flag_value(flags, "--mode", "local")
            && has_flag_value(flags, "--process-model", "inline")
        {
            return Some(tokens[1].to_string());
        }
        return None;
    }

    // macOS / BSD `ps -ww -p <pid> -o command=` format: space-joined argv (paths may contain spaces).
    let (prefix, tail) = trimmed.split_once(" up ")?;
    let prefix_trimmed = prefix.trim();
    let script_part = if let Some(rest) = prefix_trimmed.strip_prefix("node ") {
        rest.trim()
    } else if let Some(rest) = prefix_trimmed.strip_prefix("nodejs ") {
        rest.trim()
    } else if let Some(idx) = prefix_trimmed.find("/node ") {
        let before_node = &prefix_trimmed[..idx];
        if !before_node.starts_with('/') || before_node.contains(" -") {
            return None;
        }
        prefix_trimmed[idx + "/node ".len()..].trim()
    } else {
        let idx = prefix_trimmed.find("/nodejs ")?;
        let before_node = &prefix_trimmed[..idx];
        if !before_node.starts_with('/') || before_node.contains(" -") {
            return None;
        }
        prefix_trimmed[idx + "/nodejs ".len()..].trim()
    };

    if !is_leaf_entry_token(script_part) {
        return None;
    }

    let tail_tokens: Vec<&str> = tail.split_whitespace().collect();
    if has_flag_value(&tail_tokens, "--mode", "local")
        && has_flag_value(&tail_tokens, "--process-model", "inline")
    {
        Some(script_part.to_string())
    } else {
        None
    }
}

/// Keep the complete mount parent and bundled entry. Only the mount UUID
/// may vary, and only for the two packaged Leaf entry points.
#[cfg(any(target_os = "macos", test))]
fn translocated_entry(path: &str) -> Option<(&str, &str)> {
    let path = path.strip_prefix("/private").unwrap_or(path);
    let (parent, mounted) = path
        .strip_prefix("/var/folders/")?
        .split_once("/AppTranslocation/")?;
    let parts: Vec<_> = parent.split('/').collect();
    if !matches!(parts.as_slice(), [_, _, "T"])
        || parts
            .iter()
            .any(|p| p.is_empty() || !p.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'))
    {
        return None;
    }
    let (uuid, suffix) = mounted.split_once('/')?;
    if uuid.len() != 36
        || !uuid.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
    {
        return None;
    }
    let entry = suffix.strip_prefix("d/Leaf Agent.app/Contents/Resources/resources/runtime/")?;
    matches!(
        entry,
        "bin/desktop-runtime.mjs" | "bin/leaf.mjs" | "packages/cli/dist/leaf.js"
    )
    .then_some((parent, entry))
}

/// ps flattens argv and cannot prove the data directory. For a changed
/// mount require independent kernel argv and environment from one snapshot.
#[cfg(any(target_os = "macos", test))]
fn translocated_snapshot_matches(bytes: &[u8], live: &str, data_dir: &str) -> bool {
    let Some(count) = bytes.get(..4) else {
        return false;
    };
    let argc = i32::from_ne_bytes(count.try_into().unwrap());
    if !(3..=128).contains(&argc) {
        return false;
    }
    // KERN_PROCARGS2: argc, executable path, NUL padding, argv, environment.
    let rest = &bytes[4..];
    let Some(end) = rest.iter().position(|&b| b == 0) else {
        return false;
    };
    let rest = &rest[end..];
    let Some(start) = rest.iter().position(|&b| b != 0) else {
        return false;
    };
    let args = &rest[start..];
    let Some((end, _)) = args
        .iter()
        .enumerate()
        .filter(|(_, b)| **b == 0)
        .nth(argc as usize - 1)
    else {
        return false;
    };
    let Ok(cmd) = std::str::from_utf8(&args[..=end]) else {
        return false;
    };
    extract_verified_leaf_runtime_entry_script(cmd).as_deref() == Some(live)
        && extract_proc_environ_var(&args[end + 1..], "LEAF_DATA_DIR").as_deref() == Some(data_dir)
}

#[cfg(target_os = "macos")]
fn verified_translocation(record: &LocalRuntimePidRecord, live: &str) -> bool {
    extern "C" {
        fn getpgid(pid: i32) -> i32;
        fn sysctl(
            name: *mut i32,
            len: u32,
            out: *mut u8,
            size: *mut usize,
            new: *mut u8,
            new_len: usize,
        ) -> i32;
    }
    let Some(identity) = translocated_entry(live) else {
        return false;
    };
    let Ok(pid) = i32::try_from(record.runtime_pid) else {
        return false;
    };
    if pid <= 1
        || record.pgid != record.runtime_pid
        || translocated_entry(&record.entry_script) != Some(identity)
        || unsafe { getpgid(pid) } != pid
    {
        return false;
    }
    const CTL_KERN: i32 = 1;
    const KERN_PROCARGS2: i32 = 49;
    let mut mib = [CTL_KERN, KERN_PROCARGS2, pid];
    let mut bytes = vec![0u8; 1024 * 1024];
    let mut size = bytes.len();
    // SAFETY: three MIB components, writable bounded buffer, read-only query.
    let rc = unsafe {
        sysctl(
            mib.as_mut_ptr(),
            3,
            bytes.as_mut_ptr(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    rc == 0
        && size <= bytes.len()
        && translocated_snapshot_matches(&bytes[..size], live, &record.data_dir)
}

/// Strictly verifies that a live process matches the persisted PID record's `entry_script`,
/// the current `expected_data_dir`, and (when available via `/proc/<pid>/environ`) the
/// live process's `LEAF_DATA_DIR` environment variable.
pub fn is_verified_stale_leaf_runtime_match(
    record: &LocalRuntimePidRecord,
    expected_data_dir: &Path,
    live_cmdline: &str,
    live_leaf_data_dir_env: Option<&str>,
) -> bool {
    let Some(live_entry) = extract_verified_leaf_runtime_entry_script(live_cmdline) else {
        return false;
    };
    if record.entry_script.trim().is_empty() || record.data_dir.trim().is_empty() {
        return false;
    }
    if normalize_path_for_compare(&live_entry) != normalize_path_for_compare(&record.entry_script) {
        #[cfg(target_os = "macos")]
        if !verified_translocation(record, &live_entry) {
            return false;
        }
        #[cfg(not(target_os = "macos"))]
        return false;
    }
    let expected_dir = normalize_path_for_compare(&expected_data_dir.to_string_lossy());
    if expected_dir.is_empty() || normalize_path_for_compare(&record.data_dir) != expected_dir {
        return false;
    }
    if let Some(env_dir) = live_leaf_data_dir_env {
        if normalize_path_for_compare(env_dir) != expected_dir {
            return false;
        }
    }
    true
}

#[cfg(unix)]
fn unix_proc_is_zombie(pid: u32) -> bool {
    let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
        return false;
    };
    let Some(rparen) = stat.rfind(')') else {
        return false;
    };
    matches!(
        stat[rparen + 1..].trim_start().chars().next(),
        Some('Z' | 'X' | 'x')
    )
}

#[cfg(any(unix, test))]
pub(crate) fn parse_linux_proc_stat_start_ticks(stat: &str) -> Option<u64> {
    let rparen = stat.rfind(')')?;
    let rest = stat.get(rparen + 1..)?.trim_start();
    let mut fields = rest.split_ascii_whitespace();
    let state = fields.next()?;
    if matches!(state, "Z" | "X" | "x") {
        return None;
    }
    // Field 3 (`state`) was consumed above; field 22 (`starttime`) is 19 fields later (index 18).
    fields.nth(18)?.parse::<u64>().ok()
}

#[cfg(any(unix, test))]
pub(crate) fn format_linux_start_fingerprint(boot_id: Option<&str>, start_ticks: u64) -> String {
    match boot_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(boot) => format!("linux:{boot}:{start_ticks}"),
        None => format!("linux:{start_ticks}"),
    }
}

#[cfg(any(all(unix, not(target_os = "linux")), test))]
pub(crate) fn parse_unix_ps_lstart_output(output: &str) -> Option<String> {
    let line = output
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    let tokens: Vec<&str> = line.split_whitespace().collect();
    if tokens.len() < 4 {
        return None;
    }
    Some(format!("ps-lstart:{}", tokens.join(" ")))
}

#[cfg(unix)]
fn linux_boot_id() -> Option<&'static str> {
    static BOOT_ID: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    BOOT_ID
        .get_or_init(|| {
            let raw = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        })
        .as_deref()
}

/// Captures a stable Unix process start-time fingerprint to guard against PID reuse:
/// - Linux: `/proc/<pid>/stat` field 22 (`starttime` ticks since boot), qualified with kernel `boot_id`.
/// - macOS / BSD: `LC_ALL=C TZ=UTC ps -p <pid> -o lstart=` (whitespace-normalized UTC start time).
#[cfg(unix)]
pub(crate) fn read_unix_process_start_time(pid: u32) -> Option<String> {
    if pid <= 1 {
        return None;
    }
    #[cfg(target_os = "linux")]
    {
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        let ticks = parse_linux_proc_stat_start_ticks(&stat)?;
        Some(format_linux_start_fingerprint(linux_boot_id(), ticks))
    }
    #[cfg(not(target_os = "linux"))]
    {
        if let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) {
            let ticks = parse_linux_proc_stat_start_ticks(&stat)?;
            return Some(format_linux_start_fingerprint(linux_boot_id(), ticks));
        }
        let output = std::process::Command::new("ps")
            .args(["-p", &pid.to_string(), "-o", "lstart="])
            .env("LC_ALL", "C")
            .env("TZ", "UTC")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        parse_unix_ps_lstart_output(&String::from_utf8_lossy(&output.stdout))
    }
}

pub(crate) fn process_start_time_for_pid(pid: u32) -> Option<String> {
    #[cfg(unix)]
    {
        read_unix_process_start_time(pid)
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        None
    }
}

pub(crate) fn current_process_start_time() -> Option<String> {
    process_start_time_for_pid(std::process::id())
}

#[cfg(any(unix, test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum UnixOwnerStatus {
    Dead,
    Alive,
    PidReused,
}

#[cfg(any(unix, test))]
pub(crate) fn classify_unix_owner_status(
    pid_alive: bool,
    recorded_started_at: Option<&str>,
    live_started_at: Option<&str>,
) -> UnixOwnerStatus {
    if !pid_alive {
        return UnixOwnerStatus::Dead;
    }
    let Some(recorded) = recorded_started_at
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        // Legacy PID file without `desktopStartedAt`: remain conservative when PID is alive.
        return UnixOwnerStatus::Alive;
    };
    let Some(live) = live_started_at.map(str::trim).filter(|s| !s.is_empty()) else {
        // Process is alive but start time could not be inspected; fail safe to avoid signaling
        // a live desktop instance's children.
        return UnixOwnerStatus::Alive;
    };
    if recorded == live {
        UnixOwnerStatus::Alive
    } else {
        UnixOwnerStatus::PidReused
    }
}

#[cfg(unix)]
pub(crate) fn inspect_unix_owner_status(
    desktop_pid: u32,
    recorded_started_at: Option<&str>,
) -> UnixOwnerStatus {
    if !unix_pid_is_alive(desktop_pid) {
        return UnixOwnerStatus::Dead;
    }
    let has_recorded = recorded_started_at
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());
    if !has_recorded {
        return UnixOwnerStatus::Alive;
    }
    let live_started_at = read_unix_process_start_time(desktop_pid);
    if live_started_at.is_none() && !unix_pid_is_alive(desktop_pid) {
        return UnixOwnerStatus::Dead;
    }
    classify_unix_owner_status(true, recorded_started_at, live_started_at.as_deref())
}

#[cfg(any(unix, test))]
pub(crate) fn unix_child_start_time_matches(
    recorded_started_at: Option<&str>,
    live_started_at: Option<&str>,
) -> bool {
    let Some(recorded) = recorded_started_at
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        // Legacy PID file without child start time: fall back to cmdline/env verification.
        return true;
    };
    let Some(live) = live_started_at.map(str::trim).filter(|s| !s.is_empty()) else {
        // A start-time fingerprint was recorded for this child; refuse to signal if live
        // identity cannot be confirmed.
        return false;
    };
    recorded == live
}

#[cfg(unix)]
pub(crate) fn unix_pid_is_alive(pid: u32) -> bool {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    if let Ok(raw) = i32::try_from(pid) {
        if raw > 1 {
            // SAFETY: `kill(pid, 0)` probes process existence without sending a signal.
            let rc = unsafe { kill(raw, 0) };
            if rc == 0 {
                return !unix_proc_is_zombie(pid);
            }
            return std::io::Error::last_os_error().kind() == std::io::ErrorKind::PermissionDenied;
        }
    }
    false
}

#[cfg(unix)]
pub(crate) fn kill_single_pid(pid: u32, sig: i32) {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    if let Ok(raw) = i32::try_from(pid) {
        if raw > 1 {
            // SAFETY: `raw > 1` guarantees we never signal init (1), process group 0, or all processes (-1).
            unsafe {
                let _ = kill(raw, sig);
            }
        }
    }
}

#[cfg(unix)]
pub(crate) fn read_unix_process_cmdline(pid: u32) -> Option<String> {
    if let Ok(bytes) = std::fs::read(format!("/proc/{pid}/cmdline")) {
        if !bytes.is_empty() {
            return Some(String::from_utf8_lossy(&bytes).into_owned());
        }
    }
    let output = std::process::Command::new("ps")
        .args(["-ww", "-p", &pid.to_string(), "-o", "command="])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

#[cfg(unix)]
enum ProcEnvDataDirProbe {
    Found(String),
    MissingInReadableEnviron,
    Unavailable,
}

#[cfg(unix)]
fn read_unix_process_leaf_data_dir(pid: u32) -> ProcEnvDataDirProbe {
    match std::fs::read(format!("/proc/{pid}/environ")) {
        Ok(bytes) if !bytes.is_empty() => match extract_proc_environ_var(&bytes, "LEAF_DATA_DIR") {
            Some(val) => ProcEnvDataDirProbe::Found(val),
            None => ProcEnvDataDirProbe::MissingInReadableEnviron,
        },
        _ => ProcEnvDataDirProbe::Unavailable,
    }
}

/// Checks `<data_dir>/run/desktop-local-runtime.pid` on Unix startup and reaps a stale
/// orphan `desktop-runtime.mjs up` runtime ONLY when ALL of the following hold:
///   (a) the recorded owning `desktop_pid` is confirmed NOT alive (if still alive, skip safely
///       without signaling the live instance's runtime or touching its PID file);
///   (b) `runtime_pid` is alive, is not the current process, its command line strictly matches
///       `desktop-runtime.mjs up --mode local --process-model inline`, its entry script matches
///       `record.entry_script`, and `data_dir` (plus Linux `/proc/<pid>/environ` `LEAF_DATA_DIR`)
///       matches the current `data_dir`.
#[cfg(unix)]
pub(crate) async fn cleanup_stale_local_runtime_pid(data_dir: &Path, log_path: &Path) -> bool {
    use crate::sidecar::{kill_process_group, process_group_is_alive};
    use tokio::time::sleep;

    let pid_path = resolve_local_runtime_pid_path(data_dir);
    let Ok(contents) = std::fs::read_to_string(&pid_path) else {
        return false;
    };
    let Some(record) = parse_local_runtime_pid_file(&contents) else {
        let _ = std::fs::remove_file(&pid_path);
        return false;
    };

    // Condition (a): owning desktop_pid MUST be confirmed dead or recycled to a different process.
    // If the same desktop instance is still alive, NEVER signal its runtime and NEVER remove its PID file.
    let owner_status =
        inspect_unix_owner_status(record.desktop_pid, record.desktop_started_at.as_deref());
    if owner_status == UnixOwnerStatus::Alive {
        ensure_log_dir_and_append(
            log_path,
            &format!(
                "[leaf-desktop] owning desktop instance desktop_pid={} is still alive; skipping stale runtime cleanup for runtime_pid={}",
                record.desktop_pid, record.runtime_pid
            ),
        );
        return false;
    }
    let owner_reason = if owner_status == UnixOwnerStatus::PidReused {
        "pid-reused"
    } else {
        "dead"
    };

    // Condition (b): runtime_pid must be a distinct live process.
    if record.runtime_pid <= 1 || record.runtime_pid == std::process::id() {
        remove_local_runtime_pid_file_if_matches(&pid_path, Some(record.runtime_pid));
        return false;
    }
    if !unix_pid_is_alive(record.runtime_pid) {
        remove_local_runtime_pid_file_if_matches(&pid_path, Some(record.runtime_pid));
        return false;
    }

    if record
        .runtime_started_at
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty())
    {
        let live_runtime_started_at = read_unix_process_start_time(record.runtime_pid);
        if !unix_child_start_time_matches(
            record.runtime_started_at.as_deref(),
            live_runtime_started_at.as_deref(),
        ) {
            ensure_log_dir_and_append(
                log_path,
                &format!(
                    "[leaf-desktop] stale PID file runtime_pid={} failed start-time fingerprint verification; removing PID file without signaling",
                    record.runtime_pid
                ),
            );
            remove_local_runtime_pid_file_if_matches(&pid_path, Some(record.runtime_pid));
            return false;
        }
    }

    let Some(cmdline) = read_unix_process_cmdline(record.runtime_pid) else {
        ensure_log_dir_and_append(
            log_path,
            &format!(
                "[leaf-desktop] stale PID file runtime_pid={} could not be inspected; removing PID file without signaling",
                record.runtime_pid
            ),
        );
        remove_local_runtime_pid_file_if_matches(&pid_path, Some(record.runtime_pid));
        return false;
    };

    let env_data_dir = match read_unix_process_leaf_data_dir(record.runtime_pid) {
        ProcEnvDataDirProbe::Found(val) => Some(val),
        ProcEnvDataDirProbe::MissingInReadableEnviron => {
            ensure_log_dir_and_append(
                log_path,
                &format!(
                    "[leaf-desktop] stale PID file runtime_pid={} lacks LEAF_DATA_DIR in /proc environ; removing PID file without signaling",
                    record.runtime_pid
                ),
            );
            remove_local_runtime_pid_file_if_matches(&pid_path, Some(record.runtime_pid));
            return false;
        }
        ProcEnvDataDirProbe::Unavailable => None,
    };

    if !is_verified_stale_leaf_runtime_match(&record, data_dir, &cmdline, env_data_dir.as_deref()) {
        ensure_log_dir_and_append(
            log_path,
            &format!(
                "[leaf-desktop] stale PID file runtime_pid={} failed command/entry_script/data_dir verification; removing PID file without signaling",
                record.runtime_pid
            ),
        );
        remove_local_runtime_pid_file_if_matches(&pid_path, Some(record.runtime_pid));
        return false;
    }

    let pgid = if record.pgid > 1 {
        record.pgid
    } else {
        record.runtime_pid
    };
    ensure_log_dir_and_append(
        log_path,
        &format!(
            "[leaf-desktop] reaping verified stale local runtime orphan desktop_pid={} ({owner_reason}) runtime_pid={} pgid={}",
            record.desktop_pid, record.runtime_pid, pgid
        ),
    );

    const SIGTERM: i32 = 15;
    const SIGKILL: i32 = 9;
    if pgid == record.runtime_pid {
        kill_process_group(pgid, SIGTERM);
    }
    kill_single_pid(record.runtime_pid, SIGTERM);

    let deadline = Instant::now() + Duration::from_millis(STALE_ORPHAN_REAP_GRACE_MS);
    while Instant::now() < deadline {
        let group_alive = pgid == record.runtime_pid && process_group_is_alive(pgid);
        if !unix_pid_is_alive(record.runtime_pid) && !group_alive {
            break;
        }
        sleep(Duration::from_millis(25)).await;
    }

    let runtime_pid_alive = unix_pid_is_alive(record.runtime_pid);
    let runtime_pid_same_instance = runtime_pid_alive
        && (record
            .runtime_started_at
            .as_deref()
            .map(str::trim)
            .is_none_or(|s| s.is_empty())
            || unix_child_start_time_matches(
                record.runtime_started_at.as_deref(),
                read_unix_process_start_time(record.runtime_pid).as_deref(),
            ));
    let group_alive = pgid == record.runtime_pid && process_group_is_alive(pgid);
    let safe_to_signal_group = group_alive && (!runtime_pid_alive || runtime_pid_same_instance);
    if runtime_pid_same_instance || safe_to_signal_group {
        ensure_log_dir_and_append(
            log_path,
            &format!(
                "[leaf-desktop] stale local runtime runtime_pid={} pgid={} ignored SIGTERM; escalating to SIGKILL",
                record.runtime_pid, pgid
            ),
        );
        if safe_to_signal_group {
            kill_process_group(pgid, SIGKILL);
        }
        if runtime_pid_same_instance {
            kill_single_pid(record.runtime_pid, SIGKILL);
        }
        let kill_deadline = Instant::now() + Duration::from_millis(250);
        while Instant::now() < kill_deadline {
            let pid_still = runtime_pid_same_instance && unix_pid_is_alive(record.runtime_pid);
            let grp_still = safe_to_signal_group && process_group_is_alive(pgid);
            if !pid_still && !grp_still {
                break;
            }
            sleep(Duration::from_millis(20)).await;
        }
    }

    remove_local_runtime_pid_file_if_matches(&pid_path, Some(record.runtime_pid));
    true
}

#[cfg(windows)]
pub(crate) async fn cleanup_stale_local_runtime_pid(data_dir: &Path, log_path: &Path) -> bool {
    use crate::platform_windows::{
        reap_verified_windows_node_orphan, system_time_to_windows_filetime_ticks,
        WindowsOrphanReapOutcome,
    };

    let pid_path = resolve_local_runtime_pid_path(data_dir);
    let Ok(contents) = std::fs::read_to_string(&pid_path) else {
        return false;
    };
    let Some(record) = parse_local_runtime_pid_file(&contents) else {
        let _ = std::fs::remove_file(&pid_path);
        return false;
    };
    if !normalize_path_for_compare(&record.data_dir)
        .eq_ignore_ascii_case(&normalize_path_for_compare(&data_dir.to_string_lossy()))
    {
        remove_local_runtime_pid_file_if_matches(&pid_path, Some(record.runtime_pid));
        return false;
    }
    let mtime_ticks = std::fs::metadata(&pid_path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(system_time_to_windows_filetime_ticks);
    match reap_verified_windows_node_orphan(record.desktop_pid, record.runtime_pid, mtime_ticks) {
        WindowsOrphanReapOutcome::OwnerStillAlive => {
            ensure_log_dir_and_append(
                log_path,
                &format!(
                    "[leaf-desktop] owning desktop instance desktop_pid={} is still alive; skipping stale runtime cleanup for runtime_pid={}",
                    record.desktop_pid, record.runtime_pid
                ),
            );
            false
        }
        WindowsOrphanReapOutcome::NotRunningOrUnmatched => {
            remove_local_runtime_pid_file_if_matches(&pid_path, Some(record.runtime_pid));
            false
        }
        WindowsOrphanReapOutcome::Reaped => {
            ensure_log_dir_and_append(
                log_path,
                &format!(
                    "[leaf-desktop] reaped verified stale Windows local runtime orphan desktop_pid={} (dead) runtime_pid={}",
                    record.desktop_pid, record.runtime_pid
                ),
            );
            remove_local_runtime_pid_file_if_matches(&pid_path, Some(record.runtime_pid));
            true
        }
    }
}

/// Resolves a writable working directory for the spawned `leaf up` child process.
/// Prefers the user's home directory and falls back to `data_dir` — NEVER uses the
/// read-only application bundle (`paths.runtime_root`).
pub fn resolve_local_runtime_work_dir_with(home_dir: Option<&str>, data_dir: &Path) -> PathBuf {
    if let Some(home) = home_dir.map(str::trim).filter(|s| !s.is_empty()) {
        return PathBuf::from(home);
    }
    data_dir.to_path_buf()
}

fn resolve_local_runtime_work_dir(data_dir: &Path) -> PathBuf {
    let home = if cfg!(target_os = "windows") {
        std::env::var("USERPROFILE")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| std::env::var("HOME").ok().filter(|s| !s.trim().is_empty()))
    } else {
        std::env::var("HOME")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                std::env::var("USERPROFILE")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
            })
    };
    resolve_local_runtime_work_dir_with(home.as_deref(), data_dir)
}

pub fn resolve_explicit_gateway_override_from(
    desktop_url: Option<&str>,
    gateway_url: Option<&str>,
    disable_local: Option<&str>,
) -> Option<String> {
    if let Some(raw) = desktop_url.map(str::trim).filter(|s| !s.is_empty()) {
        if raw.starts_with("http://") || raw.starts_with("https://") {
            return Some(raw.trim_end_matches('/').to_string());
        }
    }
    let disabled = disable_local
        .map(|s| {
            let l = s.trim().to_ascii_lowercase();
            l == "1" || l == "true" || l == "yes"
        })
        .unwrap_or(false);
    if disabled {
        if let Some(raw) = gateway_url.map(str::trim).filter(|s| !s.is_empty()) {
            if raw.starts_with("http://") || raw.starts_with("https://") {
                return Some(raw.trim_end_matches('/').to_string());
            }
        }
    }
    None
}

pub(crate) fn resolve_explicit_gateway_override() -> Option<String> {
    let desktop_url = std::env::var("LEAF_DESKTOP_GATEWAY_URL").ok();
    let gateway_url = std::env::var("LEAF_GATEWAY_URL").ok();
    let disable_local = std::env::var("LEAF_DESKTOP_DISABLE_LOCAL_RUNTIME").ok();
    resolve_explicit_gateway_override_from(
        desktop_url.as_deref(),
        gateway_url.as_deref(),
        disable_local.as_deref(),
    )
}

fn resolve_local_gateway_bind_with_policy(
    data_dir: &Path,
) -> (String, String, Option<String>, bool) {
    let host_env = std::env::var("LEAF_GATEWAY_HOST").ok();
    let port_env = std::env::var("LEAF_GATEWAY_PORT").ok();
    let lan_pairing_env = std::env::var("LEAF_DESKTOP_LAN_PAIRING").ok();
    let auth_passphrase_env = std::env::var("LEAF_AUTH_PASSPHRASE").ok();
    let (effective_host, lan_passphrase, lan_enabled) = resolve_local_gateway_lan_bind_policy(
        host_env.as_deref(),
        lan_pairing_env.as_deref(),
        auth_passphrase_env.as_deref(),
        data_dir,
    );
    let (bind_host, bind_port) = resolve_local_gateway_bind_for_data_dir(
        Some(effective_host.as_str()),
        port_env.as_deref(),
        data_dir,
    );
    (bind_host, bind_port, lan_passphrase, lan_enabled)
}

fn ready_gateway_url(line: &str, isolated_child: Option<(u32, &Path)>) -> Option<String> {
    let trimmed = line.trim();
    if trimmed.is_empty() || !trimmed.starts_with('{') {
        return None;
    }
    let parsed: Value = serde_json::from_str(trimmed).ok()?;
    if parsed.get("event").and_then(Value::as_str) != Some("leaf.ready") {
        return None;
    }
    let url = parsed
        .pointer("/gateway/url")
        .and_then(Value::as_str)
        .map(str::trim)?;
    let mut parsed_url = Url::parse(url).ok()?;
    if let Some((pid, dir)) = isolated_child {
        let db = Path::new(parsed.pointer("/kernel/stateDbPath")?.as_str()?);
        let expected_db = dir.join("state.db");
        let same_db = db == expected_db
            || db
                .canonicalize()
                .ok()
                .zip(expected_db.canonicalize().ok())
                .is_some_and(|(a, b)| a == b);
        if parsed.pointer("/gateway/pid")?.as_u64()? != u64::from(pid)
            || parsed.pointer("/kernel/pid")?.as_u64()? != u64::from(pid)
            || !same_db
            || parsed_url.scheme() != "http"
            || parsed_url.host_str() != Some("127.0.0.1")
            || parsed_url.port().unwrap_or(0) == 0
            || parsed_url.origin().ascii_serialization() != url.trim_end_matches('/')
        {
            return None;
        }
    }
    if parsed_url.scheme() != "http" && parsed_url.scheme() != "https" {
        return None;
    }
    let is_unspecified_ip = parsed_url
        .host_str()
        .map(|h| h.trim_start_matches('[').trim_end_matches(']'))
        .and_then(|h| h.parse::<IpAddr>().ok())
        .map(|ip| ip.is_unspecified())
        .unwrap_or(false);
    if is_unspecified_ip {
        let _ = parsed_url.set_host(Some("127.0.0.1"));
    }
    Some(parsed_url.as_str().trim_end_matches('/').to_string())
}

pub(crate) fn resolve_local_runtime_paths_from_candidates(
    candidates: &[PathBuf],
) -> Option<LocalRuntimePaths> {
    for root in candidates {
        let bundled = root.join("bin").join("desktop-runtime.mjs");
        let source = root
            .join("apps")
            .join("desktop")
            .join("src")
            .join("desktop-runtime.mjs");
        let entry_script = if bundled.is_file() {
            bundled
        } else if cfg!(debug_assertions) && source.is_file() {
            source
        } else {
            continue;
        };
        let console_dist_dir = root.join("apps").join("console").join("dist");
        if !console_dist_dir.join("index.html").is_file() {
            continue;
        }
        let skills_dir = root.join("skills");
        return Some(LocalRuntimePaths {
            runtime_root: root.clone(),
            entry_script,
            console_dist_dir,
            skills_dir,
        });
    }
    None
}

pub(crate) fn collect_local_runtime_candidate_roots(
    resource_dir: Option<&Path>,
    exe_dir: Option<&Path>,
    explicit_runtime_root: Option<&Path>,
    manifest_dir: Option<&Path>,
) -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Some(explicit) = explicit_runtime_root {
        candidates.push(explicit.to_path_buf());
    }

    if let Some(res_dir) = resource_dir {
        let clean_res = crate::strip_windows_verbatim_prefix(res_dir.to_path_buf());
        candidates.push(clean_res.join("resources").join("runtime"));
        candidates.push(clean_res.join("runtime"));
    }

    if let Some(dir) = exe_dir {
        let clean_dir = crate::strip_windows_verbatim_prefix(dir.to_path_buf());
        candidates.push(clean_dir.join("resources").join("runtime"));
        candidates.push(clean_dir.join("runtime"));
        candidates.push(
            clean_dir
                .join("..")
                .join("Resources")
                .join("resources")
                .join("runtime"),
        );
        candidates.push(clean_dir.join("..").join("Resources").join("runtime"));
        candidates.push(
            clean_dir
                .join("..")
                .join("lib")
                .join("Leaf Agent")
                .join("resources")
                .join("runtime"),
        );
        candidates.push(
            clean_dir
                .join("..")
                .join("lib")
                .join("Leaf Agent")
                .join("runtime"),
        );
        candidates.push(
            clean_dir
                .join("..")
                .join("lib")
                .join("leaf-desktop")
                .join("resources")
                .join("runtime"),
        );
        candidates.push(
            clean_dir
                .join("..")
                .join("lib")
                .join("leaf-desktop")
                .join("runtime"),
        );
    }

    if let Some(mdir) = manifest_dir {
        candidates.push(mdir.join("resources").join("runtime"));
        candidates.push(mdir.join("..").join("..").join(".."));
    }

    candidates
}

pub fn resolve_local_runtime_paths(resource_dir: Option<&Path>) -> Option<LocalRuntimePaths> {
    #[cfg(any(debug_assertions, test))]
    let explicit_runtime_root = std::env::var("LEAF_DESKTOP_RUNTIME_ROOT")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    #[cfg(not(any(debug_assertions, test)))]
    let explicit_runtime_root: Option<PathBuf> = None;

    let exe_dir = std::env::current_exe()
        .ok()
        .map(crate::strip_windows_verbatim_prefix)
        .and_then(|p| p.parent().map(Path::to_path_buf));

    #[cfg(any(debug_assertions, test))]
    let manifest_dir: Option<PathBuf> = Some(PathBuf::from(env!("CARGO_MANIFEST_DIR")));
    #[cfg(not(any(debug_assertions, test)))]
    let manifest_dir: Option<PathBuf> = None;

    let candidates = collect_local_runtime_candidate_roots(
        resource_dir,
        exe_dir.as_deref(),
        explicit_runtime_root.as_deref(),
        manifest_dir.as_deref(),
    );
    resolve_local_runtime_paths_from_candidates(&candidates)
}

pub fn resolve_local_runtime_skills_dir_with(
    explicit_skills_dir: Option<&str>,
    runtime_paths: &LocalRuntimePaths,
) -> PathBuf {
    if let Some(raw) = explicit_skills_dir.map(str::trim).filter(|s| !s.is_empty()) {
        return PathBuf::from(raw);
    }
    runtime_paths.skills_dir.clone()
}

fn resolve_local_runtime_skills_dir(runtime_paths: &LocalRuntimePaths) -> PathBuf {
    let explicit = std::env::var("LEAF_SKILLS_DIR").ok();
    resolve_local_runtime_skills_dir_with(explicit.as_deref(), runtime_paths)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_local_runtime_command(
    node_bin: &str,
    paths: &LocalRuntimePaths,
    bind_host: &str,
    bind_port: &str,
    work_dir: &Path,
    enriched_path: &std::ffi::OsStr,
    data_dir: &Path,
    skills_dir: &Path,
    build_id: &str,
    has_explicit_port: bool,
) -> Command {
    let work_dir = work_dir.to_path_buf();
    let mut cmd = Command::new(node_bin);
    cmd.arg(&paths.entry_script)
        .arg("up")
        .arg("--mode")
        .arg("local")
        .arg("--process-model")
        .arg("inline")
        .arg("--host")
        .arg(bind_host)
        .arg("--port")
        .arg(bind_port)
        .arg("--json")
        .current_dir(&work_dir)
        .env("PATH", enriched_path)
        .env("LEAF_NODE_BIN", node_bin)
        .env("LEAF_MODE", "local")
        .env("LEAF_DATA_DIR", data_dir)
        .env("LEAF_RUNTIME_ROOT", &paths.runtime_root)
        .env("LEAF_CONSOLE_DIST_DIR", &paths.console_dist_dir)
        .env("LEAF_SKILLS_DIR", skills_dir)
        .env("LEAF_APP_VERSION", DESKTOP_APP_VERSION)
        .env("LEAF_DESKTOP_BUILD_SHA", DESKTOP_BUILD_SHA)
        .env("LEAF_BUILD_ID", build_id)
        // The registered Child keeps the only writer. Even a host crash closes
        // it, letting leaf up drain and checkpoint via its stdin EOF listener.
        .env("LEAF_SHUTDOWN_ON_STDIN_EOF", "1")
        // Match the host's bounded teardown contract.  The CLI flag is the explicit override,
        // while the env value keeps the setting visible to the inline stack and its descendants.
        .arg("--shutdown-timeout-ms")
        .arg(LOCAL_RUNTIME_SHUTDOWN_TIMEOUT_MS.to_string())
        .env(
            "LEAF_SHUTDOWN_TIMEOUT_MS",
            LOCAL_RUNTIME_SHUTDOWN_TIMEOUT_MS.to_string(),
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    if crate::instance::isolated() {
        // CLI's explicit --data-dir additionally pins DB, kernel IPC and settings.
        cmd.arg("--data-dir").arg(data_dir);
    }
    if !DESKTOP_BUILT_AT.trim().is_empty() {
        cmd.env("LEAF_DESKTOP_BUILT_AT", DESKTOP_BUILT_AT);
    }
    if !DESKTOP_BUILD_SEQ.trim().is_empty() {
        cmd.env("LEAF_DESKTOP_BUILD_SEQ", DESKTOP_BUILD_SEQ);
    }

    // P2-03: Preserve automatic vs explicit port intent across the final bind
    if !has_explicit_port {
        cmd.env("LEAF_GATEWAY_PORT_AUTO", "1");
    } else {
        cmd.env_remove("LEAF_GATEWAY_PORT_AUTO");
    }

    cmd
}

pub(crate) fn apply_lan_auth_env(
    cmd: &mut Command,
    bind_host: &str,
    lan_auth_passphrase: Option<&str>,
) {
    if !is_loopback_bind_host(bind_host) {
        if let Some(passphrase) = lan_auth_passphrase.map(str::trim).filter(|s| !s.is_empty()) {
            cmd.env("LEAF_AUTH_PASSPHRASE", passphrase);
            cmd.env("LEAF_REQUIRE_AUTH", "1");
        }
    }
}

// Release Windows GUI processes normally have no attached stderr.
pub(crate) fn log_desktop_process_event(message: &str) {
    let line = format!("[leaf-desktop] {message}");
    eprintln!("{line}");
    let path = resolve_local_runtime_log_path(&resolve_local_data_dir());
    ensure_log_dir_and_append(&path, &line);
}

struct RollingLogPool {
    writers: Mutex<HashMap<PathBuf, BoundedRollingLogWriter>>,
    max_bytes: u64,
    max_backups: usize,
}

impl RollingLogPool {
    fn new(max_bytes: u64, max_backups: usize) -> Self {
        Self {
            writers: Mutex::new(HashMap::new()),
            max_bytes,
            max_backups,
        }
    }

    fn append(&self, log_path: &Path, line: &str) {
        let mut guard = match self.writers.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        let writer = guard.entry(log_path.to_path_buf()).or_insert_with(|| {
            BoundedRollingLogWriter::new(log_path.to_path_buf(), self.max_bytes, self.max_backups)
        });
        let failed = writer.write_line(line).is_err();
        if failed {
            guard.remove(log_path);
        }
    }
}

fn local_runtime_log_pool() -> &'static RollingLogPool {
    static POOL: OnceLock<RollingLogPool> = OnceLock::new();
    POOL.get_or_init(|| {
        RollingLogPool::new(LOCAL_RUNTIME_LOG_MAX_BYTES, LOCAL_RUNTIME_LOG_MAX_BACKUPS)
    })
}

fn ensure_log_dir_and_append(log_path: &Path, line: &str) {
    local_runtime_log_pool().append(log_path, line);
}

/// Continuously drains a child process `stderr` stream until genuine EOF using a bounded,
/// lossy line reader so oversized lines (>256 KiB) or invalid UTF-8 never terminate draining
/// and cause `EPIPE` crashes in the child.
async fn drain_runtime_stderr<R>(
    reader: R,
    log_path: &Path,
    recent_stderr: &Arc<Mutex<Vec<String>>>,
    max_line_bytes: usize,
) where
    R: tokio::io::AsyncRead + Unpin,
{
    let mut line_reader = BoundedLogLineReader::new(BufReader::new(reader), max_line_bytes);
    loop {
        match line_reader.next_line().await {
            Ok(Some(line)) => {
                let formatted = line.format_for_log();
                if formatted.is_empty() {
                    continue;
                }
                ensure_log_dir_and_append(log_path, &format!("[stderr] {formatted}"));
                let mut ring = match recent_stderr.lock() {
                    Ok(g) => g,
                    Err(poisoned) => poisoned.into_inner(),
                };
                if ring.len() >= MAX_RECENT_STDERR_LINES {
                    ring.remove(0);
                }
                ring.push(formatted);
            }
            Ok(None) => break,
            Err(err) => {
                ensure_log_dir_and_append(
                    log_path,
                    &format!("[leaf-desktop] runtime stderr read error: {err}"),
                );
                break;
            }
        }
    }
}

/// Scans startup `stdout` lines for the `leaf.ready` JSON announcement while tolerating
/// oversized (>256 KiB) and non-UTF-8 log lines without aborting boot or losing pipe sync.
/// Returns `None` if shutdown was signalled before readiness or error.
async fn wait_for_local_runtime_ready_line<R>(
    stdout_reader: &mut BoundedLogLineReader<R>,
    isolated_child: Option<(u32, &Path)>,
    log_path: &Path,
    recent_stderr: &Arc<Mutex<Vec<String>>>,
    deadline: Instant,
    shutdown_rx: &mut tokio::sync::watch::Receiver<bool>,
) -> Option<Result<String, (&'static str, String)>>
where
    R: tokio::io::AsyncBufRead + Unpin,
{
    loop {
        if *shutdown_rx.borrow() {
            return None;
        }
        let read_step = tokio::select! {
            res = timeout_at(deadline, stdout_reader.next_line()) => res,
            _ = shutdown_rx.wait_for(|&s| s) => return None,
        };
        match read_step {
            Ok(Ok(Some(line))) => {
                let formatted = line.format_for_log();
                if !formatted.is_empty() {
                    ensure_log_dir_and_append(log_path, &format!("[stdout] {formatted}"));
                    if !line.truncated {
                        if let Some(url) = ready_gateway_url(&formatted, isolated_child) {
                            return Some(Ok(url));
                        }
                    }
                }
            }
            Ok(Ok(None)) => {
                let tail = recent_stderr
                    .lock()
                    .ok()
                    .map(|lines| lines.join("\n"))
                    .unwrap_or_default();
                let (code, detail) = classify_local_runtime_boot_error(&tail);
                return Some(Err((code, detail)));
            }
            Ok(Err(err)) => {
                return Some(Err((
                    "boot_failed",
                    format!("读取本地服务启动输出失败：{err}"),
                )));
            }
            Err(_) => {
                return Some(Err((
                    "boot_timeout",
                    format!(
                        "本地 Leaf Agent 启动超时（>{} 秒），请检查端口占用或日志。",
                        LOCAL_RUNTIME_STARTUP_TIMEOUT_MS / 1000
                    ),
                )));
            }
        }
    }
}

/// Result of a single exit-watcher liveness probe against the active runtime generation.
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(clippy::large_enum_variant)]
pub(crate) enum WatcherProbeResult {
    /// Child process is still running under the watched generation.
    StillAlive,
    /// Child process exited unexpectedly; `launch_generation` has been atomically incremented,
    /// `allowed_gateway_url` cleared, PID file cleaned, and `crashed` status persisted.
    Crashed {
        status: LocalRuntimeBootStatus,
        exit_code: Option<i32>,
    },
    /// Watcher should exit silently because shutdown started, generation was superseded, or
    /// another transition already reaped the child.
    Stop,
}

/// Outcome of atomically committing post-handoff `ready` status against concurrent crashes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PostHandoffOutcome {
    /// Generation is still current AND the child process is confirmed alive: status is now `ready`
    /// and the caller may emit `ready` and navigate the main WebView.
    PublishedReady(LocalRuntimeBootStatus),
    /// Child had already exited during the handoff window and was reaped before `ready` could be
    /// published: `launch_generation` was incremented, `allowed_gateway_url` cleared, and `crashed`
    /// persisted. Caller MUST NOT navigate and MUST emit the crash status/exit event.
    CrashedBeforeReady {
        status: LocalRuntimeBootStatus,
        exit_code: Option<i32>,
    },
    /// Launch generation was already superseded (e.g. background exit watcher already recorded
    /// `crashed`, or retry/shutdown began). Caller MUST NOT overwrite status or navigate.
    Superseded(LocalRuntimeBootStatus),
}

#[allow(clippy::too_many_arguments)]
fn build_runtime_crashed_status(
    crashed_gen: u64,
    exit_code: Option<i32>,
    recent_stderr: &Mutex<Vec<String>>,
    log_path: &Path,
    log_path_str: &str,
    detected_node_version: &str,
    node_binary: &str,
    install_command: &str,
    platform: &str,
) -> LocalRuntimeBootStatus {
    let raw_stderr_tail = recent_stderr
        .lock()
        .ok()
        .map(|lines| lines.join("\n"))
        .unwrap_or_default();
    let stderr_tail = unwrap_cli_json_error_stderr(&raw_stderr_tail);
    let code_label = exit_code
        .map(|c| format!("退出码 {c}"))
        .unwrap_or_else(|| "异常中止".to_string());
    let detail = if stderr_tail.trim().is_empty() {
        format!("本地 Leaf Agent 后台服务意外退出（{code_label}）。")
    } else {
        format!(
            "本地 Leaf Agent 后台服务意外退出（{code_label}）：{}",
            stderr_tail.trim()
        )
    };
    ensure_log_dir_and_append(
        log_path,
        &format!("[leaf-desktop] runtime_crashed ({code_label}): {detail}"),
    );
    LocalRuntimeBootStatus {
        phase: "crashed".to_string(),
        error_code: Some("runtime_crashed".to_string()),
        gateway_url: None,
        detected_node_version: Some(detected_node_version.to_string()),
        node_binary: node_binary.to_string(),
        node_source: None,
        required_node_version: minimum_node_version(),
        install_command: install_command.to_string(),
        log_path: log_path_str.to_string(),
        detail: Some(detail),
        platform: platform.to_string(),
        app_version: DESKTOP_APP_VERSION.to_string(),
        build_sha: DESKTOP_BUILD_SHA.to_string(),
        launch_generation: crashed_gen,
        auto_restarting: None,
        restart_attempt: None,
        max_restart_attempts: None,
        next_retry_delay_ms: None,
        circuit_open: None,
        theme: None,
        skin: None,
    }
}

/// Decision returned by `LocalRuntimeRestartTracker` when the managed local runtime exits
/// unexpectedly (non-user-initiated shutdown).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RestartDecision {
    /// Schedule an automatic restart after `delay`, recording 1-indexed `attempt` of `max_attempts`.
    ScheduleRestart {
        attempt: u32,
        max_attempts: u32,
        delay: Duration,
    },
    /// Consecutive restart attempts exceeded `max_attempts` (or a non-retryable fatal error
    /// occurred); the circuit breaker is open and manual intervention is required.
    CircuitOpen { attempts: u32, max_attempts: u32 },
}

/// Bounded exponential-backoff auto-restart & circuit-breaker state machine for
/// `LocalRuntimeManager`, modeled after `SidecarSupervisor::start_supervisor_loop`
/// with a finite retry budget so persistent crash loops never spin forever.
#[derive(Debug, Clone)]
pub struct LocalRuntimeRestartTracker {
    initial_backoff_ms: u64,
    max_backoff_ms: u64,
    max_attempts: u32,
    stable_reset_window: Duration,
    consecutive_failures: u32,
    last_ready_at: Option<std::time::Instant>,
}

impl Default for LocalRuntimeRestartTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl LocalRuntimeRestartTracker {
    pub fn new() -> Self {
        Self::with_config(
            LOCAL_RUNTIME_RESTART_INITIAL_BACKOFF_MS,
            LOCAL_RUNTIME_RESTART_MAX_BACKOFF_MS,
            LOCAL_RUNTIME_RESTART_MAX_ATTEMPTS,
            Duration::from_secs(LOCAL_RUNTIME_STABLE_UPTIME_RESET_SECS),
        )
    }

    pub fn with_config(
        initial_backoff_ms: u64,
        max_backoff_ms: u64,
        max_attempts: u32,
        stable_reset_window: Duration,
    ) -> Self {
        let safe_initial = initial_backoff_ms.max(1);
        let safe_max = max_backoff_ms.max(safe_initial);
        Self {
            initial_backoff_ms: safe_initial,
            max_backoff_ms: safe_max,
            max_attempts,
            stable_reset_window,
            consecutive_failures: 0,
            last_ready_at: None,
        }
    }

    /// Records the timestamp when the runtime reached `ready`. Does NOT immediately zero
    /// `consecutive_failures` so a rapid post-ready crash loop still trips the circuit breaker;
    /// the counter only resets once uptime exceeds `stable_reset_window`.
    pub fn record_ready_at(&mut self, now: std::time::Instant) {
        self.last_ready_at = Some(now);
    }

    /// Records an unexpected crash or failed auto-restart attempt and returns whether to schedule
    /// the next exponential-backoff restart or trip the circuit breaker.
    pub fn record_failure_at(&mut self, now: std::time::Instant) -> RestartDecision {
        if let Some(ready_at) = self.last_ready_at {
            if now.saturating_duration_since(ready_at) >= self.stable_reset_window {
                self.consecutive_failures = 0;
            }
        }
        self.last_ready_at = None;
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        if self.consecutive_failures > self.max_attempts {
            return RestartDecision::CircuitOpen {
                attempts: self.max_attempts,
                max_attempts: self.max_attempts,
            };
        }
        let attempt = self.consecutive_failures;
        let shift = attempt.saturating_sub(1).min(16);
        let delay_ms = self
            .initial_backoff_ms
            .saturating_mul(1u64 << shift)
            .min(self.max_backoff_ms);
        RestartDecision::ScheduleRestart {
            attempt,
            max_attempts: self.max_attempts,
            delay: Duration::from_millis(delay_ms),
        }
    }

    /// Immediately trips the circuit breaker (used when an auto-restart hits a non-retryable
    /// environmental error such as `node_missing` or `runtime_missing`).
    pub fn trip_circuit(&mut self) -> RestartDecision {
        self.last_ready_at = None;
        RestartDecision::CircuitOpen {
            attempts: self.consecutive_failures.min(self.max_attempts),
            max_attempts: self.max_attempts,
        }
    }

    /// Resets failure counters and closes the circuit breaker (invoked on explicit user retry).
    pub fn reset(&mut self) {
        self.consecutive_failures = 0;
        self.last_ready_at = None;
    }

    pub fn consecutive_failures(&self) -> u32 {
        self.consecutive_failures
    }

    pub fn max_attempts(&self) -> u32 {
        self.max_attempts
    }
}

/// Returns `true` for fatal environment errors where retrying automatically cannot succeed.
pub fn is_non_retryable_boot_error(error_code: Option<&str>) -> bool {
    matches!(
        error_code,
        Some("node_missing" | "node_too_old" | "runtime_missing")
    )
}

/// Formats native tray status line and tooltip text for local runtime lifecycle transitions so
/// the system tray never silently reports healthy when `desktop-runtime.mjs up` is crashing, restarting, or
/// circuit-broken.
pub fn format_local_runtime_tray_status(
    phase: &str,
    auto_restarting: bool,
    attempt: u32,
    max_attempts: u32,
    circuit_open: bool,
) -> Option<(String, String)> {
    if circuit_open {
        return Some((
            format!(
                "Leaf Agent · 本地服务已停止（自动重启失败 {attempt}/{max_attempts}，请手动重启）"
            ),
            format!(
                "Leaf Agent — 本地运行环境连续崩溃并已熔断（已重试 {attempt}/{max_attempts} 次），请打开主窗口查看日志并手动重启"
            ),
        ));
    }
    if auto_restarting {
        return Some((
            format!("Leaf Agent · 本地服务异常退出，自动重启中（{attempt}/{max_attempts}）…"),
            format!(
                "Leaf Agent — 本地运行环境意外退出，正在执行第 {attempt}/{max_attempts} 次自动重启…"
            ),
        ));
    }
    match phase {
        "crashed" | "error" => Some((
            "Leaf Agent · 本地服务异常（请打开窗口查看并重启）".to_string(),
            "Leaf Agent — 本地运行环境异常退出或启动受阻，请打开主窗口查看日志并重启".to_string(),
        )),
        "ready" => Some((
            "Leaf Agent · 本地服务运行中".to_string(),
            "Leaf Agent — 本地运行环境已恢复运行".to_string(),
        )),
        _ => None,
    }
}

/// Builds the structured `leaf-desktop://runtime-exited` event payload carrying auto-restart and
/// circuit-breaker metadata for the frontend recovery banner and tray/diagnostics consumers.
pub fn build_runtime_exited_event_payload(
    status: &LocalRuntimeBootStatus,
    exit_code: Option<i32>,
    auto_restarting: bool,
) -> Value {
    let error_code = status.error_code.as_deref().unwrap_or("runtime_crashed");
    let circuit_open = status.circuit_open.unwrap_or(false);
    serde_json::json!({
        "phase": status.phase,
        "errorCode": error_code,
        "generation": status.launch_generation,
        "launchGeneration": status.launch_generation,
        "exitCode": exit_code,
        "detail": status.detail.clone().unwrap_or_default(),
        "logPath": status.log_path,
        "canRestart": !auto_restarting,
        "autoRestarting": auto_restarting,
        "circuitOpen": circuit_open,
        "restartAttempt": status.restart_attempt,
        "maxRestartAttempts": status.max_restart_attempts,
        "nextRetryDelayMs": status.next_retry_delay_ms,
    })
}

fn format_restart_delay_zh(delay: Duration) -> String {
    let ms = delay.as_millis() as u64;
    if ms < 1_000 {
        format!("{ms} 毫秒")
    } else if ms % 1_000 == 0 {
        format!("{} 秒", ms / 1_000)
    } else {
        format!("{:.1} 秒", (ms as f64) / 1_000.0)
    }
}

fn append_status_detail(base_detail: &str, notice: &str) -> String {
    let trimmed = base_detail.trim();
    if trimmed.is_empty() {
        notice.to_string()
    } else if trimmed.ends_with(['。', '！', '？']) {
        format!("{trimmed}{notice}")
    } else {
        format!("{trimmed}\n{notice}")
    }
}

fn annotate_status_for_restart(
    mut status: LocalRuntimeBootStatus,
    decision: &RestartDecision,
) -> LocalRuntimeBootStatus {
    let base_detail = status.detail.clone().unwrap_or_default();
    match decision {
        RestartDecision::ScheduleRestart {
            attempt,
            max_attempts,
            delay,
        } => {
            let delay_ms = delay.as_millis() as u64;
            let delay_label = format_restart_delay_zh(*delay);
            status.phase = "crashed".to_string();
            status.gateway_url = None;
            status.auto_restarting = Some(true);
            status.restart_attempt = Some(*attempt);
            status.max_restart_attempts = Some(*max_attempts);
            status.next_retry_delay_ms = Some(delay_ms);
            status.circuit_open = Some(false);
            let notice = format!(
                "正在自动重启本地服务（第 {attempt}/{max_attempts} 次，{delay_label}后重试）…"
            );
            status.detail = Some(append_status_detail(&base_detail, &notice));
        }
        RestartDecision::CircuitOpen {
            attempts,
            max_attempts,
        } => {
            status.phase = "crashed".to_string();
            if !is_non_retryable_boot_error(status.error_code.as_deref()) {
                status.error_code = Some("runtime_restart_exhausted".to_string());
            }
            status.gateway_url = None;
            status.auto_restarting = Some(false);
            status.restart_attempt = Some(*attempts);
            status.max_restart_attempts = Some(*max_attempts);
            status.next_retry_delay_ms = None;
            status.circuit_open = Some(true);
            let notice = format!(
                "本地服务连续异常，自动重启已停止（已重试 {attempts}/{max_attempts} 次），请查看日志后手动点击重启。"
            );
            status.detail = Some(append_status_detail(&base_detail, &notice));
        }
    }
    status
}

/// Generation-fenced state coordinator shared between `LocalRuntimeManager`'s startup/handoff flow
/// and its background exit watcher. Serializes child reaping and terminal status commits so a
/// crash during the sidecar handoff window atomically increments `launch_generation` and can never
/// be overwritten back to `ready` or `sidecar_handoff_failed`.
pub(crate) struct LocalRuntimeStateCoordinator {
    lifecycle: Arc<SidecarLifecycleCoordinator>,
    status: RwLock<LocalRuntimeBootStatus>,
    allowed_gateway_url: RwLock<Option<String>>,
    // Keep the last loopback origin that was owned by this desktop session while the
    // main WebView is still showing the previous Console page during crash recovery.
    // This is intentionally separate from `allowed_gateway_url`: the latter is the
    // navigation allowlist for the currently running Gateway and must be revoked as
    // soon as that process dies.
    recovery_gateway_url: RwLock<Option<String>>,
    launch_generation: AtomicU64,
    generation_tx: tokio::sync::watch::Sender<u64>,
    // Keep the channel open between launches. Late subscribers need the latest generation.
    _generation_rx: tokio::sync::watch::Receiver<u64>,
    transition_lock: tokio::sync::Mutex<()>,
    tracked_pid: Mutex<Option<(PathBuf, u32)>>,
}

impl LocalRuntimeStateCoordinator {
    pub(crate) fn new(
        lifecycle: Arc<SidecarLifecycleCoordinator>,
        initial: LocalRuntimeBootStatus,
    ) -> Self {
        let initial_gen = initial.launch_generation;
        let (generation_tx, _generation_rx) = tokio::sync::watch::channel(initial_gen);
        Self {
            lifecycle,
            status: RwLock::new(initial),
            allowed_gateway_url: RwLock::new(None),
            recovery_gateway_url: RwLock::new(None),
            launch_generation: AtomicU64::new(initial_gen),
            generation_tx,
            _generation_rx,
            transition_lock: tokio::sync::Mutex::new(()),
            tracked_pid: Mutex::new(None),
        }
    }

    pub(crate) fn current_generation(&self) -> u64 {
        self.launch_generation.load(Ordering::SeqCst)
    }

    pub(crate) fn subscribe_generation(&self) -> tokio::sync::watch::Receiver<u64> {
        self.generation_tx.subscribe()
    }

    pub(crate) fn allowed_gateway_url(&self) -> Option<String> {
        match self.allowed_gateway_url.read() {
            Ok(g) => g.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        }
    }

    pub(crate) fn recovery_gateway_url(&self) -> Option<String> {
        match self.recovery_gateway_url.read() {
            Ok(g) => g.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        }
    }

    fn set_allowed_gateway_url(&self, url: Option<String>) {
        let mut guard = match self.allowed_gateway_url.write() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        *guard = url;
    }

    fn set_recovery_gateway_url(&self, url: Option<String>) {
        let mut guard = match self.recovery_gateway_url.write() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        *guard = url;
    }

    fn retain_allowed_gateway_for_recovery(&self) {
        if self.recovery_gateway_url().is_some() {
            return;
        }
        let Some(active) = self.allowed_gateway_url() else {
            return;
        };
        let Ok(parsed) = Url::parse(&active) else {
            return;
        };
        if matches!(parsed.scheme(), "http" | "https")
            && parsed.username().is_empty()
            && parsed.password().is_none()
            && parsed.host_str().is_some_and(crate::is_loopback_host_str)
        {
            self.set_recovery_gateway_url(Some(active));
        }
    }

    pub(crate) fn clear_recovery_gateway_if_ready_generation(&self, expected_gen: u64) {
        if self.current_generation() == expected_gen
            && self.status().launch_generation == expected_gen
        {
            self.set_recovery_gateway_url(None);
        }
    }

    pub(crate) fn record_tracked_pid(&self, pid_path: PathBuf, pid: u32) {
        let mut guard = match self.tracked_pid.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        *guard = Some((pid_path, pid));
    }

    pub(crate) fn cleanup_tracked_pid_file(&self) {
        let entry = {
            let mut guard = match self.tracked_pid.lock() {
                Ok(g) => g,
                Err(poisoned) => poisoned.into_inner(),
            };
            guard.take()
        };
        if let Some((pid_path, pid)) = entry {
            remove_local_runtime_pid_file_if_matches(&pid_path, Some(pid));
        }
    }

    pub(crate) fn status(&self) -> LocalRuntimeBootStatus {
        match self.status.read() {
            Ok(g) => g.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        }
    }

    pub(crate) fn store_status(&self, next: &LocalRuntimeBootStatus) {
        let mut guard = match self.status.write() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        *guard = next.clone();
    }

    pub(crate) async fn begin_launch(&self) -> u64 {
        let _guard = self.transition_lock.lock().await;
        self.retain_allowed_gateway_for_recovery();
        let next_gen = self.launch_generation.fetch_add(1, Ordering::SeqCst) + 1;
        self.generation_tx.send_replace(next_gen);
        self.set_allowed_gateway_url(None);
        next_gen
    }

    pub(crate) async fn begin_gateway_handoff(
        &self,
        expected_gen: u64,
        gateway_url: &str,
    ) -> Result<(), HostBridgeRpcError> {
        let _guard = self.transition_lock.lock().await;
        if self.lifecycle.is_shutting_down()
            || self.launch_generation.load(Ordering::SeqCst) != expected_gen
        {
            return Err(HostBridgeRpcError::unavailable(
                "stale local runtime launch generation",
            ));
        }
        // Record allowed origin BEFORE navigating so the WebView `on_navigation` guard admits it.
        self.set_allowed_gateway_url(Some(gateway_url.to_string()));
        Ok(())
    }

    pub(crate) async fn clear_allowed_gateway_if_generation(&self, expected_gen: u64) {
        let _guard = self.transition_lock.lock().await;
        if self.launch_generation.load(Ordering::SeqCst) == expected_gen {
            self.set_allowed_gateway_url(None);
        }
    }

    fn commit_crash_locked<F>(
        &self,
        expected_gen: u64,
        exit_status: Option<std::process::ExitStatus>,
        build_crashed: F,
    ) -> Option<(LocalRuntimeBootStatus, Option<i32>)>
    where
        F: FnOnce(u64, Option<i32>) -> LocalRuntimeBootStatus,
    {
        if self.lifecycle.is_shutting_down() {
            return None;
        }
        if self
            .launch_generation
            .compare_exchange(
                expected_gen,
                expected_gen + 1,
                Ordering::SeqCst,
                Ordering::SeqCst,
            )
            .is_err()
        {
            return None;
        }
        let crashed_gen = expected_gen + 1;
        self.generation_tx.send_replace(crashed_gen);
        self.retain_allowed_gateway_for_recovery();
        self.set_allowed_gateway_url(None);
        self.cleanup_tracked_pid_file();
        let exit_code = exit_status.and_then(|s| s.code());
        let crashed_status = build_crashed(crashed_gen, exit_code);
        self.store_status(&crashed_status);
        Some((crashed_status, exit_code))
    }

    /// Probes the active child while holding `transition_lock`; if it has exited, atomically
    /// advances `launch_generation` (`expected_gen -> expected_gen + 1`), clears
    /// `allowed_gateway_url`, cleans up the PID file, and persists `crashed` status.
    pub(crate) async fn try_reap_unexpected_exit<F>(
        &self,
        expected_gen: u64,
        build_crashed: F,
    ) -> WatcherProbeResult
    where
        F: FnOnce(u64, Option<i32>) -> LocalRuntimeBootStatus,
    {
        let _guard = self.transition_lock.lock().await;
        if self.lifecycle.is_shutting_down()
            || self.launch_generation.load(Ordering::SeqCst) != expected_gen
        {
            return WatcherProbeResult::Stop;
        }
        match self.lifecycle.probe_active_child().await {
            ActiveChildProbe::Alive => WatcherProbeResult::StillAlive,
            ActiveChildProbe::Exited(st) => {
                match self.commit_crash_locked(expected_gen, Some(st), build_crashed) {
                    Some((status, exit_code)) => WatcherProbeResult::Crashed { status, exit_code },
                    None => WatcherProbeResult::Stop,
                }
            }
            ActiveChildProbe::Absent => WatcherProbeResult::Stop,
        }
    }

    /// Claims ownership of failing `expected_gen` after a sidecar handoff error.
    /// Returns `None` if `expected_gen` was already superseded (for example by an unexpected
    /// runtime crash during handoff), preventing `sidecar_handoff_failed` from clobbering `crashed`.
    pub(crate) async fn claim_handoff_failure_generation(&self, expected_gen: u64) -> Option<u64> {
        let _guard = self.transition_lock.lock().await;
        if self.lifecycle.is_shutting_down() {
            return None;
        }
        if self
            .launch_generation
            .compare_exchange(
                expected_gen,
                expected_gen + 1,
                Ordering::SeqCst,
                Ordering::SeqCst,
            )
            .is_err()
        {
            return None;
        }
        let failed_gen = expected_gen + 1;
        self.generation_tx.send_replace(failed_gen);
        self.retain_allowed_gateway_for_recovery();
        self.set_allowed_gateway_url(None);
        Some(failed_gen)
    }

    /// Atomically verifies `expected_gen` is still active AND the child process is still alive
    /// before committing `ready`. If the child died during the handoff window (either already
    /// reaped by the watcher or caught right here via `probe_active_child`), `ready` is never
    /// committed and the caller must NOT navigate the main WebView.
    pub(crate) async fn finish_handoff_and_publish_ready<F>(
        &self,
        expected_gen: u64,
        ready_status: LocalRuntimeBootStatus,
        build_crashed: F,
    ) -> PostHandoffOutcome
    where
        F: FnOnce(u64, Option<i32>) -> LocalRuntimeBootStatus,
    {
        let _guard = self.transition_lock.lock().await;
        if self.lifecycle.is_shutting_down()
            || self.launch_generation.load(Ordering::SeqCst) != expected_gen
        {
            return PostHandoffOutcome::Superseded(self.status());
        }
        match self.lifecycle.probe_active_child().await {
            ActiveChildProbe::Alive => {
                self.store_status(&ready_status);
                PostHandoffOutcome::PublishedReady(ready_status)
            }
            ActiveChildProbe::Exited(st) => {
                match self.commit_crash_locked(expected_gen, Some(st), build_crashed) {
                    Some((status, exit_code)) => {
                        PostHandoffOutcome::CrashedBeforeReady { status, exit_code }
                    }
                    None => PostHandoffOutcome::Superseded(self.status()),
                }
            }
            ActiveChildProbe::Absent => {
                match self.commit_crash_locked(expected_gen, None, build_crashed) {
                    Some((status, exit_code)) => {
                        PostHandoffOutcome::CrashedBeforeReady { status, exit_code }
                    }
                    None => PostHandoffOutcome::Superseded(self.status()),
                }
            }
        }
    }
}

enum RuntimeLaunch {
    Startup(tokio::sync::oneshot::Receiver<()>),
    Retry,
    AutoRestart { attempt: u32, max_attempts: u32 },
}

enum LaunchAttemptOutcome {
    Ready(LocalRuntimeBootStatus),
    Failed {
        status: LocalRuntimeBootStatus,
        exit_code: Option<i32>,
        retryable: bool,
    },
    Superseded(LocalRuntimeBootStatus),
}

impl LaunchAttemptOutcome {
    fn into_status(self) -> LocalRuntimeBootStatus {
        match self {
            Self::Ready(status) | Self::Failed { status, .. } | Self::Superseded(status) => status,
        }
    }
}

impl RuntimeLaunch {
    // A child can die while either the sidecar or native window is still starting.
    // Keep both waits inside the same generation fence, before the final liveness check.
    async fn await_handoff(
        self,
        ack: impl std::future::Future<Output = Result<(), HostBridgeRpcError>>,
        mut generation_rx: tokio::sync::watch::Receiver<u64>,
        generation: u64,
    ) -> Result<(), HostBridgeRpcError> {
        tokio::select! {
            biased;
            _ = generation_rx.wait_for(|&g| g != generation) => Err(HostBridgeRpcError::unavailable(
                "local runtime launch generation invalidated during sidecar handoff",
            )),
            result = async {
                ack.await?;
                if let Self::Startup(window) = self {
                    window.await.map_err(|_| {
                        HostBridgeRpcError::unavailable("main window setup was cancelled")
                    })?;
                }
                Ok(())
            } => result,
        }
    }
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

/// A live Console recovers via boot-status. Navigating it would discard the
/// renderer (including unsaved input) and reset the native download streams.
fn gateway_navigation_target(current: Option<&Url>, mut gateway: Url) -> Option<Url> {
    let Some(current) = current else {
        return Some(gateway);
    };
    if current.origin() == gateway.origin() {
        return None;
    }
    let local = |url: &Url| {
        matches!(url.scheme(), "http" | "https")
            && url.host_str().is_some_and(crate::is_loopback_host_str)
    };
    if local(current)
        && local(&gateway)
        && current.port_or_known_default() != gateway.port_or_known_default()
    {
        // Copy components, never resolve a path like //host against the new origin.
        gateway.set_path(current.path());
        gateway.set_query(current.query());
        gateway.set_fragment(current.fragment());
    }
    Some(gateway)
}

/// Migrates an already-open `viewer-*` window to a new Gateway origin after a port change,
/// preserving exact path, query, and fragment ONLY for authenticated viewer routes so clicking
/// relative links or `[[Ixxxx]]` references never hits a dead port or triggers an external browser.
pub(crate) fn viewer_gateway_migration_target(
    current: Option<&Url>,
    mut gateway: Url,
) -> Option<Url> {
    let current = current?;
    if current.origin() == gateway.origin() {
        return None;
    }
    if !matches!(current.scheme(), "http" | "https")
        || !matches!(gateway.scheme(), "http" | "https")
    {
        return None;
    }
    let both_loopback = current.host_str().is_some_and(crate::is_loopback_host_str)
        && gateway.host_str().is_some_and(crate::is_loopback_host_str);
    let same_host = current
        .host_str()
        .zip(gateway.host_str())
        .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b));
    if !both_loopback && !same_host {
        return None;
    }
    let gateway_base = gateway.as_str().to_string();
    // Copy components directly without resolving protocol-relative paths against the new origin.
    gateway.set_path(current.path());
    gateway.set_query(current.query());
    gateway.set_fragment(current.fragment());
    crate::is_same_origin_authenticated_viewer_url(&gateway, Some(&gateway_base), None)
        .then_some(gateway)
}

impl LocalRuntimeManager {
    pub fn new(
        app_handle: AppHandle,
        sidecar: Arc<SidecarSupervisor>,
        resource_dir: Option<PathBuf>,
    ) -> Arc<Self> {
        let platform = current_platform_name().to_string();
        let data_dir = resolve_local_data_dir();
        let log_path = resolve_local_runtime_log_path(&data_dir);
        let appearance = read_persisted_boot_appearance_for_data_dir(&data_dir);
        let initial = LocalRuntimeBootStatus {
            phase: "starting".to_string(),
            error_code: None,
            gateway_url: None,
            detected_node_version: None,
            node_binary: sidecar.node_binary_hint(),
            node_source: None,
            required_node_version: minimum_node_version(),
            install_command: default_node_install_command_for(&platform).to_string(),
            log_path: log_path.to_string_lossy().into_owned(),
            detail: None,
            platform,
            app_version: DESKTOP_APP_VERSION.to_string(),
            build_sha: DESKTOP_BUILD_SHA.to_string(),
            launch_generation: 0,
            auto_restarting: None,
            restart_attempt: None,
            max_restart_attempts: None,
            next_retry_delay_ms: None,
            circuit_open: None,
            theme: appearance.theme,
            skin: appearance.skin,
        };
        let lifecycle = Arc::new(SidecarLifecycleCoordinator::new());
        let state = Arc::new(LocalRuntimeStateCoordinator::new(
            Arc::clone(&lifecycle),
            initial,
        ));
        Arc::new(Self {
            resource_dir,
            app_handle,
            sidecar,
            job_object: WindowsJobObject::new()
                .inspect_err(|err| {
                    log_desktop_process_event(&format!("runtime Job Object creation failed: {err}"))
                })
                .ok(),
            lifecycle,
            state,
            boot_lock: Arc::new(tokio::sync::Mutex::new(())),
            restart_tracker: Arc::new(Mutex::new(LocalRuntimeRestartTracker::new())),
        })
    }

    pub fn allowed_gateway_url(&self) -> Option<String> {
        self.state.allowed_gateway_url()
    }

    /// Returns the last session-owned loopback origin for recovery commands while the
    /// main WebView is still displaying the Console from a failed runtime launch.
    pub fn recovery_gateway_url(&self) -> Option<String> {
        self.state.recovery_gateway_url()
    }

    fn record_tracked_pid(&self, pid_path: PathBuf, pid: u32) {
        self.state.record_tracked_pid(pid_path, pid);
    }

    fn cleanup_tracked_pid_file(&self) {
        self.state.cleanup_tracked_pid_file();
    }

    pub fn status(&self) -> LocalRuntimeBootStatus {
        self.state
            .status()
            .with_boot_appearance(read_persisted_boot_appearance())
    }

    fn sync_tray_status(&self, status: &LocalRuntimeBootStatus, auto_restarting: bool) {
        let attempt = status.restart_attempt.unwrap_or(0);
        let max_attempts = status
            .max_restart_attempts
            .unwrap_or(LOCAL_RUNTIME_RESTART_MAX_ATTEMPTS);
        let circuit_open = status.circuit_open.unwrap_or(false);
        let Some((status_text, tooltip)) = format_local_runtime_tray_status(
            &status.phase,
            auto_restarting,
            attempt,
            max_attempts,
            circuit_open,
        ) else {
            return;
        };
        let panic_engaged = self
            .app_handle
            .try_state::<TrayMenuState>()
            .map(|tray_menu| {
                let engaged = tray_menu.is_panic_engaged();
                if !(status.phase == "ready" && engaged) {
                    tray_menu.set_status_text(&status_text);
                }
                engaged
            })
            .unwrap_or(false);
        if !(status.phase == "ready" && panic_engaged) {
            if let Some(tray) = self.app_handle.tray_by_id(TRAY_ID) {
                let _ = tray.set_tooltip(Some(tooltip.as_str()));
            }
        }
    }

    fn record_runtime_ready(self: &Arc<Self>, ready_status: &LocalRuntimeBootStatus) {
        self.state
            .clear_recovery_gateway_if_ready_generation(ready_status.launch_generation);
        {
            let mut tracker = self
                .restart_tracker
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            tracker.record_ready_at(std::time::Instant::now());
        }
        self.sync_tray_status(ready_status, false);

        // Refresh the tray with the live capability tier / pause / panic label once ready,
        // fenced on `ready_gen` so a delayed RPC never overwrites a newer crash/restart status.
        let mgr = Arc::clone(self);
        let ready_gen = ready_status.launch_generation;
        tauri::async_runtime::spawn(async move {
            if let Ok(cfg) = mgr
                .sidecar
                .invoke("leaf_desktop_get_capability_config", None)
                .await
            {
                if !mgr.lifecycle.is_shutting_down()
                    && mgr.state.current_generation() == ready_gen
                    && mgr.status().phase == "ready"
                {
                    crate::tray_and_hotkeys::refresh_tray_tooltip(&mgr.app_handle, &cfg);
                }
            }
        });
    }

    fn update_status(&self, next: LocalRuntimeBootStatus) {
        let next = next.with_boot_appearance(read_persisted_boot_appearance());
        self.state.store_status(&next);
        if matches!(next.phase.as_str(), "error" | "crashed") {
            self.sync_tray_status(&next, false);
        }
        let _ = self.app_handle.emit(LOCAL_RUNTIME_BOOT_EVENT_CHANNEL, next);
    }

    fn emit_runtime_crashed(
        &self,
        crashed_status: LocalRuntimeBootStatus,
        exit_code: Option<i32>,
        auto_restarting: bool,
    ) {
        let crashed_status = crashed_status.with_boot_appearance(read_persisted_boot_appearance());
        let crashed_gen = crashed_status.launch_generation;
        self.sidecar.invalidate_local_gateway(crashed_gen);
        self.state.store_status(&crashed_status);
        self.sync_tray_status(&crashed_status, auto_restarting);
        let exit_payload =
            build_runtime_exited_event_payload(&crashed_status, exit_code, auto_restarting);
        let _ = self
            .app_handle
            .emit(LOCAL_RUNTIME_BOOT_EVENT_CHANNEL, crashed_status);
        let _ = self
            .app_handle
            .emit(LOCAL_RUNTIME_EXITED_EVENT_CHANNEL, exit_payload);
    }

    fn handle_unexpected_runtime_crash(
        self: &Arc<Self>,
        crashed_status: LocalRuntimeBootStatus,
        exit_code: Option<i32>,
    ) {
        if self.lifecycle.is_shutting_down() {
            return;
        }
        let decision = {
            let mut tracker = self
                .restart_tracker
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            tracker.record_failure_at(std::time::Instant::now())
        };
        let log_path = PathBuf::from(&crashed_status.log_path);
        let annotated = annotate_status_for_restart(crashed_status, &decision);
        match decision {
            RestartDecision::ScheduleRestart {
                attempt,
                max_attempts,
                delay,
            } => {
                ensure_log_dir_and_append(
                    &log_path,
                    &format!(
                        "[leaf-desktop] local runtime crashed; scheduling auto-restart {attempt}/{max_attempts} in {}ms",
                        delay.as_millis()
                    ),
                );
                let expected_gen = annotated.launch_generation;
                self.emit_runtime_crashed(annotated, exit_code, true);
                let mgr = Arc::clone(self);
                tauri::async_runtime::spawn(async move {
                    mgr.run_auto_restart_loop(expected_gen, attempt, max_attempts, delay)
                        .await;
                });
            }
            RestartDecision::CircuitOpen {
                attempts,
                max_attempts,
            } => {
                ensure_log_dir_and_append(
                    &log_path,
                    &format!(
                        "[leaf-desktop] local runtime auto-restart circuit breaker opened after {attempts}/{max_attempts} failed attempts"
                    ),
                );
                self.emit_runtime_crashed(annotated, exit_code, false);
            }
        }
    }

    async fn run_auto_restart_loop(
        self: Arc<Self>,
        mut expected_gen: u64,
        mut attempt: u32,
        mut max_attempts: u32,
        mut delay: Duration,
    ) {
        let mut shutdown_rx = self.lifecycle.subscribe_shutdown();
        let mut gen_rx = self.state.subscribe_generation();
        loop {
            if self.lifecycle.is_shutting_down() || self.state.current_generation() != expected_gen
            {
                return;
            }
            tokio::select! {
                _ = async {
                    let _ = shutdown_rx.wait_for(|&s| s).await;
                } => return,
                _ = async {
                    let _ = gen_rx.wait_for(|&g| g != expected_gen).await;
                } => return,
                _ = tokio::time::sleep(delay) => {}
            }
            if self.lifecycle.is_shutting_down() || self.state.current_generation() != expected_gen
            {
                return;
            }

            match self
                .launch_internal(RuntimeLaunch::AutoRestart {
                    attempt,
                    max_attempts,
                })
                .await
            {
                LaunchAttemptOutcome::Ready(_) | LaunchAttemptOutcome::Superseded(_) => return,
                LaunchAttemptOutcome::Failed {
                    status,
                    exit_code,
                    retryable,
                } => {
                    if self.lifecycle.is_shutting_down()
                        || self.state.current_generation() != status.launch_generation
                    {
                        return;
                    }
                    let decision = {
                        let mut tracker = self
                            .restart_tracker
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        if !retryable || is_non_retryable_boot_error(status.error_code.as_deref()) {
                            tracker.trip_circuit()
                        } else {
                            tracker.record_failure_at(std::time::Instant::now())
                        }
                    };
                    let log_path = PathBuf::from(&status.log_path);
                    let annotated = annotate_status_for_restart(status, &decision);
                    match decision {
                        RestartDecision::ScheduleRestart {
                            attempt: next_attempt,
                            max_attempts: next_max,
                            delay: next_delay,
                        } => {
                            ensure_log_dir_and_append(
                                &log_path,
                                &format!(
                                    "[leaf-desktop] local runtime auto-restart attempt {attempt}/{max_attempts} failed; scheduling next attempt {next_attempt}/{next_max} in {}ms",
                                    next_delay.as_millis()
                                ),
                            );
                            expected_gen = annotated.launch_generation;
                            attempt = next_attempt;
                            max_attempts = next_max;
                            delay = next_delay;
                            self.emit_runtime_crashed(annotated, exit_code, true);
                        }
                        RestartDecision::CircuitOpen {
                            attempts,
                            max_attempts: max_a,
                        } => {
                            ensure_log_dir_and_append(
                                &log_path,
                                &format!(
                                    "[leaf-desktop] local runtime auto-restart circuit breaker opened after {attempts}/{max_a} failed attempts"
                                ),
                            );
                            self.emit_runtime_crashed(annotated, exit_code, false);
                            return;
                        }
                    }
                }
            }
        }
    }

    pub fn start_async(self: &Arc<Self>, window: tokio::sync::oneshot::Receiver<()>) {
        let mgr = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let _ = mgr.launch_internal(RuntimeLaunch::Startup(window)).await;
        });
    }

    pub async fn retry(self: &Arc<Self>) -> LocalRuntimeBootStatus {
        {
            let mut tracker = self
                .restart_tracker
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            tracker.reset();
        }
        self.launch_internal(RuntimeLaunch::Retry)
            .await
            .into_status()
    }

    async fn launch_internal(self: &Arc<Self>, launch: RuntimeLaunch) -> LaunchAttemptOutcome {
        let _guard = self.boot_lock.lock().await;
        if self.lifecycle.is_shutting_down() {
            return LaunchAttemptOutcome::Superseded(self.status());
        }
        let my_gen = self.state.begin_launch().await;

        let retry = matches!(launch, RuntimeLaunch::Retry);
        let auto_restart_meta = match launch {
            RuntimeLaunch::AutoRestart {
                attempt,
                max_attempts,
            } => Some((attempt, max_attempts)),
            _ => None,
        };
        let is_auto_restart = auto_restart_meta.is_some();
        if retry || is_auto_restart {
            self.lifecycle
                .terminate_active_child(Duration::from_millis(
                    LOCAL_RUNTIME_GRACEFUL_EXIT_TIMEOUT_MS,
                ))
                .await;
            self.cleanup_tracked_pid_file();
        }

        let platform = current_platform_name().to_string();
        let install_command = default_node_install_command_for(&platform).to_string();
        let data_dir = resolve_local_data_dir();
        let log_path = resolve_local_runtime_log_path(&data_dir);
        let log_path_str = log_path.to_string_lossy().into_owned();
        let initial_node_bin = self.sidecar.node_binary_hint();

        let make_status =
            |phase: &str,
             error_code: Option<&str>,
             gateway_url: Option<String>,
             detected_node_version: Option<String>,
             node_binary: &str,
             node_source: Option<&str>,
             detail: Option<String>| LocalRuntimeBootStatus {
                phase: phase.to_string(),
                error_code: error_code.map(str::to_string),
                gateway_url,
                detected_node_version,
                node_binary: node_binary.to_string(),
                node_source: node_source.map(str::to_string),
                required_node_version: minimum_node_version(),
                install_command: install_command.clone(),
                log_path: log_path_str.clone(),
                detail,
                platform: platform.clone(),
                app_version: DESKTOP_APP_VERSION.to_string(),
                build_sha: DESKTOP_BUILD_SHA.to_string(),
                launch_generation: my_gen,
                auto_restarting: None,
                restart_attempt: None,
                max_restart_attempts: None,
                next_retry_delay_ms: None,
                circuit_open: None,
                theme: None,
                skin: None,
            };

        let mut starting_status = make_status(
            "starting",
            None,
            None,
            None,
            &initial_node_bin,
            None,
            auto_restart_meta.map(|(attempt, max_attempts)| {
                format!("正在自动重启本地 Leaf Agent 服务（第 {attempt}/{max_attempts} 次）…")
            }),
        );
        if let Some((attempt, max_attempts)) = auto_restart_meta {
            starting_status.auto_restarting = Some(true);
            starting_status.restart_attempt = Some(attempt);
            starting_status.max_restart_attempts = Some(max_attempts);
            starting_status.circuit_open = Some(false);
        }
        self.update_status(starting_status);

        let record_failure = |err_status: LocalRuntimeBootStatus, retryable: bool| {
            if is_auto_restart {
                self.state.store_status(&err_status);
            } else {
                self.update_status(err_status.clone());
            }
            LaunchAttemptOutcome::Failed {
                status: err_status,
                exit_code: None,
                retryable,
            }
        };

        // 1. Explicit external Gateway URL override (e.g., LEAF_DESKTOP_GATEWAY_URL)
        if let Some(override_url) = resolve_explicit_gateway_override() {
            ensure_log_dir_and_append(
                &log_path,
                &format!("[leaf-desktop] using explicit gateway override: {override_url}"),
            );
            if let Err(err) = self
                .handoff_gateway_to_sidecar(&override_url, my_gen, &log_path, None, launch)
                .await
            {
                let Some(failed_gen) = self.state.claim_handoff_failure_generation(my_gen).await
                else {
                    return LaunchAttemptOutcome::Superseded(self.status());
                };
                let mut err_status = make_status(
                    "error",
                    Some("sidecar_handoff_failed"),
                    None,
                    None,
                    &initial_node_bin,
                    None,
                    Some(format!(
                        "本地桌面助手未能确认绑定 Gateway 地址（{}）：{}",
                        err.code, err.message
                    )),
                );
                err_status.launch_generation = failed_gen;
                return record_failure(err_status, true);
            }
            if self.lifecycle.is_shutting_down() || self.state.current_generation() != my_gen {
                return LaunchAttemptOutcome::Superseded(self.status());
            }
            let ready = make_status(
                "ready",
                None,
                Some(override_url.clone()),
                None,
                &initial_node_bin,
                None,
                None,
            );
            self.record_runtime_ready(&ready);
            self.update_status(ready.clone());
            self.navigate_main_window_to_gateway(&override_url);
            return LaunchAttemptOutcome::Ready(ready);
        }

        // 2. Preflight Node.js >= 24.15.0 (preferring bundled runtime Node, falling back to system Node),
        //    sharing the singleflight probe cache with `SidecarSupervisor`.
        let (node_bin, detected_version, node_source) = match self
            .sidecar
            .resolve_node_runtime(retry)
            .await
        {
            NodeRuntimeResolution::Ready {
                binary,
                version,
                source,
                probed,
            } => {
                let summary = format_probed_node_candidates(&probed);
                ensure_log_dir_and_append(
                        &log_path,
                        &format!(
                            "[leaf-desktop] selected Node.js runtime: source={} binary={} version={} (probed={summary})",
                            source.as_str(),
                            binary,
                            version
                        ),
                    );
                (binary, version, source)
            }
            NodeRuntimeResolution::TooOld {
                binary,
                version,
                probed,
            } => {
                let detail = format_node_too_old_detail(&version, &probed);
                ensure_log_dir_and_append(&log_path, &format!("[leaf-desktop] {detail}"));
                let err_status = make_status(
                    "error",
                    Some("node_too_old"),
                    None,
                    Some(version),
                    &binary,
                    None,
                    Some(detail),
                );
                return record_failure(err_status, false);
            }
            NodeRuntimeResolution::Missing {
                binary,
                detail,
                probed,
            } => {
                let msg = format!(
                    "未检测到可用的 Node.js {}+（{detail}）。",
                    minimum_node_version()
                );
                ensure_log_dir_and_append(
                    &log_path,
                    &format!("[leaf-desktop] {msg} [candidates_probed={}]", probed.len()),
                );
                let err_status = make_status(
                    "error",
                    Some("node_missing"),
                    None,
                    None,
                    &binary,
                    None,
                    Some(msg),
                );
                return record_failure(err_status, false);
            }
        };
        let node_source_label = node_source.as_str();

        // 3. Locate bundled runtime (`resources/runtime/`)
        let Some(paths) = resolve_local_runtime_paths(self.resource_dir.as_deref()) else {
            let msg = "未找到内置本地运行环境（resources/runtime 或 apps/console/dist 缺失），请重新安装 Leaf Agent。".to_string();
            ensure_log_dir_and_append(&log_path, &format!("[leaf-desktop] {msg}"));
            let err_status = make_status(
                "error",
                Some("runtime_missing"),
                None,
                Some(detected_version),
                &node_bin,
                Some(node_source_label),
                Some(msg),
            );
            return record_failure(err_status, false);
        };

        // 4. Reap any verified stale orphan `desktop-runtime.mjs up` process recorded in `<data_dir>/run/desktop-local-runtime.pid`,
        //    then spawn bundled `leaf up --mode local --process-model inline --host <host> --port <port> --json`
        let _ = std::fs::create_dir_all(&data_dir);
        #[cfg(any(unix, windows))]
        {
            let _ = cleanup_stale_local_runtime_pid(&data_dir, &log_path).await;
        }
        let pid_path = resolve_local_runtime_pid_path(&data_dir);
        let preferred_work_dir = resolve_local_runtime_work_dir(&data_dir);
        // Never inherit an installer/resource directory as the child cwd.  Installers can remove
        // or replace that tree while the runtime is draining, which otherwise makes relative
        // writes fail or pins user data inside the application bundle.
        let preferred_work_dir = if preferred_work_dir.starts_with(&paths.runtime_root) {
            if data_dir.starts_with(&paths.runtime_root) {
                std::env::temp_dir().join("leaf-runtime-work")
            } else {
                data_dir.clone()
            }
        } else {
            preferred_work_dir
        };
        let work_dir = if std::fs::create_dir_all(&preferred_work_dir).is_ok() {
            preferred_work_dir
        } else {
            if data_dir.starts_with(&paths.runtime_root) {
                std::env::temp_dir().join("leaf-runtime-work")
            } else {
                data_dir.clone()
            }
        };
        let (bind_host, bind_port, lan_auth_passphrase, lan_enabled) =
            resolve_local_gateway_bind_with_policy(&data_dir);
        let explicit_port_env = std::env::var("LEAF_GATEWAY_PORT").ok();
        let has_explicit_port = explicit_port_env
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(|s| s.parse::<u16>().ok())
            .is_some();
        let build_id = desktop_build_id();
        let skills_dir = resolve_local_runtime_skills_dir(&paths);
        ensure_log_dir_and_append(
            &log_path,
            &format!(
                "[leaf-desktop] starting local runtime: version={} build_sha={} node_source={} node={} ({}) entry={} host={} port={} lan_pairing={} data_dir={} skills_dir={} cwd={}",
                DESKTOP_APP_VERSION,
                DESKTOP_BUILD_SHA,
                node_source_label,
                node_bin,
                detected_version,
                paths.entry_script.display(),
                bind_host,
                bind_port,
                lan_enabled,
                data_dir.display(),
                skills_dir.display(),
                work_dir.display()
            ),
        );

        let boot_token = match crate::sidecar::generate_sidecar_auth_token() {
            Ok(token) => token,
            Err(err) => {
                return record_failure(
                    make_status(
                        "error",
                        Some("boot_failed"),
                        None,
                        Some(detected_version),
                        &node_bin,
                        Some(node_source_label),
                        Some(err),
                    ),
                    true,
                );
            }
        };
        let runtime_bin_dir = paths.runtime_root.join("bin");
        let enriched_path =
            build_enriched_runtime_path(&node_bin, node_source, Some(&runtime_bin_dir));
        let _ = ensure_private_state_parent_dir(&pid_path);
        let desktop_pid = std::process::id();
        let desktop_started_at = current_process_start_time();
        let mut written_pid: Option<u32> = None;
        let mut io_pair: Option<(tokio::process::ChildStdout, tokio::process::ChildStderr)> = None;
        let job_object = self.job_object.as_ref();
        let spawn_result = self
            .lifecycle
            .spawn_and_register(
                || {
                    let mut cmd = build_local_runtime_command(
                        &node_bin,
                        &paths,
                        &bind_host,
                        &bind_port,
                        &work_dir,
                        &enriched_path,
                        &data_dir,
                        &skills_dir,
                        &build_id,
                        has_explicit_port,
                    );
                    self.sidecar.configure_embedded_ipc(&mut cmd)?;
                    cmd.env("LEAF_NODE_SOURCE", node_source_label);
                    apply_lan_auth_env(&mut cmd, &bind_host, lan_auth_passphrase.as_deref());

                    #[cfg(unix)]
                    {
                        cmd.process_group(0);
                    }
                    #[cfg(target_os = "windows")]
                    {
                        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                        cmd.creation_flags(CREATE_NO_WINDOW);
                    }

                    let mut spawned = cmd.spawn().map_err(|err| {
                        format!("无法启动本地 Leaf Agent 进程 ({node_bin}): {err}")
                    })?;

                    if let (Some(job), Some(pid)) = (job_object, spawned.id()) {
                        if let Err(err) = job.assign_pid(pid) {
                            log_desktop_process_event(&format!(
                                "runtime Job Object assignment failed for PID {pid}: {err}"
                            ));
                        }
                    }
                    // Persist PID metadata atomically right after spawn() to minimize the
                    // crash window before the child is registered and handed its boot token.
                    if let Some(pid) = spawned.id() {
                        let record = LocalRuntimePidRecord {
                            desktop_pid,
                            desktop_started_at: desktop_started_at.clone(),
                            runtime_pid: pid,
                            runtime_started_at: process_start_time_for_pid(pid),
                            pgid: pid,
                            entry_script: paths.entry_script.to_string_lossy().into_owned(),
                            data_dir: data_dir.to_string_lossy().into_owned(),
                        };
                        if let Err(err) = write_local_runtime_pid_file(&pid_path, &record) {
                            ensure_log_dir_and_append(
                                &log_path,
                                &format!(
                                    "[leaf-desktop] warning: could not write PID file {}: {err}",
                                    pid_path.display()
                                ),
                            );
                        } else {
                            written_pid = Some(pid);
                            self.record_tracked_pid(pid_path.clone(), pid);
                        }
                    }
                    let Some(stdout) = spawned.stdout.take() else {
                        let _ = spawned.start_kill();
                        if let Some(pid) = written_pid.take() {
                            remove_local_runtime_pid_file_if_matches(&pid_path, Some(pid));
                        }
                        self.cleanup_tracked_pid_file();
                        return Err("本地运行环境标准输出管道初始化失败。".to_string());
                    };
                    let Some(stderr) = spawned.stderr.take() else {
                        let _ = spawned.start_kill();
                        if let Some(pid) = written_pid.take() {
                            remove_local_runtime_pid_file_if_matches(&pid_path, Some(pid));
                        }
                        self.cleanup_tracked_pid_file();
                        return Err("本地运行环境错误输出管道初始化失败。".to_string());
                    };
                    io_pair = Some((stdout, stderr));
                    Ok(spawned)
                },
                Duration::from_millis(LOCAL_RUNTIME_GRACEFUL_EXIT_TIMEOUT_MS),
            )
            .await;

        let (stdout, stderr, runtime_pid) = match spawn_result {
            Ok(Some(child_pid)) => match io_pair {
                Some(pair) => {
                    if written_pid != Some(child_pid) {
                        let record = LocalRuntimePidRecord {
                            desktop_pid,
                            desktop_started_at: desktop_started_at.clone(),
                            runtime_pid: child_pid,
                            runtime_started_at: process_start_time_for_pid(child_pid),
                            pgid: child_pid,
                            entry_script: paths.entry_script.to_string_lossy().into_owned(),
                            data_dir: data_dir.to_string_lossy().into_owned(),
                        };
                        if let Err(err) = write_local_runtime_pid_file(&pid_path, &record) {
                            ensure_log_dir_and_append(
                                &log_path,
                                &format!(
                                    "[leaf-desktop] warning: could not write PID file {}: {err}",
                                    pid_path.display()
                                ),
                            );
                        } else {
                            self.record_tracked_pid(pid_path.clone(), child_pid);
                        }
                    }
                    (pair.0, pair.1, child_pid)
                }
                None => {
                    self.lifecycle
                        .terminate_active_child(Duration::from_millis(
                            LOCAL_RUNTIME_GRACEFUL_EXIT_TIMEOUT_MS,
                        ))
                        .await;
                    if let Some(pid) = written_pid {
                        remove_local_runtime_pid_file_if_matches(&pid_path, Some(pid));
                    }
                    self.cleanup_tracked_pid_file();
                    let msg = "本地运行环境管道初始化失败。".to_string();
                    let err_status = make_status(
                        "error",
                        Some("boot_failed"),
                        None,
                        Some(detected_version),
                        &node_bin,
                        Some(node_source_label),
                        Some(msg),
                    );
                    return record_failure(err_status, true);
                }
            },
            Ok(None) => {
                if let Some(pid) = written_pid {
                    remove_local_runtime_pid_file_if_matches(&pid_path, Some(pid));
                }
                self.cleanup_tracked_pid_file();
                return LaunchAttemptOutcome::Superseded(self.status());
            }
            Err(err) => {
                if let Some(pid) = written_pid {
                    remove_local_runtime_pid_file_if_matches(&pid_path, Some(pid));
                }
                self.cleanup_tracked_pid_file();
                ensure_log_dir_and_append(&log_path, &format!("[leaf-desktop] spawn error: {err}"));
                let err_status = make_status(
                    "error",
                    Some("boot_failed"),
                    None,
                    Some(detected_version),
                    &node_bin,
                    Some(node_source_label),
                    Some(err),
                );
                return record_failure(err_status, true);
            }
        };

        if let Err(err) = self
            .lifecycle
            .write_active_child_stdin(runtime_pid, format!("{boot_token}\n").as_bytes())
            .await
        {
            self.lifecycle
                .terminate_active_child(Duration::from_millis(
                    LOCAL_RUNTIME_GRACEFUL_EXIT_TIMEOUT_MS,
                ))
                .await;
            self.cleanup_tracked_pid_file();
            return record_failure(
                make_status(
                    "error",
                    Some("boot_failed"),
                    None,
                    Some(detected_version),
                    &node_bin,
                    Some(node_source_label),
                    Some(err),
                ),
                true,
            );
        }
        self.sidecar.bind_embedded_ipc(runtime_pid, boot_token);

        // Drain stderr continuously into the log file & ring buffer
        let recent_stderr: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let stderr_ring = Arc::clone(&recent_stderr);
        let stderr_log_path = log_path.clone();
        tauri::async_runtime::spawn(async move {
            drain_runtime_stderr(
                stderr,
                &stderr_log_path,
                &stderr_ring,
                MAX_RUNTIME_LOG_LINE_BYTES,
            )
            .await;
        });

        // Wait for `leaf.ready` JSON line on stdout within startup budget
        let mut stdout_reader =
            BoundedLogLineReader::new(BufReader::new(stdout), MAX_RUNTIME_LOG_LINE_BYTES);
        let deadline = Instant::now() + Duration::from_millis(LOCAL_RUNTIME_STARTUP_TIMEOUT_MS);
        let mut shutdown_rx = self.lifecycle.subscribe_shutdown();
        if self.lifecycle.is_shutting_down() {
            return LaunchAttemptOutcome::Superseded(self.status());
        }
        let Some(ready_outcome) = wait_for_local_runtime_ready_line(
            &mut stdout_reader,
            crate::instance::isolated().then_some((runtime_pid, data_dir.as_path())),
            &log_path,
            &recent_stderr,
            deadline,
            &mut shutdown_rx,
        )
        .await
        else {
            return LaunchAttemptOutcome::Superseded(self.status());
        };

        match ready_outcome {
            Ok(gateway_url) => {
                // Persist actual loopback port on initial boot so restarts keep the exact same
                // browser origin and preserve localStorage (theme, drafts, starred issues, unread
                // position). Never overwrite an already-persisted preferred port during a transient
                // fallback so the next restart returns to the original origin.
                if let Ok(parsed_ready) = Url::parse(&gateway_url) {
                    if let Some(ready_port) = parsed_ready.port() {
                        let existing_port = read_persisted_desktop_port(&data_dir);
                        match persist_desktop_port_if_unset(
                            &data_dir,
                            ready_port,
                            explicit_port_env.as_deref(),
                        ) {
                            Ok(false) => {
                                if let Some(persisted_port) = existing_port {
                                    if persisted_port != ready_port {
                                        ensure_log_dir_and_append(
                                            &log_path,
                                            &format!(
                                                "[leaf-desktop] local runtime transiently bound to port {ready_port}; preserving persisted desktop-port {persisted_port}"
                                            ),
                                        );
                                    }
                                }
                            }
                            Ok(true) => {}
                            Err(err) => {
                                ensure_log_dir_and_append(
                                    &log_path,
                                    &format!(
                                        "[leaf-desktop] warning: failed to persist desktop port {ready_port}: {err}"
                                    ),
                                );
                            }
                        }
                    }
                }

                // Keep draining remaining stdout lines AND watch for unexpected post-ready exit.
                let watcher_mgr = Arc::clone(self);
                let stdout_log_path = log_path.clone();
                let watcher_stderr = Arc::clone(&recent_stderr);
                let watcher_node_version = detected_version.clone();
                let watcher_node_bin = node_bin.clone();
                let watcher_platform = platform.clone();
                let watcher_install_cmd = install_command.clone();
                let watcher_log_str = log_path_str.clone();
                tauri::async_runtime::spawn(async move {
                    let mut stdout_closed = false;
                    let mut watch_shutdown_rx = watcher_mgr.lifecycle.subscribe_shutdown();
                    let mut watch_gen_rx = watcher_mgr.state.subscribe_generation();
                    let mut poll_tick = new_skip_missed_tick_interval(Duration::from_secs(1));
                    poll_tick.tick().await;
                    let build_crashed = |crashed_gen: u64, exit_code: Option<i32>| {
                        build_runtime_crashed_status(
                            crashed_gen,
                            exit_code,
                            &watcher_stderr,
                            &stdout_log_path,
                            &watcher_log_str,
                            &watcher_node_version,
                            &watcher_node_bin,
                            &watcher_install_cmd,
                            &watcher_platform,
                        )
                    };
                    loop {
                        if watcher_mgr.lifecycle.is_shutting_down()
                            || watcher_mgr.state.current_generation() != my_gen
                        {
                            return;
                        }
                        tokio::select! {
                            _ = async {
                                let _ = watch_shutdown_rx.wait_for(|&s| s).await;
                            } => return,
                            _ = async {
                                let _ = watch_gen_rx.wait_for(|&g| g != my_gen).await;
                            } => return,
                            line_res = stdout_reader.next_line(), if !stdout_closed => {
                                match line_res {
                                    Ok(Some(line)) => {
                                        let formatted = line.format_for_log();
                                        if !formatted.is_empty() {
                                            ensure_log_dir_and_append(
                                                &stdout_log_path,
                                                &format!("[stdout] {formatted}"),
                                            );
                                        }
                                    }
                                    Ok(None) => {
                                        // Never treat stdout EOF on a live child as a crash.
                                        // Briefly check for exit; if child is still alive, stop reading
                                        // stdout and continue polling child exit via `poll_tick`.
                                        for _ in 0..4 {
                                            match watcher_mgr
                                                .state
                                                .try_reap_unexpected_exit(my_gen, &build_crashed)
                                                .await
                                            {
                                                WatcherProbeResult::Crashed { status, exit_code } => {
                                                    watcher_mgr.handle_unexpected_runtime_crash(status, exit_code);
                                                    return;
                                                }
                                                WatcherProbeResult::Stop => return,
                                                WatcherProbeResult::StillAlive => {}
                                            }
                                            tokio::time::sleep(Duration::from_millis(50)).await;
                                        }
                                        stdout_closed = true;
                                        ensure_log_dir_and_append(
                                            &stdout_log_path,
                                            "[leaf-desktop] runtime stdout closed while child process is still alive; continuing exit watch",
                                        );
                                    }
                                    Err(err) => {
                                        // Oversized lines and invalid UTF-8 are handled inside
                                        // `BoundedLogLineReader`; only genuine pipe I/O errors reach here.
                                        for _ in 0..4 {
                                            match watcher_mgr
                                                .state
                                                .try_reap_unexpected_exit(my_gen, &build_crashed)
                                                .await
                                            {
                                                WatcherProbeResult::Crashed { status, exit_code } => {
                                                    watcher_mgr.handle_unexpected_runtime_crash(status, exit_code);
                                                    return;
                                                }
                                                WatcherProbeResult::Stop => return,
                                                WatcherProbeResult::StillAlive => {}
                                            }
                                            tokio::time::sleep(Duration::from_millis(50)).await;
                                        }
                                        stdout_closed = true;
                                        ensure_log_dir_and_append(
                                            &stdout_log_path,
                                            &format!(
                                                "[leaf-desktop] runtime stdout read error ({err}) while child process is still alive; continuing exit watch"
                                            ),
                                        );
                                    }
                                }
                            }
                            _ = poll_tick.tick() => {
                                match watcher_mgr
                                    .state
                                    .try_reap_unexpected_exit(my_gen, &build_crashed)
                                    .await
                                {
                                    WatcherProbeResult::Crashed { status, exit_code } => {
                                        watcher_mgr.handle_unexpected_runtime_crash(status, exit_code);
                                        return;
                                    }
                                    WatcherProbeResult::Stop => return,
                                    WatcherProbeResult::StillAlive => {}
                                }
                            }
                        }
                    }
                });

                ensure_log_dir_and_append(
                    &log_path,
                    &format!("[leaf-desktop] local runtime ready at {gateway_url}"),
                );
                // Only publish ready status & navigate AFTER sidecar acknowledges matching gatewayUrl + generation.
                if let Err(err) = self
                    .handoff_gateway_to_sidecar(
                        &gateway_url,
                        my_gen,
                        &log_path,
                        lan_auth_passphrase,
                        launch,
                    )
                    .await
                {
                    let Some(failed_gen) =
                        self.state.claim_handoff_failure_generation(my_gen).await
                    else {
                        // Generation was already superseded (e.g. runtime crashed during handoff);
                        // preserve the authoritative `crashed` status instead of clobbering it.
                        return LaunchAttemptOutcome::Superseded(self.status());
                    };
                    self.lifecycle
                        .terminate_active_child(Duration::from_millis(
                            LOCAL_RUNTIME_GRACEFUL_EXIT_TIMEOUT_MS,
                        ))
                        .await;
                    self.cleanup_tracked_pid_file();
                    let mut err_status = make_status(
                        "error",
                        Some("sidecar_handoff_failed"),
                        None,
                        Some(detected_version),
                        &node_bin,
                        Some(node_source_label),
                        Some(format!(
                            "本地桌面助手未能确认绑定 Gateway 地址（{}）：{}",
                            err.code, err.message
                        )),
                    );
                    err_status.launch_generation = failed_gen;
                    return record_failure(err_status, true);
                }
                let ready = make_status(
                    "ready",
                    None,
                    Some(gateway_url.clone()),
                    Some(detected_version.clone()),
                    &node_bin,
                    Some(node_source_label),
                    None,
                );
                match self
                    .state
                    .finish_handoff_and_publish_ready(my_gen, ready, |crashed_gen, exit_code| {
                        build_runtime_crashed_status(
                            crashed_gen,
                            exit_code,
                            &recent_stderr,
                            &log_path,
                            &log_path_str,
                            &detected_version,
                            &node_bin,
                            &install_command,
                            &platform,
                        )
                    })
                    .await
                {
                    PostHandoffOutcome::PublishedReady(published) => {
                        self.record_runtime_ready(&published);
                        let _ = self
                            .app_handle
                            .emit(LOCAL_RUNTIME_BOOT_EVENT_CHANNEL, published.clone());
                        self.navigate_main_window_to_gateway(&gateway_url);
                        LaunchAttemptOutcome::Ready(published)
                    }
                    PostHandoffOutcome::CrashedBeforeReady { status, exit_code } => {
                        if is_auto_restart {
                            self.sidecar
                                .invalidate_local_gateway(status.launch_generation);
                            LaunchAttemptOutcome::Failed {
                                status,
                                exit_code,
                                retryable: true,
                            }
                        } else {
                            self.handle_unexpected_runtime_crash(status, exit_code);
                            LaunchAttemptOutcome::Failed {
                                status: self.status(),
                                exit_code,
                                retryable: true,
                            }
                        }
                    }
                    PostHandoffOutcome::Superseded(current) => {
                        LaunchAttemptOutcome::Superseded(current)
                    }
                }
            }
            Err((code, detail)) => {
                ensure_log_dir_and_append(&log_path, &format!("[leaf-desktop] {code}: {detail}"));
                self.lifecycle
                    .terminate_active_child(Duration::from_millis(
                        LOCAL_RUNTIME_GRACEFUL_EXIT_TIMEOUT_MS,
                    ))
                    .await;
                self.cleanup_tracked_pid_file();
                let err_status = make_status(
                    "error",
                    Some(code),
                    None,
                    Some(detected_version),
                    &node_bin,
                    Some(node_source_label),
                    Some(detail),
                );
                record_failure(err_status, true)
            }
        }
    }

    async fn handoff_gateway_to_sidecar(
        &self,
        gateway_url: &str,
        generation: u64,
        log_path: &Path,
        passphrase: Option<String>,
        launch: RuntimeLaunch,
    ) -> Result<(), HostBridgeRpcError> {
        self.state
            .begin_gateway_handoff(generation, gateway_url)
            .await?;
        // Await matching sidecar Gateway URL + generation acknowledgement BEFORE
        // publishing ready or navigating WebView, and abort promptly if `launch_generation` is
        // invalidated (e.g. local runtime crashed during the handoff window).
        let ack =
            self.sidecar
                .notify_local_gateway_url(gateway_url.to_string(), generation, passphrase);
        if let Err(err) = launch
            .await_handoff(ack, self.state.subscribe_generation(), generation)
            .await
        {
            self.sidecar.invalidate_local_gateway(generation + 1);
            self.state
                .clear_allowed_gateway_if_generation(generation)
                .await;
            ensure_log_dir_and_append(
                log_path,
                &format!(
                    "[leaf-desktop] error: sidecar gateway URL handoff failed ({}): {}",
                    err.code, err.message
                ),
            );
            return Err(err);
        }
        Ok(())
    }

    fn navigate_main_window_to_gateway(&self, gateway_url: &str) {
        if let Err(err) = crate::ensure_dynamic_gateway_capability(&self.app_handle, gateway_url) {
            eprintln!(
                "[leaf-desktop] warning: failed to register dynamic Tauri capability for {gateway_url}: {err}"
            );
        }
        let stay_on_dev = std::env::var("LEAF_DESKTOP_STAY_ON_DEV_URL")
            .ok()
            .map(|v| v.trim() == "1" || v.trim().eq_ignore_ascii_case("true"))
            .unwrap_or(false);
        if stay_on_dev {
            return;
        }

        if let Ok(parsed) = Url::parse(gateway_url) {
            if let Some(win) = self.app_handle.get_webview_window("main") {
                if let Some(target) =
                    gateway_navigation_target(win.url().ok().as_ref(), parsed.clone())
                {
                    if let Err(err) = win.navigate(target) {
                        eprintln!(
                            "[leaf-desktop] warning: failed to navigate main window to {gateway_url}: {err}"
                        );
                    }
                }
            }
            for (label, win) in self.app_handle.webview_windows() {
                if !label.starts_with("viewer-") {
                    continue;
                }
                let Some(target) =
                    viewer_gateway_migration_target(win.url().ok().as_ref(), parsed.clone())
                else {
                    continue;
                };
                if let Err(err) = win.navigate(target) {
                    eprintln!(
                        "[leaf-desktop] warning: failed to migrate viewer window {label} to {gateway_url}: {err}"
                    );
                }
            }
        }
    }

    pub async fn shutdown(&self) {
        let _ = self
            .lifecycle
            .shutdown(
                Duration::from_millis(LOCAL_RUNTIME_GRACEFUL_EXIT_TIMEOUT_MS),
                async {},
            )
            .await;
        self.cleanup_tracked_pid_file();
    }

    pub async fn shutdown_bounded(&self, total_budget: Duration) -> TeardownState {
        let grace = compute_bounded_shutdown_grace(total_budget);
        let outcome = match timeout(total_budget, self.lifecycle.shutdown(grace, async {})).await {
            Ok(state) => state,
            Err(_) => {
                eprintln!(
                    "[leaf-desktop] warning: bounded local runtime shutdown exceeded {:?}; force-killing process group",
                    total_budget
                );
                self.lifecycle.try_force_kill_active_child_now();
                TeardownState::Aborted
            }
        };
        self.cleanup_tracked_pid_file();
        outcome
    }
}

pub(crate) fn compute_bounded_shutdown_grace(total_budget: Duration) -> Duration {
    total_budget
        .saturating_sub(Duration::from_millis(LOCAL_RUNTIME_SHUTDOWN_EXIT_MARGIN_MS))
        .min(Duration::from_millis(
            LOCAL_RUNTIME_BOUNDED_GRACEFUL_EXIT_CAP_MS,
        ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use crate::sidecar::write_fake_node_script;
    use std::net::TcpListener;

    #[test]
    fn same_gateway_origin_recovers_without_navigation() {
        let current = Url::parse("http://127.0.0.1:17820/issue/I123?tab=files#top").unwrap();
        let gateway = Url::parse("http://127.0.0.1:17820").unwrap();
        assert_eq!(gateway_navigation_target(Some(&current), gateway), None);
        for target in ["http://localhost:17820", "https://127.0.0.1:17820"] {
            let gateway = Url::parse(target).unwrap();
            assert_eq!(
                gateway_navigation_target(Some(&current), gateway.clone()),
                Some(gateway)
            );
        }
    }

    #[test]
    fn local_gateway_port_change_preserves_route_on_new_origin() {
        let gateway = Url::parse("http://127.0.0.1:17821").unwrap();
        for host in ["127.0.0.1", "localhost"] {
            for route in ["/issue/I123?tab=files#top", "//example.org/a%2Fb?x=%23#%20"] {
                let current = Url::parse(&format!("http://{host}:17820{route}")).unwrap();
                let target = gateway_navigation_target(Some(&current), gateway.clone()).unwrap();
                assert_eq!(target.as_str(), format!("http://127.0.0.1:17821{route}"));
            }
        }
    }

    #[test]
    fn bootstrap_and_unrelated_pages_open_the_gateway_directly() {
        let gateway = Url::parse("http://127.0.0.1:17820").unwrap();
        for source in [
            "tauri://localhost/index.html",
            "http://tauri.localhost/index.html?boot=1",
            "about:blank",
            "https://example.org/private?q=1",
        ] {
            let current = Url::parse(source).unwrap();
            assert_eq!(
                gateway_navigation_target(Some(&current), gateway.clone()),
                Some(gateway.clone())
            );
        }
        assert_eq!(
            gateway_navigation_target(None, gateway.clone()),
            Some(gateway)
        );
    }

    #[test]
    fn viewer_gateway_migration_preserves_authenticated_routes_and_rejects_non_viewer_urls() {
        let gateway = Url::parse("http://127.0.0.1:17821").unwrap();

        // Same origin -> no-op (avoid unnecessary reload when Gateway restarts on same port)
        let same = Url::parse("http://127.0.0.1:17821/api/deliverables/I104/report.html").unwrap();
        assert_eq!(
            viewer_gateway_migration_target(Some(&same), gateway.clone()),
            None
        );

        // Port change across loopback hosts migrates all 4 authenticated viewer prefixes
        for host in ["127.0.0.1", "localhost"] {
            for route in [
                "/api/deliverables/I104/report.html?v=2#sec-1",
                "/api/files/doc.pdf?download=1",
                "/api/images/diagram.png",
                "/api/attachments/att-42",
            ] {
                let current = Url::parse(&format!("http://{host}:17820{route}")).unwrap();
                let migrated =
                    viewer_gateway_migration_target(Some(&current), gateway.clone()).unwrap();
                assert_eq!(migrated.as_str(), format!("http://127.0.0.1:17821{route}"));
            }
        }

        // Same-host LAN port change also migrates authenticated viewer routes
        let lan_current =
            Url::parse("http://192.168.1.42:17820/api/deliverables/I1/out.html").unwrap();
        let lan_next = Url::parse("http://192.168.1.42:17821").unwrap();
        assert_eq!(
            viewer_gateway_migration_target(Some(&lan_current), lan_next)
                .unwrap()
                .as_str(),
            "http://192.168.1.42:17821/api/deliverables/I1/out.html"
        );

        // Non-viewer routes, blank pages, external origins, and protocol-relative paths stay untouched
        for ignored in [
            "about:blank",
            "tauri://localhost/index.html",
            "http://127.0.0.1:17820/",
            "http://127.0.0.1:17820/issue/I104",
            "http://127.0.0.1:17820/settings",
            "http://127.0.0.1:17820//evil.example/api/files/x",
            "https://evil.example.com/api/deliverables/I1/report.html",
        ] {
            let current = Url::parse(ignored).unwrap();
            assert_eq!(
                viewer_gateway_migration_target(Some(&current), gateway.clone()),
                None,
                "viewer migration must ignore {ignored}"
            );
        }
        assert_eq!(viewer_gateway_migration_target(None, gateway), None);
    }

    #[test]
    fn transient_port_fallback_never_overwrites_persisted_desktop_port() {
        let base = tempfile::tempdir().expect("tempdir");

        // Explicit LEAF_GATEWAY_PORT=0 (e.g. isolated instance) never writes desktop-port.
        assert!(!persist_desktop_port_if_unset(base.path(), 17820, Some("0")).unwrap());
        assert_eq!(read_persisted_desktop_port(base.path()), None);

        // Initial launch writes preferred port 17820.
        assert!(persist_desktop_port_if_unset(base.path(), 17820, None).unwrap());
        assert_eq!(read_persisted_desktop_port(base.path()), Some(17820));

        // Transient fallback to 17821 must NOT overwrite persisted 17820.
        assert!(!persist_desktop_port_if_unset(base.path(), 17821, None).unwrap());
        assert_eq!(read_persisted_desktop_port(base.path()), Some(17820));

        // Explicit override port also preserves existing persisted desktop-port.
        assert!(!persist_desktop_port_if_unset(base.path(), 19000, Some("19000")).unwrap());
        assert_eq!(read_persisted_desktop_port(base.path()), Some(17820));

        // Once 17820 is free again on the next launch, selection returns to 17820.
        assert_eq!(
            select_stable_local_gateway_port_with_probe(base.path(), None, |p| p != 17820),
            17821
        );
        assert_eq!(
            select_stable_local_gateway_port_with_probe(base.path(), None, |_| true),
            17820
        );

        // Corrupt desktop-port file recovers cleanly on next launch.
        std::fs::write(resolve_desktop_port_path(base.path()), "corrupt\n").unwrap();
        assert_eq!(read_persisted_desktop_port(base.path()), None);
        assert!(persist_desktop_port_if_unset(base.path(), 17822, None).unwrap());
        assert_eq!(read_persisted_desktop_port(base.path()), Some(17822));
    }

    #[test]
    fn isolated_ready_requires_the_spawned_inline_child_and_its_own_database() {
        let profile = Path::new("isolated");
        let child = Some((42, profile));
        let mut ready = serde_json::json!({
            "event": "leaf.ready",
            "gateway": {"pid": 42, "url": "http://127.0.0.1:54321"},
            "kernel": {"pid": 42, "stateDbPath": profile.join("state.db")}
        });
        assert_eq!(
            ready_gateway_url(&ready.to_string(), child).as_deref(),
            Some("http://127.0.0.1:54321")
        );
        for (field, value) in [
            ("/gateway/pid", Value::from(123)),
            ("/kernel/pid", Value::from(123)),
            ("/kernel/stateDbPath", Value::from("daily/state.db")),
            ("/gateway/url", Value::from("http://0.0.0.0:54321")),
            ("/gateway/url", Value::from("http://127.0.0.1:0")),
        ] {
            let original = std::mem::replace(ready.pointer_mut(field).unwrap(), value);
            assert_eq!(ready_gateway_url(&ready.to_string(), child), None);
            *ready.pointer_mut(field).unwrap() = original;
        }
    }

    #[test]
    fn translocation_requires_exact_bundle_and_independent_process_evidence() {
        let path = "/private/var/folders/aa/abc_123/T/AppTranslocation/01234567-89AB-CDEF-0123-456789ABCDEF/d/Leaf Agent.app/Contents/Resources/resources/runtime/bin/leaf.mjs";
        let identity = translocated_entry(path).unwrap();
        assert_eq!(
            translocated_entry(&path.replace("89AB", "ffff")),
            Some(identity)
        );
        assert_ne!(
            translocated_entry(&path.replace("abc_123", "other")),
            Some(identity)
        );
        assert_ne!(
            translocated_entry(&path.replace("bin/leaf.mjs", "packages/cli/dist/leaf.js")),
            Some(identity)
        );
        for bad in [
            path.replace("89AB", "oops"),
            path.replace("Leaf Agent", "Other"),
            path.replace("bin/", "../bin/"),
            path.replace("/private/var", "/tmp"),
        ] {
            assert!(translocated_entry(&bad).is_none());
        }
        let mut bytes = 7i32.to_ne_bytes().to_vec();
        bytes.extend_from_slice(
            format!("/bin/node\0\0node\0{path}\0up\0--mode\0local\0--process-model\0inline\0")
                .as_bytes(),
        );
        assert!(!translocated_snapshot_matches(&bytes, path, "/data"));
        bytes.extend_from_slice(b"LEAF_DATA_DIR=/data\0");
        assert!(translocated_snapshot_matches(&bytes, path, "/data"));
        assert!(!translocated_snapshot_matches(&bytes, path, "/other"));
        assert!(!translocated_snapshot_matches(&bytes, "leaf.mjs", "/data"));
        bytes[..4].copy_from_slice(&8i32.to_ne_bytes());
        assert!(!translocated_snapshot_matches(&bytes, path, "/data"));
    }

    #[test]
    fn parses_node_version_output_across_formats() {
        assert_eq!(parse_node_version_output("v24.21.0\n"), Some((24, 21, 0)));
        assert_eq!(parse_node_version_output("v22.14.0"), Some((22, 14, 0)));
        assert_eq!(
            parse_node_version_output("24.0.0-nightly"),
            Some((24, 0, 0))
        );
        assert_eq!(parse_node_version_output(""), None);
        assert_eq!(parse_node_version_output("not-a-version"), None);
    }

    #[test]
    fn formats_node_too_old_diagnostic_with_all_probed_candidates() {
        use crate::sidecar::NodeCandidateProbe;

        let probed = vec![
            ProbedNodeCandidate {
                binary: "/usr/bin/node".to_string(),
                probe: NodeCandidateProbe::Version {
                    raw: "v18.20.0".to_string(),
                    major: 18,
                    minor: 20,
                    patch: 0,
                },
            },
            ProbedNodeCandidate {
                binary: "/usr/local/bin/node".to_string(),
                probe: NodeCandidateProbe::Version {
                    raw: "v20.19.0".to_string(),
                    major: 20,
                    minor: 19,
                    patch: 0,
                },
            },
        ];
        let detail = format_node_too_old_detail("v20.19.0", &probed);
        assert!(detail.contains("v20.19.0"));
        assert!(detail.contains("已探测：/usr/bin/node (v18.20.0), /usr/local/bin/node (v20.19.0)"));
        assert!(detail.contains("Node.js >= 24.15.0"));
        assert!(!detail.contains(" / "));
    }

    #[test]
    fn provides_safe_platform_specific_install_commands() {
        let mac_cmd = default_node_install_command_for("macos");
        assert!(mac_cmd.contains("brew install node@24"));
        assert!(
            !mac_cmd.contains("--overwrite") && !mac_cmd.contains("--force"),
            "macOS install command must never overwrite user's global node symlink: {mac_cmd}"
        );

        assert!(default_node_install_command_for("windows").contains("winget"));

        let linux_cmd = default_node_install_command_for("linux");
        assert_eq!(linux_cmd, "fnm install 24 && fnm default 24");
        assert!(
            !linux_cmd.contains("curl ")
                && !linux_cmd.contains("| bash")
                && !linux_cmd.contains("| sh"),
            "Linux install command must never suggest curl | bash: {linux_cmd}"
        );
        assert!(!linux_cmd.contains('#'));
        assert!(linux_cmd.contains("24"));
    }

    #[test]
    fn classifies_ipc_in_use_and_port_in_use_distinctly_from_boot_failed() {
        let (code, detail) = classify_local_runtime_boot_error(
            "Error: IPC endpoint already in use by a live server (/home/user/.leaf/kernel.sock)",
        );
        assert_eq!(code, "ipc_in_use");
        assert!(detail.contains("leaf up"));

        let (win_pipe_code, win_pipe_detail) = classify_local_runtime_boot_error(
            r"Error: listen EADDRINUSE: address already in use \\.\pipe\leaf-kernel-1a2b3c4d",
        );
        assert_eq!(win_pipe_code, "ipc_in_use");
        assert!(win_pipe_detail.contains("leaf up"));

        let (win_pipe_slash_code, _) = classify_local_runtime_boot_error(
            "Error: listen EADDRINUSE: address already in use //./pipe/leaf-kernel-1a2b3c4d",
        );
        assert_eq!(win_pipe_slash_code, "ipc_in_use");

        let (named_pipe_code, _) =
            classify_local_runtime_boot_error("Error: Windows named pipe address already in use");
        assert_eq!(named_pipe_code, "ipc_in_use");

        let (port_code, port_detail) = classify_local_runtime_boot_error(
            "Error: listen EADDRINUSE: address already in use 127.0.0.1:17820",
        );
        assert_eq!(port_code, "port_in_use");
        assert!(port_detail.contains("EADDRINUSE"));

        let (generic_code, generic_detail) =
            classify_local_runtime_boot_error("SyntaxError: unexpected token");
        assert_eq!(generic_code, "boot_failed");
        assert!(generic_detail.contains("SyntaxError"));

        let (empty_code, empty_detail) = classify_local_runtime_boot_error("   ");
        assert_eq!(empty_code, "boot_failed");
        assert!(!empty_detail.contains(" / "));
        assert!(!detail.contains(" / "));

        // `leaf up --json` single-instance lock (`cli.fatal` wrapping `Leaf is already running in ...`)
        // must classify as `ipc_in_use` and unwrap raw JSON into human-readable summary.
        let cli_fatal_already_running = r#"{"event":"cli.fatal","ts":1766633297000,"error":"Leaf is already running in /home/user/.leaf (PID 12345, http://127.0.0.1:3140, state DB /home/user/.leaf/state.db). Stop it before starting another instance."}"#;
        let (running_code, running_detail) =
            classify_local_runtime_boot_error(cli_fatal_already_running);
        assert_eq!(running_code, "ipc_in_use");
        assert!(running_detail.contains("Leaf is already running in /home/user/.leaf"));
        assert!(running_detail.contains("http://127.0.0.1:3140"));
        assert!(!running_detail.contains(r#""event":"cli.fatal""#));

        // Plain-text `already running in` and `State DB already in use` + JSON-escaped Windows named pipes
        let (plain_running_code, _) = classify_local_runtime_boot_error(
            "leaf: Leaf is already running in /Users/alice/.leaf (PID 99, http://127.0.0.1:17820, state DB /Users/alice/.leaf/state.db). Stop it before starting another instance.",
        );
        assert_eq!(plain_running_code, "ipc_in_use");

        let (state_db_code, state_db_detail) = classify_local_runtime_boot_error(
            r#"{"event":"cli.fatal","ts":123,"error":"State DB already in use by another Kernel: /home/user/.leaf/state.db"}"#,
        );
        assert_eq!(state_db_code, "ipc_in_use");
        assert!(!state_db_detail.contains(r#""event":"cli.fatal""#));

        let (json_win_pipe_code, json_win_pipe_detail) = classify_local_runtime_boot_error(
            r#"{"event":"cli.fatal","ts":123,"error":"listen EADDRINUSE: address already in use \\\\.\\pipe\\leaf-kernel-1a2b3c4d"}"#,
        );
        assert_eq!(json_win_pipe_code, "ipc_in_use");
        assert!(json_win_pipe_detail.contains(r"\\.\pipe\leaf-kernel-1a2b3c4d"));
        assert!(!json_win_pipe_detail.contains(r#""event":"cli.fatal""#));

        let (json_generic_code, json_generic_detail) = classify_local_runtime_boot_error(
            r#"{"event":"cli.fatal","ts":123,"error":"SyntaxError: Unexpected end of JSON input"}"#,
        );
        assert_eq!(json_generic_code, "boot_failed");
        assert_eq!(
            json_generic_detail,
            "本地 Leaf Agent 启动失败：SyntaxError: Unexpected end of JSON input"
        );
    }

    #[test]
    fn only_nonprivileged_tcp_listen_eacces_is_a_port_conflict() {
        let fatal = r#"{"event":"cli.fatal","ts":123,"error":"listen EACCES: permission denied 127.0.0.1:17820"}"#;
        assert_eq!(classify_local_runtime_boot_error(fatal).0, "port_in_use");
        for endpoint in [
            "127.0.0.1:17820",
            "0.0.0.0:1024",
            "::1:65535",
            "[::1]:17820",
        ] {
            let stderr =
                format!("Error: listen EACCES: permission denied {endpoint}\n    at Server.listen");
            let (code, detail) = classify_local_runtime_boot_error(&stderr);
            assert_eq!(code, "port_in_use", "{endpoint}");
            assert!(detail.contains("Hyper-V") && detail.contains(endpoint));
        }
        for stderr in [
            "listen EACCES: permission denied 127.0.0.1:1023",
            "listen EACCES: permission denied 127.0.0.1:65536",
            "connect EACCES: permission denied 127.0.0.1:17820",
            "listen EACCES: permission denied /tmp/kernel.sock\nat Server.listen (node:net:17820:1)",
            r"listen EACCES: permission denied \\.\pipe\leaf-kernel-17820",
            "EACCES: permission denied, open 'desktop-port'",
        ] {
            assert_eq!(classify_local_runtime_boot_error(stderr).0, "boot_failed", "{stderr}");
        }
    }

    #[test]
    fn loopback_probe_rejects_a_port_held_by_a_wildcard_listener() {
        let listener = TcpListener::bind(("0.0.0.0", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(!is_loopback_port_available("localhost", port));
        assert!(is_loopback_port_available("127.0.0.1", 0));
    }

    #[test]
    fn selects_and_persists_stable_local_gateway_port_across_restarts() {
        let base =
            std::env::temp_dir().join(format!("leaf-rust-stable-port-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).expect("mkdir base");

        // 1. First launch picks preferred port 17820 when all preferred ports are free
        let first_port = select_stable_local_gateway_port_with_probe(&base, None, |_| true);
        assert_eq!(first_port, PREFERRED_LOCAL_GATEWAY_PORT_START);

        // 2. When 17820 is occupied, picks 17821
        let second_port = select_stable_local_gateway_port_with_probe(&base, None, |p| {
            p != PREFERRED_LOCAL_GATEWAY_PORT_START
        });
        assert_eq!(second_port, PREFERRED_LOCAL_GATEWAY_PORT_START + 1);

        // 3. Persist 17823 -> subsequent restart reuses exact same persisted port 17823
        write_persisted_desktop_port(&base, 17823).expect("persist desktop port");
        assert_eq!(read_persisted_desktop_port(&base), Some(17823));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let metadata = resolve_desktop_port_path(&base).metadata().unwrap();
            assert_eq!(metadata.permissions().mode() & 0o777, 0o600);
        }
        let restarted_port = select_stable_local_gateway_port_with_probe(&base, None, |_| true);
        assert_eq!(restarted_port, 17823);

        // 4. If persisted port 17823 is occupied, falls through to first free preferred port
        let fallback_pref =
            select_stable_local_gateway_port_with_probe(&base, None, |p| p != 17823);
        assert_eq!(fallback_pref, PREFERRED_LOCAL_GATEWAY_PORT_START);

        // 5. If ALL preferred ports (and persisted port) are occupied, falls back to 0
        let all_busy = select_stable_local_gateway_port_with_probe(&base, None, |_| false);
        assert_eq!(all_busy, 0);

        // 6. Explicit LEAF_GATEWAY_PORT always wins
        assert_eq!(
            select_stable_local_gateway_port_with_probe(&base, Some("4123"), |_| false),
            4123
        );
        assert_eq!(
            select_stable_local_gateway_port_with_probe(&base, Some("0"), |_| true),
            0
        );

        // Real loopback probe must skip a busy persisted port. Keep the listener
        // bound throughout. Once dropped, another process can claim the port.
        let occupied = TcpListener::bind(("127.0.0.1", 0)).expect("bind ephemeral port");
        let busy_port = occupied.local_addr().expect("local addr").port();
        write_persisted_desktop_port(&base, busy_port).expect("persist busy port");
        let (_, chosen_str) =
            resolve_local_gateway_bind_for_data_dir(Some("127.0.0.1"), None, &base);
        let chosen: u16 = chosen_str.parse().expect("valid u16");
        assert_ne!(chosen, busy_port, "must not select occupied port");
        // Model a restart where only this persisted (non-preferred) port is free.
        let reused = select_stable_local_gateway_port_with_probe(&base, None, |p| p == busy_port);
        assert_eq!(reused, busy_port);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn resolves_writable_work_dir_preferring_home_over_data_dir() {
        let data_dir = PathBuf::from("/Users/ada/.leaf");
        assert_eq!(
            resolve_local_runtime_work_dir_with(Some("/Users/ada"), &data_dir),
            PathBuf::from("/Users/ada")
        );
        assert_eq!(
            resolve_local_runtime_work_dir_with(Some("   "), &data_dir),
            data_dir
        );
        assert_eq!(
            resolve_local_runtime_work_dir_with(None, &data_dir),
            data_dir
        );
    }

    #[test]
    fn resolves_local_data_dir_without_polluting_cwd() {
        // Explicit LEAF_DATA_DIR always takes precedence across all platforms
        assert_eq!(
            resolve_local_data_dir_with(
                Some("/custom/leaf-data"),
                Some(r"C:\Users\Ada\AppData\Local"),
                Some("/home/ada/.local/share"),
                Some("/home/ada"),
                "linux",
            ),
            PathBuf::from("/custom/leaf-data")
        );
        // Windows: %LOCALAPPDATA%\leaf, fallback %USERPROFILE%\AppData\Local\leaf
        assert_eq!(
            resolve_local_data_dir_with(
                None,
                Some(r"C:\Users\Ada\AppData\Local"),
                Some("/ignored/xdg"),
                Some(r"C:\Users\Ada"),
                "windows",
            ),
            PathBuf::from(r"C:\Users\Ada\AppData\Local").join("leaf")
        );
        assert_eq!(
            resolve_local_data_dir_with(
                None,
                None,
                Some("/ignored/xdg"),
                Some(r"C:\Users\Ada"),
                "windows",
            ),
            PathBuf::from(r"C:\Users\Ada")
                .join("AppData")
                .join("Local")
                .join("leaf")
        );
        // Linux: $XDG_DATA_HOME/leaf when absolute, else ~/.leaf (relative XDG_DATA_HOME ignored)
        assert_eq!(
            resolve_local_data_dir_with(
                None,
                None,
                Some("/home/ada/.local/share"),
                Some("/home/ada"),
                "linux",
            ),
            PathBuf::from("/home/ada/.local/share").join("leaf")
        );
        assert_eq!(
            resolve_local_data_dir_with(
                None,
                None,
                Some("relative/xdg"),
                Some("/home/ada"),
                "linux",
            ),
            PathBuf::from("/home/ada").join(".leaf")
        );
        assert_eq!(
            resolve_local_data_dir_with(None, None, None, Some("/home/ada"), "linux"),
            PathBuf::from("/home/ada").join(".leaf")
        );
        // macOS: respects absolute XDG_DATA_HOME when $XDG_DATA_HOME/leaf exists or ~/.leaf does not
        assert_eq!(
            resolve_local_data_dir_with(
                None,
                None,
                Some("/Users/ada/.local/share"),
                Some("/Users/ada"),
                "macos",
            ),
            PathBuf::from("/Users/ada/.local/share").join("leaf")
        );
        assert_eq!(
            resolve_local_data_dir_with(
                None,
                None,
                Some("relative/xdg"),
                Some("/Users/ada"),
                "macos",
            ),
            PathBuf::from("/Users/ada").join(".leaf")
        );
        let mac_tmp = tempfile::tempdir().unwrap();
        let mac_home = mac_tmp.path().join("home");
        let mac_xdg = mac_tmp.path().join("xdg");
        std::fs::create_dir_all(mac_home.join(".leaf")).unwrap();
        assert_eq!(
            resolve_local_data_dir_with(None, None, mac_xdg.to_str(), mac_home.to_str(), "macos"),
            mac_home.join(".leaf")
        );
        std::fs::create_dir_all(mac_xdg.join("leaf")).unwrap();
        assert_eq!(
            resolve_local_data_dir_with(None, None, mac_xdg.to_str(), mac_home.to_str(), "macos"),
            mac_xdg.join("leaf")
        );
    }

    #[test]
    fn resolves_explicit_gateway_override_safely() {
        assert_eq!(
            resolve_explicit_gateway_override_from(Some("http://127.0.0.1:4123/"), None, None),
            Some("http://127.0.0.1:4123".to_string())
        );
        assert_eq!(
            resolve_explicit_gateway_override_from(None, Some("http://127.0.0.1:3140"), Some("1")),
            Some("http://127.0.0.1:3140".to_string())
        );
        assert_eq!(
            resolve_explicit_gateway_override_from(None, Some("http://127.0.0.1:3140"), None),
            None
        );
        assert_eq!(
            resolve_explicit_gateway_override_from(Some("javascript:alert(1)"), None, None),
            None
        );
    }

    #[test]
    fn extracts_ready_gateway_url_strictly_from_leaf_ready_event() {
        let ready = r#"{"event":"leaf.ready","mode":"local","gateway":{"url":"http://127.0.0.1:49152/","pid":123}}"#;
        assert_eq!(
            ready_gateway_url(ready, None),
            Some("http://127.0.0.1:49152".to_string())
        );
        assert_eq!(
            ready_gateway_url(
                r#"{"event":"other","gateway":{"url":"http://127.0.0.1:49152"}}"#,
                None,
            ),
            None
        );
        assert_eq!(
            ready_gateway_url(
                r#"{"event":"leaf.ready","gateway":{"url":"file:///etc/passwd"}}"#,
                None,
            ),
            None
        );
        assert_eq!(ready_gateway_url("plain log line", None), None);
        assert_eq!(
            ready_gateway_url(
                r#"{"event":"leaf.ready","mode":"local","gateway":{"url":"http://0.0.0.0:17820/","pid":123}}"#,
                None,
            ),
            Some("http://127.0.0.1:17820".to_string())
        );
        assert_eq!(
            ready_gateway_url(
                r#"{"event":"leaf.ready","mode":"local","gateway":{"url":"http://[::]:17820/","pid":123}}"#,
                None,
            ),
            Some("http://127.0.0.1:17820".to_string())
        );
        assert_eq!(
            ready_gateway_url(
                r#"{"event":"leaf.ready","mode":"local","gateway":{"url":"http://[0:0:0:0:0:0:0:0]:17820/","pid":123}}"#,
                None,
            ),
            Some("http://127.0.0.1:17820".to_string())
        );
        assert_eq!(
            ready_gateway_url(
                r#"{"event":"leaf.ready","mode":"local","gateway":{"url":"http://[::0]:17820","pid":123}}"#,
                None,
            ),
            Some("http://127.0.0.1:17820".to_string())
        );
        assert_eq!(
            ready_gateway_url(
                r#"{"event":"leaf.ready","mode":"local","gateway":{"url":"https://0.0.0.0:17820/","pid":123}}"#,
                None,
            ),
            Some("https://127.0.0.1:17820".to_string())
        );
        assert_eq!(
            ready_gateway_url(
                r#"{"event":"leaf.ready","mode":"local","gateway":{"url":"https://[::]:17820/","pid":123}}"#,
                None,
            ),
            Some("https://127.0.0.1:17820".to_string())
        );
        // Specific LAN / Tailscale interface IPs must be preserved as-is because Gateway
        // binds exclusively to that interface (not 127.0.0.1); Sidecar verifies the IP
        // belongs to a local interface before authenticating.
        assert_eq!(
            ready_gateway_url(
                r#"{"event":"leaf.ready","mode":"local","gateway":{"url":"http://192.168.1.10:17820/","pid":123}}"#,
                None,
            ),
            Some("http://192.168.1.10:17820".to_string())
        );
        assert_eq!(
            ready_gateway_url(
                r#"{"event":"leaf.ready","mode":"local","gateway":{"url":"http://100.64.0.8:17820","pid":123}}"#,
                None,
            ),
            Some("http://100.64.0.8:17820".to_string())
        );
        assert_eq!(
            ready_gateway_url(
                r#"{"event":"leaf.ready","mode":"local","gateway":{"url":"http://[fd7a:115c:a1e0::8]:17820/","pid":123}}"#,
                None,
            ),
            Some("http://[fd7a:115c:a1e0::8]:17820".to_string())
        );
    }

    #[test]
    fn enforces_auth_passphrase_for_lan_bind_policy_and_defaults_to_loopback() {
        let base =
            std::env::temp_dir().join(format!("leaf-rust-lan-bind-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).expect("mkdir base");

        // 1. Default stays safely on 127.0.0.1
        assert_eq!(
            resolve_local_gateway_lan_bind_policy(None, None, None, &base),
            ("127.0.0.1".to_string(), None, false)
        );

        // 2. Opting into LAN without passphrase fails closed to 127.0.0.1 (never unauthenticated 0.0.0.0)
        assert_eq!(
            resolve_local_gateway_lan_bind_policy(None, Some("1"), None, &base),
            ("127.0.0.1".to_string(), None, false)
        );
        assert_eq!(
            resolve_local_gateway_lan_bind_policy(Some("0.0.0.0"), None, None, &base),
            ("127.0.0.1".to_string(), None, false)
        );

        // 3. Opting into LAN with env passphrase allows 0.0.0.0 with auth enforced
        assert_eq!(
            resolve_local_gateway_lan_bind_policy(
                None,
                Some("1"),
                Some("super-secret-lan-passphrase"),
                &base
            ),
            (
                "0.0.0.0".to_string(),
                Some("super-secret-lan-passphrase".to_string()),
                true
            )
        );

        // 4. Persisted desktop-lan-bind.json + desktop-lan-auth-passphrase enables 0.0.0.0
        std::fs::write(resolve_desktop_lan_bind_path(&base), r#"{"enabled":true}"#)
            .expect("write lan bind");
        std::fs::write(
            resolve_desktop_lan_auth_passphrase_path(&base),
            "persisted-strong-passphrase-1234",
        )
        .expect("write lan passphrase");
        assert_eq!(
            resolve_local_gateway_lan_bind_policy(None, None, None, &base),
            (
                "0.0.0.0".to_string(),
                Some("persisted-strong-passphrase-1234".to_string()),
                true
            )
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn resolves_bundled_runtime_paths_from_staged_directory() {
        let base =
            std::env::temp_dir().join(format!("leaf-rust-runtime-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let rt = base.join("resources").join("runtime");
        std::fs::create_dir_all(rt.join("bin")).expect("mkdir bin");
        std::fs::create_dir_all(rt.join("apps").join("console").join("dist"))
            .expect("mkdir console");
        std::fs::write(rt.join("bin").join("desktop-runtime.mjs"), "// leaf")
            .expect("write desktop-runtime.mjs");
        std::fs::write(
            rt.join("apps")
                .join("console")
                .join("dist")
                .join("index.html"),
            "<!doctype html>",
        )
        .expect("write index.html");

        let resolved =
            resolve_local_runtime_paths_from_candidates(&[base.join("nonexistent"), rt.clone()])
                .expect("should resolve staged runtime");
        assert_eq!(resolved.runtime_root, rt);
        assert_eq!(
            resolved.entry_script,
            rt.join("bin").join("desktop-runtime.mjs")
        );
        assert_eq!(
            resolved.console_dist_dir,
            rt.join("apps").join("console").join("dist")
        );
        assert_eq!(resolved.skills_dir, rt.join("skills"));

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn injects_leaf_skills_dir_into_local_runtime_command() {
        let rt = PathBuf::from("/Applications/Leaf Agent.app/Contents/Resources/resources/runtime");
        let paths = LocalRuntimePaths {
            runtime_root: rt.clone(),
            entry_script: rt.join("bin").join("desktop-runtime.mjs"),
            console_dist_dir: rt.join("apps").join("console").join("dist"),
            skills_dir: rt.join("skills"),
        };

        assert_eq!(
            resolve_local_runtime_skills_dir_with(None, &paths),
            rt.join("skills")
        );
        assert_eq!(
            resolve_local_runtime_skills_dir_with(Some("   "), &paths),
            rt.join("skills")
        );
        assert_eq!(
            resolve_local_runtime_skills_dir_with(Some("/custom/leaf-skills"), &paths),
            PathBuf::from("/custom/leaf-skills")
        );

        let data_dir = PathBuf::from("/Users/ada/.leaf");
        let work_dir = PathBuf::from("/Users/ada");
        let skills_dir = resolve_local_runtime_skills_dir_with(None, &paths);
        let cmd = build_local_runtime_command(
            "/opt/homebrew/opt/node@24/bin/node",
            &paths,
            "127.0.0.1",
            "17820",
            &work_dir,
            std::ffi::OsStr::new("/usr/bin"),
            &data_dir,
            &skills_dir,
            "0.1.1+test",
            false,
        );
        let envs: std::collections::HashMap<&std::ffi::OsStr, Option<&std::ffi::OsStr>> =
            cmd.as_std().get_envs().collect();
        assert_eq!(
            envs.get(std::ffi::OsStr::new("LEAF_RUNTIME_ROOT"))
                .copied()
                .flatten(),
            Some(paths.runtime_root.as_os_str())
        );
        assert_eq!(
            envs.get(std::ffi::OsStr::new("LEAF_SKILLS_DIR"))
                .copied()
                .flatten(),
            Some(paths.skills_dir.as_os_str()),
            "local runtime command must inject LEAF_SKILLS_DIR pointing to bundled skills/"
        );
        assert_eq!(
            envs.get(std::ffi::OsStr::new("LEAF_CONSOLE_DIST_DIR"))
                .copied()
                .flatten(),
            Some(paths.console_dist_dir.as_os_str())
        );
        assert_eq!(
            envs.get(std::ffi::OsStr::new("LEAF_GATEWAY_PORT_AUTO"))
                .copied()
                .flatten(),
            Some(std::ffi::OsStr::new("1"))
        );
        assert_eq!(
            envs.get(std::ffi::OsStr::new("LEAF_DESKTOP_BUILT_AT")).copied().flatten(),
            Some(std::ffi::OsStr::new(DESKTOP_BUILT_AT)),
            "local runtime command must inject compile-time LEAF_DESKTOP_BUILT_AT for same-version anti-downgrade protection"
        );
        assert_eq!(
            envs.get(std::ffi::OsStr::new("LEAF_DESKTOP_BUILD_SEQ")).copied().flatten(),
            Some(std::ffi::OsStr::new(DESKTOP_BUILD_SEQ)),
            "local runtime command must inject compile-time LEAF_DESKTOP_BUILD_SEQ for same-version anti-downgrade protection"
        );

        assert_eq!(
            envs.get(std::ffi::OsStr::new("LEAF_SHUTDOWN_ON_STDIN_EOF"))
                .copied()
                .flatten(),
            Some(std::ffi::OsStr::new("1"))
        );
        assert_eq!(
            envs.get(std::ffi::OsStr::new("LEAF_SHUTDOWN_TIMEOUT_MS"))
                .copied()
                .flatten(),
            Some(std::ffi::OsStr::new("5000")),
            "local-inline must receive the bounded shutdown budget used by Tauri teardown"
        );
        let args: Vec<_> = cmd.as_std().get_args().collect();
        let timeout_arg = args
            .windows(2)
            .find(|pair| pair[0] == std::ffi::OsStr::new("--shutdown-timeout-ms"));
        assert_eq!(
            timeout_arg,
            Some(
                [
                    std::ffi::OsStr::new("--shutdown-timeout-ms"),
                    std::ffi::OsStr::new("5000")
                ]
                .as_slice()
            ),
            "local-inline must receive an explicit CLI shutdown budget"
        );

        let cmd_explicit_port = build_local_runtime_command(
            "/opt/homebrew/opt/node@24/bin/node",
            &paths,
            "127.0.0.1",
            "17820",
            &work_dir,
            std::ffi::OsStr::new("/usr/bin"),
            &data_dir,
            &skills_dir,
            "0.1.1+test",
            true,
        );
        let explicit_envs: std::collections::HashMap<&std::ffi::OsStr, Option<&std::ffi::OsStr>> =
            cmd_explicit_port.as_std().get_envs().collect();
        assert_eq!(
            explicit_envs
                .get(std::ffi::OsStr::new("LEAF_GATEWAY_PORT_AUTO"))
                .copied(),
            Some(None)
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn local_runtime_stdin_stays_open_until_host_drops_writer() {
        use tokio::io::AsyncBufReadExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let paths = LocalRuntimePaths {
            runtime_root: root.into(),
            entry_script: root.join("leaf.sh"),
            console_dist_dir: root.into(),
            skills_dir: root.into(),
        };
        std::fs::write(
            &paths.entry_script,
            r#"test "$LEAF_SHUTDOWN_ON_STDIN_EOF" = 1 || exit 1
echo ready
read line && exit 2
exit 0"#,
        )
        .unwrap();
        let mut child = build_local_runtime_command(
            "/bin/sh",
            &paths,
            "127.0.0.1",
            "0",
            root,
            std::ffi::OsStr::new("/usr/bin"),
            root,
            root,
            "test",
            false,
        )
        .spawn()
        .unwrap();
        let mut stdout = BufReader::new(child.stdout.take().unwrap()).lines();
        assert_eq!(stdout.next_line().await.unwrap().as_deref(), Some("ready"));
        assert!(child.try_wait().unwrap().is_none());
        // Child::wait closes stdin itself. Drop the writer explicitly, as on host death.
        drop(child.stdin.take().expect("host must own the pipe writer"));
        let status = timeout(Duration::from_secs(2), child.wait())
            .await
            .unwrap()
            .unwrap();
        assert!(status.success());
    }

    #[test]
    fn enriches_runtime_path_with_spaced_bin_dir_and_node_dir() {
        let base =
            std::env::temp_dir().join(format!("Leaf Agent Test Path {}", std::process::id()));
        let runtime_bin = base.join("resources").join("runtime").join("bin");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&runtime_bin).expect("mkdir runtime bin");

        let existing = std::env::join_paths(["/usr/bin", "/bin"]).expect("join_paths");
        let enriched = crate::sidecar::build_enriched_runtime_path_with(
            "/opt/homebrew/opt/node@24/bin/node",
            crate::sidecar::NodeRuntimeSource::System,
            Some(&runtime_bin),
            Some(existing.as_os_str()),
            None,
            cfg!(target_os = "windows"),
        );
        let entries: Vec<PathBuf> = std::env::split_paths(&enriched).collect();
        assert_eq!(entries.first(), Some(&runtime_bin));
        assert_eq!(
            entries.get(1),
            Some(&PathBuf::from("/opt/homebrew/opt/node@24/bin"))
        );
        assert!(entries.contains(&PathBuf::from("/usr/bin")));
        assert!(entries.contains(&PathBuf::from("/bin")));

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn exposes_non_empty_app_version_and_build_sha() {
        assert!(!DESKTOP_APP_VERSION.trim().is_empty());
        assert!(!DESKTOP_BUILD_SHA.trim().is_empty());
        assert!(
            DESKTOP_BUILT_AT.len() >= 20 && DESKTOP_BUILT_AT.contains('T'),
            "DESKTOP_BUILT_AT must be a non-empty ISO-8601 timestamp, got: {DESKTOP_BUILT_AT}"
        );
        assert!(
            !DESKTOP_BUILD_SEQ.is_empty()
                && DESKTOP_BUILD_SEQ.bytes().all(|b| b.is_ascii_digit()),
            "DESKTOP_BUILD_SEQ must be a non-empty numeric build sequence, got: {DESKTOP_BUILD_SEQ}"
        );
        let build_id = desktop_build_id();
        assert!(build_id.starts_with(DESKTOP_APP_VERSION));
        assert!(build_id.contains('+'));
    }

    #[test]
    fn writes_parses_and_conditionally_removes_local_runtime_pid_file() {
        let base = std::env::temp_dir().join(format!("leaf-rust-pid-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let pid_path = resolve_local_runtime_pid_path(&base);
        assert_eq!(pid_path, base.join("run").join("desktop-local-runtime.pid"));

        let record = LocalRuntimePidRecord {
            desktop_pid: 31337,
            desktop_started_at: None,
            runtime_pid: 42424,
            runtime_started_at: None,
            pgid: 42424,
            entry_script:
                "/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin/leaf.mjs"
                    .to_string(),
            data_dir: base.to_string_lossy().into_owned(),
        };
        write_local_runtime_pid_file(&pid_path, &record).expect("write pid file");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let metadata = pid_path.metadata().unwrap();
            assert_eq!(metadata.permissions().mode() & 0o777, 0o600);
        }
        let raw = std::fs::read_to_string(&pid_path).expect("read pid file");
        assert!(raw.contains("\"desktopPid\": 31337"));
        assert!(raw.contains("\"runtimePid\": 42424"));
        assert_eq!(parse_local_runtime_pid_file(&raw), Some(record.clone()));

        // Mismatched runtime PID must NOT remove a newer instance's PID file
        remove_local_runtime_pid_file_if_matches(&pid_path, Some(99999));
        assert!(pid_path.exists());

        // Matching runtime PID removes the PID file cleanly
        remove_local_runtime_pid_file_if_matches(&pid_path, Some(42424));
        assert!(!pid_path.exists());

        // Reject invalid/init PIDs (0 or 1) and legacy records missing desktopPid
        assert_eq!(
            parse_local_runtime_pid_file(
                r#"{"desktopPid":1,"runtimePid":42424,"pgid":42424,"entryScript":"x","dataDir":"y"}"#
            ),
            None
        );
        assert_eq!(
            parse_local_runtime_pid_file(
                r#"{"desktopPid":31337,"runtimePid":1,"pgid":1,"entryScript":"x","dataDir":"y"}"#
            ),
            None
        );
        assert_eq!(
            parse_local_runtime_pid_file(
                r#"{"pid":42424,"pgid":42424,"entryScript":"x","dataDir":"y"}"#
            ),
            None
        );
        assert_eq!(parse_local_runtime_pid_file(""), None);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn strictly_verifies_leaf_local_runtime_cmdline_and_metadata_match() {
        // Real Linux `/proc/<pid>/cmdline` (NUL-separated)
        let linux_entry = "/usr/lib/Leaf Agent/resources/runtime/bin/leaf.mjs";
        let linux_proc = "/usr/local/bin/node\0/usr/lib/Leaf Agent/resources/runtime/bin/leaf.mjs\0up\0--mode\0local\0--process-model\0inline\0--host\x00127.0.0.1\0--port\x000\0--json\0";
        assert_eq!(
            extract_verified_leaf_runtime_entry_script(linux_proc).as_deref(),
            Some(linux_entry)
        );

        let data_dir = PathBuf::from("/home/ada/.leaf");
        let rec = LocalRuntimePidRecord {
            desktop_pid: 31337,
            desktop_started_at: None,
            runtime_pid: 42424,
            runtime_started_at: None,
            pgid: 42424,
            entry_script: linux_entry.to_string(),
            data_dir: "/home/ada/.leaf/".to_string(),
        };
        assert!(is_verified_stale_leaf_runtime_match(
            &rec,
            &data_dir,
            linux_proc,
            Some("/home/ada/.leaf"),
        ));
        assert!(!is_verified_stale_leaf_runtime_match(
            &rec,
            &data_dir,
            linux_proc,
            Some("/home/other/.leaf"),
        ));
        assert!(!is_verified_stale_leaf_runtime_match(
            &rec,
            Path::new("/home/other/.leaf"),
            linux_proc,
            Some("/home/other/.leaf"),
        ));
        let wrong_entry_rec = LocalRuntimePidRecord {
            entry_script: "/opt/other/resources/runtime/bin/leaf.mjs".to_string(),
            ..rec.clone()
        };
        assert!(!is_verified_stale_leaf_runtime_match(
            &wrong_entry_rec,
            &data_dir,
            linux_proc,
            Some("/home/ada/.leaf"),
        ));

        // Real macOS `ps -ww -p <pid> -o command=` with spaces in both node and .app paths
        let mac_entry = "/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin/desktop-runtime.mjs";
        let mac_ps = "/Library/Application Support/fnm/aliases/default/bin/node /Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin/desktop-runtime.mjs up --mode local --process-model inline --host 127.0.0.1 --port 0 --json";
        let mac_rec = LocalRuntimePidRecord {
            desktop_pid: 31337,
            desktop_started_at: None,
            runtime_pid: 42424,
            runtime_started_at: None,
            pgid: 42424,
            entry_script: mac_entry.to_string(),
            data_dir: "/Users/ada/.leaf".to_string(),
        };
        assert!(is_verified_stale_leaf_runtime_match(
            &mac_rec,
            Path::new("/Users/ada/.leaf"),
            mac_ps,
            None,
        ));

        let mac_brew_ps = "/opt/homebrew/opt/node@24/bin/node /Applications/Leaf Agent.app/Contents/Resources/resources/runtime/packages/cli/dist/leaf.js up --mode=local --process-model=inline --json";
        assert!(extract_verified_leaf_runtime_entry_script(mac_brew_ps).is_some());

        // Linux `/proc/<pid>/environ` extractor
        let environ = b"PATH=/usr/bin\0LEAF_DATA_DIR=/home/ada/.leaf\0HOME=/home/ada\0";
        assert_eq!(
            extract_proc_environ_var(environ, "LEAF_DATA_DIR").as_deref(),
            Some("/home/ada/.leaf")
        );
        assert_eq!(extract_proc_environ_var(environ, "MISSING_KEY"), None);

        // Must NEVER match unrelated processes, shells, or non-inline leaf commands.
        for command in [
            "",
            "/usr/local/bin/node /Users/ada/server.js",
            "/usr/local/bin/node\0/Users/ada/server.js\0",
            "/opt/homebrew/bin/node /Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin/leaf.mjs doctor --json",
            "/bin/sh -c /usr/bin/node /tmp/leaf.mjs up --mode local --process-model inline",
            "/usr/bin/python3 /tmp/leaf.mjs up --mode local --process-model inline",
            "/usr/local/bin/node /tmp/leaf.mjs up --mode server --process-model multi",
        ] {
            assert!(extract_verified_leaf_runtime_entry_script(command).is_none());
        }
    }

    #[cfg(unix)]
    async fn allocate_confirmed_dead_pid() -> u32 {
        let mut exited = Command::new("/bin/sh")
            .args(["-c", "exit 0"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn short-lived process for dead desktop_pid");
        let dead_pid = exited.id().expect("dead pid");
        let _ = exited.wait().await;
        assert!(
            !unix_pid_is_alive(dead_pid),
            "allocated dead pid must not be alive"
        );
        dead_pid
    }

    #[cfg(unix)]
    async fn spawn_fake_leaf_runtime_process(
        base: &Path,
        leaf_data_dir_env: Option<&Path>,
    ) -> (tokio::process::Child, PathBuf) {
        let bin_dir = base.join("fake-runtime").join("bin");
        std::fs::create_dir_all(&bin_dir).expect("mkdir fake runtime bin");
        let fake_node = bin_dir.join("node");
        let _ = std::fs::remove_file(&fake_node);
        std::os::unix::fs::symlink("/bin/sh", &fake_node).expect("symlink fake node -> /bin/sh");
        let entry_script = bin_dir.join("leaf.mjs");
        std::fs::write(&entry_script, "sleep 30\n").expect("write fake leaf.mjs");

        let mut cmd = Command::new(&fake_node);
        cmd.arg(&entry_script)
            .arg("up")
            .arg("--mode")
            .arg("local")
            .arg("--process-model")
            .arg("inline")
            .arg("--host")
            .arg("127.0.0.1")
            .arg("--port")
            .arg("0")
            .arg("--json")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0);
        if let Some(dir) = leaf_data_dir_env {
            cmd.env("LEAF_DATA_DIR", dir);
        } else {
            cmd.env_remove("LEAF_DATA_DIR");
        }
        let child = cmd.spawn().expect("spawn fake leaf runtime process");
        tokio::time::sleep(Duration::from_millis(25)).await;
        (child, entry_script)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cleanup_stale_local_runtime_skips_when_desktop_pid_is_alive() {
        let base = std::env::temp_dir().join(format!(
            "leaf-rust-reap-live-desktop-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let log_path = resolve_local_runtime_log_path(&base);
        let pid_path = resolve_local_runtime_pid_path(&base);

        let (mut runtime_child, entry_script) =
            spawn_fake_leaf_runtime_process(&base, Some(&base)).await;
        let runtime_pid = runtime_child.id().expect("runtime pid");

        let active_record = LocalRuntimePidRecord {
            desktop_pid: std::process::id(),
            desktop_started_at: None,
            runtime_pid,
            runtime_started_at: None,
            pgid: runtime_pid,
            entry_script: entry_script.to_string_lossy().into_owned(),
            data_dir: base.to_string_lossy().into_owned(),
        };
        write_local_runtime_pid_file(&pid_path, &active_record).expect("write active pid file");

        let reaped = cleanup_stale_local_runtime_pid(&base, &log_path).await;
        assert!(
            !reaped,
            "must NEVER kill runtime when owning desktop_pid is still alive"
        );
        assert!(pid_path.exists(), "must preserve active instance PID file");
        assert!(
            unix_pid_is_alive(runtime_pid),
            "live instance runtime must remain alive"
        );

        crate::sidecar::kill_process_group(runtime_pid, 9);
        let _ = runtime_child.kill().await;
        let _ = runtime_child.wait().await;
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cleanup_stale_local_runtime_reaps_when_desktop_pid_dead_and_metadata_matches() {
        let base = std::env::temp_dir().join(format!(
            "leaf-rust-reap-dead-desktop-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let log_path = resolve_local_runtime_log_path(&base);
        let pid_path = resolve_local_runtime_pid_path(&base);

        let dead_desktop_pid = allocate_confirmed_dead_pid().await;
        let (mut runtime_child, entry_script) =
            spawn_fake_leaf_runtime_process(&base, Some(&base)).await;
        let runtime_pid = runtime_child.id().expect("runtime pid");
        assert!(
            unix_pid_is_alive(runtime_pid),
            "fake runtime must be alive before cleanup"
        );

        let orphan_record = LocalRuntimePidRecord {
            desktop_pid: dead_desktop_pid,
            desktop_started_at: None,
            runtime_pid,
            runtime_started_at: None,
            pgid: runtime_pid,
            entry_script: entry_script.to_string_lossy().into_owned(),
            data_dir: base.to_string_lossy().into_owned(),
        };
        write_local_runtime_pid_file(&pid_path, &orphan_record).expect("write orphan pid file");

        // Reap the exited direct child promptly on both Linux and macOS so no zombie lingers.
        let waiter = tokio::spawn(async move { runtime_child.wait().await });

        let reaped = cleanup_stale_local_runtime_pid(&base, &log_path).await;
        assert!(
            reaped,
            "must reap verified orphan when desktop_pid is dead and entry_script/data_dir match"
        );
        assert!(
            !pid_path.exists(),
            "stale PID file should be removed after reaping"
        );

        let exit_status = timeout(Duration::from_secs(2), waiter)
            .await
            .expect("orphan child wait timed out")
            .expect("waiter task panicked")
            .expect("wait on orphan child failed");
        assert!(
            !exit_status.success(),
            "orphan child should be terminated by signal"
        );
        assert!(
            !unix_pid_is_alive(runtime_pid),
            "reaped runtime must no longer be alive"
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cleanup_stale_local_runtime_skips_when_entry_script_or_data_dir_mismatches() {
        let base =
            std::env::temp_dir().join(format!("leaf-rust-reap-mismatch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let log_path = resolve_local_runtime_log_path(&base);
        let pid_path = resolve_local_runtime_pid_path(&base);

        let dead_desktop_pid = allocate_confirmed_dead_pid().await;
        let (mut runtime_child, entry_script) =
            spawn_fake_leaf_runtime_process(&base, Some(&base)).await;
        let runtime_pid = runtime_child.id().expect("runtime pid");

        // Case 1: entry_script mismatch
        let bad_entry_record = LocalRuntimePidRecord {
            desktop_pid: dead_desktop_pid,
            desktop_started_at: None,
            runtime_pid,
            runtime_started_at: None,
            pgid: runtime_pid,
            entry_script: "/other/install/resources/runtime/bin/leaf.mjs".to_string(),
            data_dir: base.to_string_lossy().into_owned(),
        };
        write_local_runtime_pid_file(&pid_path, &bad_entry_record)
            .expect("write bad entry pid file");
        assert!(
            !cleanup_stale_local_runtime_pid(&base, &log_path).await,
            "must refuse to signal runtime when entry_script mismatches"
        );
        assert!(
            unix_pid_is_alive(runtime_pid),
            "runtime must remain alive after entry_script mismatch"
        );

        // Case 2: data_dir mismatch
        let bad_dir_record = LocalRuntimePidRecord {
            desktop_pid: dead_desktop_pid,
            desktop_started_at: None,
            runtime_pid,
            runtime_started_at: None,
            pgid: runtime_pid,
            entry_script: entry_script.to_string_lossy().into_owned(),
            data_dir: base.join("other-data-dir").to_string_lossy().into_owned(),
        };
        write_local_runtime_pid_file(&pid_path, &bad_dir_record)
            .expect("write bad data_dir pid file");
        assert!(
            !cleanup_stale_local_runtime_pid(&base, &log_path).await,
            "must refuse to signal runtime when data_dir mismatches"
        );
        assert!(
            unix_pid_is_alive(runtime_pid),
            "runtime must remain alive after data_dir mismatch"
        );

        crate::sidecar::kill_process_group(runtime_pid, 9);
        let _ = runtime_child.kill().await;
        let _ = runtime_child.wait().await;
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cleanup_stale_local_runtime_never_kills_unrelated_live_process() {
        let base =
            std::env::temp_dir().join(format!("leaf-rust-reap-safety-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let log_path = resolve_local_runtime_log_path(&base);
        let pid_path = resolve_local_runtime_pid_path(&base);

        let dead_desktop_pid = allocate_confirmed_dead_pid().await;
        // Spawn an unrelated benign process (`sleep 30`) and point the stale PID file at it.
        let mut child = Command::new("sleep")
            .arg("30")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn benign sleep process");
        let child_pid = child.id().expect("child pid");

        let bogus = LocalRuntimePidRecord {
            desktop_pid: dead_desktop_pid,
            desktop_started_at: None,
            runtime_pid: child_pid,
            runtime_started_at: None,
            pgid: child_pid,
            entry_script:
                "/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin/leaf.mjs"
                    .to_string(),
            data_dir: base.to_string_lossy().into_owned(),
        };
        write_local_runtime_pid_file(&pid_path, &bogus).expect("write bogus pid file");

        let reaped = cleanup_stale_local_runtime_pid(&base, &log_path).await;
        assert!(!reaped, "must refuse to signal unrelated live process");
        assert!(
            !pid_path.exists(),
            "stale PID file pointing to unrelated PID should be cleaned up"
        );
        assert!(
            unix_pid_is_alive(child_pid),
            "unrelated process must still be alive"
        );

        let _ = child.kill().await;
        let _ = child.wait().await;
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn drain_runtime_stderr_continues_after_oversized_and_non_utf8_lines() {
        use tokio::io::AsyncWriteExt;

        let base =
            std::env::temp_dir().join(format!("leaf-rust-stderr-drain-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let log_path = base.join("local-runtime.log");
        let recent_stderr: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));

        // Small 4 KiB pipe buffer guarantees write_all would hit BrokenPipe or deadlock
        // immediately if the stderr drainer ever stopped draining before EOF.
        let (mut writer, reader) = tokio::io::duplex(4096);
        let drain_log_path = log_path.clone();
        let drain_ring = Arc::clone(&recent_stderr);
        let drain_task = tokio::spawn(async move {
            drain_runtime_stderr(
                reader,
                &drain_log_path,
                &drain_ring,
                MAX_RUNTIME_LOG_LINE_BYTES,
            )
            .await;
        });

        let oversized_len = MAX_RUNTIME_LOG_LINE_BYTES + 64 * 1024;
        let mut huge_line = Vec::with_capacity(oversized_len + 1);
        huge_line.extend_from_slice(b"STDERR_HUGE:");
        huge_line.resize(oversized_len, b'E');
        huge_line.push(b'\n');

        let mut huge_binary = vec![0xffu8; MAX_RUNTIME_LOG_LINE_BYTES + 16 * 1024];
        huge_binary.push(b'\n');

        timeout(Duration::from_secs(5), async {
            writer
                .write_all(&huge_line)
                .await
                .expect("write huge stderr line");
            writer
                .write_all(b"stderr-binary:\xff\xfe:ok\n")
                .await
                .expect("write non-utf8 stderr line");
            writer
                .write_all(&huge_binary)
                .await
                .expect("write huge binary stderr line");
            writer
                .write_all(b"stderr-normal-after-oversized\n")
                .await
                .expect("write trailing normal stderr line");
            writer.shutdown().await.expect("close stderr writer");
        })
        .await
        .expect("stderr writer timed out (pipe stopped draining)");

        timeout(Duration::from_secs(5), drain_task)
            .await
            .expect("stderr drainer did not finish at EOF")
            .expect("stderr drainer task panicked");

        let ring = recent_stderr.lock().unwrap().clone();
        assert_eq!(
            ring.len(),
            4,
            "all 4 stderr lines should be recorded in ring buffer"
        );
        assert!(ring[0].starts_with("STDERR_HUGE:"));
        assert!(ring[0].ends_with("...[truncated 65536 bytes]"));
        assert_eq!(ring[1], "stderr-binary:\u{FFFD}\u{FFFD}:ok");
        assert!(ring[2].ends_with("...[truncated 16384 bytes]"));
        assert_eq!(ring[3], "stderr-normal-after-oversized");

        let log_content = std::fs::read_to_string(&log_path).expect("read stderr log");
        assert!(log_content.contains("[stderr] STDERR_HUGE:"));
        assert!(log_content.contains("...[truncated 65536 bytes]"));
        assert!(log_content.contains("[stderr] stderr-binary:\u{FFFD}\u{FFFD}:ok"));
        assert!(log_content.contains("[stderr] stderr-normal-after-oversized"));
        assert!(!log_content.contains("runtime stderr read error"));

        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn stdout_boot_and_post_ready_drain_survive_oversized_and_non_utf8_lines() {
        use tokio::io::AsyncWriteExt;

        let base =
            std::env::temp_dir().join(format!("leaf-rust-stdout-drain-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let log_path = base.join("local-runtime.log");
        let recent_stderr: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));

        let (mut writer, reader) = tokio::io::duplex(4096);
        let mut stdout_reader =
            BoundedLogLineReader::new(BufReader::new(reader), MAX_RUNTIME_LOG_LINE_BYTES);
        let (_shutdown_tx, mut shutdown_rx) = tokio::sync::watch::channel(false);

        let producer = tokio::spawn(async move {
            // Pre-ready oversized (>256 KiB) + non-UTF-8 noise before leaf.ready
            let mut pre_huge = Vec::with_capacity(MAX_RUNTIME_LOG_LINE_BYTES + 32 * 1024 + 1);
            pre_huge.extend_from_slice(b"PRE_READY_HUGE:");
            pre_huge.resize(MAX_RUNTIME_LOG_LINE_BYTES + 32 * 1024, b'P');
            pre_huge.push(b'\n');
            writer
                .write_all(&pre_huge)
                .await
                .expect("write pre-ready huge line");
            writer
                .write_all(b"pre-ready-non-utf8:\x80\xff\n")
                .await
                .expect("write pre-ready non-utf8 line");
            writer
                .write_all(b"{\"event\":\"leaf.ready\",\"gateway\":{\"url\":\"http://127.0.0.1:17820\"}}\n")
                .await
                .expect("write leaf.ready line");

            // Post-ready oversized (>256 KiB) + non-UTF-8 + normal trailing line
            let mut post_huge = Vec::with_capacity(MAX_RUNTIME_LOG_LINE_BYTES + 48 * 1024 + 1);
            post_huge.extend_from_slice(b"POST_READY_HUGE:");
            post_huge.resize(MAX_RUNTIME_LOG_LINE_BYTES + 48 * 1024, b'S');
            post_huge.push(b'\n');
            writer
                .write_all(&post_huge)
                .await
                .expect("write post-ready huge line");
            writer
                .write_all(b"post-ready-non-utf8:\xf0\x28\x8c\x28\n")
                .await
                .expect("write post-ready non-utf8 line");
            writer
                .write_all(b"stdout-normal-after-oversized\n")
                .await
                .expect("write post-ready normal line");
            writer.shutdown().await.expect("close stdout writer");
        });

        let ready_url = wait_for_local_runtime_ready_line(
            &mut stdout_reader,
            None,
            &log_path,
            &recent_stderr,
            Instant::now() + Duration::from_secs(5),
            &mut shutdown_rx,
        )
        .await
        .expect("should not be cancelled by shutdown")
        .expect("leaf.ready must succeed after oversized and non-utf8 startup lines");
        assert_eq!(ready_url, "http://127.0.0.1:17820");

        // Continue post-ready draining until genuine EOF using the same reader instance.
        let mut poll_tick = tokio::time::interval(Duration::from_millis(10));
        poll_tick.tick().await;
        let mut post_lines = Vec::new();
        timeout(Duration::from_secs(5), async {
            loop {
                tokio::select! {
                    line_res = stdout_reader.next_line() => {
                        match line_res.expect("stdout drain must not error on oversized/non-utf8") {
                            Some(line) => {
                                let formatted = line.format_for_log();
                                if !formatted.is_empty() {
                                    ensure_log_dir_and_append(&log_path, &format!("[stdout] {formatted}"));
                                    post_lines.push(formatted);
                                }
                            }
                            None => break,
                        }
                    }
                    _ = poll_tick.tick() => {}
                }
            }
        })
        .await
        .expect("post-ready stdout drain timed out");

        producer.await.expect("producer task panicked");

        assert_eq!(post_lines.len(), 3);
        assert!(post_lines[0].starts_with("POST_READY_HUGE:"));
        assert!(post_lines[0].ends_with("...[truncated 49152 bytes]"));
        assert!(post_lines[1].starts_with("post-ready-non-utf8:"));
        assert!(post_lines[1].contains('\u{FFFD}'));
        assert_eq!(post_lines[2], "stdout-normal-after-oversized");

        let log_content = std::fs::read_to_string(&log_path).expect("read stdout log");
        assert!(log_content.contains("[stdout] PRE_READY_HUGE:"));
        assert!(log_content.contains("...[truncated 32768 bytes]"));
        assert!(log_content.contains("[stdout] pre-ready-non-utf8:\u{FFFD}\u{FFFD}"));
        assert!(log_content.contains("[stdout] stdout-normal-after-oversized"));

        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn real_unix_pipe_stderr_drainer_prevents_epipe_and_deadlock() {
        use tokio::io::AsyncWriteExt;

        let base =
            std::env::temp_dir().join(format!("leaf-rust-unix-pipe-drain-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let log_path = base.join("local-runtime.log");
        let recent_stderr: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));

        let (mut tx, rx) = tokio::net::unix::pipe::pipe().expect("create unix pipe");
        let drain_log_path = log_path.clone();
        let drain_ring = Arc::clone(&recent_stderr);
        let drain_task = tokio::spawn(async move {
            drain_runtime_stderr(rx, &drain_log_path, &drain_ring, MAX_RUNTIME_LOG_LINE_BYTES)
                .await;
        });

        // Write >1 MiB across an oversized line + invalid UTF-8 + subsequent normal log line;
        // exceeds the OS pipe buffer (~64 KiB) many times over, proving continuous draining.
        let mut huge = vec![b'X'; MAX_RUNTIME_LOG_LINE_BYTES * 3 + 123];
        huge.push(b'\n');

        timeout(Duration::from_secs(5), async {
            tx.write_all(&huge)
                .await
                .expect("unix pipe write huge line");
            tx.write_all(b"raw:\xc3\x28:end\n")
                .await
                .expect("unix pipe write invalid utf8");
            tx.write_all(b"unix-pipe-still-open-and-drained\n")
                .await
                .expect("unix pipe write trailing normal line");
            drop(tx);
        })
        .await
        .expect("unix pipe writer timed out (pipe deadlock)");

        timeout(Duration::from_secs(5), drain_task)
            .await
            .expect("unix pipe drainer timed out")
            .expect("unix pipe drainer panicked");

        let ring = recent_stderr.lock().unwrap().clone();
        assert_eq!(ring.len(), 3);
        assert!(ring[0].ends_with(&format!(
            "...[truncated {} bytes]",
            MAX_RUNTIME_LOG_LINE_BYTES * 2 + 123
        )));
        assert_eq!(ring[1], "raw:\u{FFFD}(:end");
        assert_eq!(ring[2], "unix-pipe-still-open-and-drained");

        let _ = std::fs::remove_dir_all(&base);
    }

    fn make_test_boot_status(
        phase: &str,
        gateway_url: Option<&str>,
        gen: u64,
    ) -> LocalRuntimeBootStatus {
        LocalRuntimeBootStatus {
            phase: phase.to_string(),
            error_code: None,
            gateway_url: gateway_url.map(str::to_string),
            detected_node_version: Some("v24.21.0".to_string()),
            node_binary: "node".to_string(),
            node_source: Some("bundled".to_string()),
            required_node_version: minimum_node_version(),
            install_command: default_node_install_command_for(current_platform_name()).to_string(),
            log_path: "/tmp/leaf-runtime-test.log".to_string(),
            detail: None,
            platform: current_platform_name().to_string(),
            app_version: DESKTOP_APP_VERSION.to_string(),
            build_sha: DESKTOP_BUILD_SHA.to_string(),
            launch_generation: gen,
            auto_restarting: None,
            restart_attempt: None,
            max_restart_attempts: None,
            next_retry_delay_ms: None,
            circuit_open: None,
            theme: None,
            skin: None,
        }
    }

    fn spawn_exiting_test_child(exit_code: i32) -> Result<tokio::process::Child, String> {
        #[cfg(unix)]
        let mut cmd = {
            let mut c = Command::new("sh");
            c.arg("-c").arg(format!("exit {exit_code}"));
            c.process_group(0);
            c
        };
        #[cfg(windows)]
        let mut cmd = {
            let mut c = Command::new("cmd");
            c.arg("/C").arg(format!("exit /B {exit_code}"));
            c
        };
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| e.to_string())
    }

    fn spawn_live_test_child() -> Result<tokio::process::Child, String> {
        #[cfg(unix)]
        let mut cmd = {
            let mut c = Command::new("sleep");
            c.arg("30");
            c.process_group(0);
            c
        };
        #[cfg(windows)]
        let mut cmd = {
            let mut c = Command::new("cmd");
            c.arg("/C").arg("ping -n 30 127.0.0.1 >NUL");
            c
        };
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| e.to_string())
    }

    #[tokio::test]
    async fn startup_handoff_waits_for_window_but_retry_needs_only_ack() {
        let (_generation, rx) = tokio::sync::watch::channel(1);
        let (window, ready) = tokio::sync::oneshot::channel();
        let (acknowledged, ack) = tokio::sync::oneshot::channel();
        let handoff = RuntimeLaunch::Startup(ready).await_handoff(
            async {
                acknowledged.send(()).unwrap();
                Ok(())
            },
            rx.clone(),
            1,
        );
        tokio::pin!(handoff);
        tokio::select! {
            biased;
            result = &mut handoff => panic!("published before window setup: {result:?}"),
            _ = ack => {}
        }
        window.send(()).unwrap();
        handoff.await.unwrap();
        RuntimeLaunch::Retry
            .await_handoff(async { Ok(()) }, rx, 1)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn cancelled_window_or_invalidated_launch_never_finishes_handoff() {
        let (generation, rx) = tokio::sync::watch::channel(1);
        let (window, ready) = tokio::sync::oneshot::channel();
        drop(window);
        let result = RuntimeLaunch::Startup(ready)
            .await_handoff(async { Ok(()) }, rx.clone(), 1)
            .await;
        assert!(result.unwrap_err().message.contains("cancelled"));

        let (_window, ready) = tokio::sync::oneshot::channel();
        let handoff = RuntimeLaunch::Startup(ready).await_handoff(async { Ok(()) }, rx, 1);
        tokio::pin!(handoff);
        tokio::select! {
            biased;
            result = &mut handoff => panic!("expected pending window: {result:?}"),
            _ = tokio::task::yield_now() => {}
        }
        generation.send(2).unwrap();
        assert!(handoff.await.unwrap_err().message.contains("invalidated"));
    }

    #[tokio::test]
    async fn late_subscribers_accept_delayed_ack_on_cold_start_and_retries() {
        let state = LocalRuntimeStateCoordinator::new(
            Arc::new(SidecarLifecycleCoordinator::new()),
            make_test_boot_status("starting", None, 0),
        );

        for generation in [1, 3, 5] {
            assert_eq!(state.begin_launch().await, generation);
            state
                .begin_gateway_handoff(generation, "http://127.0.0.1:12345")
                .await
                .unwrap();

            // Both the exit watcher and handoff subscribe only after begin_launch.
            let mut rx = state.subscribe_generation();
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(1)) => {}
                _ = rx.wait_for(|&g| g != generation) => {
                    panic!("live generation {generation} invalidated before sidecar ack");
                }
            }
            drop(rx);

            if generation < 5 {
                // Force a separate failure between attempts with no active watchers.
                let failed = state.claim_handoff_failure_generation(generation).await;
                assert_eq!(failed, Some(generation + 1));
                assert_eq!(
                    *state.subscribe_generation().borrow(),
                    state.current_generation()
                );
            }
        }
    }

    #[tokio::test]
    async fn watcher_crash_during_handoff_increments_generation_and_blocks_ready_and_handoff_error_overwrite(
    ) {
        let base = std::env::temp_dir().join(format!(
            "leaf-rust-runtime-watcher-crash-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let log_path = base.join("desktop-local-runtime.log");
        let log_path_str = log_path.to_string_lossy().into_owned();
        let recent_stderr = Mutex::new(vec!["Fatal: gateway crashed mid-handoff".to_string()]);

        let lifecycle = Arc::new(SidecarLifecycleCoordinator::new());
        let state = LocalRuntimeStateCoordinator::new(
            Arc::clone(&lifecycle),
            make_test_boot_status("starting", None, 0),
        );

        let my_gen = state.begin_launch().await;
        assert_eq!(my_gen, 1);
        state.store_status(&make_test_boot_status("starting", None, my_gen));

        // Spawn a real child that exits quickly with code 42
        let pid = lifecycle
            .spawn_and_register(|| spawn_exiting_test_child(42), Duration::from_millis(500))
            .await
            .expect("spawn exiting child")
            .expect("child pid");
        let pid_path = base.join("desktop-local-runtime.pid");
        write_local_runtime_pid_file(
            &pid_path,
            &LocalRuntimePidRecord {
                desktop_pid: std::process::id(),
                desktop_started_at: current_process_start_time(),
                runtime_pid: pid,
                runtime_started_at: process_start_time_for_pid(pid),
                pgid: pid,
                entry_script: "/tmp/leaf.mjs".to_string(),
                data_dir: base.to_string_lossy().into_owned(),
            },
        )
        .expect("write pid file");
        state.record_tracked_pid(pid_path.clone(), pid);

        let dead_gateway_url = "http://127.0.0.1:17825";
        state
            .begin_gateway_handoff(my_gen, dead_gateway_url)
            .await
            .expect("begin_gateway_handoff must admit active generation");
        assert_eq!(
            state.allowed_gateway_url().as_deref(),
            Some(dead_gateway_url)
        );

        let mut gen_rx = state.subscribe_generation();

        // Poll via the background exit watcher path until the child exits and is reaped
        let mut crashed = None;
        for _ in 0..40 {
            match state
                .try_reap_unexpected_exit(my_gen, |crashed_gen, exit_code| {
                    build_runtime_crashed_status(
                        crashed_gen,
                        exit_code,
                        &recent_stderr,
                        &log_path,
                        &log_path_str,
                        "v24.21.0",
                        "node",
                        "brew install node@24",
                        current_platform_name(),
                    )
                })
                .await
            {
                WatcherProbeResult::Crashed { status, exit_code } => {
                    crashed = Some((status, exit_code));
                    break;
                }
                WatcherProbeResult::StillAlive => {
                    tokio::time::sleep(Duration::from_millis(25)).await
                }
                WatcherProbeResult::Stop => panic!("unexpected Stop before child exit was reaped"),
            }
        }
        let (crashed_status, exit_code) = crashed.expect("watcher must reap crashed child");
        assert_eq!(crashed_status.phase, "crashed");
        assert_eq!(
            crashed_status.error_code.as_deref(),
            Some("runtime_crashed")
        );
        assert_eq!(exit_code, Some(42));
        assert_eq!(
            crashed_status.launch_generation,
            my_gen + 1,
            "unexpected crash must increment launch_generation"
        );
        assert_eq!(state.current_generation(), my_gen + 1);
        assert_eq!(
            state.allowed_gateway_url(),
            None,
            "crash must revoke allowed_gateway_url so WebView cannot navigate to dead port"
        );
        assert!(!pid_path.exists(), "crash must clean up tracked PID file");

        // Generation watcher wakes immediately so in-flight handoff_gateway_to_sidecar aborts promptly
        timeout(
            Duration::from_millis(200),
            gen_rx.wait_for(|&g| g != my_gen),
        )
        .await
        .expect("generation watch must notify immediately on crash")
        .expect("watch channel open");

        // Simulate sidecar handoff returning Ok(()) AFTER watcher recorded crash:
        // status MUST remain `crashed` and caller MUST receive `Superseded` (no navigation!).
        let outcome = state
            .finish_handoff_and_publish_ready(
                my_gen,
                make_test_boot_status("ready", Some(dead_gateway_url), my_gen),
                |crashed_gen, code| {
                    build_runtime_crashed_status(
                        crashed_gen,
                        code,
                        &recent_stderr,
                        &log_path,
                        &log_path_str,
                        "v24.21.0",
                        "node",
                        "brew install node@24",
                        current_platform_name(),
                    )
                },
            )
            .await;
        match outcome {
            PostHandoffOutcome::Superseded(current) => {
                assert_eq!(current.phase, "crashed");
                assert_eq!(current.launch_generation, my_gen + 1);
                assert_eq!(current.gateway_url, None);
            }
            other => panic!("expected Superseded(crashed) after watcher crash, got {other:?}"),
        }
        assert_eq!(state.status().phase, "crashed");
        assert_eq!(state.allowed_gateway_url(), None);

        // Simulate sidecar handoff returning Err(...) AFTER watcher recorded crash:
        // claim_handoff_failure_generation MUST return None so `sidecar_handoff_failed` cannot clobber `crashed`.
        assert_eq!(state.claim_handoff_failure_generation(my_gen).await, None);
        assert_eq!(state.status().phase, "crashed");

        // Subsequent retry advances monotonically past crashed generation
        let retry_gen = state.begin_launch().await;
        assert_eq!(retry_gen, my_gen + 2);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn handoff_ok_before_watcher_tick_reaps_dead_child_and_never_publishes_ready() {
        let base = std::env::temp_dir().join(format!(
            "leaf-rust-runtime-fast-handoff-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let log_path = base.join("desktop-local-runtime.log");
        let log_path_str = log_path.to_string_lossy().into_owned();
        let recent_stderr = Mutex::new(vec!["EADDRINUSE after ready".to_string()]);

        let lifecycle = Arc::new(SidecarLifecycleCoordinator::new());
        let state = LocalRuntimeStateCoordinator::new(
            Arc::clone(&lifecycle),
            make_test_boot_status("starting", None, 0),
        );

        let my_gen = state.begin_launch().await;
        let _pid = lifecycle
            .spawn_and_register(|| spawn_exiting_test_child(17), Duration::from_millis(500))
            .await
            .expect("spawn exiting child")
            .expect("child pid");
        state
            .begin_gateway_handoff(my_gen, "http://127.0.0.1:17826")
            .await
            .expect("begin_gateway_handoff");

        // Wait briefly so the child process has exited BEFORE the watcher ever runs `try_reap_unexpected_exit`
        tokio::time::sleep(Duration::from_millis(150)).await;

        let outcome = state
            .finish_handoff_and_publish_ready(
                my_gen,
                make_test_boot_status("ready", Some("http://127.0.0.1:17826"), my_gen),
                |crashed_gen, code| {
                    build_runtime_crashed_status(
                        crashed_gen,
                        code,
                        &recent_stderr,
                        &log_path,
                        &log_path_str,
                        "v24.21.0",
                        "node",
                        "brew install node@24",
                        current_platform_name(),
                    )
                },
            )
            .await;
        match outcome {
            PostHandoffOutcome::CrashedBeforeReady { status, exit_code } => {
                assert_eq!(status.phase, "crashed");
                assert_eq!(status.error_code.as_deref(), Some("runtime_crashed"));
                assert_eq!(status.launch_generation, my_gen + 1);
                assert_eq!(exit_code, Some(17));
            }
            other => panic!(
                "expected CrashedBeforeReady when child died before ready commit, got {other:?}"
            ),
        }
        assert_eq!(state.current_generation(), my_gen + 1);
        assert_eq!(state.status().phase, "crashed");
        assert_eq!(state.allowed_gateway_url(), None);

        // Delayed background watcher waking up afterwards MUST observe Stop (no double-emit)
        let watcher_outcome = state
            .try_reap_unexpected_exit(my_gen, |_, _| panic!("must not build duplicate crash"))
            .await;
        assert_eq!(watcher_outcome, WatcherProbeResult::Stop);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn handoff_ok_with_live_child_publishes_ready_and_later_crash_increments_generation() {
        let base = std::env::temp_dir().join(format!(
            "leaf-rust-runtime-live-ready-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let log_path = base.join("desktop-local-runtime.log");
        let log_path_str = log_path.to_string_lossy().into_owned();
        let recent_stderr = Mutex::new(Vec::<String>::new());

        let lifecycle = Arc::new(SidecarLifecycleCoordinator::new());
        let state = LocalRuntimeStateCoordinator::new(
            Arc::clone(&lifecycle),
            make_test_boot_status("starting", None, 0),
        );

        let my_gen = state.begin_launch().await;
        let child_pid = lifecycle
            .spawn_and_register(spawn_live_test_child, Duration::from_millis(500))
            .await
            .expect("spawn live child")
            .expect("live child pid");
        let gateway_url = "http://127.0.0.1:17827";
        state
            .begin_gateway_handoff(my_gen, gateway_url)
            .await
            .expect("begin_gateway_handoff");

        let outcome = state
            .finish_handoff_and_publish_ready(
                my_gen,
                make_test_boot_status("ready", Some(gateway_url), my_gen),
                |_, _| panic!("live child must not be reported as crashed"),
            )
            .await;
        match outcome {
            PostHandoffOutcome::PublishedReady(ready) => {
                assert_eq!(ready.phase, "ready");
                assert_eq!(ready.gateway_url.as_deref(), Some(gateway_url));
                assert_eq!(ready.launch_generation, my_gen);
            }
            other => panic!("expected PublishedReady for live child, got {other:?}"),
        }
        assert_eq!(state.status().phase, "ready");
        assert_eq!(state.allowed_gateway_url().as_deref(), Some(gateway_url));

        // Kill the live child externally to simulate a post-ready crash
        #[cfg(unix)]
        crate::sidecar::kill_process_group(child_pid, 9);
        #[cfg(not(unix))]
        let _ = child_pid;

        #[cfg(unix)]
        {
            let mut crashed = None;
            for _ in 0..40 {
                match state
                    .try_reap_unexpected_exit(my_gen, |crashed_gen, code| {
                        build_runtime_crashed_status(
                            crashed_gen,
                            code,
                            &recent_stderr,
                            &log_path,
                            &log_path_str,
                            "v24.21.0",
                            "node",
                            "brew install node@24",
                            current_platform_name(),
                        )
                    })
                    .await
                {
                    WatcherProbeResult::Crashed { status, exit_code } => {
                        crashed = Some((status, exit_code));
                        break;
                    }
                    WatcherProbeResult::StillAlive => {
                        tokio::time::sleep(Duration::from_millis(25)).await;
                    }
                    WatcherProbeResult::Stop => {
                        panic!("unexpected Stop while waiting for post-ready crash")
                    }
                }
            }
            let (crashed_status, _) = crashed.expect("post-ready crash must be detected");
            assert_eq!(crashed_status.phase, "crashed");
            assert_eq!(crashed_status.launch_generation, my_gen + 1);
            assert_eq!(state.current_generation(), my_gen + 1);
            assert_eq!(state.allowed_gateway_url(), None);
        }

        lifecycle
            .terminate_active_child(Duration::from_millis(500))
            .await;
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn crash_recovery_preserves_only_the_last_owned_loopback_origin_until_ready() {
        let lifecycle = Arc::new(SidecarLifecycleCoordinator::new());
        let state = LocalRuntimeStateCoordinator::new(
            Arc::clone(&lifecycle),
            make_test_boot_status("starting", None, 0),
        );
        let first = state.begin_launch().await;
        let previous = "http://127.0.0.1:17820";
        state
            .begin_gateway_handoff(first, previous)
            .await
            .expect("first local gateway handoff");
        assert_eq!(state.recovery_gateway_url(), None);

        let exiting_pid = lifecycle
            .spawn_and_register(|| spawn_exiting_test_child(42), Duration::from_millis(500))
            .await
            .expect("spawn exiting child")
            .expect("child pid");
        let _ = exiting_pid;
        let mut reaped = false;
        for _ in 0..40 {
            match state
                .try_reap_unexpected_exit(first, |generation, _| {
                    make_test_boot_status("crashed", None, generation)
                })
                .await
            {
                WatcherProbeResult::Crashed { .. } => {
                    reaped = true;
                    break;
                }
                WatcherProbeResult::StillAlive => {
                    tokio::time::sleep(Duration::from_millis(25)).await
                }
                WatcherProbeResult::Stop => panic!("unexpected Stop before crash"),
            }
        }
        assert!(reaped, "post-ready crash must be detected");
        assert_eq!(state.allowed_gateway_url(), None);
        assert_eq!(state.recovery_gateway_url().as_deref(), Some(previous));

        let retry = state.begin_launch().await;
        assert_eq!(state.allowed_gateway_url(), None);
        assert_eq!(state.recovery_gateway_url().as_deref(), Some(previous));
        state
            .begin_gateway_handoff(retry, "http://127.0.0.1:17821")
            .await
            .expect("new gateway handoff");
        state.claim_handoff_failure_generation(retry).await;
        assert_eq!(state.allowed_gateway_url(), None);
        assert_eq!(state.recovery_gateway_url().as_deref(), Some(previous));

        let failed_gen = state.current_generation();
        state.store_status(&make_test_boot_status("ready", None, failed_gen));
        state.clear_recovery_gateway_if_ready_generation(failed_gen);
        assert_eq!(state.recovery_gateway_url(), None);
    }

    #[tokio::test]
    async fn remote_gateway_is_never_retained_for_local_runtime_recovery() {
        let lifecycle = Arc::new(SidecarLifecycleCoordinator::new());
        let state = LocalRuntimeStateCoordinator::new(
            lifecycle,
            make_test_boot_status("starting", None, 0),
        );
        let generation = state.begin_launch().await;
        state
            .begin_gateway_handoff(generation, "https://gateway.example.com")
            .await
            .expect("remote gateway handoff");
        state.claim_handoff_failure_generation(generation).await;
        assert_eq!(state.allowed_gateway_url(), None);
        assert_eq!(state.recovery_gateway_url(), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn bundled_node_takes_priority_over_system_node_and_reports_bundled_source() {
        use crate::sidecar::{
            collect_bundled_node_candidates_for, probe_node_binary_version,
            select_node_runtime_with_bundled, NodeRuntimeSource,
        };

        let base = std::env::temp_dir().join(format!(
            "leaf-runtime-bundled-priority-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let res_dir = base.join("app-resources");
        let bundled_node = res_dir.join("resources/runtime/node/bin/node");
        write_fake_node_script(&bundled_node, "#!/bin/sh\necho v24.15.0\n", true);

        let bundled_candidates =
            collect_bundled_node_candidates_for(Some(&res_dir), None, None, None, false);
        assert_eq!(
            bundled_candidates,
            vec![bundled_node.to_string_lossy().into_owned()]
        );

        let mut system_scanned = false;
        let resolution = select_node_runtime_with_bundled(
            &bundled_candidates,
            || {
                system_scanned = true;
                Vec::new()
            },
            |cand| {
                let bin = cand.to_string();
                async move { probe_node_binary_version(&bin).await }
            },
        )
        .await;
        assert!(
            !system_scanned,
            "healthy bundled Node must skip system discovery: {resolution:?}"
        );

        match resolution {
            NodeRuntimeResolution::Ready {
                binary,
                version,
                source,
                probed,
            } => {
                assert_eq!(binary, bundled_node.to_string_lossy());
                assert_eq!(version, "v24.15.0");
                assert_eq!(source, NodeRuntimeSource::Bundled);
                assert_eq!(source.as_str(), "bundled");
                assert_eq!(probed.len(), 1);
            }
            other => panic!("expected Ready with bundled Node, got {other:?}"),
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn non_executable_or_missing_bundled_node_falls_back_to_system_node() {
        use crate::sidecar::{
            collect_bundled_node_candidates_for, probe_node_binary_version,
            select_node_runtime_with_bundled, NodeRuntimeSource,
        };

        let base = std::env::temp_dir().join(format!(
            "leaf-runtime-bundled-fallback-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let res_dir = base.join("app-resources");
        let non_exec_bundled = res_dir.join("resources/runtime/node/bin/node");
        let system_node = base.join("sys/bin/node");
        write_fake_node_script(&non_exec_bundled, "#!/bin/sh\necho v24.15.0\n", false);
        write_fake_node_script(&system_node, "#!/bin/sh\necho v24.21.0\n", true);

        // Non-executable bundled binary must be skipped by candidate discovery
        let bundled_candidates =
            collect_bundled_node_candidates_for(Some(&res_dir), None, None, None, false);
        assert!(
            bundled_candidates.is_empty(),
            "non-executable bundled node must not be selected: {bundled_candidates:?}"
        );

        let resolution = select_node_runtime_with_bundled(
            &bundled_candidates,
            || vec![system_node.to_string_lossy().into_owned()],
            |cand| {
                let bin = cand.to_string();
                async move { probe_node_binary_version(&bin).await }
            },
        )
        .await;

        match resolution {
            NodeRuntimeResolution::Ready {
                binary,
                version,
                source,
                probed,
            } => {
                assert_eq!(binary, system_node.to_string_lossy());
                assert_eq!(version, "v24.21.0");
                assert_eq!(source, NodeRuntimeSource::System);
                assert_eq!(source.as_str(), "system");
                assert_eq!(probed.len(), 1);
            }
            other => panic!("expected Ready with system fallback Node, got {other:?}"),
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn broken_or_too_old_bundled_node_falls_back_to_system_node_with_diagnostics() {
        use crate::sidecar::{
            collect_bundled_node_candidates_for, probe_node_binary_version,
            select_node_runtime_with_bundled, NodeRuntimeSource,
        };

        let base = std::env::temp_dir().join(format!(
            "leaf-runtime-bundled-broken-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let res_dir = base.join("app-resources");
        let old_bundled = res_dir.join("resources/runtime/node/bin/node");
        let system_node = base.join("sys/bin/node");
        write_fake_node_script(&old_bundled, "#!/bin/sh\necho v24.14.99\n", true);
        write_fake_node_script(&system_node, "#!/bin/sh\necho v25.0.0\n", true);

        let bundled_candidates =
            collect_bundled_node_candidates_for(Some(&res_dir), None, None, None, false);
        assert_eq!(bundled_candidates.len(), 1);

        let resolution = select_node_runtime_with_bundled(
            &bundled_candidates,
            || vec![system_node.to_string_lossy().into_owned()],
            |cand| {
                let bin = cand.to_string();
                async move { probe_node_binary_version(&bin).await }
            },
        )
        .await;

        match resolution {
            NodeRuntimeResolution::Ready {
                binary,
                version,
                source,
                probed,
            } => {
                assert_eq!(binary, system_node.to_string_lossy());
                assert_eq!(version, "v25.0.0");
                assert_eq!(source, NodeRuntimeSource::System);
                assert_eq!(probed.len(), 2);
                let summary = format_probed_node_candidates(&probed);
                assert!(summary.contains("v24.14.99"));
                assert!(summary.contains("v25.0.0"));
            }
            other => panic!("expected Ready via system fallback, got {other:?}"),
        }

        // Also verify crashing bundled binary falls back to system Node
        write_fake_node_script(&old_bundled, "#!/bin/sh\nexit 127\n", true);
        let resolution_broken = select_node_runtime_with_bundled(
            &bundled_candidates,
            || vec![system_node.to_string_lossy().into_owned()],
            |cand| {
                let bin = cand.to_string();
                async move { probe_node_binary_version(&bin).await }
            },
        )
        .await;
        match resolution_broken {
            NodeRuntimeResolution::Ready {
                binary,
                source,
                probed,
                ..
            } => {
                assert_eq!(binary, system_node.to_string_lossy());
                assert_eq!(source, NodeRuntimeSource::System);
                assert_eq!(probed.len(), 2);
                assert!(
                    matches!(&probed[0].probe, crate::sidecar::NodeCandidateProbe::Failed { reason }
                        if reason.ends_with(" 127")),
                    "expected bundled script to exit with status 127: {probed:?}"
                );
            }
            other => panic!(
                "expected Ready via system fallback after broken bundled node, got {other:?}"
            ),
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn bundled_node_candidate_discovery_supports_windows_node_exe_layout() {
        use crate::sidecar::collect_bundled_node_candidates_for;

        let base = std::env::temp_dir().join(format!(
            "leaf-runtime-bundled-win-layout-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let res_dir = base.join("win-resources");
        let win_node = res_dir
            .join("resources")
            .join("runtime")
            .join("node")
            .join("node.exe");
        std::fs::create_dir_all(win_node.parent().unwrap()).unwrap();
        std::fs::write(&win_node, b"MZ-fake-node-exe").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&win_node, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        let found = collect_bundled_node_candidates_for(Some(&res_dir), None, None, None, true);
        assert_eq!(found, vec![win_node.to_string_lossy().into_owned()]);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn r69_restart_tracker_applies_bounded_exponential_backoff_and_trips_circuit_breaker() {
        let mut tracker = LocalRuntimeRestartTracker::new();
        let t0 = std::time::Instant::now();

        let expected_delays_ms = [500u64, 1_000, 2_000, 4_000, 8_000];
        for (idx, expected_ms) in expected_delays_ms.iter().enumerate() {
            let attempt = (idx + 1) as u32;
            let decision = tracker.record_failure_at(t0 + Duration::from_secs(idx as u64));
            assert_eq!(
                decision,
                RestartDecision::ScheduleRestart {
                    attempt,
                    max_attempts: LOCAL_RUNTIME_RESTART_MAX_ATTEMPTS,
                    delay: Duration::from_millis(*expected_ms),
                }
            );
            // A short-lived ready period (< 30s) must NOT reset consecutive_failures
            tracker.record_ready_at(t0 + Duration::from_secs(idx as u64));
        }

        // Next failure after max_attempts must trip the circuit breaker
        let tripped = tracker.record_failure_at(t0 + Duration::from_secs(10));
        assert_eq!(
            tripped,
            RestartDecision::CircuitOpen {
                attempts: LOCAL_RUNTIME_RESTART_MAX_ATTEMPTS,
                max_attempts: LOCAL_RUNTIME_RESTART_MAX_ATTEMPTS,
            }
        );

        // Manual retry reset clears circuit breaker and consecutive failure counter
        tracker.reset();
        assert_eq!(tracker.consecutive_failures(), 0);

        // Verify backoff capping with custom config
        let mut capped =
            LocalRuntimeRestartTracker::with_config(1_000, 3_000, 4, Duration::from_secs(30));
        assert_eq!(
            capped.record_failure_at(t0),
            RestartDecision::ScheduleRestart {
                attempt: 1,
                max_attempts: 4,
                delay: Duration::from_millis(1_000),
            }
        );
        assert_eq!(
            capped.record_failure_at(t0 + Duration::from_secs(1)),
            RestartDecision::ScheduleRestart {
                attempt: 2,
                max_attempts: 4,
                delay: Duration::from_millis(2_000),
            }
        );
        assert_eq!(
            capped.record_failure_at(t0 + Duration::from_secs(2)),
            RestartDecision::ScheduleRestart {
                attempt: 3,
                max_attempts: 4,
                delay: Duration::from_millis(3_000),
            }
        );

        // Stable uptime >= 30s resets backoff & failure counter cleanly
        capped.record_ready_at(t0 + Duration::from_secs(5));
        assert_eq!(
            capped.record_failure_at(t0 + Duration::from_secs(35)),
            RestartDecision::ScheduleRestart {
                attempt: 1,
                max_attempts: 4,
                delay: Duration::from_millis(1_000),
            }
        );

        // Immediate trip_circuit opens breaker on non-retryable fatal errors
        assert_eq!(
            capped.trip_circuit(),
            RestartDecision::CircuitOpen {
                attempts: 1,
                max_attempts: 4,
            }
        );
    }

    #[test]
    fn r69_non_retryable_boot_errors_are_classified_distinctly() {
        for fatal in ["node_missing", "node_too_old", "runtime_missing"] {
            assert!(
                is_non_retryable_boot_error(Some(fatal)),
                "{fatal} must be non-retryable"
            );
        }
        for transient in [
            Some("boot_failed"),
            Some("boot_timeout"),
            Some("port_in_use"),
            Some("ipc_in_use"),
            Some("sidecar_handoff_failed"),
            Some("runtime_crashed"),
            None,
        ] {
            assert!(
                !is_non_retryable_boot_error(transient),
                "{transient:?} must remain retryable"
            );
        }
    }

    #[test]
    fn r69_tray_status_and_runtime_exited_payload_reflect_restarting_and_circuit_open_states() {
        let (restarting_label, restarting_tip) =
            format_local_runtime_tray_status("crashed", true, 2, 5, false)
                .expect("restarting tray status");
        assert!(restarting_label.contains("2/5"));
        assert!(restarting_tip.contains("自动重启"));

        let (open_label, open_tip) = format_local_runtime_tray_status("crashed", false, 5, 5, true)
            .expect("circuit-open tray status");
        assert!(open_label.contains("5/5"));
        assert!(open_label.contains("已停止"));
        assert!(open_tip.contains("熔断"));

        let (ready_label, _) =
            format_local_runtime_tray_status("ready", false, 0, 5, false).expect("ready status");
        assert!(ready_label.contains("运行中"));

        let base_crashed = make_test_boot_status("crashed", None, 7);
        let retrying = annotate_status_for_restart(
            base_crashed.clone(),
            &RestartDecision::ScheduleRestart {
                attempt: 2,
                max_attempts: 5,
                delay: Duration::from_millis(1_000),
            },
        );
        let retrying_payload = build_runtime_exited_event_payload(&retrying, Some(137), true);
        assert_eq!(retrying.auto_restarting, Some(true));
        assert_eq!(retrying_payload["phase"], "crashed");
        assert_eq!(retrying_payload["generation"], 7);
        assert_eq!(retrying_payload["launchGeneration"], 7);
        assert_eq!(retrying_payload["exitCode"], 137);
        assert_eq!(retrying_payload["autoRestarting"], true);
        assert_eq!(retrying_payload["circuitOpen"], false);
        assert_eq!(retrying_payload["restartAttempt"], 2);
        assert_eq!(retrying_payload["maxRestartAttempts"], 5);
        assert_eq!(retrying_payload["nextRetryDelayMs"], 1_000);
        assert_eq!(retrying_payload["canRestart"], false);
        let retrying_detail = retrying_payload["detail"].as_str().unwrap_or("");
        assert!(retrying_detail.contains("第 2/5 次"));
        assert!(!retrying_detail.contains("请点击一键重启恢复"));
        assert!(!retrying_detail.contains(" / "));

        let exhausted = annotate_status_for_restart(
            base_crashed,
            &RestartDecision::CircuitOpen {
                attempts: 5,
                max_attempts: 5,
            },
        );
        let exhausted_payload = build_runtime_exited_event_payload(&exhausted, Some(1), false);
        assert_eq!(exhausted.auto_restarting, Some(false));
        assert_eq!(exhausted_payload["phase"], "crashed");
        assert_eq!(exhausted_payload["errorCode"], "runtime_restart_exhausted");
        assert_eq!(exhausted_payload["autoRestarting"], false);
        assert_eq!(exhausted_payload["circuitOpen"], true);
        assert_eq!(exhausted_payload["restartAttempt"], 5);
        assert_eq!(exhausted_payload["maxRestartAttempts"], 5);
        assert!(exhausted_payload["nextRetryDelayMs"].is_null());
        assert_eq!(exhausted_payload["canRestart"], true);
        let exhausted_detail = exhausted_payload["detail"].as_str().unwrap_or("");
        assert!(!exhausted_detail.contains(" / "));
    }

    #[test]
    fn startup_timeout_is_relaxed_on_windows_and_macos_and_preserved_on_linux() {
        #[cfg(target_os = "windows")]
        assert_eq!(LOCAL_RUNTIME_STARTUP_TIMEOUT_MS, 60_000);
        #[cfg(target_os = "macos")]
        assert_eq!(LOCAL_RUNTIME_STARTUP_TIMEOUT_MS, 45_000);
        #[cfg(not(any(target_os = "windows", target_os = "macos")))]
        assert_eq!(LOCAL_RUNTIME_STARTUP_TIMEOUT_MS, 25_000);
    }

    #[tokio::test]
    async fn bounded_shutdown_grace_exceeds_inline_shutdown_budget() {
        assert_eq!(
            compute_bounded_shutdown_grace(Duration::from_millis(0)),
            Duration::from_millis(0)
        );
        assert_eq!(
            compute_bounded_shutdown_grace(Duration::from_millis(4_000)),
            Duration::from_millis(3_500)
        );
        assert_eq!(
            compute_bounded_shutdown_grace(Duration::from_millis(10_000)),
            Duration::from_millis(5_500)
        );
        assert_eq!(LOCAL_RUNTIME_SHUTDOWN_TIMEOUT_MS, 5_000);
        assert_eq!(LOCAL_RUNTIME_GRACEFUL_EXIT_TIMEOUT_MS, 5_500);
        const _: () =
            assert!(LOCAL_RUNTIME_GRACEFUL_EXIT_TIMEOUT_MS > LOCAL_RUNTIME_SHUTDOWN_TIMEOUT_MS);

        // Verify a child that needs ~700ms to drain requests and checkpoint SQLite WAL on SIGTERM
        // exits gracefully within the host's 3500ms window instead of being SIGKILLed early.
        #[cfg(unix)]
        {
            let tmp = tempfile::tempdir().expect("create tempdir");
            let marker = tmp.path().join("wal-checkpoint-done");
            let script = format!(
                "trap 'sleep 0.7; echo ok > \"{}\"; exit 0' TERM; while :; do sleep 0.05; done",
                marker.display()
            );
            let lifecycle = SidecarLifecycleCoordinator::new();
            let _pid = lifecycle
                .spawn_and_register(
                    || {
                        let mut cmd = Command::new("sh");
                        cmd.arg("-c").arg(&script);
                        cmd.process_group(0);
                        cmd.stdin(Stdio::null())
                            .stdout(Stdio::null())
                            .stderr(Stdio::null());
                        cmd.kill_on_drop(true).spawn().map_err(|e| e.to_string())
                    },
                    Duration::from_millis(500),
                )
                .await
                .expect("spawn trap child")
                .expect("trap child pid");
            tokio::time::sleep(Duration::from_millis(80)).await;

            let total_budget = Duration::from_millis(4_000);
            let grace = compute_bounded_shutdown_grace(total_budget);
            let outcome = timeout(total_budget, lifecycle.shutdown(grace, async {}))
                .await
                .expect("shutdown must finish within total_budget");
            assert_eq!(outcome, TeardownState::Completed);
            assert!(
                marker.exists(),
                "child must have time to finish graceful drain/checkpoint before exit"
            );
        }
    }

    #[test]
    fn r83_local_runtime_rolling_log_pool_rotates_and_caps_backups() {
        assert_eq!(LOCAL_RUNTIME_LOG_MAX_BYTES, 5 * 1024 * 1024);
        assert_eq!(LOCAL_RUNTIME_LOG_MAX_BACKUPS, 3);

        let tmp = tempfile::tempdir().expect("create tempdir");
        let log_path = resolve_local_runtime_log_path(tmp.path());
        let pool = RollingLogPool::new(20, 3);
        for i in 1..=6 {
            pool.append(&log_path, &format!("line-0000{i}"));
        }

        let rotated = |idx: usize| {
            let mut os = log_path.as_os_str().to_os_string();
            os.push(format!(".{idx}"));
            PathBuf::from(os)
        };

        assert!(std::fs::read_to_string(&log_path)
            .expect("active log")
            .contains("line-00006"));
        assert!(std::fs::read_to_string(rotated(1))
            .expect("backup .1")
            .contains("line-00005"));
        assert!(std::fs::read_to_string(rotated(2))
            .expect("backup .2")
            .contains("line-00004"));
        assert!(std::fs::read_to_string(rotated(3))
            .expect("backup .3")
            .contains("line-00003"));
        assert!(
            !rotated(4).exists(),
            "backups beyond LOCAL_RUNTIME_LOG_MAX_BACKUPS (3) must be pruned"
        );
    }

    #[test]
    fn boot_appearance_reads_settings_json_resolves_skin_rgb_and_builds_safe_init_script() {
        let tmp = tempfile::tempdir().expect("create tempdir");
        let default_settings = resolve_local_settings_path_with(tmp.path(), None, None);
        assert_eq!(default_settings, tmp.path().join("settings.json"));
        let custom_settings =
            resolve_local_settings_path_with(tmp.path(), None, Some("/custom/leaf/settings.json"));
        assert_eq!(custom_settings, PathBuf::from("/custom/leaf/settings.json"));
        let explicit_dir_wins = resolve_local_settings_path_with(
            tmp.path(),
            Some("/explicit/data"),
            Some("/custom/leaf/settings.json"),
        );
        assert_eq!(explicit_dir_wins, tmp.path().join("settings.json"));

        // Missing file -> empty appearance, no init script, but native canvas still matches the
        // current system appearance before the WebView CSS is available.
        let missing = read_persisted_boot_appearance_from_path(&default_settings);
        assert_eq!(missing, BootAppearance::default());
        assert_eq!(boot_window_background_rgb(&missing, None), (242, 245, 243));
        assert_eq!(build_boot_appearance_init_script(&missing), None);

        // Valid persisted Console uiPrefs.
        std::fs::write(
            &default_settings,
            r#"{"uiPrefs":{"theme":"dark","skin":"iris","fontSize":"lg"},"uiPrefsUpdatedAt":1700000000000}"#,
        )
        .expect("write settings.json");
        let persisted = read_persisted_boot_appearance_from_path(&default_settings);
        assert_eq!(
            persisted,
            BootAppearance {
                theme: Some("dark".to_string()),
                skin: Some("iris".to_string()),
            }
        );
        assert_eq!(
            boot_window_background_rgb(&persisted, Some(tauri::Theme::Light)),
            (23, 26, 33)
        );
        assert_eq!(
            build_boot_appearance_init_script(&persisted).as_deref(),
            Some(r#"window.__LEAF_BOOT_APPEARANCE__={"theme":"dark","skin":"iris"};"#)
        );

        // System theme keeps skin in init script and resolves the native backdrop immediately.
        let system_estuary = parse_boot_appearance_from_settings_json(
            r#"{"uiPrefs":{"theme":"system","skin":"estuary"}}"#,
        );
        assert_eq!(
            boot_window_background_rgb(&system_estuary, Some(tauri::Theme::Dark)),
            (20, 23, 23)
        );
        assert_eq!(
            build_boot_appearance_init_script(&system_estuary).as_deref(),
            Some(r#"window.__LEAF_BOOT_APPEARANCE__={"theme":"system","skin":"estuary"};"#)
        );
        let linen_dark = parse_boot_appearance_from_settings_json(
            r#"{"uiPrefs":{"theme":"dark","skin":"linen"}}"#,
        );
        assert_eq!(
            boot_window_background_rgb(&linen_dark, Some(tauri::Theme::Light)),
            (21, 20, 19)
        );
        let slate_light = parse_boot_appearance_from_settings_json(
            r#"{"uiPrefs":{"theme":"light","skin":"slate"}}"#,
        );
        assert_eq!(
            boot_window_background_rgb(&slate_light, Some(tauri::Theme::Dark)),
            (243, 244, 246)
        );

        // Untrusted / malformed values are rejected fail-closed.
        let bad = parse_boot_appearance_from_settings_json(
            r#"{"uiPrefs":{"theme":"dark\";alert(1)//","skin":"<script>"}}"#,
        );
        assert_eq!(bad, BootAppearance::default());
        assert_eq!(build_boot_appearance_init_script(&bad), None);
        assert_eq!(
            parse_boot_appearance_from_settings_json("not valid json"),
            BootAppearance::default()
        );
    }

    #[test]
    fn boot_background_follows_native_theme_only_for_system_preferences() {
        use tauri::Theme::{Dark, Light};
        let mut appearance = BootAppearance {
            theme: None,
            skin: Some("estuary".to_string()),
        };
        let dark = (20, 23, 23);
        let light = (242, 245, 243);
        for theme in [None, Some("system".to_string())] {
            appearance.theme = theme;
            assert_eq!(boot_window_background_rgb(&appearance, Some(Dark)), dark);
            assert_eq!(boot_window_background_rgb(&appearance, Some(Light)), light);
            assert_eq!(boot_window_background_rgb(&appearance, None), light);
        }
        appearance.theme = Some("light".to_string());
        assert_eq!(boot_window_background_rgb(&appearance, Some(Dark)), light);
        appearance.theme = Some("dark".to_string());
        assert_eq!(boot_window_background_rgb(&appearance, Some(Light)), dark);
        assert_eq!(boot_window_background_rgb(&appearance, None), dark);
    }

    #[test]
    fn port_conflict_probe_detects_direct_wildcard_ipv6_and_skips_occupied_persisted_ports() {
        let tmp = tempfile::tempdir().expect("create tempdir");

        // 1. Direct loopback listener on 127.0.0.1 blocks 127.0.0.1, localhost (case-insensitive),
        //    and wildcard 0.0.0.0. Keep listeners bound for the duration of conflict assertions so
        //    concurrent `cargo test` threads or OS processes cannot steal a dropped ephemeral port
        //    (avoiding drop -> rebind TOCTOU races on macOS).
        let direct_listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind 127.0.0.1:0");
        let direct_port = direct_listener.local_addr().unwrap().port();
        assert!(!is_loopback_port_available("127.0.0.1", direct_port));
        assert!(!is_loopback_port_available("localhost", direct_port));
        assert!(!is_loopback_port_available("LOCALHOST", direct_port));
        assert!(!is_loopback_port_available("0.0.0.0", direct_port));

        // Wildcard 0.0.0.0 listener must also block 127.0.0.1, localhost, and 0.0.0.0 even on
        // macOS (where `std::net::TcpListener::bind`'s `SO_REUSEADDR` would otherwise allow it).
        let wildcard_listener = TcpListener::bind(("0.0.0.0", 0)).expect("bind 0.0.0.0:0");
        let wildcard_port = wildcard_listener.local_addr().unwrap().port();
        assert!(!is_loopback_port_available("127.0.0.1", wildcard_port));
        assert!(!is_loopback_port_available("localhost", wildcard_port));
        assert!(!is_loopback_port_available("0.0.0.0", wildcard_port));

        // Positive loopback probe using kernel-allocated ephemeral port 0 (atomic, zero TOCTOU).
        assert!(is_loopback_port_available("127.0.0.1", 0));
        assert!(is_loopback_port_available("localhost", 0));
        assert!(is_loopback_port_available("LOCALHOST", 0));
        assert!(is_loopback_port_available("0.0.0.0", 0));

        // End-to-end `resolve_local_gateway_bind_for_data_dir`: when `<data_dir>/desktop-port`
        // points at an occupied port, it skips the occupied port without overwriting `desktop-port`
        // (preserving WebView origin on future restarts once the port frees).
        write_persisted_desktop_port(tmp.path(), direct_port).expect("persist occupied port");
        let (bind_host, chosen_port_str) =
            resolve_local_gateway_bind_for_data_dir(None, None, tmp.path());
        assert_eq!(bind_host, "127.0.0.1");
        let chosen_port: u16 = chosen_port_str.parse().expect("valid u16 port");
        assert_ne!(
            chosen_port, direct_port,
            "occupied persisted desktop-port must be skipped"
        );
        assert_eq!(
            read_persisted_desktop_port(tmp.path()),
            Some(direct_port),
            "fallback port selection must preserve original persisted desktop-port"
        );
        assert!(
            !persist_desktop_port_if_unset(tmp.path(), 17825, None).unwrap(),
            "persist_desktop_port_if_unset must not overwrite an existing persisted port"
        );

        // Model a subsequent restart after `direct_port` becomes free without dropping and
        // re-probing the live OS ephemeral port (which races under parallel `cargo test`).
        let restored_port =
            select_stable_local_gateway_port_with_probe(tmp.path(), None, |candidate| {
                candidate == direct_port
            });
        assert_eq!(restored_port, direct_port);
        drop(wildcard_listener);
        drop(direct_listener);

        // 2. Explicit valid LEAF_GATEWAY_PORT wins directly; malformed / out-of-range falls back.
        assert_eq!(
            resolve_local_gateway_bind_for_data_dir(None, Some(" 18912 "), tmp.path()),
            ("127.0.0.1".to_string(), "18912".to_string())
        );
        assert_eq!(
            select_stable_local_gateway_port_with_probe(tmp.path(), Some(" 18912 "), |_| false),
            18912
        );
        assert_eq!(
            select_stable_local_gateway_port_with_probe(tmp.path(), Some("70000"), |p| p == 17824),
            17824
        );
        assert_eq!(
            select_stable_local_gateway_port_with_probe(tmp.path(), Some("invalid"), |_| false),
            0,
            "when persisted and all 17820..=17829 ports are occupied, must fall back to ephemeral 0"
        );

        // 3. IPv6 loopback (`::1` and bracketed `[::1]`) conflict detection when kernel IPv6 is enabled.
        if let Ok(v6_listener) = TcpListener::bind(("::1", 0)) {
            let v6_port = v6_listener.local_addr().unwrap().port();
            assert!(!is_loopback_port_available("::1", v6_port));
            assert!(!is_loopback_port_available("[::1]", v6_port));
            assert!(is_loopback_port_available("::1", 0));
            assert!(is_loopback_port_available("[::1]", 0));
            drop(v6_listener);
        }

        // 4. Unresolvable / malformed hosts fail closed without panicking.
        assert!(!is_loopback_port_available("", 17820));
        assert!(!is_loopback_port_available("[", 17820));
        assert!(!is_loopback_port_available("999.999.999.999", 17820));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cleanup_stale_local_runtime_escalates_to_sigkill_and_sweeps_process_group_descendants()
    {
        let base = std::env::temp_dir().join(format!(
            "leaf-rust-reap-sigkill-pgid-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let log_path = resolve_local_runtime_log_path(&base);
        let pid_path = resolve_local_runtime_pid_path(&base);
        let descendant_pid_file = base.join("descendant.pid");

        let bin_dir = base.join("fake-runtime").join("bin");
        std::fs::create_dir_all(&bin_dir).expect("mkdir fake runtime bin");
        let fake_node = bin_dir.join("node");
        std::os::unix::fs::symlink("/bin/sh", &fake_node).expect("symlink fake node -> /bin/sh");
        let entry_script = bin_dir.join("leaf.mjs");
        // Trap SIGTERM in both leader and background descendant so only SIGKILL to `-pgid` can reap them.
        let script = format!(
            "trap '' TERM\n/bin/sh -c 'trap \"\" TERM; sleep 30' &\necho $! > '{}'\nwhile :; do sleep 1; done\n",
            descendant_pid_file.display()
        );
        std::fs::write(&entry_script, script).expect("write sigterm-ignoring fake leaf.mjs");

        let mut child = Command::new(&fake_node)
            .arg(&entry_script)
            .args([
                "up",
                "--mode",
                "local",
                "--process-model",
                "inline",
                "--host",
                "127.0.0.1",
                "--port",
                "0",
                "--json",
            ])
            .env("LEAF_DATA_DIR", &base)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn()
            .expect("spawn sigterm-ignoring fake leaf runtime");
        let runtime_pid = child.id().expect("runtime pid");

        // Wait deterministically for the background descendant PID file to be written.
        let mut descendant_pid = 0u32;
        for _ in 0..80 {
            if let Ok(raw) = std::fs::read_to_string(&descendant_pid_file) {
                if let Ok(parsed) = raw.trim().parse::<u32>() {
                    if parsed > 1 && unix_pid_is_alive(parsed) {
                        descendant_pid = parsed;
                        break;
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        assert!(
            descendant_pid > 1,
            "descendant process must be alive in orphan process group"
        );

        let dead_desktop_pid = allocate_confirmed_dead_pid().await;
        let orphan_record = LocalRuntimePidRecord {
            desktop_pid: dead_desktop_pid,
            desktop_started_at: None,
            runtime_pid,
            runtime_started_at: None,
            pgid: runtime_pid,
            entry_script: entry_script.to_string_lossy().into_owned(),
            data_dir: base.to_string_lossy().into_owned(),
        };
        write_local_runtime_pid_file(&pid_path, &orphan_record).expect("write orphan pid file");

        let waiter = tokio::spawn(async move { child.wait().await });
        let reaped = cleanup_stale_local_runtime_pid(&base, &log_path).await;
        assert!(
            reaped,
            "must escalate to SIGKILL and reap SIGTERM-ignoring orphan"
        );
        assert!(
            !pid_path.exists(),
            "stale PID file must be removed after SIGKILL escalation"
        );

        let exit_status = timeout(Duration::from_secs(2), waiter)
            .await
            .expect("waiter timed out")
            .expect("waiter join")
            .expect("child wait");
        assert!(!exit_status.success());
        assert!(
            !unix_pid_is_alive(runtime_pid),
            "orphan leader must be dead"
        );
        assert!(
            !unix_pid_is_alive(descendant_pid),
            "orphan process-group descendant pid={descendant_pid} must also be swept"
        );
        assert!(!crate::sidecar::process_group_is_alive(runtime_pid));

        let log_contents = std::fs::read_to_string(&log_path).unwrap_or_default();
        assert!(
            log_contents.contains("ignored SIGTERM; escalating to SIGKILL"),
            "expected SIGKILL escalation audit entry in log, got: {log_contents}"
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cleanup_stale_local_runtime_purges_corrupt_dangerous_or_dead_pid_files_without_signaling(
    ) {
        let base = std::env::temp_dir().join(format!(
            "leaf-rust-reap-corrupt-edge-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let log_path = resolve_local_runtime_log_path(&base);
        let pid_path = resolve_local_runtime_pid_path(&base);
        std::fs::create_dir_all(pid_path.parent().unwrap()).expect("mkdir pid parent");

        let dead_desktop_pid = allocate_confirmed_dead_pid().await;
        let dead_runtime_pid = allocate_confirmed_dead_pid().await;

        // 1. Corrupt / truncated JSON and dangerous low PIDs (0, 1) are rejected by parser and removed.
        for bad_payload in [
            "{truncated-json",
            r#"{"desktopPid":1,"runtimePid":9999,"pgid":9999,"entryScript":"/a/leaf.mjs","dataDir":"/tmp"}"#,
            r#"{"desktopPid":9999,"runtimePid":1,"pgid":1,"entryScript":"/a/leaf.mjs","dataDir":"/tmp"}"#,
            r#"{"desktopPid":0,"runtimePid":0,"pgid":0,"entryScript":"/a/leaf.mjs","dataDir":"/tmp"}"#,
        ] {
            std::fs::write(&pid_path, bad_payload).expect("write bad pid file");
            assert!(parse_local_runtime_pid_file(bad_payload).is_none());
            assert!(!cleanup_stale_local_runtime_pid(&base, &log_path).await);
            assert!(
                !pid_path.exists(),
                "invalid PID file must be unlinked: {bad_payload}"
            );
        }

        // 2. Self-PID reuse (`runtime_pid == std::process::id()`) must NEVER signal self and must unlink stale file.
        let self_reuse = LocalRuntimePidRecord {
            desktop_pid: dead_desktop_pid,
            desktop_started_at: None,
            runtime_pid: std::process::id(),
            runtime_started_at: None,
            pgid: std::process::id(),
            entry_script: "/opt/leaf/bin/leaf.mjs".to_string(),
            data_dir: base.to_string_lossy().into_owned(),
        };
        write_local_runtime_pid_file(&pid_path, &self_reuse).expect("write self-reuse pid file");
        assert!(!cleanup_stale_local_runtime_pid(&base, &log_path).await);
        assert!(!pid_path.exists());

        // 3. Both `desktop_pid` and `runtime_pid` already dead -> clean removal without error.
        let both_dead = LocalRuntimePidRecord {
            desktop_pid: dead_desktop_pid,
            desktop_started_at: None,
            runtime_pid: dead_runtime_pid,
            runtime_started_at: None,
            pgid: dead_runtime_pid,
            entry_script: "/opt/leaf/bin/leaf.mjs".to_string(),
            data_dir: base.to_string_lossy().into_owned(),
        };
        write_local_runtime_pid_file(&pid_path, &both_dead).expect("write dead runtime pid file");
        assert!(!cleanup_stale_local_runtime_pid(&base, &log_path).await);
        assert!(!pid_path.exists());

        // 4. Generation-fenced `remove_local_runtime_pid_file_if_matches` preserves a newer runtime PID.
        let active_new = LocalRuntimePidRecord {
            desktop_pid: std::process::id(),
            desktop_started_at: None,
            runtime_pid: 42_424,
            runtime_started_at: None,
            pgid: 42_424,
            entry_script: "/opt/leaf/bin/leaf.mjs".to_string(),
            data_dir: base.to_string_lossy().into_owned(),
        };
        write_local_runtime_pid_file(&pid_path, &active_new).expect("write newer runtime pid file");
        remove_local_runtime_pid_file_if_matches(&pid_path, Some(dead_runtime_pid));
        assert!(
            pid_path.exists(),
            "stale cleanup for an older PID must never delete a newer generation's PID file"
        );
        remove_local_runtime_pid_file_if_matches(&pid_path, Some(42_424));
        assert!(!pid_path.exists());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn restart_tracker_and_tray_status_handle_exact_uptime_boundaries_and_abnormal_phase_flags() {
        let t0 = std::time::Instant::now();
        let mut tracker =
            LocalRuntimeRestartTracker::with_config(250, 2_000, 3, Duration::from_secs(30));

        // Failure #1 (250ms), becomes ready, crashes at 29,999ms (< 30s) -> does NOT reset, escalates to #2 (500ms)!
        assert_eq!(
            tracker.record_failure_at(t0),
            RestartDecision::ScheduleRestart {
                attempt: 1,
                max_attempts: 3,
                delay: Duration::from_millis(250),
            }
        );
        let ready_t1 = t0 + Duration::from_secs(1);
        tracker.record_ready_at(ready_t1);
        assert_eq!(
            tracker.record_failure_at(ready_t1 + Duration::from_millis(29_999)),
            RestartDecision::ScheduleRestart {
                attempt: 2,
                max_attempts: 3,
                delay: Duration::from_millis(500),
            }
        );

        // Becomes ready again, survives exact 30,000ms boundary -> resets back to attempt #1 (250ms)!
        let ready_t2 = t0 + Duration::from_secs(40);
        tracker.record_ready_at(ready_t2);
        assert_eq!(
            tracker.record_failure_at(ready_t2 + Duration::from_millis(30_000)),
            RestartDecision::ScheduleRestart {
                attempt: 1,
                max_attempts: 3,
                delay: Duration::from_millis(250),
            }
        );

        // Zero / inverted config clamps safely (`max_attempts = 0` trips circuit immediately; high attempts saturate shift).
        let mut zero_budget =
            LocalRuntimeRestartTracker::with_config(0, 0, 0, Duration::from_secs(10));
        assert_eq!(
            zero_budget.record_failure_at(t0),
            RestartDecision::CircuitOpen {
                attempts: 0,
                max_attempts: 0,
            }
        );

        let mut high_shift =
            LocalRuntimeRestartTracker::with_config(100, 1_500, 25, Duration::from_secs(10));
        for attempt in 1..=22 {
            let decision = high_shift.record_failure_at(t0 + Duration::from_millis(attempt as u64));
            if attempt >= 5 {
                assert_eq!(
                    decision,
                    RestartDecision::ScheduleRestart {
                        attempt,
                        max_attempts: 25,
                        delay: Duration::from_millis(1_500),
                    }
                );
            }
        }

        // Abnormal tray status combinations:
        // - `circuit_open = true` MUST dominate even if `auto_restarting = true` or `phase = "ready"`.
        let (contradictory_label, contradictory_tip) =
            format_local_runtime_tray_status("ready", true, 5, 5, true)
                .expect("circuit_open must dominate contradictory flags");
        assert!(contradictory_label.contains("已停止"));
        assert!(!contradictory_label.contains("运行中"));
        assert!(contradictory_tip.contains("熔断"));

        // - Error phase without auto_restarting surfaces abnormal alert; transient boot/stop phases return None.
        let (err_label, _) =
            format_local_runtime_tray_status("error", false, 0, 5, false).expect("error status");
        assert!(err_label.contains("本地服务异常"));
        assert_eq!(
            format_local_runtime_tray_status("starting", false, 0, 5, false),
            None
        );
        assert_eq!(
            format_local_runtime_tray_status("stopping", false, 0, 5, false),
            None
        );
        assert_eq!(
            format_local_runtime_tray_status("", false, 0, 5, false),
            None
        );
    }

    #[test]
    fn collect_local_runtime_candidates_excludes_manifest_dir_in_release() {
        let tmp = tempfile::tempdir().unwrap();
        let res_dir = tmp.path().join("res");
        let exe_dir = tmp.path().join("exe");
        std::fs::create_dir_all(&res_dir).unwrap();
        std::fs::create_dir_all(&exe_dir).unwrap();

        let release_candidates =
            collect_local_runtime_candidate_roots(Some(&res_dir), Some(&exe_dir), None, None);
        assert!(
            !release_candidates
                .iter()
                .any(|p| p.starts_with(env!("CARGO_MANIFEST_DIR"))),
            "Release candidate list must never embed CARGO_MANIFEST_DIR fallback paths"
        );
        assert!(
            resolve_local_runtime_paths_from_candidates(&release_candidates).is_none(),
            "Incomplete bundle in Release must fail closed with None instead of falling back to checkout"
        );
    }

    #[test]
    fn linux_proc_stat_start_ticks_parses_comm_with_spaces_and_parens_and_rejects_zombies() {
        let normal = "238572 (bash) S 215196 238572 238572 34817 238572 4194304 160 0 0 0 0 0 0 0 20 0 1 0 126584739 7925760 864";
        assert_eq!(parse_linux_proc_stat_start_ticks(normal), Some(126_584_739));

        let tricky_comm = "4242 (Leaf (Desktop) v2) R 1 4242 4242 0 -1 4194304 10 0 0 0 1 2 0 0 20 0 4 0 987654321 1024 128";
        assert_eq!(
            parse_linux_proc_stat_start_ticks(tricky_comm),
            Some(987_654_321)
        );

        let zombie = "4242 (leaf-desktop) Z 1 4242 4242 0 -1 4194304 10 0 0 0 1 2 0 0 20 0 4 0 987654321 1024 128";
        assert_eq!(parse_linux_proc_stat_start_ticks(zombie), None);
        assert_eq!(parse_linux_proc_stat_start_ticks("4242 (broken"), None);
        assert_eq!(
            parse_linux_proc_stat_start_ticks("4242 (short) S 1 2 3"),
            None
        );

        assert_eq!(
            format_linux_start_fingerprint(Some("boot-uuid-1"), 42),
            "linux:boot-uuid-1:42"
        );
        assert_eq!(format_linux_start_fingerprint(None, 42), "linux:42");
    }

    #[test]
    fn unix_ps_lstart_parser_normalizes_whitespace_and_rejects_headers() {
        assert_eq!(
            parse_unix_ps_lstart_output("  Tue Dec  3 05:10:19 2026\n"),
            Some("ps-lstart:Tue Dec 3 05:10:19 2026".to_string())
        );
        assert_eq!(parse_unix_ps_lstart_output(""), None);
        assert_eq!(parse_unix_ps_lstart_output("   \n\t "), None);
        assert_eq!(parse_unix_ps_lstart_output("STARTED\n"), None);
    }

    #[test]
    fn unix_owner_and_child_start_time_classification_handles_reuse_match_and_legacy() {
        assert_eq!(
            classify_unix_owner_status(false, Some("linux:boot:100"), Some("linux:boot:100")),
            UnixOwnerStatus::Dead
        );
        assert_eq!(
            classify_unix_owner_status(true, Some("linux:boot:100"), Some("linux:boot:100")),
            UnixOwnerStatus::Alive
        );
        assert_eq!(
            classify_unix_owner_status(true, Some("linux:boot:100"), Some("linux:boot:200")),
            UnixOwnerStatus::PidReused
        );
        // Legacy PID file without desktopStartedAt stays conservative when PID is alive.
        assert_eq!(
            classify_unix_owner_status(true, None, Some("linux:boot:200")),
            UnixOwnerStatus::Alive
        );
        // Fail safe when process is alive but live start time is unreadable.
        assert_eq!(
            classify_unix_owner_status(true, Some("linux:boot:100"), None),
            UnixOwnerStatus::Alive
        );

        assert!(unix_child_start_time_matches(None, Some("linux:boot:100")));
        assert!(unix_child_start_time_matches(None, None));
        assert!(unix_child_start_time_matches(
            Some("linux:boot:100"),
            Some("linux:boot:100")
        ));
        assert!(!unix_child_start_time_matches(
            Some("linux:boot:100"),
            Some("linux:boot:999")
        ));
        assert!(!unix_child_start_time_matches(Some("linux:boot:100"), None));
    }

    #[test]
    fn local_runtime_pid_record_deserializes_legacy_format_and_roundtrips_fingerprints() {
        let legacy = r#"{"desktopPid":1234,"runtimePid":5678,"pgid":5678,"entryScript":"/opt/leaf/leaf.mjs","dataDir":"/tmp/leaf"}"#;
        let parsed = parse_local_runtime_pid_file(legacy).expect("legacy pid file must parse");
        assert_eq!(parsed.desktop_started_at, None);
        assert_eq!(parsed.runtime_started_at, None);

        let with_fingerprints = LocalRuntimePidRecord {
            desktop_started_at: Some("linux:boot-a:111".to_string()),
            runtime_started_at: Some("linux:boot-a:222".to_string()),
            ..parsed
        };
        let encoded = serde_json::to_string(&with_fingerprints).expect("serialize");
        assert!(encoded.contains("\"desktopStartedAt\":\"linux:boot-a:111\""));
        assert!(encoded.contains("\"runtimeStartedAt\":\"linux:boot-a:222\""));
        assert_eq!(
            parse_local_runtime_pid_file(&encoded),
            Some(with_fingerprints)
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cleanup_stale_local_runtime_reaps_orphan_when_desktop_pid_reused_with_mismatched_start_time(
    ) {
        let base = std::env::temp_dir().join(format!(
            "leaf-rust-reap-pid-reuse-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let log_path = resolve_local_runtime_log_path(&base);
        let pid_path = resolve_local_runtime_pid_path(&base);

        let (mut runtime_child, entry_script) =
            spawn_fake_leaf_runtime_process(&base, Some(&base)).await;
        let runtime_pid = runtime_child.id().expect("runtime pid");
        let runtime_started_at =
            read_unix_process_start_time(runtime_pid).expect("read runtime start time");
        let live_desktop_started_at =
            read_unix_process_start_time(std::process::id()).expect("read desktop start time");
        let stale_desktop_started_at = format!("{live_desktop_started_at}-stale-previous-boot");

        let orphan_record = LocalRuntimePidRecord {
            desktop_pid: std::process::id(),
            desktop_started_at: Some(stale_desktop_started_at),
            runtime_pid,
            runtime_started_at: Some(runtime_started_at),
            pgid: runtime_pid,
            entry_script: entry_script.to_string_lossy().into_owned(),
            data_dir: base.to_string_lossy().into_owned(),
        };
        write_local_runtime_pid_file(&pid_path, &orphan_record).expect("write orphan pid file");

        let waiter = tokio::spawn(async move { runtime_child.wait().await });
        let reaped = cleanup_stale_local_runtime_pid(&base, &log_path).await;
        assert!(
            reaped,
            "must recognize recycled desktop_pid via mismatched start time and reap verified orphan"
        );
        assert!(
            !pid_path.exists(),
            "stale PID file must be removed after reaping"
        );

        let exit_status = timeout(Duration::from_secs(2), waiter)
            .await
            .expect("orphan child wait timed out")
            .expect("waiter task panicked")
            .expect("wait on orphan child failed");
        assert!(!exit_status.success());
        assert!(!unix_pid_is_alive(runtime_pid));

        let log_contents = std::fs::read_to_string(&log_path).unwrap_or_default();
        assert!(
            log_contents.contains("(pid-reused)"),
            "expected pid-reused audit reason in log, got: {log_contents}"
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cleanup_stale_local_runtime_skips_when_desktop_pid_alive_with_matching_start_time() {
        let base = std::env::temp_dir().join(format!(
            "leaf-rust-reap-live-start-match-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let log_path = resolve_local_runtime_log_path(&base);
        let pid_path = resolve_local_runtime_pid_path(&base);

        let (mut runtime_child, entry_script) =
            spawn_fake_leaf_runtime_process(&base, Some(&base)).await;
        let runtime_pid = runtime_child.id().expect("runtime pid");

        let active_record = LocalRuntimePidRecord {
            desktop_pid: std::process::id(),
            desktop_started_at: read_unix_process_start_time(std::process::id()),
            runtime_pid,
            runtime_started_at: read_unix_process_start_time(runtime_pid),
            pgid: runtime_pid,
            entry_script: entry_script.to_string_lossy().into_owned(),
            data_dir: base.to_string_lossy().into_owned(),
        };
        write_local_runtime_pid_file(&pid_path, &active_record).expect("write active pid file");

        let reaped = cleanup_stale_local_runtime_pid(&base, &log_path).await;
        assert!(
            !reaped,
            "must preserve live runtime when desktop_pid is alive and start time matches"
        );
        assert!(pid_path.exists(), "must preserve active instance PID file");
        assert!(unix_pid_is_alive(runtime_pid));

        crate::sidecar::kill_process_group(runtime_pid, 9);
        let _ = runtime_child.kill().await;
        let _ = runtime_child.wait().await;
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cleanup_stale_local_runtime_refuses_to_signal_when_runtime_start_time_mismatches() {
        let base = std::env::temp_dir().join(format!(
            "leaf-rust-reap-child-start-mismatch-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let log_path = resolve_local_runtime_log_path(&base);
        let pid_path = resolve_local_runtime_pid_path(&base);

        let (mut runtime_child, entry_script) =
            spawn_fake_leaf_runtime_process(&base, Some(&base)).await;
        let runtime_pid = runtime_child.id().expect("runtime pid");
        let live_desktop_started_at =
            read_unix_process_start_time(std::process::id()).expect("read desktop start time");
        let live_runtime_started_at =
            read_unix_process_start_time(runtime_pid).expect("read runtime start time");

        let mismatched_child_record = LocalRuntimePidRecord {
            desktop_pid: std::process::id(),
            desktop_started_at: Some(format!("{live_desktop_started_at}-old-owner")),
            runtime_pid,
            runtime_started_at: Some(format!("{live_runtime_started_at}-old-runtime")),
            pgid: runtime_pid,
            entry_script: entry_script.to_string_lossy().into_owned(),
            data_dir: base.to_string_lossy().into_owned(),
        };
        write_local_runtime_pid_file(&pid_path, &mismatched_child_record)
            .expect("write mismatched child pid file");

        let reaped = cleanup_stale_local_runtime_pid(&base, &log_path).await;
        assert!(
            !reaped,
            "must refuse to signal live child when runtime_started_at mismatches"
        );
        assert!(!pid_path.exists(), "stale PID file must be removed");
        assert!(
            unix_pid_is_alive(runtime_pid),
            "process with mismatched runtime_started_at must remain alive"
        );

        crate::sidecar::kill_process_group(runtime_pid, 9);
        let _ = runtime_child.kill().await;
        let _ = runtime_child.wait().await;
        let _ = std::fs::remove_dir_all(&base);
    }
}
