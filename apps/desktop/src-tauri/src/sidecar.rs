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

/// Persisted PID/PGID metadata written to `<data_dir>/run/desktop-sidecar.pid` so a subsequent
/// desktop launch can strictly verify that the owning desktop process is dead and reap any
/// orphaned `ipc-transport` process group left behind by a host `SIGKILL` or native crash
/// before `desktop-sidecar.sock` bind fails with `EADDRINUSE` / `refusing unsafe overwrite`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SidecarPidRecord {
    pub desktop_pid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desktop_started_at: Option<String>,
    pub sidecar_pid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sidecar_started_at: Option<String>,
    pub pgid: u32,
    pub entry_script: String,
    pub socket_address: String,
    pub data_dir: String,
}

pub fn resolve_sidecar_pid_path(data_dir: &Path) -> PathBuf {
    data_dir.join("run").join(SIDECAR_PID_FILENAME)
}

pub fn parse_sidecar_pid_file(contents: &str) -> Option<SidecarPidRecord> {
    let trimmed = contents.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed: SidecarPidRecord = serde_json::from_str(trimmed).ok()?;
    if parsed.desktop_pid <= 1 || parsed.sidecar_pid <= 1 {
        return None;
    }
    Some(parsed)
}

pub fn write_sidecar_pid_file(pid_path: &Path, record: &SidecarPidRecord) -> std::io::Result<()> {
    let payload = serde_json::to_string_pretty(record)
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
    crate::local_runtime::write_private_state_file(pid_path, &format!("{payload}\n"))
}

pub fn remove_sidecar_pid_file_if_matches(pid_path: &Path, expected_sidecar_pid: Option<u32>) {
    let Ok(contents) = std::fs::read_to_string(pid_path) else {
        return;
    };
    let should_remove = match expected_sidecar_pid {
        None => true,
        Some(target) => match parse_sidecar_pid_file(&contents) {
            Some(rec) => rec.sidecar_pid == target,
            None => true,
        },
    };
    if should_remove {
        let _ = std::fs::remove_file(pid_path);
    }
}

fn is_sidecar_entry_token(token: &str) -> bool {
    let cleaned = token.trim().trim_matches('"').trim_matches('\'');
    let normalized = cleaned.replace('\\', "/");
    normalized == "ipc-transport.mjs"
        || normalized.ends_with("/ipc-transport.mjs")
        || normalized == "ipc-transport.ts"
        || normalized.ends_with("/ipc-transport.ts")
}

/// Extracts `(entry_script, socket_address)` from a verified Leaf desktop sidecar command line
/// (`node .../ipc-transport.{mjs,ts} --socket <address> [--auth-stdin]`), supporting both Linux
/// NUL-separated `/proc/<pid>/cmdline` and macOS/BSD space-joined `ps -ww -p <pid> -o command=`.
pub fn extract_verified_sidecar_entry_and_socket(cmdline: &str) -> Option<(String, String)> {
    use crate::local_runtime::is_node_executable_token;

    let trimmed = cmdline.trim();
    if trimmed.is_empty() {
        return None;
    }

    if cmdline.contains('\0') {
        let tokens: Vec<&str> = cmdline.split('\0').filter(|s| !s.is_empty()).collect();
        if tokens.len() < 4 {
            return None;
        }
        if !is_node_executable_token(tokens[0]) || !is_sidecar_entry_token(tokens[1]) {
            return None;
        }
        let mut sock_val: Option<&str> = None;
        for (idx, tok) in tokens[2..].iter().enumerate() {
            if let Some(inline) = tok.strip_prefix("--socket=") {
                if !inline.trim().is_empty() {
                    sock_val = Some(inline.trim());
                    break;
                }
            } else if *tok == "--socket" {
                if let Some(next) = tokens[2..].get(idx + 1).copied() {
                    if !next.trim().is_empty() && !next.starts_with("--") {
                        sock_val = Some(next.trim());
                        break;
                    }
                }
            }
        }
        let sock = sock_val?;
        return Some((tokens[1].to_string(), sock.to_string()));
    }

    let (prefix, tail) = trimmed.split_once(" --socket ")?;
    let prefix_trimmed = prefix.trim();
    let script_part = if let Some(rest) = prefix_trimmed.strip_prefix("node ") {
        rest.trim()
    } else if let Some(rest) = prefix_trimmed.strip_prefix("nodejs ") {
        rest.trim()
    } else if let Some(idx) = prefix_trimmed.rfind("/node ") {
        let before_node = &prefix_trimmed[..idx];
        if !before_node.starts_with('/') || before_node.contains(" -") {
            return None;
        }
        prefix_trimmed[idx + "/node ".len()..].trim()
    } else {
        let idx = prefix_trimmed.rfind("/nodejs ")?;
        let before_node = &prefix_trimmed[..idx];
        if !before_node.starts_with('/') || before_node.contains(" -") {
            return None;
        }
        prefix_trimmed[idx + "/nodejs ".len()..].trim()
    };

    if !is_sidecar_entry_token(script_part) {
        return None;
    }

    let sock_part = tail
        .split(" --")
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.starts_with("--"))?;
    Some((script_part.to_string(), sock_part.to_string()))
}

#[cfg(any(target_os = "macos", test))]
fn translocated_sidecar_entry(path: &str) -> Option<(&str, &str)> {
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
    let entry = suffix.strip_prefix("d/Leaf Agent.app/Contents/Resources/resources/sidecar/")?;
    matches!(entry, "ipc-transport.mjs" | "ipc-transport.ts").then_some((parent, entry))
}

/// Strictly verifies that a live process matches `SidecarPidRecord` (`entry_script`,
/// `socket_address`, `data_dir`, and optional `/proc/<pid>/environ` `LEAF_DESKTOP_SIDECAR_SOCK`)
/// before reaping an orphaned sidecar process group.
pub fn is_verified_stale_sidecar_match(
    record: &SidecarPidRecord,
    expected_data_dir: &Path,
    expected_socket_address: &str,
    live_cmdline: &str,
    live_sidecar_sock_env: Option<&str>,
) -> bool {
    use crate::local_runtime::normalize_path_for_compare;

    let Some((live_entry, live_socket)) = extract_verified_sidecar_entry_and_socket(live_cmdline)
    else {
        return false;
    };
    if record.entry_script.trim().is_empty()
        || record.socket_address.trim().is_empty()
        || record.data_dir.trim().is_empty()
    {
        return false;
    }
    let expected_dir = normalize_path_for_compare(&expected_data_dir.to_string_lossy());
    let expected_sock = normalize_path_for_compare(expected_socket_address);
    if expected_dir.is_empty()
        || expected_sock.is_empty()
        || normalize_path_for_compare(&record.data_dir) != expected_dir
        || normalize_path_for_compare(&record.socket_address) != expected_sock
        || normalize_path_for_compare(&live_socket) != expected_sock
    {
        return false;
    }
    if let Some(env_sock) = live_sidecar_sock_env {
        if normalize_path_for_compare(env_sock) != expected_sock {
            return false;
        }
    }
    if normalize_path_for_compare(&live_entry) != normalize_path_for_compare(&record.entry_script) {
        #[cfg(any(target_os = "macos", test))]
        {
            let live_trans = translocated_sidecar_entry(&live_entry);
            let rec_trans = translocated_sidecar_entry(&record.entry_script);
            if live_trans.is_none() || live_trans != rec_trans {
                return false;
            }
        }
        #[cfg(not(any(target_os = "macos", test)))]
        return false;
    }
    true
}

fn append_sidecar_lifecycle_log(stderr_log_path: &Path, line: &str) {
    let mut writer = BoundedRollingLogWriter::new(
        stderr_log_path.to_path_buf(),
        SIDECAR_STDERR_LOG_MAX_BYTES,
        SIDECAR_STDERR_LOG_MAX_BACKUPS,
    );
    let _ = writer.write_line(line);
}

#[cfg(unix)]
pub(crate) async fn cleanup_stale_sidecar_pid(
    data_dir: &Path,
    expected_socket_address: &str,
    stderr_log_path: &Path,
) -> bool {
    use crate::local_runtime::{
        extract_proc_environ_var, inspect_unix_owner_status, kill_single_pid,
        read_unix_process_cmdline, read_unix_process_start_time, unix_child_start_time_matches,
        unix_pid_is_alive, UnixOwnerStatus,
    };

    let pid_path = resolve_sidecar_pid_path(data_dir);
    let Ok(contents) = std::fs::read_to_string(&pid_path) else {
        return false;
    };
    let Some(record) = parse_sidecar_pid_file(&contents) else {
        let _ = std::fs::remove_file(&pid_path);
        return false;
    };

    // Condition (a): owning desktop_pid MUST be confirmed dead or recycled to a different process.
    let owner_status =
        inspect_unix_owner_status(record.desktop_pid, record.desktop_started_at.as_deref());
    if owner_status == UnixOwnerStatus::Alive {
        append_sidecar_lifecycle_log(
            stderr_log_path,
            &format!(
                "[leaf-desktop] owning desktop instance desktop_pid={} is still alive; skipping stale sidecar cleanup for sidecar_pid={}",
                record.desktop_pid, record.sidecar_pid
            ),
        );
        return false;
    }
    let owner_reason = if owner_status == UnixOwnerStatus::PidReused {
        "pid-reused"
    } else {
        "dead"
    };

    // Condition (b): sidecar_pid must be a distinct live process.
    if record.sidecar_pid <= 1 || record.sidecar_pid == std::process::id() {
        remove_sidecar_pid_file_if_matches(&pid_path, Some(record.sidecar_pid));
        return false;
    }
    if !unix_pid_is_alive(record.sidecar_pid) {
        remove_sidecar_pid_file_if_matches(&pid_path, Some(record.sidecar_pid));
        return false;
    }

    if record
        .sidecar_started_at
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty())
    {
        let live_sidecar_started_at = read_unix_process_start_time(record.sidecar_pid);
        if !unix_child_start_time_matches(
            record.sidecar_started_at.as_deref(),
            live_sidecar_started_at.as_deref(),
        ) {
            append_sidecar_lifecycle_log(
                stderr_log_path,
                &format!(
                    "[leaf-desktop] stale sidecar PID file sidecar_pid={} failed start-time fingerprint verification; removing PID file without signaling",
                    record.sidecar_pid
                ),
            );
            remove_sidecar_pid_file_if_matches(&pid_path, Some(record.sidecar_pid));
            return false;
        }
    }

    let Some(cmdline) = read_unix_process_cmdline(record.sidecar_pid) else {
        append_sidecar_lifecycle_log(
            stderr_log_path,
            &format!(
                "[leaf-desktop] stale sidecar PID file sidecar_pid={} could not be inspected; removing PID file without signaling",
                record.sidecar_pid
            ),
        );
        remove_sidecar_pid_file_if_matches(&pid_path, Some(record.sidecar_pid));
        return false;
    };

    let env_sock = match std::fs::read(format!("/proc/{}/environ", record.sidecar_pid)) {
        Ok(bytes) if !bytes.is_empty() => {
            match extract_proc_environ_var(&bytes, "LEAF_DESKTOP_SIDECAR_SOCK") {
                Some(val) => Some(val),
                None => {
                    append_sidecar_lifecycle_log(
                        stderr_log_path,
                        &format!(
                            "[leaf-desktop] stale sidecar PID file sidecar_pid={} lacks LEAF_DESKTOP_SIDECAR_SOCK in /proc environ; removing PID file without signaling",
                            record.sidecar_pid
                        ),
                    );
                    remove_sidecar_pid_file_if_matches(&pid_path, Some(record.sidecar_pid));
                    return false;
                }
            }
        }
        _ => None,
    };

    if !is_verified_stale_sidecar_match(
        &record,
        data_dir,
        expected_socket_address,
        &cmdline,
        env_sock.as_deref(),
    ) {
        append_sidecar_lifecycle_log(
            stderr_log_path,
            &format!(
                "[leaf-desktop] stale sidecar PID file sidecar_pid={} failed command/socket/data_dir verification; removing PID file without signaling",
                record.sidecar_pid
            ),
        );
        remove_sidecar_pid_file_if_matches(&pid_path, Some(record.sidecar_pid));
        return false;
    }

    let pgid = if record.pgid > 1 {
        record.pgid
    } else {
        record.sidecar_pid
    };
    append_sidecar_lifecycle_log(
        stderr_log_path,
        &format!(
            "[leaf-desktop] reaping verified stale sidecar orphan desktop_pid={} ({owner_reason}) sidecar_pid={} pgid={}",
            record.desktop_pid, record.sidecar_pid, pgid
        ),
    );

    const SIGTERM: i32 = 15;
    const SIGKILL: i32 = 9;
    if pgid == record.sidecar_pid {
        kill_process_group(pgid, SIGTERM);
    }
    kill_single_pid(record.sidecar_pid, SIGTERM);

    let deadline = Instant::now() + Duration::from_millis(STALE_SIDECAR_ORPHAN_REAP_GRACE_MS);
    while Instant::now() < deadline {
        let group_alive = pgid == record.sidecar_pid && process_group_is_alive(pgid);
        if !unix_pid_is_alive(record.sidecar_pid) && !group_alive {
            break;
        }
        sleep(Duration::from_millis(25)).await;
    }

    let sidecar_pid_alive = unix_pid_is_alive(record.sidecar_pid);
    let sidecar_pid_same_instance = sidecar_pid_alive
        && (record
            .sidecar_started_at
            .as_deref()
            .map(str::trim)
            .is_none_or(|s| s.is_empty())
            || unix_child_start_time_matches(
                record.sidecar_started_at.as_deref(),
                read_unix_process_start_time(record.sidecar_pid).as_deref(),
            ));
    let group_alive = pgid == record.sidecar_pid && process_group_is_alive(pgid);
    let safe_to_signal_group = group_alive && (!sidecar_pid_alive || sidecar_pid_same_instance);
    if sidecar_pid_same_instance || safe_to_signal_group {
        append_sidecar_lifecycle_log(
            stderr_log_path,
            &format!(
                "[leaf-desktop] stale sidecar sidecar_pid={} pgid={} ignored SIGTERM; escalating to SIGKILL",
                record.sidecar_pid, pgid
            ),
        );
        if safe_to_signal_group {
            kill_process_group(pgid, SIGKILL);
        }
        if sidecar_pid_same_instance {
            kill_single_pid(record.sidecar_pid, SIGKILL);
        }
        let kill_deadline = Instant::now() + Duration::from_millis(250);
        while Instant::now() < kill_deadline {
            let pid_still = sidecar_pid_same_instance && unix_pid_is_alive(record.sidecar_pid);
            let grp_still = safe_to_signal_group && process_group_is_alive(pgid);
            if !pid_still && !grp_still {
                break;
            }
            sleep(Duration::from_millis(20)).await;
        }
    }

    remove_sidecar_pid_file_if_matches(&pid_path, Some(record.sidecar_pid));
    true
}

#[cfg(windows)]
pub(crate) async fn cleanup_stale_sidecar_pid(
    data_dir: &Path,
    expected_socket_address: &str,
    stderr_log_path: &Path,
) -> bool {
    use crate::local_runtime::normalize_path_for_compare;
    use crate::platform_windows::{
        reap_verified_windows_node_orphan, system_time_to_windows_filetime_ticks,
        WindowsOrphanReapOutcome,
    };

    let pid_path = resolve_sidecar_pid_path(data_dir);
    let Ok(contents) = std::fs::read_to_string(&pid_path) else {
        return false;
    };
    let Some(record) = parse_sidecar_pid_file(&contents) else {
        let _ = std::fs::remove_file(&pid_path);
        return false;
    };
    let socket_matches =
        windows_sidecar_pipe_matches_workspace(&record.socket_address, expected_socket_address);
    let data_dir_matches = normalize_path_for_compare(&record.data_dir)
        .eq_ignore_ascii_case(&normalize_path_for_compare(&data_dir.to_string_lossy()));
    if !socket_matches || !data_dir_matches {
        remove_sidecar_pid_file_if_matches(&pid_path, Some(record.sidecar_pid));
        return false;
    }
    let mtime_ticks = std::fs::metadata(&pid_path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(system_time_to_windows_filetime_ticks);
    match reap_verified_windows_node_orphan(record.desktop_pid, record.sidecar_pid, mtime_ticks) {
        WindowsOrphanReapOutcome::OwnerStillAlive => {
            append_sidecar_lifecycle_log(
                stderr_log_path,
                &format!(
                    "[leaf-desktop] owning desktop instance desktop_pid={} is still alive; skipping stale sidecar cleanup for sidecar_pid={}",
                    record.desktop_pid, record.sidecar_pid
                ),
            );
            false
        }
        WindowsOrphanReapOutcome::NotRunningOrUnmatched => {
            remove_sidecar_pid_file_if_matches(&pid_path, Some(record.sidecar_pid));
            false
        }
        WindowsOrphanReapOutcome::Reaped => {
            append_sidecar_lifecycle_log(
                stderr_log_path,
                &format!(
                    "[leaf-desktop] reaped verified stale Windows sidecar orphan desktop_pid={} (dead) sidecar_pid={}",
                    record.desktop_pid, record.sidecar_pid
                ),
            );
            remove_sidecar_pid_file_if_matches(&pid_path, Some(record.sidecar_pid));
            true
        }
    }
}

pub(crate) fn new_skip_missed_tick_interval(period: Duration) -> tokio::time::Interval {
    let mut tick = tokio::time::interval(period);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    tick
}

pub fn resolve_sidecar_stderr_log_path(data_dir: &Path) -> PathBuf {
    data_dir.join("logs").join(SIDECAR_STDERR_LOG_FILENAME)
}

/// Returns the JSON-RPC timeout budget in milliseconds for a sidecar method.
pub fn rpc_timeout_ms_for_method(method: &str) -> u64 {
    match method {
        "leaf_desktop_panic_stop" => PANIC_RPC_TIMEOUT_MS,
        "sidecar.window_close_requested"
        | "sidecar.update_begin_drain"
        | "sidecar.update_cancel_drain" => QUIT_STATUS_POLL_TIMEOUT_MS,
        _ => DEFAULT_RPC_TIMEOUT_MS,
    }
}

pub(crate) fn connect_wait_timeout_ms_for_method(method: &str) -> u64 {
    match method {
        "leaf_desktop_panic_stop" => PANIC_CONNECT_WAIT_TIMEOUT_MS,
        // Use an existing connection, but never queue a stale close or drain RPC on reconnect.
        "sidecar.window_close_requested"
        | "sidecar.update_begin_drain"
        | "sidecar.update_cancel_drain" => 0,
        _ => CONNECT_WAIT_TIMEOUT_MS,
    }
}

/// Serializable IPC error returned from Tauri commands; matches `toHostBridgeError` in `@leaf/console`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HostBridgeRpcError {
    pub code: String,
    pub message: String,
}

impl HostBridgeRpcError {
    pub fn unavailable(message: impl Into<String>) -> Self {
        Self {
            code: "unavailable".to_string(),
            message: message.into(),
        }
    }

    pub fn fail_closed(message: impl Into<String>) -> Self {
        Self {
            code: "fail_closed".to_string(),
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SidecarEndpointKind {
    UnixSocket,
    WindowsNamedPipe,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SidecarEndpoint {
    pub kind: SidecarEndpointKind,
    pub address: String,
}

pub(crate) fn sha256_hex_16(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(16);
    for b in &digest[..8] {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn is_windows_named_pipe(endpoint: &str) -> bool {
    endpoint.starts_with(r"\\.\pipe\") || endpoint.starts_with("//./pipe/")
}

fn normalize_windows_named_pipe(endpoint: &str) -> String {
    if let Some(rest) = endpoint.strip_prefix("//./pipe/") {
        format!(r"\\.\pipe\{rest}")
    } else {
        endpoint.to_string()
    }
}

/// Validates a Windows Named Pipe address identically to `validateWindowsNamedPipeAddress` in
/// `apps/desktop/src/ipc-endpoint.ts` (`\\.\pipe\<name>`, 1..=128 `[A-Za-z0-9._-]`, no `..`).
pub fn validate_windows_named_pipe(endpoint: &str) -> Result<String, String> {
    let normalized = normalize_windows_named_pipe(endpoint.trim());
    let Some(pipe_name) = normalized.strip_prefix(r"\\.\pipe\") else {
        return Err("Invalid Windows Named Pipe prefix".to_string());
    };
    if pipe_name.is_empty()
        || pipe_name.len() > 128
        || pipe_name.contains("..")
        || !pipe_name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err("Unsafe or malformed Windows Named Pipe name".to_string());
    }
    Ok(normalized)
}

/// Fills `buf` with cryptographically secure random bytes from the host OS CSPRNG
/// (`/dev/urandom` on Unix, CNG `BCryptGenRandom` on Windows) without external crates.
fn fill_os_random_bytes(buf: &mut [u8]) -> Result<(), String> {
    if buf.is_empty() {
        return Ok(());
    }
    #[cfg(unix)]
    {
        use std::io::Read;
        let mut urandom = std::fs::File::open("/dev/urandom")
            .map_err(|e| format!("failed to open /dev/urandom: {e}"))?;
        urandom
            .read_exact(buf)
            .map_err(|e| format!("failed to read /dev/urandom: {e}"))?;
        Ok(())
    }
    #[cfg(windows)]
    {
        #[link(name = "bcrypt")]
        extern "system" {
            fn BCryptGenRandom(
                h_algorithm: *mut core::ffi::c_void,
                pb_buffer: *mut u8,
                cb_buffer: u32,
                dw_flags: u32,
            ) -> i32;
        }
        const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
        let len = u32::try_from(buf.len())
            .map_err(|_| "random byte request length overflow".to_string())?;
        // SAFETY: `buf` is a valid mutable slice of `len` bytes and `BCRYPT_USE_SYSTEM_PREFERRED_RNG`
        // instructs Windows CNG to use the system-preferred CSPRNG with a null algorithm handle.
        let status = unsafe {
            BCryptGenRandom(
                std::ptr::null_mut(),
                buf.as_mut_ptr(),
                len,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        if status != 0 {
            return Err(format!(
                "BCryptGenRandom failed with NTSTATUS 0x{status:08x}"
            ));
        }
        Ok(())
    }
}

/// Generates `byte_len` cryptographic random bytes encoded as lowercase hex (`2 * byte_len` chars).
pub fn generate_cryptographic_random_hex(byte_len: usize) -> Result<String, String> {
    if byte_len == 0 || byte_len > 256 {
        return Err("random hex byte_len must be within 1..=256".to_string());
    }
    let mut bytes = vec![0u8; byte_len];
    fill_os_random_bytes(&mut bytes)?;
    let mut out = String::with_capacity(byte_len * 2);
    for b in bytes {
        let _ = write!(&mut out, "{b:02x}");
    }
    Ok(out)
}

/// Generates a 256-bit (64 lowercase hex char) cryptographic per-boot Sidecar IPC auth token.
pub fn generate_sidecar_auth_token() -> Result<String, String> {
    generate_cryptographic_random_hex(SIDECAR_AUTH_TOKEN_BYTES)
}

/// Generates a 64-bit (16 lowercase hex char) cryptographic per-boot Windows Named Pipe suffix
/// to prevent deterministic named-pipe squatting by local processes.
pub fn generate_windows_pipe_boot_suffix() -> Result<String, String> {
    generate_cryptographic_random_hex(WINDOWS_PIPE_BOOT_SUFFIX_BYTES)
}

/// Appends a validated per-boot random suffix to a Windows Named Pipe endpoint, ensuring the
/// resulting address remains valid (`<= 128` pipe-name chars, strict charset).
pub fn append_windows_pipe_boot_suffix(
    base_pipe: &str,
    boot_suffix: &str,
) -> Result<String, String> {
    let validated_base = validate_windows_named_pipe(base_pipe)?;
    let suffix = boot_suffix.trim();
    if suffix.len() < 8 || suffix.len() > 64 || !suffix.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err("Invalid Windows Named Pipe per-boot random suffix".to_string());
    }
    let suffixed = format!("{validated_base}-{suffix}");
    validate_windows_named_pipe(&suffixed)
}

/// Compares per-boot Windows sidecar pipes by their stable workspace-derived
/// prefix. The final 64-bit hex component is intentionally random on every
/// launch, so a stale PID record must not be rejected merely because the new
/// desktop process has a different boot suffix.
pub fn windows_sidecar_pipe_matches_workspace(recorded: &str, expected: &str) -> bool {
    let Ok(recorded) = validate_windows_named_pipe(recorded) else {
        return false;
    };
    let Ok(expected) = validate_windows_named_pipe(expected) else {
        return false;
    };
    let stable_prefix = |pipe: &str| -> Option<String> {
        let pipe_name = pipe.strip_prefix(r"\\.\pipe\leaf-desktop-sidecar-")?;
        let (workspace_hash, suffix) = pipe_name.rsplit_once('-')?;
        if workspace_hash.len() != 16
            || !workspace_hash.bytes().all(|byte| byte.is_ascii_hexdigit())
            || suffix.len() != WINDOWS_PIPE_BOOT_SUFFIX_BYTES * 2
            || !suffix.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            return None;
        }
        Some(format!(r"\\.\pipe\leaf-desktop-sidecar-{workspace_hash}").to_ascii_lowercase())
    };
    match (stable_prefix(&recorded), stable_prefix(&expected)) {
        (Some(recorded), Some(expected)) => recorded == expected,
        _ => recorded.eq_ignore_ascii_case(&expected),
    }
}

/// Applies a per-boot random suffix to Windows Named Pipe endpoints (when not explicitly overridden
/// in debug/test), leaving Unix Domain Socket endpoints unchanged.
pub fn resolve_per_boot_sidecar_endpoint(
    base: SidecarEndpoint,
    explicit_override: bool,
    windows_boot_suffix: Option<&str>,
) -> Result<SidecarEndpoint, String> {
    if base.kind == SidecarEndpointKind::WindowsNamedPipe && !explicit_override {
        let suffix = windows_boot_suffix.ok_or_else(|| {
            "missing per-boot random suffix for Windows Named Pipe sidecar endpoint".to_string()
        })?;
        return Ok(SidecarEndpoint {
            kind: SidecarEndpointKind::WindowsNamedPipe,
            address: append_windows_pipe_boot_suffix(&base.address, suffix)?,
        });
    }
    Ok(base)
}

#[cfg(unix)]
pub(crate) fn current_euid() -> u32 {
    extern "C" {
        fn geteuid() -> u32;
    }
    // SAFETY: `geteuid` is a standard POSIX syscall with no memory safety preconditions.
    unsafe { geteuid() }
}

/// Normalizes a Windows filesystem path (separator unification, `.`/`..` collapse, trailing
/// separator removal outside roots) identically to `normalizeWindowsSeedPath` in
/// `apps/desktop/src/ipc-endpoint.ts` so SHA-256 Named Pipe hashes match 100% across Rust & TS.
pub fn normalize_windows_seed_path(raw: &str) -> String {
    let replaced = raw.trim().replace('/', "\\");
    if replaced.is_empty() {
        return String::new();
    }

    let bytes = replaced.as_bytes();
    let (prefix, rest) = if replaced.starts_with(r"\\") {
        (r"\\".to_string(), replaced.trim_start_matches('\\'))
    } else if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && bytes[2] == b'\\'
    {
        (
            replaced[..3].to_string(),
            replaced[3..].trim_start_matches('\\'),
        )
    } else if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        (replaced[..2].to_string(), &replaced[2..])
    } else if replaced.starts_with('\\') {
        (r"\".to_string(), replaced.trim_start_matches('\\'))
    } else {
        (String::new(), replaced.as_str())
    };

    let mut parts: Vec<&str> = Vec::new();
    for seg in rest.split('\\') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if let Some(last) = parts.last() {
                if *last != ".." {
                    parts.pop();
                    continue;
                }
            }
            if prefix.is_empty() {
                parts.push("..");
            }
            continue;
        }
        parts.push(seg);
    }

    if parts.is_empty() {
        prefix
    } else {
        format!("{prefix}{}", parts.join(r"\"))
    }
}

#[cfg(target_os = "windows")]
fn resolve_windows_sidecar_pipe_from_data_dir(data_dir: &Path, explicit: Option<&str>) -> String {
    let trimmed_explicit = explicit.map(str::trim).filter(|s| !s.is_empty());
    if let Some(raw) = trimmed_explicit {
        if is_windows_named_pipe(raw) {
            return normalize_windows_named_pipe(raw);
        }
    }
    let seed_raw = match trimmed_explicit {
        Some(raw) => raw.to_string(),
        None => format!(r"{}\run\desktop-sidecar.sock", data_dir.to_string_lossy()),
    };
    let seed_base = normalize_windows_seed_path(&seed_raw);
    let hash = sha256_hex_16(&seed_base.to_lowercase());
    format!(r"\\.\pipe\leaf-desktop-sidecar-{hash}")
}

/// Lexically collapses `.` / `..` / redundant separators / trailing separators in a POSIX path
/// identically to Node's `path.resolve(...)` so SHA-256 socket hashes match 100% across Rust & TS.
#[cfg(not(target_os = "windows"))]
pub(crate) fn normalize_posix_path_lexically(input: &Path) -> PathBuf {
    use std::path::Component;

    let mut normalized = PathBuf::new();
    let mut is_absolute = false;
    let mut parts: Vec<std::ffi::OsString> = Vec::new();
    for comp in input.components() {
        match comp {
            Component::Prefix(p) => normalized.push(p.as_os_str()),
            Component::RootDir => {
                is_absolute = true;
                parts.clear();
            }
            Component::CurDir => {}
            Component::ParentDir => {
                if let Some(last) = parts.last() {
                    if last != ".." {
                        parts.pop();
                        continue;
                    }
                }
                if !is_absolute {
                    parts.push(std::ffi::OsString::from(".."));
                }
            }
            Component::Normal(seg) => parts.push(seg.to_os_string()),
        }
    }
    if is_absolute {
        normalized.push("/");
    }
    for part in parts {
        normalized.push(part);
    }
    if normalized.as_os_str().is_empty() {
        PathBuf::from(".")
    } else {
        normalized
    }
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn resolve_unix_short_socket_path(
    canonical_str: &str,
    temp_dir: &std::path::Path,
    uid: u32,
    safe_bytes: usize,
    short_prefix: &str,
) -> String {
    let normalized = normalize_posix_path_lexically(Path::new(canonical_str));
    let normalized_str = normalized.to_string_lossy().into_owned();
    if normalized_str.len() <= safe_bytes {
        return normalized_str;
    }
    let hash = sha256_hex_16(&normalized_str);
    let dir_name = format!("leaf-{uid}");
    let file_name = format!("{short_prefix}-{hash}.sock");
    let preferred_dir = temp_dir.join(&dir_name);
    let preferred_path = preferred_dir.join(&file_name);
    if preferred_path.to_string_lossy().len() <= safe_bytes {
        return preferred_path.to_string_lossy().to_string();
    }
    let fallback_dir = PathBuf::from("/tmp").join(&dir_name);
    if fallback_dir.to_string_lossy().len() < preferred_dir.to_string_lossy().len() {
        fallback_dir.join(&file_name).to_string_lossy().to_string()
    } else {
        preferred_path.to_string_lossy().to_string()
    }
}

#[cfg(not(target_os = "windows"))]
fn resolve_unix_short_sidecar_path(
    canonical_str: &str,
    temp_dir: &std::path::Path,
    uid: u32,
    safe_bytes: usize,
) -> String {
    resolve_unix_short_socket_path(canonical_str, temp_dir, uid, safe_bytes, "ds")
}

#[cfg(not(target_os = "windows"))]
fn resolve_unix_sidecar_endpoint_from_data_dir(
    data_dir: &Path,
    explicit: Option<&str>,
    platform: &str,
    temp_dir: &Path,
    uid: u32,
) -> SidecarEndpoint {
    if let Some(raw) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        if is_windows_named_pipe(raw) {
            return SidecarEndpoint {
                kind: SidecarEndpointKind::WindowsNamedPipe,
                address: normalize_windows_named_pipe(raw),
            };
        }
    }

    let canonical_raw = explicit
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|raw| {
            let p = PathBuf::from(raw);
            if p.is_absolute() {
                p
            } else {
                std::env::current_dir().map(|cwd| cwd.join(&p)).unwrap_or(p)
            }
        })
        .unwrap_or_else(|| data_dir.join("run").join("desktop-sidecar.sock"));
    let canonical = normalize_posix_path_lexically(&canonical_raw);
    let canonical_str = canonical.to_string_lossy().to_string();
    let safe_bytes = if platform == "macos" { 88 } else { 92 };
    let address = resolve_unix_short_sidecar_path(&canonical_str, temp_dir, uid, safe_bytes);
    SidecarEndpoint {
        kind: SidecarEndpointKind::UnixSocket,
        address,
    }
}

/// Resolves the deterministic cross-platform IPC endpoint matching `@leaf/platform`'s
/// `resolveDesktopIpcEndpoint({ role: 'sidecar' })`.
pub fn resolve_sidecar_endpoint(home_dir: Option<&str>, explicit: Option<&str>) -> SidecarEndpoint {
    if let Some(raw) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        if is_windows_named_pipe(raw) {
            return SidecarEndpoint {
                kind: SidecarEndpointKind::WindowsNamedPipe,
                address: normalize_windows_named_pipe(raw),
            };
        }
    }

    let explicit_home = home_dir.map(str::trim).filter(|s| !s.is_empty());
    let explicit_data_dir = std::env::var("LEAF_DATA_DIR").ok();
    // When `home_dir` is explicitly overridden (e.g. isolated tests), do not leak ambient
    // `LOCALAPPDATA` / `XDG_DATA_HOME` from the host process; `LEAF_DATA_DIR` still wins
    // (matching `resolveDefaultLocalDataDir` in `packages/platform/src/paths.ts`).
    let data_dir = match explicit_home {
        Some(home) => resolve_local_data_dir_with(
            explicit_data_dir.as_deref(),
            None,
            None,
            Some(home),
            current_platform_name(),
        ),
        None => resolve_local_data_dir(),
    };

    #[cfg(target_os = "windows")]
    {
        SidecarEndpoint {
            kind: SidecarEndpointKind::WindowsNamedPipe,
            address: resolve_windows_sidecar_pipe_from_data_dir(&data_dir, explicit),
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        #[cfg(unix)]
        let uid = current_euid();
        #[cfg(not(unix))]
        let uid: u32 = 0;
        resolve_unix_sidecar_endpoint_from_data_dir(
            &data_dir,
            explicit,
            current_platform_name(),
            &std::env::temp_dir(),
            uid,
        )
    }
}

pub(crate) fn resolve_sidecar_script_path_for(
    resource_dir: Option<&Path>,
    exe_dir: Option<&Path>,
    explicit_entry: Option<&Path>,
    manifest_dir: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(explicit) = explicit_entry {
        return Some(explicit.to_path_buf());
    }
    let mut roots = Vec::new();
    if let Some(res_dir) = resource_dir {
        let dir = crate::strip_windows_verbatim_prefix(res_dir.to_path_buf());
        roots.extend([dir.join("resources/sidecar"), dir.join("sidecar")]);
    }
    if let Some(exe_dir) = exe_dir {
        let dir = crate::strip_windows_verbatim_prefix(exe_dir.to_path_buf());
        roots.extend([
            dir.join("resources/sidecar"),
            dir.join("sidecar"),
            dir.join("../Resources/resources/sidecar"),
            dir.join("../Resources/sidecar"),
            dir.join("../lib/Leaf Agent/resources/sidecar"),
            dir.join("../lib/Leaf Agent/sidecar"),
            dir.join("../lib/leaf-desktop/resources/sidecar"),
            dir.join("../lib/leaf-desktop/sidecar"),
        ]);
    }
    if let Some(dir) = manifest_dir {
        roots.push(dir.join("resources/sidecar"));
    }
    // Both beforeDevCommand and beforeBuildCommand stage the same bundled IPC entry.
    roots
        .into_iter()
        .map(|dir| dir.join("ipc-transport.mjs"))
        .find(|entry| entry.is_file())
}

pub(crate) fn resolve_sidecar_script_path(resource_dir: Option<&Path>) -> Option<PathBuf> {
    #[cfg(any(debug_assertions, test))]
    let explicit_entry = std::env::var("LEAF_DESKTOP_SIDECAR_ENTRY")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    #[cfg(not(any(debug_assertions, test)))]
    let explicit_entry: Option<PathBuf> = None;

    let exe_dir = std::env::current_exe()
        .ok()
        .map(crate::strip_windows_verbatim_prefix)
        .and_then(|p| p.parent().map(Path::to_path_buf));

    #[cfg(any(debug_assertions, test))]
    let manifest_dir: Option<PathBuf> = Some(PathBuf::from(env!("CARGO_MANIFEST_DIR")));
    #[cfg(not(any(debug_assertions, test)))]
    let manifest_dir: Option<PathBuf> = None;

    resolve_sidecar_script_path_for(
        resource_dir,
        exe_dir.as_deref(),
        explicit_entry.as_deref(),
        manifest_dir.as_deref(),
    )
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub(crate) fn parse_nvm_version_tuple(dir_name: &str) -> Option<(u64, u64, u64)> {
    let trimmed = dir_name.strip_prefix('v').unwrap_or(dir_name);
    let mut parts = trimmed.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts
        .next()
        .unwrap_or("0")
        .split(|c: char| !c.is_ascii_digit())
        .next()
        .unwrap_or("0")
        .parse::<u64>()
        .ok()?;
    Some((major, minor, patch))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum NodeCandidateProbe {
    Version {
        raw: String,
        major: u64,
        minor: u64,
        patch: u64,
    },
    Failed {
        reason: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProbedNodeCandidate {
    pub binary: String,
    pub probe: NodeCandidateProbe,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum NodeRuntimeSource {
    Bundled,
    System,
}

impl NodeRuntimeSource {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Bundled => "bundled",
            Self::System => "system",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum NodeRuntimeResolution {
    Ready {
        binary: String,
        version: String,
        source: NodeRuntimeSource,
        probed: Vec<ProbedNodeCandidate>,
    },
    TooOld {
        binary: String,
        version: String,
        probed: Vec<ProbedNodeCandidate>,
    },
    Missing {
        binary: String,
        detail: String,
        probed: Vec<ProbedNodeCandidate>,
    },
}

fn bundled_node_relative_path(is_windows: bool) -> PathBuf {
    if is_windows {
        PathBuf::from("node").join("node.exe")
    } else {
        PathBuf::from("node").join("bin").join("node")
    }
}

pub(crate) fn collect_bundled_node_candidates_for(
    resource_dir: Option<&Path>,
    exe_dir: Option<&Path>,
    explicit_runtime_root: Option<&Path>,
    manifest_dir: Option<&Path>,
    is_windows: bool,
) -> Vec<String> {
    let rel = bundled_node_relative_path(is_windows);
    let mut raw_candidates: Vec<PathBuf> = Vec::new();

    if let Some(explicit_root) = explicit_runtime_root {
        raw_candidates.push(explicit_root.join(&rel));
    }

    if let Some(res_dir) = resource_dir {
        let clean_res = crate::strip_windows_verbatim_prefix(res_dir.to_path_buf());
        raw_candidates.push(clean_res.join("resources").join("runtime").join(&rel));
        raw_candidates.push(clean_res.join("runtime").join(&rel));
    }

    if let Some(dir) = exe_dir {
        let clean_dir = crate::strip_windows_verbatim_prefix(dir.to_path_buf());
        raw_candidates.push(clean_dir.join("resources").join("runtime").join(&rel));
        raw_candidates.push(clean_dir.join("runtime").join(&rel));
        raw_candidates.push(
            clean_dir
                .join("..")
                .join("Resources")
                .join("resources")
                .join("runtime")
                .join(&rel),
        );
        raw_candidates.push(
            clean_dir
                .join("..")
                .join("Resources")
                .join("runtime")
                .join(&rel),
        );
        raw_candidates.push(
            clean_dir
                .join("..")
                .join("lib")
                .join("Leaf Agent")
                .join("resources")
                .join("runtime")
                .join(&rel),
        );
        raw_candidates.push(
            clean_dir
                .join("..")
                .join("lib")
                .join("Leaf Agent")
                .join("runtime")
                .join(&rel),
        );
        raw_candidates.push(
            clean_dir
                .join("..")
                .join("lib")
                .join("leaf-desktop")
                .join("resources")
                .join("runtime")
                .join(&rel),
        );
        raw_candidates.push(
            clean_dir
                .join("..")
                .join("lib")
                .join("leaf-desktop")
                .join("runtime")
                .join(&rel),
        );
    }

    if let Some(mdir) = manifest_dir {
        raw_candidates.push(mdir.join("resources").join("runtime").join(&rel));
    }

    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for cand in raw_candidates {
        if !is_executable_file(&cand) {
            continue;
        }
        let s = cand.to_string_lossy().into_owned();
        #[cfg(not(target_os = "windows"))]
        let dedup_key = if is_windows {
            normalize_windows_seed_path(&s).to_ascii_lowercase()
        } else {
            normalize_posix_path_lexically(&cand)
                .to_string_lossy()
                .into_owned()
        };
        #[cfg(target_os = "windows")]
        let dedup_key = if is_windows {
            normalize_windows_seed_path(&s).to_ascii_lowercase()
        } else {
            s.clone()
        };
        if seen.insert(dedup_key) {
            out.push(s);
        }
    }
    out
}

pub(crate) fn collect_bundled_node_candidates(resource_dir: Option<&Path>) -> Vec<String> {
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
        .and_then(|p| p.parent().map(Path::to_path_buf));
    #[cfg(any(debug_assertions, test))]
    let manifest_dir: Option<PathBuf> = Some(PathBuf::from(env!("CARGO_MANIFEST_DIR")));
    #[cfg(not(any(debug_assertions, test)))]
    let manifest_dir: Option<PathBuf> = None;

    collect_bundled_node_candidates_for(
        resource_dir,
        exe_dir.as_deref(),
        explicit_runtime_root.as_deref(),
        manifest_dir.as_deref(),
        cfg!(target_os = "windows"),
    )
}

fn collect_versioned_node_bins(
    root_dir: &Path,
    relative_bin_parts: &[&str],
    bin_name: &str,
) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(root_dir) else {
        return Vec::new();
    };
    let mut found: Vec<((u64, u64, u64), String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let mut cand = entry.path();
        for part in relative_bin_parts {
            cand.push(part);
        }
        cand.push(bin_name);
        if is_executable_file(&cand) {
            let ver = parse_nvm_version_tuple(&name).unwrap_or((0, 0, 0));
            found.push((ver, name, cand));
        }
    }
    found.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    found.truncate(MAX_VERSIONED_NODES_PER_MANAGER);
    found.into_iter().map(|(_, _, p)| p).collect()
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn collect_node_binary_candidates_for(
    explicit_env: Option<&str>,
    path_env: Option<&str>,
    home_dir: Option<&Path>,
    well_known_system_paths: &[&Path],
    local_app_data: Option<&Path>,
    app_data: Option<&Path>,
    nvm_symlink: Option<&Path>,
    is_windows: bool,
) -> Vec<String> {
    // 1. Explicit override (LEAF_NODE_BIN, or LEAF_DESKTOP_NODE_BIN in debug/test):
    //    Honor strictly as the sole candidate so a misconfigured override fails clearly
    //    with `node_too_old` / `node_missing` instead of silently bypassing user intent.
    if let Some(explicit) = explicit_env.map(str::trim).filter(|s| !s.is_empty()) {
        return vec![explicit.to_string()];
    }

    let mut candidates: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut push_unique = |cand: String| {
        let trimmed = cand.trim();
        if trimmed.is_empty() {
            return;
        }
        #[cfg(not(target_os = "windows"))]
        let dedup_key = if is_windows {
            normalize_windows_seed_path(trimmed).to_ascii_lowercase()
        } else {
            normalize_posix_path_lexically(Path::new(trimmed))
                .to_string_lossy()
                .into_owned()
        };
        #[cfg(target_os = "windows")]
        let dedup_key = if is_windows {
            normalize_windows_seed_path(trimmed).to_ascii_lowercase()
        } else {
            trimmed.to_string()
        };
        if seen.insert(dedup_key) {
            candidates.push(trimmed.to_string());
        }
    };

    let bin_name = if is_windows { "node.exe" } else { "node" };

    // 2. All PATH entries in order
    if let Some(path_val) = path_env {
        let dirs: Vec<PathBuf> = if is_windows == cfg!(target_os = "windows") {
            std::env::split_paths(path_val).collect()
        } else {
            let sep = if is_windows { ';' } else { ':' };
            path_val
                .split(sep)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .collect()
        };
        for dir in dirs {
            if dir.as_os_str().is_empty() {
                continue;
            }
            let cand = dir.join(bin_name);
            if is_executable_file(&cand) {
                push_unique(cand.to_string_lossy().into_owned());
            }
        }
    }

    // 3. Well-known system paths (Homebrew node@24, /opt/homebrew/bin/node, /usr/local/bin/node, /snap/bin/node, Windows Program Files)
    for sys_cand in well_known_system_paths {
        if is_executable_file(sys_cand) {
            push_unique(sys_cand.to_string_lossy().into_owned());
        }
    }

    // 4. User version managers (Volta, fnm, nvm, mise, asdf)
    if let Some(home) = home_dir {
        let primary_user_candidates = [
            home.join(".volta").join("bin").join(bin_name),
            home.join(".local")
                .join("share")
                .join("fnm")
                .join("aliases")
                .join("default")
                .join("bin")
                .join(bin_name),
            home.join("Library")
                .join("Application Support")
                .join("fnm")
                .join("aliases")
                .join("default")
                .join("bin")
                .join(bin_name),
            home.join(".fnm").join("current").join("bin").join(bin_name),
        ];
        for cand in primary_user_candidates {
            if is_executable_file(&cand) {
                push_unique(cand.to_string_lossy().into_owned());
            }
        }

        // Volta installed images (fallback if Volta shim pins an older default)
        let volta_images = home.join(".volta").join("tools").join("image").join("node");
        let volta_rel: &[&str] = if is_windows { &[] } else { &["bin"] };
        for cand in collect_versioned_node_bins(&volta_images, volta_rel, bin_name) {
            push_unique(cand.to_string_lossy().into_owned());
        }

        // fnm installed versions across XDG, macOS Application Support, and legacy ~/.fnm
        let fnm_roots = [
            home.join(".local").join("share").join("fnm"),
            home.join("Library").join("Application Support").join("fnm"),
            home.join(".fnm"),
        ];
        let fnm_rel: &[&str] = if is_windows {
            &["installation"]
        } else {
            &["installation", "bin"]
        };
        for fnm_root in fnm_roots {
            for cand in
                collect_versioned_node_bins(&fnm_root.join("node-versions"), fnm_rel, bin_name)
            {
                push_unique(cand.to_string_lossy().into_owned());
            }
        }

        // nvm installed versions (descending semver across ~/.nvm and ~/.config/nvm)
        for nvm_versions_dir in [
            home.join(".nvm").join("versions").join("node"),
            home.join(".config")
                .join("nvm")
                .join("versions")
                .join("node"),
        ] {
            for cand in collect_versioned_node_bins(&nvm_versions_dir, &["bin"], bin_name) {
                push_unique(cand.to_string_lossy().into_owned());
            }
        }

        // mise (shims + versioned installs)
        let mise_shim = home
            .join(".local")
            .join("share")
            .join("mise")
            .join("shims")
            .join(bin_name);
        if is_executable_file(&mise_shim) {
            push_unique(mise_shim.to_string_lossy().into_owned());
        }
        let mise_installs = home
            .join(".local")
            .join("share")
            .join("mise")
            .join("installs")
            .join("node");
        for cand in collect_versioned_node_bins(&mise_installs, &["bin"], bin_name) {
            push_unique(cand.to_string_lossy().into_owned());
        }

        // asdf (shims + versioned installs)
        let asdf_shim = home.join(".asdf").join("shims").join(bin_name);
        if is_executable_file(&asdf_shim) {
            push_unique(asdf_shim.to_string_lossy().into_owned());
        }
        let asdf_installs = home.join(".asdf").join("installs").join("nodejs");
        for cand in collect_versioned_node_bins(&asdf_installs, &["bin"], bin_name) {
            push_unique(cand.to_string_lossy().into_owned());
        }
    }

    // 5. Standard Windows user-scope install locations
    if is_windows {
        if let Some(lad) = local_app_data {
            for cand in [
                lad.join("Programs").join("nodejs").join(bin_name),
                lad.join("Volta").join("bin").join(bin_name),
                lad.join("fnm")
                    .join("aliases")
                    .join("default")
                    .join(bin_name),
                lad.join("mise").join("shims").join(bin_name),
            ] {
                if is_executable_file(&cand) {
                    push_unique(cand.to_string_lossy().into_owned());
                }
            }
            for cand in collect_versioned_node_bins(
                &lad.join("Volta").join("tools").join("image").join("node"),
                &[],
                bin_name,
            ) {
                push_unique(cand.to_string_lossy().into_owned());
            }
            for cand in collect_versioned_node_bins(
                &lad.join("fnm").join("node-versions"),
                &["installation"],
                bin_name,
            ) {
                push_unique(cand.to_string_lossy().into_owned());
            }
            for cand in collect_versioned_node_bins(
                &lad.join("mise").join("installs").join("node"),
                &[],
                bin_name,
            ) {
                push_unique(cand.to_string_lossy().into_owned());
            }
        }
        if let Some(ad) = app_data {
            let fnm_default = ad
                .join("fnm")
                .join("aliases")
                .join("default")
                .join(bin_name);
            if is_executable_file(&fnm_default) {
                push_unique(fnm_default.to_string_lossy().into_owned());
            }
            for cand in collect_versioned_node_bins(
                &ad.join("fnm").join("node-versions"),
                &["installation"],
                bin_name,
            ) {
                push_unique(cand.to_string_lossy().into_owned());
            }
            for cand in collect_versioned_node_bins(&ad.join("nvm"), &[], bin_name) {
                push_unique(cand.to_string_lossy().into_owned());
            }
        }
        if let Some(nvm_sym) = nvm_symlink {
            let cand = nvm_sym.join(bin_name);
            if is_executable_file(&cand) {
                push_unique(cand.to_string_lossy().into_owned());
            }
        }
        let default_nvm4w = Path::new(r"C:\nvm4w\nodejs").join(bin_name);
        if is_executable_file(&default_nvm4w) {
            push_unique(default_nvm4w.to_string_lossy().into_owned());
        }
    }

    candidates.truncate(MAX_NODE_CANDIDATES_TO_PROBE);
    candidates
}

pub(crate) fn format_probed_node_candidates(probed: &[ProbedNodeCandidate]) -> String {
    if probed.is_empty() {
        return "none".to_string();
    }
    probed
        .iter()
        .map(|item| match &item.probe {
            NodeCandidateProbe::Version { raw, .. } => format!("{} ({raw})", item.binary),
            NodeCandidateProbe::Failed { reason } => format!("{} ({reason})", item.binary),
        })
        .collect::<Vec<_>>()
        .join(", ")
}

pub(crate) async fn probe_node_binary_version(node_bin: &str) -> NodeCandidateProbe {
    let mut cmd = Command::new(node_bin);
    cmd.arg("-v")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let output = match timeout(Duration::from_millis(NODE_PROBE_TIMEOUT_MS), cmd.output()).await {
        Ok(Ok(out)) => out,
        Ok(Err(err)) => {
            return NodeCandidateProbe::Failed {
                reason: format!("exec error: {err}"),
            };
        }
        Err(_) => {
            return NodeCandidateProbe::Failed {
                reason: format!("timed out after {NODE_PROBE_TIMEOUT_MS}ms"),
            };
        }
    };

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let reason = if stderr.is_empty() {
            format!("exit {}", output.status)
        } else {
            format!("exit {}: {stderr}", output.status)
        };
        return NodeCandidateProbe::Failed { reason };
    }

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let Some((major, minor, patch)) = parse_node_version_output(&stdout) else {
        return NodeCandidateProbe::Failed {
            reason: format!("unparseable version output: {stdout}"),
        };
    };

    NodeCandidateProbe::Version {
        raw: stdout,
        major,
        minor,
        patch,
    }
}

pub(crate) async fn select_node_runtime_with_bundled<F, Fut>(
    bundled_candidates: &[String],
    system_candidates: impl FnOnce() -> Vec<String>,
    mut probe_fn: F,
) -> NodeRuntimeResolution
where
    F: FnMut(&str) -> Fut,
    Fut: std::future::Future<Output = NodeCandidateProbe>,
{
    // Avoid scanning PATH and user version managers when packaged Node works.
    let ordered = bundled_candidates
        .iter()
        .cloned()
        .map(|bin| (bin, NodeRuntimeSource::Bundled))
        .chain(
            std::iter::once_with(system_candidates)
                .flatten()
                .map(|bin| (bin, NodeRuntimeSource::System)),
        );

    let mut probed = Vec::new();
    let mut best_old: Option<((u64, u64, u64), String, String)> = None;
    let mut seen: HashSet<String> = HashSet::new();

    for (cand, source) in ordered {
        if !seen.insert(cand.clone()) {
            continue;
        }
        let probe = probe_fn(&cand).await;
        match probe {
            NodeCandidateProbe::Version {
                raw,
                major,
                minor,
                patch,
            } => {
                let tuple = (major, minor, patch);
                if tuple >= MIN_NODE_VERSION {
                    let version = raw.clone();
                    probed.push(ProbedNodeCandidate {
                        binary: cand.clone(),
                        probe: NodeCandidateProbe::Version {
                            raw,
                            major,
                            minor,
                            patch,
                        },
                    });
                    return NodeRuntimeResolution::Ready {
                        binary: cand,
                        version,
                        source,
                        probed,
                    };
                }
                let replace = match &best_old {
                    None => true,
                    Some((prev_tuple, _, _)) => tuple > *prev_tuple,
                };
                if replace {
                    best_old = Some((tuple, cand.clone(), raw.clone()));
                }
                probed.push(ProbedNodeCandidate {
                    binary: cand,
                    probe: NodeCandidateProbe::Version {
                        raw,
                        major,
                        minor,
                        patch,
                    },
                });
            }
            NodeCandidateProbe::Failed { reason } => {
                probed.push(ProbedNodeCandidate {
                    binary: cand,
                    probe: NodeCandidateProbe::Failed { reason },
                });
            }
        }
    }

    if probed.is_empty() {
        return NodeRuntimeResolution::Missing {
            binary: "node".to_string(),
            detail: "未找到任何可执行 Node.js".to_string(),
            probed: Vec::new(),
        };
    }

    if let Some((_, binary, version)) = best_old {
        return NodeRuntimeResolution::TooOld {
            binary,
            version,
            probed,
        };
    }

    let detail = format!("已探测：{}", format_probed_node_candidates(&probed));
    NodeRuntimeResolution::Missing {
        binary: probed[0].binary.clone(),
        detail,
        probed,
    }
}

pub(crate) fn well_known_node_system_paths_for(
    is_windows: bool,
    program_files: Option<&str>,
) -> Vec<PathBuf> {
    if is_windows {
        let mut paths = Vec::new();
        if let Some(pf) = program_files.map(str::trim).filter(|s| !s.is_empty()) {
            let custom = PathBuf::from(pf).join("nodejs").join("node.exe");
            if custom != Path::new(r"C:\Program Files\nodejs\node.exe") {
                paths.push(custom);
            }
        }
        paths.push(PathBuf::from(r"C:\Program Files\nodejs\node.exe"));
        paths.push(PathBuf::from(r"C:\Program Files (x86)\nodejs\node.exe"));
        paths
    } else {
        vec![
            PathBuf::from("/opt/homebrew/opt/node@24/bin/node"),
            PathBuf::from("/usr/local/opt/node@24/bin/node"),
            PathBuf::from("/home/linuxbrew/.linuxbrew/opt/node@24/bin/node"),
            PathBuf::from("/opt/homebrew/bin/node"),
            PathBuf::from("/usr/local/bin/node"),
            PathBuf::from("/home/linuxbrew/.linuxbrew/bin/node"),
            PathBuf::from("/snap/bin/node"),
            PathBuf::from("/usr/bin/node"),
        ]
    }
}

const MAX_NVM_BIN_DIRS: usize = 16;
const MAX_WINDOWS_CODEX_MSIX_PACKAGES: usize = 8;
const MAX_WINDOWS_CODEX_BUILD_DIRS: usize = 8;
const MAX_MACOS_CLAUDE_DESKTOP_DIRS: usize = 8;

fn parse_numeric_version_segments(raw: &str) -> Vec<u64> {
    let trimmed = raw.trim();
    let without_v = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let mut out = Vec::new();
    let mut cur = String::new();
    for ch in without_v.chars() {
        if ch.is_ascii_digit() {
            cur.push(ch);
        } else if !cur.is_empty() {
            out.push(cur.parse::<u64>().unwrap_or(0));
            cur.clear();
            if out.len() >= 6 {
                break;
            }
        }
    }
    if !cur.is_empty() && out.len() < 6 {
        out.push(cur.parse::<u64>().unwrap_or(0));
    }
    if out.is_empty() {
        out.push(0);
    }
    out
}

fn cmp_version_segments_desc(a: &[u64], b: &[u64]) -> std::cmp::Ordering {
    let max_len = a.len().max(b.len());
    for i in 0..max_len {
        let av = a.get(i).copied().unwrap_or(0);
        let bv = b.get(i).copied().unwrap_or(0);
        match bv.cmp(&av) {
            std::cmp::Ordering::Equal => continue,
            ord => return ord,
        }
    }
    std::cmp::Ordering::Equal
}

fn find_windows_codex_desktop_bin_dirs(local_app_data: &Path) -> Vec<PathBuf> {
    let roots = [
        local_app_data
            .join("Programs")
            .join("OpenAI")
            .join("Codex")
            .join("bin"),
        local_app_data.join("OpenAI").join("Codex").join("bin"),
    ];
    let mut discovered: Vec<(u128, String, PathBuf)> = Vec::new();
    let mut seen = std::collections::HashSet::new();

    for root in &roots {
        let Ok(entries) = std::fs::read_dir(root) else {
            continue;
        };
        for entry in entries.flatten() {
            let sub_dir = entry.path();
            let Ok(meta) = std::fs::metadata(&sub_dir) else {
                continue;
            };
            if !meta.is_dir() {
                continue;
            }
            let key = sub_dir.to_string_lossy().to_ascii_lowercase();
            if !seen.insert(key) {
                continue;
            }
            let mtime_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis())
                .unwrap_or(0);
            let name = entry.file_name().to_string_lossy().into_owned();
            discovered.push((mtime_ms, name, sub_dir));
        }
    }

    discovered.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    discovered
        .into_iter()
        .take(MAX_WINDOWS_CODEX_BUILD_DIRS)
        .map(|(_, _, dir)| dir)
        .collect()
}

fn is_windows_codex_family_dir(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let rest = if let Some(r) = lower.strip_prefix("openai.codex_") {
        r
    } else if let Some(r) = lower.strip_prefix("openai.chatgpt-desktop_") {
        r
    } else {
        return false;
    };
    !rest.is_empty() && rest.chars().all(|c| c.is_ascii_alphanumeric())
}

fn parse_windows_codex_msix_package(name: &str) -> Option<(bool, Vec<u64>, String)> {
    let lower = name.to_ascii_lowercase();
    let (is_codex_app, rest) = if let Some(r) = lower.strip_prefix("openai.codex_") {
        (true, r)
    } else {
        let r = lower.strip_prefix("openai.chatgpt-desktop_")?;
        (false, r)
    };
    let (before_pub, pub_id) = rest.split_once("__")?;
    if pub_id.is_empty() || !pub_id.chars().all(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    let (ver_str, arch_str) = before_pub.split_once('_')?;
    let ver_parts: Vec<u64> = ver_str
        .split('.')
        .map(|p| p.parse::<u64>().ok())
        .collect::<Option<Vec<_>>>()?;
    if ver_parts.len() < 2 || ver_parts.len() > 4 {
        return None;
    }
    if arch_str.is_empty()
        || !arch_str
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return None;
    }
    Some((is_codex_app, ver_parts, arch_str.to_string()))
}

fn resolve_windows_host_arch_str() -> &'static str {
    let raw = std::env::var("PROCESSOR_ARCHITEW6432")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| std::env::var("PROCESSOR_ARCHITECTURE").ok())
        .unwrap_or_default();
    match raw.trim().to_ascii_lowercase().as_str() {
        "amd64" | "x86_64" => "x64",
        "arm64" | "aarch64" => "arm64",
        "x86" | "ia32" => "x86",
        _ => match std::env::consts::ARCH {
            "x86_64" => "x64",
            "aarch64" => "arm64",
            "x86" => "x86",
            other => other,
        },
    }
}

fn find_windows_codex_msix_bin_dirs(
    local_app_data: Option<&Path>,
    program_files_roots: &[&Path],
) -> Vec<PathBuf> {
    let mut discovered_roots: std::collections::HashMap<String, (String, PathBuf)> =
        std::collections::HashMap::new();

    let mut record_pkg = |pkg_name: String, pkg_root: PathBuf| {
        if parse_windows_codex_msix_package(&pkg_name).is_none() {
            return;
        }
        let key = pkg_root.to_string_lossy().to_ascii_lowercase();
        discovered_roots.entry(key).or_insert((pkg_name, pkg_root));
    };

    // 1. Resolve alias symlinks under %LOCALAPPDATA%\Microsoft\WindowsApps\OpenAI.*
    if let Some(lad) = local_app_data {
        let local_winapps = lad.join("Microsoft").join("WindowsApps");
        if let Ok(families) = std::fs::read_dir(&local_winapps) {
            for family in families.flatten() {
                let family_name = family.file_name().to_string_lossy().into_owned();
                if !family.path().is_dir() || !is_windows_codex_family_dir(&family_name) {
                    continue;
                }
                let Ok(aliases) = std::fs::read_dir(family.path()) else {
                    continue;
                };
                for alias in aliases.flatten() {
                    let alias_name = alias.file_name().to_string_lossy().to_ascii_lowercase();
                    if !alias_name.ends_with(".exe") {
                        continue;
                    }
                    let Ok(target) = std::fs::read_link(alias.path()) else {
                        continue;
                    };
                    let resolved = if target.is_absolute() {
                        target
                    } else {
                        family.path().join(target)
                    };
                    let resolved_str = resolved.to_string_lossy();
                    let lower_str = resolved_str.to_ascii_lowercase();
                    if let Some(idx) = lower_str
                        .find("\\windowsapps\\")
                        .or_else(|| lower_str.find("/windowsapps/"))
                    {
                        let after = &resolved_str[idx + "\\windowsapps\\".len()..];
                        let pkg_name = after.split(['\\', '/']).next().unwrap_or("").to_string();
                        if !pkg_name.is_empty() {
                            let prefix = &resolved_str[..idx + "\\windowsapps\\".len()];
                            let pkg_root = PathBuf::from(format!("{}{}", prefix, pkg_name));
                            record_pkg(pkg_name, pkg_root);
                        }
                    }
                }
            }
        }
    }

    // 2. Scan readable WindowsApps package roots directly
    let mut apps_roots: Vec<PathBuf> = Vec::new();
    let mut seen_apps_roots = std::collections::HashSet::new();
    let mut add_apps_root = |p: PathBuf| {
        let key = p.to_string_lossy().to_ascii_lowercase();
        if seen_apps_roots.insert(key) {
            apps_roots.push(p);
        }
    };
    for pf in program_files_roots {
        add_apps_root(pf.join("WindowsApps"));
    }
    if let Some(lad) = local_app_data {
        add_apps_root(lad.join("Microsoft").join("WindowsApps"));
    }

    for apps_root in apps_roots {
        let Ok(entries) = std::fs::read_dir(&apps_root) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            record_pkg(name, path);
        }
    }

    if discovered_roots.is_empty() {
        return Vec::new();
    }

    let host_arch = resolve_windows_host_arch_str();
    let rank_arch = |arch: &str| -> u8 {
        if arch.eq_ignore_ascii_case(host_arch) {
            2
        } else if arch.eq_ignore_ascii_case("neutral") {
            1
        } else {
            0
        }
    };

    let mut parsed: Vec<(bool, Vec<u64>, u8, String, PathBuf)> = discovered_roots
        .into_values()
        .filter_map(|(name, root)| {
            let (is_codex_app, version, arch) = parse_windows_codex_msix_package(&name)?;
            Some((is_codex_app, version, rank_arch(&arch), name, root))
        })
        .collect();

    parsed.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| cmp_version_segments_desc(&a.1, &b.1))
            .then_with(|| b.2.cmp(&a.2))
            .then_with(|| b.3.cmp(&a.3))
    });

    let mut bin_dirs = Vec::new();
    let mut seen_bins = std::collections::HashSet::new();
    for (_, _, _, _, root) in parsed.into_iter().take(MAX_WINDOWS_CODEX_MSIX_PACKAGES) {
        let candidates = [
            root.join("app")
                .join("resources")
                .join("codex-cli")
                .join("bin"),
            root.join("app").join("resources"),
        ];
        for dir in candidates {
            let key = dir.to_string_lossy().to_ascii_lowercase();
            if seen_bins.contains(&key) {
                continue;
            }
            if dir.is_dir() {
                seen_bins.insert(key);
                bin_dirs.push(dir);
            }
        }
    }
    bin_dirs
}

fn find_macos_claude_desktop_cli_dirs(home: &Path) -> Vec<PathBuf> {
    let claude_code_root = home
        .join("Library")
        .join("Application Support")
        .join("Claude")
        .join("claude-code");
    let Ok(version_entries) = std::fs::read_dir(&claude_code_root) else {
        return Vec::new();
    };
    #[allow(clippy::type_complexity)]
    let mut candidates: Vec<(Vec<u64>, String, Vec<u64>, String, PathBuf)> = Vec::new();
    let mut seen = std::collections::HashSet::new();

    for version_entry in version_entries.flatten() {
        let version_dir = version_entry.path();
        if !version_dir.is_dir() {
            continue;
        }
        let version_raw = version_entry.file_name().to_string_lossy().into_owned();
        let version_segs = parse_numeric_version_segments(&version_raw);

        let direct_macos = version_dir
            .join("claude.app")
            .join("Contents")
            .join("MacOS");
        if direct_macos.is_dir() && seen.insert(direct_macos.clone()) {
            candidates.push((
                version_segs.clone(),
                version_raw.clone(),
                vec![0],
                String::new(),
                direct_macos,
            ));
        }

        let Ok(build_entries) = std::fs::read_dir(&version_dir) else {
            continue;
        };
        for build_entry in build_entries.flatten() {
            let build_dir = build_entry.path();
            if !build_dir.is_dir() {
                continue;
            }
            let build_raw = build_entry.file_name().to_string_lossy().into_owned();
            if build_raw.eq_ignore_ascii_case("claude.app") {
                continue;
            }
            let macos_dir = build_dir.join("claude.app").join("Contents").join("MacOS");
            if macos_dir.is_dir() && seen.insert(macos_dir.clone()) {
                candidates.push((
                    version_segs.clone(),
                    version_raw.clone(),
                    parse_numeric_version_segments(&build_raw),
                    build_raw,
                    macos_dir,
                ));
            }
        }
    }

    candidates.sort_by(|a, b| {
        cmp_version_segments_desc(&a.0, &b.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| cmp_version_segments_desc(&a.2, &b.2))
            .then_with(|| b.3.cmp(&a.3))
    });

    candidates
        .into_iter()
        .take(MAX_MACOS_CLAUDE_DESKTOP_DIRS)
        .map(|(_, _, _, _, dir)| dir)
        .collect()
}

fn normalize_posix_abs_path(path: Option<&Path>) -> Option<PathBuf> {
    let raw = path?.to_string_lossy();
    let trimmed = raw.trim();
    if trimmed.is_empty() || !trimmed.starts_with('/') {
        return None;
    }
    let normalized = trimmed.trim_end_matches('/');
    if normalized.is_empty() {
        Some(PathBuf::from("/"))
    } else {
        Some(PathBuf::from(normalized))
    }
}

fn collect_versioned_bin_dirs(
    roots: &[PathBuf],
    relative_bin_parts: &[&str],
    limit: usize,
) -> Vec<PathBuf> {
    let mut results: Vec<PathBuf> = Vec::new();
    let mut seen_bins: HashSet<PathBuf> = HashSet::new();
    for root in roots {
        if results.len() >= limit {
            break;
        }
        let Ok(entries) = std::fs::read_dir(root) else {
            continue;
        };
        let mut candidates: Vec<((u64, u64, u64), String, PathBuf)> = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let mut bin_dir = entry.path();
            for part in relative_bin_parts {
                bin_dir.push(part);
            }
            if bin_dir.is_dir() {
                let ver = parse_nvm_version_tuple(&name).unwrap_or((0, 0, 0));
                candidates.push((ver, name, bin_dir));
            }
        }
        candidates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
        for (_, _, dir) in candidates {
            if results.len() >= limit {
                break;
            }
            if seen_bins.insert(dir.clone()) {
                results.push(dir);
            }
        }
    }
    results
}

fn find_nvm_bin_dirs_with(
    home: Option<&Path>,
    nvm_dir: Option<&Path>,
    xdg_config_home: Option<&Path>,
) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    let mut seen_roots: HashSet<PathBuf> = HashSet::new();
    let mut push_root = |root: PathBuf| {
        if seen_roots.insert(root.clone()) {
            roots.push(root.join("versions").join("node"));
        }
    };
    if let Some(dir) = normalize_posix_abs_path(nvm_dir) {
        push_root(dir);
    }
    if let Some(xdg) = normalize_posix_abs_path(xdg_config_home) {
        push_root(xdg.join("nvm"));
    }
    if let Some(h) = home {
        push_root(h.join(".nvm"));
        push_root(h.join(".config").join("nvm"));
    }
    collect_versioned_bin_dirs(&roots, &["bin"], MAX_NVM_BIN_DIRS)
}

fn find_fnm_versioned_bin_dirs_with(
    home: Option<&Path>,
    fnm_dir: Option<&Path>,
    xdg_data_home: Option<&Path>,
    is_macos: bool,
) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    let mut seen_roots: HashSet<PathBuf> = HashSet::new();
    let mut push_root = |root: PathBuf| {
        if seen_roots.insert(root.clone()) {
            roots.push(root.join("node-versions"));
        }
    };
    if let Some(dir) = normalize_posix_abs_path(fnm_dir) {
        push_root(dir);
    }
    if let Some(xdg) = normalize_posix_abs_path(xdg_data_home) {
        push_root(xdg.join("fnm"));
    }
    if let Some(h) = home {
        push_root(h.join(".local").join("share").join("fnm"));
        if is_macos {
            push_root(h.join("Library").join("Application Support").join("fnm"));
        }
        push_root(h.join(".fnm"));
    }
    collect_versioned_bin_dirs(
        &roots,
        &["installation", "bin"],
        MAX_VERSIONED_NODES_PER_MANAGER,
    )
}

fn find_mise_node_bin_dirs_with(
    home: Option<&Path>,
    mise_data_dir: Option<&Path>,
    xdg_data_home: Option<&Path>,
) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    let mut seen_roots: HashSet<PathBuf> = HashSet::new();
    let mut push_root = |root: PathBuf| {
        if seen_roots.insert(root.clone()) {
            roots.push(root.join("installs").join("node"));
        }
    };
    if let Some(dir) = normalize_posix_abs_path(mise_data_dir) {
        push_root(dir);
    }
    if let Some(xdg) = normalize_posix_abs_path(xdg_data_home) {
        push_root(xdg.join("mise"));
    }
    if let Some(h) = home {
        push_root(h.join(".local").join("share").join("mise"));
    }
    collect_versioned_bin_dirs(&roots, &["bin"], MAX_VERSIONED_NODES_PER_MANAGER)
}

fn find_asdf_nodejs_bin_dirs_with(
    home: Option<&Path>,
    asdf_data_dir: Option<&Path>,
    asdf_dir: Option<&Path>,
) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    let mut seen_roots: HashSet<PathBuf> = HashSet::new();
    let mut push_root = |root: PathBuf| {
        if seen_roots.insert(root.clone()) {
            roots.push(root.join("installs").join("nodejs"));
        }
    };
    if let Some(dir) = normalize_posix_abs_path(asdf_data_dir) {
        push_root(dir);
    }
    if let Some(dir) = normalize_posix_abs_path(asdf_dir) {
        push_root(dir);
    }
    if let Some(h) = home {
        push_root(h.join(".asdf"));
    }
    collect_versioned_bin_dirs(&roots, &["bin"], MAX_VERSIONED_NODES_PER_MANAGER)
}

fn is_windows_or_posix_abs_path(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    raw.starts_with('/')
        || raw.starts_with(r"\\")
        || (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/'))
}

fn collect_windows_versioned_dirs(
    candidate_roots: &[PathBuf],
    container_parts: &[&str],
    tail_variants: &[&[&str]],
    limit: usize,
) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    let mut seen_roots: HashSet<String> = HashSet::new();
    for cand in candidate_roots {
        let raw = cand.to_string_lossy();
        let trimmed = raw.trim();
        if trimmed.is_empty() || !is_windows_or_posix_abs_path(trimmed) {
            continue;
        }
        let key = trimmed
            .trim_end_matches(['\\', '/'])
            .replace('/', "\\")
            .to_ascii_lowercase();
        if seen_roots.insert(key) {
            roots.push(PathBuf::from(trimmed));
        }
    }

    let mut results: Vec<PathBuf> = Vec::new();
    let mut seen_bins: HashSet<String> = HashSet::new();
    for root in roots {
        if results.len() >= limit {
            break;
        }
        let mut container = root;
        for part in container_parts {
            container.push(part);
        }
        let Ok(entries) = std::fs::read_dir(&container) else {
            continue;
        };
        #[allow(clippy::type_complexity)]
        let mut candidates: Vec<((u64, u64, u64), String, Vec<PathBuf>)> = Vec::new();
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if !ft.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let mut matched: Vec<PathBuf> = Vec::new();
            for tail in tail_variants {
                let mut dir = entry.path();
                for seg in *tail {
                    dir.push(seg);
                }
                if dir.is_dir() {
                    matched.push(dir);
                }
            }
            if !matched.is_empty() {
                let ver = parse_nvm_version_tuple(&name).unwrap_or((0, 0, 0));
                candidates.push((ver, name, matched));
            }
        }
        candidates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
        for (_, _, dirs) in candidates {
            for dir in dirs {
                if results.len() >= limit {
                    break;
                }
                let key = dir
                    .to_string_lossy()
                    .trim_end_matches(['\\', '/'])
                    .replace('/', "\\")
                    .to_ascii_lowercase();
                if seen_bins.insert(key) {
                    results.push(dir);
                }
            }
            if results.len() >= limit {
                break;
            }
        }
    }
    results
}

fn find_windows_fnm_versioned_bin_dirs(
    fnm_dir: Option<&Path>,
    app_data: Option<&Path>,
    local_app_data: Option<&Path>,
    user_profile: Option<&Path>,
) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Some(d) = fnm_dir {
        roots.push(d.to_path_buf());
    }
    if let Some(ad) = app_data {
        roots.push(ad.join("fnm"));
    }
    if let Some(lad) = local_app_data {
        roots.push(lad.join("fnm"));
    }
    if let Some(home) = user_profile {
        roots.push(home.join(".fnm"));
    }
    collect_windows_versioned_dirs(
        &roots,
        &["node-versions"],
        &[&["installation"]],
        MAX_VERSIONED_NODES_PER_MANAGER,
    )
}

fn find_windows_mise_node_bin_dirs(
    mise_data_dir: Option<&Path>,
    local_app_data: Option<&Path>,
) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Some(d) = mise_data_dir {
        roots.push(d.to_path_buf());
    }
    if let Some(lad) = local_app_data {
        roots.push(lad.join("mise"));
    }
    collect_windows_versioned_dirs(
        &roots,
        &["installs", "node"],
        &[&["bin"], &[]],
        MAX_VERSIONED_NODES_PER_MANAGER,
    )
}

#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct PosixStandardPathEnv<'a> {
    pub(crate) codex_install_dir: Option<&'a Path>,
    pub(crate) kimi_install_dir: Option<&'a Path>,
    pub(crate) pi_agent_dir: Option<&'a Path>,
    pub(crate) nvm_dir: Option<&'a Path>,
    pub(crate) xdg_config_home: Option<&'a Path>,
    pub(crate) fnm_dir: Option<&'a Path>,
    pub(crate) xdg_data_home: Option<&'a Path>,
    pub(crate) mise_data_dir: Option<&'a Path>,
    pub(crate) asdf_data_dir: Option<&'a Path>,
    pub(crate) asdf_dir: Option<&'a Path>,
    pub(crate) volta_home: Option<&'a Path>,
    pub(crate) pnpm_home: Option<&'a Path>,
    pub(crate) bun_install: Option<&'a Path>,
    pub(crate) homebrew_prefix: Option<&'a Path>,
}

#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct WindowsStandardPathEnv<'a> {
    pub(crate) app_data: Option<&'a Path>,
    pub(crate) local_app_data: Option<&'a Path>,
    pub(crate) program_files: Option<&'a Path>,
    pub(crate) program_files_w6432: Option<&'a Path>,
    pub(crate) program_files_x86: Option<&'a Path>,
    pub(crate) program_data: Option<&'a Path>,
    pub(crate) codex_install_dir: Option<&'a Path>,
    pub(crate) kimi_install_dir: Option<&'a Path>,
    pub(crate) pi_agent_dir: Option<&'a Path>,
    pub(crate) nvm_symlink: Option<&'a Path>,
    pub(crate) fnm_dir: Option<&'a Path>,
    pub(crate) volta_home: Option<&'a Path>,
    pub(crate) pnpm_home: Option<&'a Path>,
    pub(crate) bun_install: Option<&'a Path>,
    pub(crate) mise_data_dir: Option<&'a Path>,
    pub(crate) scoop: Option<&'a Path>,
    pub(crate) scoop_global: Option<&'a Path>,
}

/// Canonical Windows standard CLI & runtime install directories.
/// MUST stay 1:1 aligned with `resolveWindowsStandardCliDirs` in
/// `packages/node/src/scan/platform-paths.ts`.
pub(crate) fn windows_standard_cli_dirs(
    home_dir: Option<&Path>,
    win_env: WindowsStandardPathEnv<'_>,
) -> Vec<PathBuf> {
    let trim_non_empty = |p: Option<&Path>| -> Option<PathBuf> {
        let p = p?;
        let s = p.to_string_lossy();
        let trimmed = s.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(PathBuf::from(trimmed))
        }
    };

    let user_profile = trim_non_empty(home_dir);
    let app_data = trim_non_empty(win_env.app_data).or_else(|| {
        user_profile
            .as_ref()
            .map(|h| h.join("AppData").join("Roaming"))
    });
    let local_app_data = trim_non_empty(win_env.local_app_data).or_else(|| {
        user_profile
            .as_ref()
            .map(|h| h.join("AppData").join("Local"))
    });
    let program_files = trim_non_empty(win_env.program_files);
    let program_files_w6432 = trim_non_empty(win_env.program_files_w6432);
    let program_files_x86 = trim_non_empty(win_env.program_files_x86);
    let program_data =
        trim_non_empty(win_env.program_data).unwrap_or_else(|| PathBuf::from(r"C:\ProgramData"));
    let codex_install_dir = trim_non_empty(win_env.codex_install_dir);
    let kimi_install_dir = trim_non_empty(win_env.kimi_install_dir);
    let pi_agent_dir = trim_non_empty(win_env.pi_agent_dir)
        .or_else(|| user_profile.as_ref().map(|h| h.join(".pi").join("agent")));
    let nvm_symlink = trim_non_empty(win_env.nvm_symlink);
    let fnm_dir = trim_non_empty(win_env.fnm_dir);
    let volta_home = trim_non_empty(win_env.volta_home);
    let pnpm_home = trim_non_empty(win_env.pnpm_home);
    let bun_install = trim_non_empty(win_env.bun_install);
    let mise_data_dir = trim_non_empty(win_env.mise_data_dir);
    let scoop = trim_non_empty(win_env.scoop);
    let scoop_global = trim_non_empty(win_env.scoop_global);

    let mut dirs = Vec::new();
    if let Some(ref ad) = app_data {
        dirs.push(ad.join("npm"));
        dirs.push(ad.join("pnpm"));
        dirs.push(ad.join("fnm").join("aliases").join("default"));
    }
    if let Some(ref lad) = local_app_data {
        dirs.push(lad.join("agy").join("bin"));
        dirs.push(lad.join("devin").join("cli").join("bin"));
        dirs.push(lad.join("Programs").join("claude"));
        dirs.push(lad.join("Programs").join("codex"));
        dirs.push(
            lad.join("Programs")
                .join("OpenAI")
                .join("Codex")
                .join("bin"),
        );
        dirs.push(lad.join("OpenAI").join("Codex").join("bin"));
        dirs.push(lad.join("Programs").join("agy"));
        dirs.push(lad.join("Programs").join("Antigravity"));
        dirs.push(lad.join("Programs").join("Antigravity").join("bin"));
        dirs.push(
            lad.join("Programs")
                .join("Antigravity")
                .join("resources")
                .join("app")
                .join("bin"),
        );
        dirs.push(lad.join("Programs").join("nodejs"));
        dirs.push(lad.join("Programs").join("Git").join("cmd"));
        dirs.push(lad.join("Programs").join("Ollama"));
        dirs.push(lad.join("Microsoft").join("WinGet").join("Links"));
        dirs.push(lad.join("Microsoft").join("WindowsApps"));
        dirs.push(lad.join("pnpm"));
        dirs.push(lad.join("Yarn").join("bin"));
        dirs.push(lad.join("Volta").join("bin"));
        dirs.push(lad.join("fnm").join("aliases").join("default"));
        dirs.push(lad.join("mise").join("shims"));
    }
    if let Some(ref pf) = program_files {
        dirs.push(pf.join("Ollama"));
        dirs.push(pf.join("nodejs"));
        dirs.push(pf.join("Git").join("cmd"));
        dirs.push(pf.join("Antigravity").join("bin"));
        dirs.push(
            pf.join("Antigravity")
                .join("resources")
                .join("app")
                .join("bin"),
        );
    }
    if let Some(ref pfw6432) = program_files_w6432 {
        let same_as_pf = program_files
            .as_ref()
            .map(|pf| {
                pf.to_string_lossy()
                    .eq_ignore_ascii_case(&pfw6432.to_string_lossy())
            })
            .unwrap_or(false);
        if !same_as_pf {
            dirs.push(pfw6432.join("Git").join("cmd"));
        }
    }
    if let Some(ref pfx86) = program_files_x86 {
        dirs.push(pfx86.join("Ollama"));
        dirs.push(pfx86.join("Git").join("cmd"));
        dirs.push(pfx86.join("Antigravity").join("bin"));
        dirs.push(
            pfx86
                .join("Antigravity")
                .join("resources")
                .join("app")
                .join("bin"),
        );
    }
    if let Some(ref home) = user_profile {
        dirs.push(home.join(".local").join("bin"));
        dirs.push(home.join(".gemini").join("bin"));
        dirs.push(home.join(".claude").join("bin"));
        dirs.push(home.join(".claude").join("local"));
        dirs.push(home.join(".opencode").join("bin"));
        dirs.push(home.join(".kimi-code").join("bin"));
        dirs.push(home.join(".antigravity").join("bin"));
        dirs.push(home.join(".antigravity").join("antigravity").join("bin"));
    }
    if let Some(ref pi_dir) = pi_agent_dir {
        dirs.push(pi_dir.join("install"));
        dirs.push(pi_dir.join("install").join("bin"));
    }
    if let Some(kimi_dir) = kimi_install_dir {
        dirs.push(kimi_dir.join("bin"));
        dirs.push(kimi_dir);
    }
    if let Some(ref home) = user_profile {
        dirs.push(home.join(".volta").join("bin"));
        dirs.push(home.join(".fnm").join("aliases").join("default"));
        dirs.push(home.join(".bun").join("bin"));
        dirs.push(home.join(".cargo").join("bin"));
    }
    if let Some(ref scoop_dir) = scoop {
        dirs.push(scoop_dir.join("shims"));
    }
    if let Some(ref home) = user_profile {
        dirs.push(home.join("scoop").join("shims"));
    }
    if let Some(codex_dir) = codex_install_dir {
        dirs.push(codex_dir);
    }
    if let Some(nvm_dir) = nvm_symlink {
        dirs.push(nvm_dir);
    }
    dirs.push(PathBuf::from(r"C:\nvm4w\nodejs"));
    dirs.push(program_data.join("chocolatey").join("bin"));
    if let Some(ref scoop_global_dir) = scoop_global {
        dirs.push(scoop_global_dir.join("shims"));
    }
    dirs.push(program_data.join("scoop").join("shims"));
    if let Some(ref volta_dir) = volta_home {
        dirs.push(volta_dir.join("bin"));
    }
    if let Some(pnpm_dir) = pnpm_home {
        dirs.push(pnpm_dir);
    }
    if let Some(ref bun_dir) = bun_install {
        dirs.push(bun_dir.join("bin"));
    }
    if let Some(ref mise_dir) = mise_data_dir {
        dirs.push(mise_dir.join("shims"));
    }
    if let Some(ref fnm) = fnm_dir {
        dirs.push(fnm.join("aliases").join("default"));
    }
    dirs.extend(find_windows_fnm_versioned_bin_dirs(
        fnm_dir.as_deref(),
        app_data.as_deref(),
        local_app_data.as_deref(),
        user_profile.as_deref(),
    ));
    dirs.extend(find_windows_mise_node_bin_dirs(
        mise_data_dir.as_deref(),
        local_app_data.as_deref(),
    ));
    if let Some(ref lad) = local_app_data {
        dirs.extend(find_windows_codex_desktop_bin_dirs(lad));
    }
    let mut pf_roots: Vec<&Path> = Vec::new();
    if let Some(ref pfw) = program_files_w6432 {
        pf_roots.push(pfw.as_path());
    }
    if let Some(ref pf) = program_files {
        pf_roots.push(pf.as_path());
    }
    dirs.extend(find_windows_codex_msix_bin_dirs(
        local_app_data.as_deref(),
        &pf_roots,
    ));
    dirs
}

/// Canonical POSIX (macOS / Linux) standard CLI & runtime install directories.
/// MUST stay 1:1 aligned with `resolvePosixStandardCliDirs` in
/// `packages/node/src/scan/platform-paths.ts`.
pub(crate) fn posix_standard_cli_dirs(
    home_dir: Option<&Path>,
    posix_env: PosixStandardPathEnv<'_>,
    is_macos: bool,
) -> Vec<PathBuf> {
    let trim_non_empty = |p: Option<&Path>| -> Option<PathBuf> {
        let p = p?;
        let s = p.to_string_lossy();
        let trimmed = s.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(PathBuf::from(trimmed))
        }
    };
    let pi_agent_dir = trim_non_empty(posix_env.pi_agent_dir)
        .or_else(|| home_dir.map(|h| h.join(".pi").join("agent")));

    let mut dirs = Vec::new();
    if let Some(home) = home_dir {
        dirs.push(home.join(".local").join("bin"));
        dirs.push(home.join(".gemini").join("bin"));
        dirs.push(home.join(".gemini").join("antigravity-cli").join("bin"));
        dirs.push(home.join(".npm-global").join("bin"));
        dirs.push(home.join(".claude").join("bin"));
        dirs.push(home.join(".claude").join("local"));
        dirs.push(home.join(".opencode").join("bin"));
        dirs.push(home.join(".kimi-code").join("bin"));
        dirs.push(home.join(".antigravity").join("bin"));
        dirs.push(home.join(".antigravity").join("antigravity").join("bin"));
        if let Some(ref pi_dir) = pi_agent_dir {
            dirs.push(pi_dir.join("install"));
            dirs.push(pi_dir.join("install").join("bin"));
        }
        if is_macos {
            dirs.push(
                home.join("Applications")
                    .join("Antigravity.app")
                    .join("Contents")
                    .join("Resources")
                    .join("app")
                    .join("bin"),
            );
            dirs.push(home.join("Library").join("pnpm"));
        }
        dirs.push(home.join(".local").join("share").join("pnpm"));
        dirs.push(home.join(".volta").join("bin"));
        dirs.push(home.join(".asdf").join("shims"));
        dirs.push(home.join(".local").join("share").join("mise").join("shims"));
        dirs.push(home.join(".fnm").join("current").join("bin"));
        dirs.push(
            home.join(".fnm")
                .join("aliases")
                .join("default")
                .join("bin"),
        );
        dirs.push(
            home.join(".local")
                .join("share")
                .join("fnm")
                .join("aliases")
                .join("default")
                .join("bin"),
        );
        if is_macos {
            dirs.push(
                home.join("Library")
                    .join("Application Support")
                    .join("fnm")
                    .join("aliases")
                    .join("default")
                    .join("bin"),
            );
        }
        dirs.push(home.join(".bun").join("bin"));
        dirs.push(home.join(".cargo").join("bin"));
        dirs.push(home.join("go").join("bin"));
        dirs.push(home.join(".yarn").join("bin"));
        dirs.push(
            home.join(".config")
                .join("yarn")
                .join("global")
                .join("node_modules")
                .join(".bin"),
        );
        dirs.push(home.join(".nix-profile").join("bin"));
        dirs.push(home.join("bin"));
    }
    dirs.extend(find_nvm_bin_dirs_with(
        home_dir,
        posix_env.nvm_dir,
        posix_env.xdg_config_home,
    ));
    dirs.extend(find_fnm_versioned_bin_dirs_with(
        home_dir,
        posix_env.fnm_dir,
        posix_env.xdg_data_home,
        is_macos,
    ));
    dirs.extend(find_mise_node_bin_dirs_with(
        home_dir,
        posix_env.mise_data_dir,
        posix_env.xdg_data_home,
    ));
    dirs.extend(find_asdf_nodejs_bin_dirs_with(
        home_dir,
        posix_env.asdf_data_dir,
        posix_env.asdf_dir,
    ));
    if let Some(mise_root) = normalize_posix_abs_path(posix_env.mise_data_dir) {
        dirs.push(mise_root.join("shims"));
    }
    if let Some(asdf_data_root) = normalize_posix_abs_path(posix_env.asdf_data_dir) {
        dirs.push(asdf_data_root.join("shims"));
    }
    if let Some(asdf_root) = normalize_posix_abs_path(posix_env.asdf_dir) {
        dirs.push(asdf_root.join("shims"));
    }
    if let Some(volta_root) = normalize_posix_abs_path(posix_env.volta_home) {
        dirs.push(volta_root.join("bin"));
    }
    if let Some(pnpm_root) = normalize_posix_abs_path(posix_env.pnpm_home) {
        dirs.push(pnpm_root);
    }
    if let Some(bun_root) = normalize_posix_abs_path(posix_env.bun_install) {
        dirs.push(bun_root.join("bin"));
    }
    if let Some(hb_root) = normalize_posix_abs_path(posix_env.homebrew_prefix) {
        dirs.push(hb_root.join("bin"));
        dirs.push(hb_root.join("sbin"));
    }
    if let Some(fnm_root) = normalize_posix_abs_path(posix_env.fnm_dir) {
        dirs.push(fnm_root.join("aliases").join("default").join("bin"));
    }
    if let Some(xdg_data) = normalize_posix_abs_path(posix_env.xdg_data_home) {
        let xdg_fnm_default = xdg_data
            .join("fnm")
            .join("aliases")
            .join("default")
            .join("bin");
        if !dirs.contains(&xdg_fnm_default) {
            dirs.push(xdg_fnm_default);
        }
    }
    if let Some(codex_dir) = trim_non_empty(posix_env.codex_install_dir) {
        dirs.push(codex_dir);
    }
    if let Some(kimi_dir) = trim_non_empty(posix_env.kimi_install_dir) {
        dirs.push(kimi_dir.join("bin"));
        dirs.push(kimi_dir);
    }
    if home_dir.is_none() {
        if let Some(ref pi_dir) = pi_agent_dir {
            dirs.push(pi_dir.join("install"));
            dirs.push(pi_dir.join("install").join("bin"));
        }
    }
    if is_macos {
        dirs.push(PathBuf::from("/opt/homebrew/opt/node@24/bin"));
        dirs.push(PathBuf::from("/opt/homebrew/opt/node@22/bin"));
        dirs.push(PathBuf::from("/opt/homebrew/opt/node@20/bin"));
        dirs.push(PathBuf::from("/usr/local/opt/node@24/bin"));
        dirs.push(PathBuf::from("/usr/local/opt/node@22/bin"));
        dirs.push(PathBuf::from("/usr/local/opt/node@20/bin"));
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/opt/homebrew/sbin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
        dirs.push(PathBuf::from("/opt/local/bin"));
        dirs.push(PathBuf::from("/nix/var/nix/profiles/default/bin"));
        dirs.push(PathBuf::from(
            "/Applications/Antigravity.app/Contents/Resources/app/bin",
        ));
        if let Some(home) = home_dir {
            dirs.push(
                home.join("Applications")
                    .join("Codex.app")
                    .join("Contents")
                    .join("Resources")
                    .join("codex-cli")
                    .join("bin"),
            );
            dirs.push(
                home.join("Applications")
                    .join("Codex.app")
                    .join("Contents")
                    .join("Resources"),
            );
            dirs.push(
                home.join("Applications")
                    .join("ChatGPT.app")
                    .join("Contents")
                    .join("Resources")
                    .join("codex-cli")
                    .join("bin"),
            );
            dirs.push(
                home.join("Applications")
                    .join("ChatGPT.app")
                    .join("Contents")
                    .join("Resources"),
            );
            dirs.extend(find_macos_claude_desktop_cli_dirs(home));
        }
        dirs.push(PathBuf::from(
            "/Applications/Codex.app/Contents/Resources/codex-cli/bin",
        ));
        dirs.push(PathBuf::from("/Applications/Codex.app/Contents/Resources"));
        dirs.push(PathBuf::from(
            "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin",
        ));
        dirs.push(PathBuf::from(
            "/Applications/ChatGPT.app/Contents/Resources",
        ));
    } else {
        dirs.push(PathBuf::from("/usr/local/bin"));
        dirs.push(PathBuf::from("/snap/bin"));
        dirs.push(PathBuf::from("/home/linuxbrew/.linuxbrew/bin"));
        dirs.push(PathBuf::from("/nix/var/nix/profiles/default/bin"));
    }
    dirs
}

pub(crate) fn build_enriched_runtime_path_with_win_env(
    node_bin: &str,
    node_source: NodeRuntimeSource,
    extra_prepend: Option<&Path>,
    existing_path: Option<&std::ffi::OsStr>,
    home_dir: Option<&Path>,
    win_env: WindowsStandardPathEnv<'_>,
    is_windows: bool,
) -> std::ffi::OsString {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut push_unique = |cand: PathBuf| {
        if cand.as_os_str().is_empty() {
            return;
        }
        let key = {
            let raw = cand.to_string_lossy();
            let trimmed_ws = raw.trim();
            if trimmed_ws.is_empty() {
                return;
            }
            if is_windows {
                let trimmed = trimmed_ws.trim_end_matches(['\\', '/']);
                if trimmed.is_empty() {
                    return;
                }
                trimmed.to_ascii_lowercase()
            } else {
                let trimmed = trimmed_ws.trim_end_matches('/');
                if trimmed.is_empty() {
                    "/".to_string()
                } else {
                    trimmed.to_string()
                }
            }
        };
        if seen.insert(key) {
            dirs.push(cand);
        }
    };

    if let Some(extra) = extra_prepend {
        push_unique(extra.to_path_buf());
    }
    let node_parent = Path::new(node_bin.trim())
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map(Path::to_path_buf);
    // Only prepend system-selected Node ahead of existing PATH. When using Leaf's bundled Node 24
    // runtime, append it at the end as a fallback so user nvm/fnm/Homebrew/volta/mise CLIs keep
    // their own `#!/usr/bin/env node` ABI pairing.
    if node_source != NodeRuntimeSource::Bundled {
        if let Some(parent) = node_parent.as_ref() {
            push_unique(parent.clone());
        }
    }
    if let Some(raw_path) = existing_path {
        if is_windows == cfg!(target_os = "windows") {
            for entry in std::env::split_paths(raw_path) {
                push_unique(entry);
            }
        } else {
            let sep = if is_windows { ';' } else { ':' };
            for part in raw_path.to_string_lossy().split(sep) {
                let trimmed = part.trim();
                if !trimmed.is_empty() {
                    push_unique(PathBuf::from(trimmed));
                }
            }
        }
    }

    let mut standard_candidates: Vec<PathBuf> = Vec::new();
    if is_windows {
        standard_candidates.extend(windows_standard_cli_dirs(home_dir, win_env));
    } else {
        let nvm_dir = std::env::var_os("NVM_DIR").map(PathBuf::from);
        let xdg_config_home = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from);
        let xdg_data_home = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from);
        let mise_data_dir = std::env::var_os("MISE_DATA_DIR").map(PathBuf::from);
        let asdf_data_dir = std::env::var_os("ASDF_DATA_DIR").map(PathBuf::from);
        let asdf_dir = std::env::var_os("ASDF_DIR").map(PathBuf::from);
        let homebrew_prefix = std::env::var_os("HOMEBREW_PREFIX").map(PathBuf::from);
        standard_candidates.extend(posix_standard_cli_dirs(
            home_dir,
            PosixStandardPathEnv {
                codex_install_dir: win_env.codex_install_dir,
                kimi_install_dir: win_env.kimi_install_dir,
                pi_agent_dir: win_env.pi_agent_dir,
                nvm_dir: nvm_dir.as_deref(),
                xdg_config_home: xdg_config_home.as_deref(),
                fnm_dir: win_env.fnm_dir,
                xdg_data_home: xdg_data_home.as_deref(),
                mise_data_dir: win_env.mise_data_dir.or(mise_data_dir.as_deref()),
                asdf_data_dir: asdf_data_dir.as_deref(),
                asdf_dir: asdf_dir.as_deref(),
                volta_home: win_env.volta_home,
                pnpm_home: win_env.pnpm_home,
                bun_install: win_env.bun_install,
                homebrew_prefix: homebrew_prefix.as_deref(),
            },
            cfg!(target_os = "macos"),
        ));
    }
    for cand in standard_candidates {
        if cand.is_dir() {
            push_unique(cand);
        }
    }
    if node_source == NodeRuntimeSource::Bundled {
        if let Some(parent) = node_parent {
            push_unique(parent);
        }
    }

    if is_windows == cfg!(target_os = "windows") {
        std::env::join_paths(&dirs).unwrap_or_else(|_| {
            existing_path
                .map(std::ffi::OsStr::to_os_string)
                .unwrap_or_default()
        })
    } else {
        let sep = if is_windows { ";" } else { ":" };
        let joined = dirs
            .iter()
            .map(|d| d.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join(sep);
        std::ffi::OsString::from(joined)
    }
}

pub(crate) fn build_enriched_runtime_path_with(
    node_bin: &str,
    node_source: NodeRuntimeSource,
    extra_prepend: Option<&Path>,
    existing_path: Option<&std::ffi::OsStr>,
    home_dir: Option<&Path>,
    is_windows: bool,
) -> std::ffi::OsString {
    let app_data = std::env::var_os("APPDATA").map(PathBuf::from);
    let local_app_data = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let program_files = std::env::var_os("ProgramFiles").map(PathBuf::from);
    let program_files_w6432 = std::env::var_os("ProgramW6432").map(PathBuf::from);
    let program_files_x86 = std::env::var_os("ProgramFiles(x86)").map(PathBuf::from);
    let program_data = std::env::var_os("ProgramData").map(PathBuf::from);
    let codex_install_dir = std::env::var_os("CODEX_INSTALL_DIR").map(PathBuf::from);
    let kimi_install_dir = std::env::var_os("KIMI_INSTALL_DIR").map(PathBuf::from);
    let pi_agent_dir = std::env::var_os("OAR_PI_AGENT_DIR")
        .filter(|v| !v.to_string_lossy().trim().is_empty())
        .or_else(|| std::env::var_os("PI_CODING_AGENT_DIR"))
        .map(PathBuf::from);
    let nvm_symlink = std::env::var_os("NVM_SYMLINK").map(PathBuf::from);
    let fnm_dir = std::env::var_os("FNM_DIR").map(PathBuf::from);
    let volta_home = std::env::var_os("VOLTA_HOME").map(PathBuf::from);
    let pnpm_home = std::env::var_os("PNPM_HOME").map(PathBuf::from);
    let bun_install = std::env::var_os("BUN_INSTALL").map(PathBuf::from);
    let mise_data_dir = std::env::var_os("MISE_DATA_DIR").map(PathBuf::from);
    let scoop = std::env::var_os("SCOOP").map(PathBuf::from);
    let scoop_global = std::env::var_os("SCOOP_GLOBAL").map(PathBuf::from);
    build_enriched_runtime_path_with_win_env(
        node_bin,
        node_source,
        extra_prepend,
        existing_path,
        home_dir,
        WindowsStandardPathEnv {
            app_data: app_data.as_deref(),
            local_app_data: local_app_data.as_deref(),
            program_files: program_files.as_deref(),
            program_files_w6432: program_files_w6432.as_deref(),
            program_files_x86: program_files_x86.as_deref(),
            program_data: program_data.as_deref(),
            codex_install_dir: codex_install_dir.as_deref(),
            kimi_install_dir: kimi_install_dir.as_deref(),
            pi_agent_dir: pi_agent_dir.as_deref(),
            nvm_symlink: nvm_symlink.as_deref(),
            fnm_dir: fnm_dir.as_deref(),
            volta_home: volta_home.as_deref(),
            pnpm_home: pnpm_home.as_deref(),
            bun_install: bun_install.as_deref(),
            mise_data_dir: mise_data_dir.as_deref(),
            scoop: scoop.as_deref(),
            scoop_global: scoop_global.as_deref(),
        },
        is_windows,
    )
}

pub(crate) fn resolve_user_home_dir_for(
    userprofile: Option<&std::ffi::OsStr>,
    home: Option<&std::ffi::OsStr>,
    is_windows: bool,
) -> Option<PathBuf> {
    let non_empty = |val: Option<&std::ffi::OsStr>| -> Option<PathBuf> {
        val.and_then(|raw| {
            if raw.to_string_lossy().trim().is_empty() {
                None
            } else {
                Some(PathBuf::from(raw))
            }
        })
    };
    if is_windows {
        non_empty(userprofile).or_else(|| non_empty(home))
    } else {
        non_empty(home).or_else(|| non_empty(userprofile))
    }
}

fn resolve_current_user_home_dir() -> Option<PathBuf> {
    let userprofile = std::env::var_os("USERPROFILE");
    let home = std::env::var_os("HOME");
    resolve_user_home_dir_for(
        userprofile.as_deref(),
        home.as_deref(),
        cfg!(target_os = "windows"),
    )
}

pub(crate) fn build_enriched_runtime_path(
    node_bin: &str,
    node_source: NodeRuntimeSource,
    extra_prepend: Option<&Path>,
) -> std::ffi::OsString {
    let existing = std::env::var_os("PATH");
    let home_dir = resolve_current_user_home_dir();
    build_enriched_runtime_path_with(
        node_bin,
        node_source,
        extra_prepend,
        existing.as_deref(),
        home_dir.as_deref(),
        cfg!(target_os = "windows"),
    )
}

pub(crate) fn resolve_explicit_node_bin_override_for(
    allow_dev_overrides: bool,
    desktop_node_bin: Option<&str>,
    leaf_node_bin: Option<&str>,
) -> Option<String> {
    if !allow_dev_overrides {
        return None;
    }
    leaf_node_bin
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| desktop_node_bin.map(str::trim).filter(|s| !s.is_empty()))
        .map(str::to_string)
}

fn explicit_node_bin_override() -> Option<String> {
    #[cfg(any(debug_assertions, test))]
    {
        let desktop_explicit = std::env::var("LEAF_DESKTOP_NODE_BIN").ok();
        let leaf_explicit = std::env::var("LEAF_NODE_BIN").ok();
        resolve_explicit_node_bin_override_for(
            true,
            desktop_explicit.as_deref(),
            leaf_explicit.as_deref(),
        )
    }
    #[cfg(not(any(debug_assertions, test)))]
    {
        resolve_explicit_node_bin_override_for(false, None, None)
    }
}

pub(crate) fn collect_node_binary_candidates() -> Vec<String> {
    let explicit = explicit_node_bin_override();
    let path_env = std::env::var("PATH").ok();
    let home_dir = resolve_current_user_home_dir();
    let program_files = std::env::var("ProgramFiles").ok();
    let local_app_data = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let app_data = std::env::var_os("APPDATA").map(PathBuf::from);
    let nvm_symlink = std::env::var_os("NVM_SYMLINK").map(PathBuf::from);
    let system_candidates =
        well_known_node_system_paths_for(cfg!(target_os = "windows"), program_files.as_deref());
    let system_refs: Vec<&Path> = system_candidates.iter().map(PathBuf::as_path).collect();
    let mut candidates = collect_node_binary_candidates_for(
        explicit.as_deref(),
        path_env.as_deref(),
        home_dir.as_deref(),
        &system_refs,
        local_app_data.as_deref(),
        app_data.as_deref(),
        nvm_symlink.as_deref(),
        cfg!(target_os = "windows"),
    );
    if explicit.is_none() {
        let bin_name = if cfg!(target_os = "windows") {
            "node.exe"
        } else {
            "node"
        };
        let enriched = build_enriched_runtime_path_with(
            "",
            NodeRuntimeSource::System,
            None,
            None,
            home_dir.as_deref(),
            cfg!(target_os = "windows"),
        );
        for dir in std::env::split_paths(&enriched) {
            let cand = dir.join(bin_name);
            if is_executable_file(&cand) {
                let cand_str = cand.to_string_lossy().into_owned();
                let already_present = candidates.iter().any(|existing| {
                    if cfg!(target_os = "windows") {
                        existing.eq_ignore_ascii_case(&cand_str)
                    } else {
                        existing == &cand_str
                    }
                });
                if !already_present {
                    candidates.push(cand_str);
                }
            }
        }
    }
    candidates
}

struct NodeRuntimeCacheState {
    cached: Option<NodeRuntimeResolution>,
    in_flight: Option<(u64, watch::Receiver<Option<NodeRuntimeResolution>>)>,
    probe_id: u64,
}

/// Instance-scoped singleflight cache for Node.js >= 24.15.0 runtime preflight shared between
/// `SidecarSupervisor` and `LocalRuntimeManager` without process-global mutable state.
///
/// - Concurrent `retry = false` callers share one in-flight probe (both success and failure).
/// - Successful `Ready` selections are reused until an explicit `retry = true` invalidates them.
/// - Failed (`Missing` / `TooOld`) selections are never persisted, so later calls re-probe.
/// - Dropping a leading probe future cleans up `in_flight` via RAII so followers seamlessly retry.
pub(crate) struct NodeRuntimeCache {
    state: std::sync::Mutex<NodeRuntimeCacheState>,
}

struct InFlightProbeGuard<'a> {
    cache: &'a NodeRuntimeCache,
    probe_id: u64,
    tx: Option<watch::Sender<Option<NodeRuntimeResolution>>>,
}

impl<'a> InFlightProbeGuard<'a> {
    fn finish(mut self, result: &NodeRuntimeResolution) {
        {
            let mut state = self.cache.state.lock().unwrap_or_else(|p| p.into_inner());
            if state.probe_id == self.probe_id {
                state.in_flight = None;
                if matches!(result, NodeRuntimeResolution::Ready { .. }) {
                    state.cached = Some(result.clone());
                }
            }
        }
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(Some(result.clone()));
        }
    }
}

impl Drop for InFlightProbeGuard<'_> {
    fn drop(&mut self) {
        if self.tx.is_some() {
            let mut state = self.cache.state.lock().unwrap_or_else(|p| p.into_inner());
            if state.probe_id == self.probe_id {
                state.in_flight = None;
            }
        }
    }
}

impl NodeRuntimeCache {
    pub(crate) fn new() -> Self {
        Self {
            state: std::sync::Mutex::new(NodeRuntimeCacheState {
                cached: None,
                in_flight: None,
                probe_id: 0,
            }),
        }
    }

    // Status snapshots must never block on an in-flight async preflight.
    pub(crate) fn node_binary_hint(&self) -> String {
        let state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(NodeRuntimeResolution::Ready { binary, .. }) = state.cached.as_ref() {
            return binary.clone();
        }
        "node".to_string()
    }

    pub(crate) async fn resolve_with<F, Fut>(
        &self,
        retry: bool,
        mut probe: F,
    ) -> NodeRuntimeResolution
    where
        F: FnMut() -> Fut,
        Fut: std::future::Future<Output = NodeRuntimeResolution>,
    {
        let mut force_refresh = retry;
        loop {
            let role = {
                let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
                if force_refresh {
                    force_refresh = false;
                    state.cached = None;
                    state.probe_id = state.probe_id.wrapping_add(1);
                    let probe_id = state.probe_id;
                    let (tx, rx) = watch::channel(None);
                    state.in_flight = Some((probe_id, rx));
                    Ok((probe_id, tx))
                } else if let Some(ready) = state.cached.as_ref() {
                    return ready.clone();
                } else if let Some((_, rx)) = state.in_flight.as_ref() {
                    Err(rx.clone())
                } else {
                    state.probe_id = state.probe_id.wrapping_add(1);
                    let probe_id = state.probe_id;
                    let (tx, rx) = watch::channel(None);
                    state.in_flight = Some((probe_id, rx));
                    Ok((probe_id, tx))
                }
            };

            match role {
                Ok((probe_id, tx)) => {
                    let guard = InFlightProbeGuard {
                        cache: self,
                        probe_id,
                        tx: Some(tx),
                    };
                    let result = probe().await;
                    guard.finish(&result);
                    return result;
                }
                Err(mut rx) => {
                    if let Ok(guard) = rx.wait_for(|v| v.is_some()).await {
                        if let Some(result) = guard.as_ref() {
                            return result.clone();
                        }
                    }
                    // Leading probe was cancelled/dropped before producing a result; loop to retry.
                }
            }
        }
    }

    pub(crate) async fn resolve(
        &self,
        resource_dir: Option<&Path>,
        retry: bool,
    ) -> NodeRuntimeResolution {
        self.resolve_with(retry, || probe_node_runtime(resource_dir))
            .await
    }
}

pub(crate) fn is_sidecar_ready_stdout_line(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() || !trimmed.starts_with('{') {
        return false;
    }
    serde_json::from_str::<Value>(trimmed)
        .ok()
        .and_then(|v| {
            v.get("event")
                .and_then(Value::as_str)
                .map(|ev| ev == "sidecar.ready")
        })
        .unwrap_or(false)
}

fn spawn_sidecar_ready_stdout_watcher<R>(stdout: R) -> oneshot::Receiver<()>
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    let (ready_tx, ready_rx) = oneshot::channel();
    tokio::spawn(async move {
        let mut ready_tx = Some(ready_tx);
        let mut reader = BoundedLogLineReader::new(BufReader::new(stdout), 64 * 1024);
        loop {
            match reader.next_line().await {
                Ok(Some(line)) => {
                    if !line.truncated && is_sidecar_ready_stdout_line(&line.text) {
                        if let Some(tx) = ready_tx.take() {
                            let _ = tx.send(());
                        }
                        break;
                    }
                }
                Ok(None) | Err(_) => return,
            }
        }
        // Keep draining stdout until EOF so the sidecar child never receives EPIPE/SIGPIPE
        // if any dependency writes to stdout after startup.
        let _ = tokio::io::copy(&mut reader.reader, &mut tokio::io::sink()).await;
    });
    ready_rx
}

fn rotated_log_path(base: &Path, index: usize) -> PathBuf {
    let mut os = base.as_os_str().to_os_string();
    os.push(format!(".{index}"));
    PathBuf::from(os)
}

pub(crate) struct BoundedRollingLogWriter {
    path: PathBuf,
    max_bytes: u64,
    max_backups: usize,
    current_size: u64,
    file: Option<std::fs::File>,
}

impl BoundedRollingLogWriter {
    pub(crate) fn new(path: PathBuf, max_bytes: u64, max_backups: usize) -> Self {
        let current_size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        Self {
            path,
            max_bytes: max_bytes.max(1),
            max_backups,
            current_size,
            file: None,
        }
    }

    fn ensure_parent_dir(&self) -> std::io::Result<()> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
            }
        }
        Ok(())
    }

    fn open_file(&mut self, truncate: bool) -> std::io::Result<()> {
        self.ensure_parent_dir()?;
        let mut opts = std::fs::OpenOptions::new();
        opts.create(true).write(true);
        if truncate {
            opts.truncate(true);
        } else {
            opts.append(true);
        }
        let file = opts.open(&self.path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&self.path, std::fs::Permissions::from_mode(0o600));
        }
        self.current_size = if truncate {
            0
        } else {
            file.metadata()
                .map(|m| m.len())
                .unwrap_or(self.current_size)
        };
        self.file = Some(file);
        Ok(())
    }

    fn rotate(&mut self) -> std::io::Result<()> {
        // Close active handle before renaming so Windows does not reject rename on an open file.
        self.file = None;
        if self.max_backups == 0 {
            return self.open_file(true);
        }
        let oldest = rotated_log_path(&self.path, self.max_backups);
        if oldest.exists() {
            let _ = std::fs::remove_file(&oldest);
        }
        for idx in (1..self.max_backups).rev() {
            let src = rotated_log_path(&self.path, idx);
            if src.exists() {
                let dst = rotated_log_path(&self.path, idx + 1);
                let _ = std::fs::remove_file(&dst);
                let _ = std::fs::rename(&src, &dst);
            }
        }
        if self.path.exists() {
            let dst1 = rotated_log_path(&self.path, 1);
            let _ = std::fs::remove_file(&dst1);
            let _ = std::fs::rename(&self.path, &dst1);
        }
        self.open_file(true)
    }

    pub(crate) fn write_line(&mut self, line: &str) -> std::io::Result<()> {
        use std::io::Write as _;
        let incoming = (line.len() as u64).saturating_add(1);
        if self.file.is_none() {
            self.open_file(false)?;
        }
        if self.current_size > 0 && self.current_size.saturating_add(incoming) > self.max_bytes {
            self.rotate()?;
        }
        if let Some(file) = self.file.as_mut() {
            file.write_all(line.as_bytes())?;
            file.write_all(b"\n")?;
            file.flush()?;
            self.current_size = self.current_size.saturating_add(incoming);
        }
        Ok(())
    }
}

async fn drain_sidecar_stderr_to_log<R>(
    stderr: R,
    log_path: PathBuf,
    max_bytes: u64,
    max_backups: usize,
    max_line_bytes: usize,
    child_pid: Option<u32>,
) where
    R: tokio::io::AsyncRead + Unpin,
{
    let mut writer = BoundedRollingLogWriter::new(log_path, max_bytes, max_backups);
    if let Some(pid) = child_pid {
        let _ = writer.write_line(&format!("[leaf-desktop] sidecar stderr attached pid={pid}"));
    }
    let mut reader = BoundedLogLineReader::new(BufReader::new(stderr), max_line_bytes);
    loop {
        match reader.next_line().await {
            Ok(Some(line)) => {
                let formatted = line.format_for_log();
                if formatted.is_empty() {
                    continue;
                }
                #[cfg(debug_assertions)]
                eprintln!("[leaf-sidecar] {formatted}");
                let _ = writer.write_line(&formatted);
            }
            Ok(None) => break,
            Err(err) => {
                let _ =
                    writer.write_line(&format!("[leaf-desktop] sidecar stderr read error: {err}"));
                break;
            }
        }
    }
}

fn spawn_sidecar_stderr_logger<R>(stderr: R, log_path: PathBuf, child_pid: Option<u32>)
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    tokio::spawn(async move {
        drain_sidecar_stderr_to_log(
            stderr,
            log_path,
            SIDECAR_STDERR_LOG_MAX_BYTES,
            SIDECAR_STDERR_LOG_MAX_BACKUPS,
            SIDECAR_STDERR_MAX_LINE_BYTES,
            child_pid,
        )
        .await;
    });
}

async fn probe_node_runtime(resource_dir: Option<&Path>) -> NodeRuntimeResolution {
    let bundled_candidates = if explicit_node_bin_override().is_some() {
        Vec::new()
    } else {
        collect_bundled_node_candidates(resource_dir)
    };
    let bundled_for_fast_path = bundled_candidates.clone();
    select_node_runtime_with_bundled(
        &bundled_candidates,
        collect_node_binary_candidates,
        |cand| {
            let bin = cand.to_string();
            let is_bundled = bundled_for_fast_path
                .iter()
                .any(|candidate| candidate == cand);
            async move {
                if is_bundled {
                    // The packaged runtime is shipped and version-pinned with the desktop
                    // bundle. Avoid a cold-start `node -v` subprocess for it. System-selected
                    // runtimes still receive the real bounded probe below.
                    let (major, minor, patch) = MIN_NODE_VERSION;
                    return NodeCandidateProbe::Version {
                        raw: format!("v{}", minimum_node_version()),
                        major,
                        minor,
                        patch,
                    };
                }
                probe_node_binary_version(&bin).await
            }
        },
    )
    .await
}

/// Reads a single newline-delimited UTF-8 IPC frame without allocating beyond `max_bytes`.
/// Returns `Ok(None)` on clean EOF before any bytes are read, and fails closed with `Err(...)`
/// if a frame exceeds `max_bytes` (with or without a trailing newline).
pub(crate) async fn read_bounded_line<R>(
    reader: &mut R,
    max_bytes: usize,
) -> Result<Option<String>, String>
where
    R: AsyncBufRead + Unpin,
{
    let mut buf = Vec::new();
    loop {
        let available = reader
            .fill_buf()
            .await
            .map_err(|e| format!("IPC read failed ({e})"))?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            let line = String::from_utf8(buf)
                .map_err(|e| format!("IPC frame is not valid UTF-8 ({e})"))?;
            return Ok(Some(line));
        }

        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let to_take = pos + 1;
            if buf.len().saturating_add(to_take) > max_bytes {
                reader.consume(to_take);
                return Err(format!(
                    "IPC frame exceeded maximum allowed size ({max_bytes} bytes)"
                ));
            }
            buf.extend_from_slice(&available[..to_take]);
            reader.consume(to_take);
            let line = String::from_utf8(buf)
                .map_err(|e| format!("IPC frame is not valid UTF-8 ({e})"))?;
            return Ok(Some(line));
        }

        let len = available.len();
        if buf.len().saturating_add(len) > max_bytes {
            reader.consume(len);
            return Err(format!(
                "IPC frame exceeded maximum allowed size ({max_bytes} bytes)"
            ));
        }
        buf.extend_from_slice(available);
        reader.consume(len);
    }
}

/// A single newline-delimited log line read with a hard memory cap and lossy UTF-8 decoding.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct BoundedLogLine {
    pub text: String,
    pub truncated: bool,
    pub discarded_bytes: usize,
}

impl BoundedLogLine {
    /// Formats the line for log output, appending a truncation marker when bytes beyond
    /// the per-line preview cap were discarded while draining through `\n` or EOF.
    pub(crate) fn format_for_log(&self) -> String {
        let trimmed = self.text.trim();
        if self.truncated {
            if trimmed.is_empty() {
                format!("[truncated {} bytes]", self.discarded_bytes)
            } else {
                format!("{trimmed} ...[truncated {} bytes]", self.discarded_bytes)
            }
        } else {
            trimmed.to_string()
        }
    }
}

/// Stateful, cancellation-safe bounded line reader for subprocess `stdout`/`stderr` log streams.
///
/// Unlike [`read_bounded_line`] (which fails closed on oversized or non-UTF-8 IPC frames),
/// this reader continuously drains child stdio pipes until genuine EOF without ever aborting on
/// oversized lines or invalid UTF-8 bytes, and without allocating more than `max_bytes` per line:
/// - Bytes beyond `max_bytes` are discarded in-place until `\n` (or EOF).
/// - Invalid UTF-8 sequences (including multi-byte UTF-8 characters split at `max_bytes`) are
///   decoded via `String::from_utf8_lossy` instead of failing the reader.
/// - Transient `ErrorKind::Interrupted` (`EINTR`) reads are retried automatically.
/// - Partial-line state lives on `self`, so `next_line()` is cancellation-safe in `tokio::select!`.
pub(crate) struct BoundedLogLineReader<R> {
    reader: R,
    max_bytes: usize,
    buf: Vec<u8>,
    discarded_bytes: usize,
    truncating: bool,
}

impl<R> BoundedLogLineReader<R>
where
    R: AsyncBufRead + Unpin,
{
    pub(crate) fn new(reader: R, max_bytes: usize) -> Self {
        Self {
            reader,
            max_bytes,
            buf: Vec::new(),
            discarded_bytes: 0,
            truncating: false,
        }
    }

    fn finish_line(&mut self) -> BoundedLogLine {
        let mut raw = std::mem::take(&mut self.buf);
        let truncated = self.truncating;
        let discarded_bytes = self.discarded_bytes;
        self.truncating = false;
        self.discarded_bytes = 0;

        if !truncated && raw.ends_with(b"\r") {
            raw.pop();
        }

        let text = match String::from_utf8(raw) {
            Ok(valid) => valid,
            Err(err) => String::from_utf8_lossy(err.as_bytes()).into_owned(),
        };

        BoundedLogLine {
            text,
            truncated,
            discarded_bytes,
        }
    }

    /// Reads the next log line, returning `Ok(None)` only on genuine EOF with no buffered bytes.
    pub(crate) async fn next_line(&mut self) -> std::io::Result<Option<BoundedLogLine>> {
        loop {
            let available = match self.reader.fill_buf().await {
                Ok(slice) => slice,
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(err) => return Err(err),
            };

            if available.is_empty() {
                if self.buf.is_empty() && !self.truncating {
                    return Ok(None);
                }
                return Ok(Some(self.finish_line()));
            }

            if let Some(pos) = available.iter().position(|&b| b == b'\n') {
                let to_consume = pos + 1;
                let mut line_chunk = &available[..pos];
                if line_chunk.ends_with(b"\r") {
                    line_chunk = &line_chunk[..line_chunk.len() - 1];
                }
                if !self.truncating {
                    let remaining_cap = self.max_bytes.saturating_sub(self.buf.len());
                    if line_chunk.len() <= remaining_cap {
                        self.buf.extend_from_slice(line_chunk);
                    } else {
                        self.buf.extend_from_slice(&line_chunk[..remaining_cap]);
                        self.discarded_bytes = self
                            .discarded_bytes
                            .saturating_add(line_chunk.len() - remaining_cap);
                        self.truncating = true;
                    }
                } else {
                    self.discarded_bytes = self.discarded_bytes.saturating_add(line_chunk.len());
                }
                self.reader.consume(to_consume);
                return Ok(Some(self.finish_line()));
            }

            let len = available.len();
            if !self.truncating {
                let remaining_cap = self.max_bytes.saturating_sub(self.buf.len());
                if len <= remaining_cap {
                    self.buf.extend_from_slice(available);
                } else {
                    self.buf.extend_from_slice(&available[..remaining_cap]);
                    self.discarded_bytes = self.discarded_bytes.saturating_add(len - remaining_cap);
                    self.truncating = true;
                }
            } else {
                self.discarded_bytes = self.discarded_bytes.saturating_add(len);
            }
            self.reader.consume(len);
        }
    }
}

/// Truthful completion outcome of `SidecarLifecycleCoordinator::shutdown`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TeardownState {
    Pending,
    Completed,
    Aborted,
}

/// Coordinates sidecar child spawning, termination, and shutdown completion barriers so
/// `shutdown()` ALWAYS awaits any in-flight spawn, orphan termination, child reap, or
/// concurrent `shutdown()` caller before returning, and reports truthful teardown results.
///
/// Strict lock ordering: `spawn_gate` -> `terminate_gate` -> `child`.
pub(crate) struct SidecarLifecycleCoordinator {
    child: Mutex<Option<Child>>,
    active_child_pid: AtomicU32,
    spawn_gate: Mutex<()>,
    terminate_gate: Mutex<()>,
    shutting_down: AtomicBool,
    shutdown_signal_tx: watch::Sender<bool>,
    shutdown_signal_rx: watch::Receiver<bool>,
    teardown_done_tx: watch::Sender<TeardownState>,
    teardown_done_rx: watch::Receiver<TeardownState>,
}

/// Point-in-time non-blocking liveness probe for the currently registered child process.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ActiveChildProbe {
    /// A child handle is registered and has not exited yet.
    Alive,
    /// The registered child exited and was just reaped (with process-group cleanup on Unix).
    Exited(std::process::ExitStatus),
    /// No active child handle is registered (already reaped, terminated, or never spawned).
    Absent,
}

impl SidecarLifecycleCoordinator {
    pub(crate) fn new() -> Self {
        let (shutdown_signal_tx, shutdown_signal_rx) = watch::channel(false);
        let (teardown_done_tx, teardown_done_rx) = watch::channel(TeardownState::Pending);
        Self {
            child: Mutex::new(None),
            active_child_pid: AtomicU32::new(0),
            spawn_gate: Mutex::new(()),
            terminate_gate: Mutex::new(()),
            shutting_down: AtomicBool::new(false),
            shutdown_signal_tx,
            shutdown_signal_rx,
            teardown_done_tx,
            teardown_done_rx,
        }
    }

    pub(crate) fn is_shutting_down(&self) -> bool {
        self.shutting_down.load(Ordering::SeqCst)
    }

    pub(crate) fn subscribe_shutdown(&self) -> watch::Receiver<bool> {
        self.shutdown_signal_rx.clone()
    }

    /// Spawns and registers a child process under `spawn_gate`. If shutdown starts concurrently
    /// during `spawn_fn`, the spawned orphan is terminated and reaped BEFORE releasing
    /// `spawn_gate`, ensuring `shutdown()` never returns while the orphan is still alive.
    pub(crate) async fn spawn_and_register<F>(
        &self,
        spawn_fn: F,
        grace_timeout: Duration,
    ) -> Result<Option<u32>, String>
    where
        F: FnOnce() -> Result<Child, String>,
    {
        let _spawn_guard = self.spawn_gate.lock().await;
        if self.shutting_down.load(Ordering::SeqCst) {
            return Ok(None);
        }
        let spawned = spawn_fn()?;
        let pid = spawned.id();
        if let Some(p) = pid {
            self.active_child_pid.store(p, Ordering::SeqCst);
        }
        let rejected = {
            let mut guard = self.child.lock().await;
            if self.shutting_down.load(Ordering::SeqCst) {
                Some(spawned)
            } else {
                *guard = Some(spawned);
                None
            }
        };
        if let Some(orphan) = rejected {
            // Respect strict lock order: `spawn_gate` -> `terminate_gate`.
            let _term_guard = self.terminate_gate.lock().await;
            let outcome = terminate_child_process(orphan, grace_timeout).await;
            if outcome != ChildTerminationOutcome::KillReapTimedOut {
                if let Some(p) = pid {
                    let _ = self.active_child_pid.compare_exchange(
                        p,
                        0,
                        Ordering::SeqCst,
                        Ordering::SeqCst,
                    );
                }
            }
            return Ok(None);
        }
        Ok(pid)
    }

    /// Probes the registered child process without blocking and reaps it if it has already exited.
    pub(crate) async fn probe_active_child(&self) -> ActiveChildProbe {
        let mut guard = self.child.lock().await;
        let Some(child) = guard.as_mut() else {
            return ActiveChildProbe::Absent;
        };
        // Tokio forgets the PID on reap. Sweep the original group before reporting
        // the crash, while the child slot still excludes concurrent teardown.
        let pid = child.id();
        match child.try_wait() {
            Ok(Some(status)) => {
                if let Some(pid) = pid {
                    #[cfg(unix)]
                    sweep_process_group_after_graceful_exit(pid).await;
                    let _ = self.active_child_pid.compare_exchange(
                        pid,
                        0,
                        Ordering::SeqCst,
                        Ordering::SeqCst,
                    );
                }
                *guard = None;
                ActiveChildProbe::Exited(status)
            }
            Ok(None) => ActiveChildProbe::Alive,
            Err(_) => ActiveChildProbe::Absent,
        }
    }

    pub(crate) async fn try_wait_child(&self) -> Option<std::process::ExitStatus> {
        match self.probe_active_child().await {
            ActiveChildProbe::Exited(status) => Some(status),
            ActiveChildProbe::Alive | ActiveChildProbe::Absent => None,
        }
    }

    /// Writes `payload` (e.g. `<boot_auth_token>\n`) to the currently registered child's piped
    /// `stdin` while keeping `ChildStdin` open inside `self.child` for parent-EOF lifecycle detection.
    pub(crate) async fn write_active_child_stdin(
        &self,
        expected_pid: u32,
        payload: &[u8],
    ) -> Result<(), String> {
        let mut guard = self.child.lock().await;
        let Some(child) = guard.as_mut() else {
            return Err("sidecar child exited before stdin auth token write".to_string());
        };
        if child.id() != Some(expected_pid) {
            return Err(
                "sidecar child generation changed before stdin auth token write".to_string(),
            );
        }
        let Some(stdin) = child.stdin.as_mut() else {
            return Err("sidecar child stdin pipe is unavailable".to_string());
        };
        stdin
            .write_all(payload)
            .await
            .map_err(|e| format!("failed to write sidecar auth token to stdin: {e}"))?;
        stdin
            .flush()
            .await
            .map_err(|e| format!("failed to flush sidecar auth token to stdin: {e}"))?;
        Ok(())
    }

    pub(crate) async fn terminate_active_child(
        &self,
        grace_timeout: Duration,
    ) -> Option<ChildTerminationOutcome> {
        let _term_guard = self.terminate_gate.lock().await;
        let maybe_child = {
            let mut guard = self.child.lock().await;
            guard.take()
        };
        if let Some(child) = maybe_child {
            let child_pid = child.id();
            if let Some(p) = child_pid {
                self.active_child_pid.store(p, Ordering::SeqCst);
            }
            let outcome = terminate_child_process(child, grace_timeout).await;
            if outcome != ChildTerminationOutcome::KillReapTimedOut {
                if let Some(p) = child_pid {
                    let _ = self.active_child_pid.compare_exchange(
                        p,
                        0,
                        Ordering::SeqCst,
                        Ordering::SeqCst,
                    );
                }
            }
            Some(outcome)
        } else {
            None
        }
    }

    /// Best-effort non-blocking emergency kill of any remaining active child process group
    /// when a bounded GUI exit budget expires — including while `terminate_active_child` is
    /// mid-await after taking the `Child` handle out of `self.child`.
    pub(crate) fn try_force_kill_active_child_now(&self) {
        let mut killed_pid: Option<u32> = None;
        if let Ok(mut guard) = self.child.try_lock() {
            if let Some(mut child) = guard.take() {
                killed_pid = child.id();
                #[cfg(unix)]
                if let Some(pid) = killed_pid {
                    const SIGKILL: i32 = 9;
                    kill_process_group(pid, SIGKILL);
                }
                let _ = child.start_kill();
            }
        }
        let tracked_pid = self.active_child_pid.swap(0, Ordering::SeqCst);
        #[cfg(unix)]
        if tracked_pid > 0 && Some(tracked_pid) != killed_pid {
            const SIGKILL: i32 = 9;
            kill_process_group(tracked_pid, SIGKILL);
        }
        #[cfg(not(unix))]
        let _ = (tracked_pid, killed_pid);
    }

    /// Initiates or joins shutdown and waits until in-flight spawns, `before_terminate` cleanup,
    /// and child process termination/reaping have ALL finished. Reports truthful `TeardownState`
    /// (`Aborted` if cancelled, panicked, or child reap timed out; `Completed` only when cleanly done).
    pub(crate) async fn shutdown<Fut>(
        &self,
        grace_timeout: Duration,
        before_terminate: Fut,
    ) -> TeardownState
    where
        Fut: std::future::Future<Output = ()>,
    {
        struct TeardownDoneGuard<'a> {
            tx: &'a watch::Sender<TeardownState>,
            completed: bool,
        }
        impl<'a> TeardownDoneGuard<'a> {
            fn new(tx: &'a watch::Sender<TeardownState>) -> Self {
                Self {
                    tx,
                    completed: false,
                }
            }
            fn mark_completed(&mut self) {
                self.completed = true;
                let _ = self.tx.send(TeardownState::Completed);
            }
        }
        impl Drop for TeardownDoneGuard<'_> {
            fn drop(&mut self) {
                if !self.completed {
                    let _ = self.tx.send(TeardownState::Aborted);
                }
            }
        }

        if self.shutting_down.swap(true, Ordering::SeqCst) {
            let mut done_rx = self.teardown_done_rx.clone();
            let _ = done_rx
                .wait_for(|&state| state != TeardownState::Pending)
                .await;
            return *done_rx.borrow();
        }
        // Guarantee secondary `shutdown()` callers are released with truthful `Aborted` if cancelled or panicked.
        let mut done_guard = TeardownDoneGuard::new(&self.teardown_done_tx);
        let _ = self.shutdown_signal_tx.send(true);
        // Barrier: wait for any in-flight `spawn_and_register` (and any orphan reap) to complete.
        let _spawn_barrier = self.spawn_gate.lock().await;
        drop(_spawn_barrier);

        before_terminate.await;

        // Barrier + teardown: wait for any in-flight `terminate_active_child` and reap remaining child.
        let term_outcome = self.terminate_active_child(grace_timeout).await;
        if term_outcome == Some(ChildTerminationOutcome::KillReapTimedOut) {
            eprintln!("[leaf-desktop] warning: sidecar child reap timed out during shutdown");
            return TeardownState::Aborted;
        }
        done_guard.mark_completed();
        TeardownState::Completed
    }
}

type RpcSender = oneshot::Sender<Result<Value, HostBridgeRpcError>>;
// Only synchronous map operations run under this lock, including cancellation in Drop.
type PendingMap = std::sync::Mutex<HashMap<String, RpcSender>>;

struct PendingRpc<'a> {
    pending: &'a PendingMap,
    id: String,
}

impl<'a> PendingRpc<'a> {
    fn register(pending: &'a PendingMap, id: String, tx: RpcSender) -> Self {
        pending.lock().unwrap().insert(id.clone(), tx);
        Self { pending, id }
    }
}

impl Drop for PendingRpc<'_> {
    fn drop(&mut self) {
        self.pending.lock().unwrap().remove(&self.id);
    }
}

struct ActiveConnection {
    writer_tx: mpsc::UnboundedSender<String>,
}

// Keep credentials out of Debug, the sidecar environment and WebView-visible boot status.
#[derive(Clone)]
struct LocalGatewayBinding {
    url: String,
    generation: u64,
    passphrase: Option<String>,
}

impl LocalGatewayBinding {
    fn ipc_params(&self) -> Value {
        json!({
            "url": self.url,
            "generation": self.generation,
            "localPassphrase": self.passphrase,
        })
    }
}

fn update_local_gateway_state(
    slot: &std::sync::RwLock<Option<LocalGatewayBinding>>,
    url: &str,
    generation: u64,
    passphrase: Option<String>,
) -> Option<LocalGatewayBinding> {
    let url = url.trim().trim_end_matches('/').to_string();
    if url.is_empty() {
        return None;
    }
    let mut guard = slot.write().unwrap_or_else(|p| p.into_inner());
    if guard
        .as_ref()
        .is_some_and(|current| generation < current.generation)
    {
        return None;
    }
    *guard = Some(LocalGatewayBinding {
        url,
        generation,
        passphrase,
    });
    guard.clone()
}

/// Bounded exponential-backoff state machine for `SidecarSupervisor` crash recovery.
/// Starts at `initial_ms` (250ms), doubles across consecutive rapid exits (`< stable_uptime_reset`)
/// up to `max_ms` (5,000ms), and resets back to `initial_ms` once a session stays up for at least
/// `stable_uptime_reset` (15s).
#[derive(Debug, Clone)]
pub(crate) struct SidecarBackoffState {
    initial_ms: u64,
    max_ms: u64,
    stable_uptime_reset: Duration,
    next_backoff_ms: u64,
    consecutive_rapid_exits: u32,
}

impl SidecarBackoffState {
    pub(crate) fn new() -> Self {
        Self::with_config(
            INITIAL_BACKOFF_MS,
            MAX_BACKOFF_MS,
            Duration::from_secs(SIDECAR_STABLE_UPTIME_RESET_SECS),
        )
    }

    pub(crate) fn with_config(initial_ms: u64, max_ms: u64, stable_uptime_reset: Duration) -> Self {
        let safe_initial = initial_ms.max(1);
        let safe_max = max_ms.max(safe_initial);
        Self {
            initial_ms: safe_initial,
            max_ms: safe_max,
            stable_uptime_reset,
            next_backoff_ms: safe_initial,
            consecutive_rapid_exits: 0,
        }
    }

    pub(crate) fn record_cycle_exit(&mut self, cycle_uptime: Duration) -> Duration {
        if cycle_uptime >= self.stable_uptime_reset {
            self.consecutive_rapid_exits = 0;
            self.next_backoff_ms = self.initial_ms.saturating_mul(2).min(self.max_ms);
            Duration::from_millis(self.initial_ms)
        } else {
            self.consecutive_rapid_exits = self.consecutive_rapid_exits.saturating_add(1);
            let delay_ms = self.next_backoff_ms;
            self.next_backoff_ms = self.next_backoff_ms.saturating_mul(2).min(self.max_ms);
            Duration::from_millis(delay_ms)
        }
    }
}

pub(crate) async fn run_sidecar_supervisor_loop<F, Fut>(
    lifecycle: &SidecarLifecycleCoordinator,
    backoff: &mut SidecarBackoffState,
    run_cycle: F,
) where
    F: FnMut(bool) -> Fut,
    Fut: std::future::Future<Output = Result<(), String>>,
{
    run_sidecar_supervisor_loop_with_timer(
        lifecycle,
        backoff,
        run_cycle,
        || {
            let started_at = tokio::time::Instant::now();
            move || started_at.elapsed()
        },
        sleep,
    )
    .await;
}

pub(crate) async fn run_sidecar_supervisor_loop_with_timer<F, Fut, C, E, S, SFut>(
    lifecycle: &SidecarLifecycleCoordinator,
    backoff: &mut SidecarBackoffState,
    mut run_cycle: F,
    mut start_cycle_stopwatch: C,
    mut sleep_fn: S,
) where
    F: FnMut(bool) -> Fut,
    Fut: std::future::Future<Output = Result<(), String>>,
    C: FnMut() -> E,
    E: FnOnce() -> Duration,
    S: FnMut(Duration) -> SFut,
    SFut: std::future::Future<Output = ()>,
{
    let mut retry = false;
    let mut shutdown_rx = lifecycle.subscribe_shutdown();
    while !lifecycle.is_shutting_down() {
        let elapsed_fn = start_cycle_stopwatch();
        let run_result = run_cycle(retry).await;
        retry = true;

        if lifecycle.is_shutting_down() {
            break;
        }

        let delay = backoff.record_cycle_exit(elapsed_fn());
        if let Err(err) = run_result {
            eprintln!(
                "[leaf-desktop] sidecar cycle ended ({err}); restarting in {}ms",
                delay.as_millis()
            );
        }
        tokio::select! {
            _ = sleep_fn(delay) => {}
            _ = shutdown_rx.wait_for(|&s| s) => break,
        }
    }
}

/// Serializes external-installer update-drain transitions (`begin`, `cancel`, and reconnect
/// resync) so concurrent reconnect tasks and user/installer cancellations can never arrive
/// out of order on the IPC stream and leave a reconnected sidecar stuck in `draining` mode.
pub(crate) struct UpdateDrainCoordinator {
    draining: AtomicBool,
    op_gate: Mutex<()>,
}

impl UpdateDrainCoordinator {
    pub(crate) fn new() -> Self {
        Self {
            draining: AtomicBool::new(false),
            op_gate: Mutex::new(()),
        }
    }

    pub(crate) async fn begin_with<F, Fut>(&self, is_shutting_down: bool, invoke_begin: F) -> bool
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<Value, HostBridgeRpcError>>,
    {
        let _guard = self.op_gate.lock().await;
        self.draining.store(true, Ordering::SeqCst);
        if is_shutting_down {
            return false;
        }
        match invoke_begin().await {
            Ok(_) => true,
            Err(err) => {
                eprintln!(
                    "[leaf-desktop] warning: sidecar.update_begin_drain failed ({}): {}",
                    err.code, err.message
                );
                false
            }
        }
    }

    pub(crate) async fn cancel_with<F, Fut>(&self, is_shutting_down: bool, invoke_cancel: F) -> bool
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<Value, HostBridgeRpcError>>,
    {
        let _guard = self.op_gate.lock().await;
        if !self.draining.swap(false, Ordering::SeqCst) {
            return false;
        }
        if is_shutting_down {
            return false;
        }
        match invoke_cancel().await {
            Ok(_) => true,
            Err(err) => {
                eprintln!(
                    "[leaf-desktop] warning: sidecar.update_cancel_drain failed ({}): {}",
                    err.code, err.message
                );
                false
            }
        }
    }

    pub(crate) async fn sync_on_reconnect_with<S, F, Fut>(
        &self,
        is_shutting_down: S,
        invoke_begin: F,
    ) -> bool
    where
        S: Fn() -> bool,
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<Value, HostBridgeRpcError>>,
    {
        if is_shutting_down() || !self.draining.load(Ordering::SeqCst) {
            return false;
        }
        let _guard = self.op_gate.lock().await;
        if is_shutting_down() || !self.draining.load(Ordering::SeqCst) {
            return false;
        }
        invoke_begin().await.is_ok()
    }
}

pub(crate) fn stamp_window_event_close_effect(event: &mut Value, tray_available: Option<bool>) {
    if event.get("type").and_then(Value::as_str) != Some("window") {
        return;
    }
    let Some(tray_available) = tray_available else {
        return;
    };
    let Some(state_obj) = event.get_mut("state").and_then(Value::as_object_mut) else {
        return;
    };
    let hide_on_close = state_obj.get("hideOnClose").and_then(Value::as_bool);
    let effect = resolve_window_close_effect(tray_available, hide_on_close);
    state_obj.insert("closeEffect".to_string(), json!(effect.as_str()));
}

fn sync_native_state_from_event(
    event: &Value,
    node_paused: &AtomicBool,
    active_task_count: &AtomicUsize,
    refresh_tray: impl FnOnce(&Value),
) {
    match event.get("type").and_then(Value::as_str) {
        Some("runtime") => {
            apply_runtime_event_to_native_state(event, node_paused, active_task_count);
        }
        Some("config") => {
            // A config snapshot can arrive without a runtime event. Never interpret a
            // malformed snapshot as a resume or let it clear the cached panic state.
            let Some(config) = event.get("config") else {
                return;
            };
            let Some(paused) = config.get("paused").and_then(Value::as_bool) else {
                return;
            };
            if config
                .pointer("/panic/engaged")
                .and_then(Value::as_bool)
                .is_none()
            {
                return;
            }
            node_paused.store(paused, Ordering::SeqCst);
            refresh_tray(config);
        }
        _ => {}
    }
}

fn apply_runtime_event_to_native_state(
    event: &Value,
    node_paused: &AtomicBool,
    active_task_count: &AtomicUsize,
) {
    if let Some(paused) = event.pointer("/status/paused").and_then(Value::as_bool) {
        node_paused.store(paused, Ordering::SeqCst);
    }
    let is_local_only = event
        .pointer("/status/localOnly")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let known = event
        .pointer("/status/activeTaskCountKnown")
        .and_then(Value::as_bool)
        .unwrap_or(!is_local_only);
    if let Some(count) = event
        .pointer("/status/activeTaskCount")
        .and_then(Value::as_u64)
    {
        let n = count as usize;
        if known && !is_local_only {
            active_task_count.store(n, Ordering::SeqCst);
        } else if n > 0 {
            // Never let a local-only event overwrite a Gateway-reconciled busy count down to 0.
            active_task_count.fetch_max(n, Ordering::SeqCst);
        }
    }
}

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

impl SidecarSupervisor {
    pub fn new(app_handle: AppHandle, resource_dir: Option<PathBuf>) -> Arc<Self> {
        #[cfg(any(debug_assertions, test))]
        let explicit = std::env::var("LEAF_DESKTOP_SIDECAR_SOCK").ok();
        #[cfg(not(any(debug_assertions, test)))]
        let explicit: Option<String> = None;
        let has_explicit = explicit
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        let base_endpoint = resolve_sidecar_endpoint(None, explicit.as_deref());
        let endpoint =
            if base_endpoint.kind == SidecarEndpointKind::WindowsNamedPipe && !has_explicit {
                let suffix = generate_windows_pipe_boot_suffix()
                    .expect("OS CSPRNG failed while generating per-boot Windows named pipe suffix");
                resolve_per_boot_sidecar_endpoint(base_endpoint, false, Some(&suffix))
                    .expect("failed to construct per-boot Windows named pipe sidecar endpoint")
            } else {
                base_endpoint
            };
        let job_object = WindowsJobObject::new()
            .inspect_err(|err| {
                log_desktop_process_event(&format!("sidecar Job Object creation failed: {err}"))
            })
            .ok();
        let (connection_state_tx, _connection_state_rx) = watch::channel(0u64);

        Arc::new(Self {
            endpoint,
            resource_dir,
            node_runtime_cache: NodeRuntimeCache::new(),
            local_gateway_state: Arc::new(std::sync::RwLock::new(None)),
            registered_panic_hotkey: Arc::new(std::sync::RwLock::new(None)),
            tray_available: Arc::new(std::sync::RwLock::new(None)),
            app_handle,
            job_object,
            connection: Arc::new(Mutex::new(None)),
            connection_state_tx,
            embedded_boot: watch::channel(None).0,
            pending: PendingMap::default(),
            lifecycle: Arc::new(SidecarLifecycleCoordinator::new()),
            tracked_pid_file: std::sync::Mutex::new(None),
            seq: AtomicU64::new(0),
            active_task_count: AtomicUsize::new(0),
            update_drain: UpdateDrainCoordinator::new(),
            node_paused: AtomicBool::new(false),
        })
    }

    pub fn is_node_paused(&self) -> bool {
        self.node_paused.load(Ordering::SeqCst)
    }

    pub(crate) fn node_binary_hint(&self) -> String {
        self.node_runtime_cache.node_binary_hint()
    }

    pub(crate) async fn resolve_node_runtime(&self, retry: bool) -> NodeRuntimeResolution {
        self.node_runtime_cache
            .resolve(self.resource_dir.as_deref(), retry)
            .await
    }

    pub(crate) async fn is_connected(&self) -> bool {
        self.connection.lock().await.is_some()
    }

    pub fn active_task_count(&self) -> usize {
        self.active_task_count.load(Ordering::SeqCst)
    }

    pub fn update_active_task_count(&self, count: usize) {
        self.active_task_count.store(count, Ordering::SeqCst);
    }

    /// Queries the live sidecar + Gateway busy-actor count, explicitly distinguishing
    /// unreachable/unknown states from a verified `0`.
    pub async fn query_live_active_tasks(&self, timeout_ms: u64) -> ActiveTaskState {
        let res = tokio::time::timeout(
            Duration::from_millis(timeout_ms),
            self.invoke("leaf_desktop_get_node_status", None),
        )
        .await;
        match res {
            Ok(Ok(val)) => {
                let explicitly_unknown = val.get("activeTaskCountKnown").and_then(Value::as_bool)
                    == Some(false)
                    || val.get("gatewayBusyActorsUnknown").and_then(Value::as_bool) == Some(true);
                if explicitly_unknown {
                    return ActiveTaskState::Unknown;
                }
                if let Some(count) = val.get("activeTaskCount").and_then(Value::as_u64) {
                    let n = count as usize;
                    self.update_active_task_count(n);
                    ActiveTaskState::Known(n)
                } else {
                    ActiveTaskState::Unknown
                }
            }
            _ => ActiveTaskState::Unknown,
        }
    }

    /// Records the actual OS-registered global emergency-stop shortcut (or unbound state)
    /// so freshly started or reconnected sidecar sessions display accurate platform shortcuts.
    pub fn set_registered_panic_hotkey(&self, label: Option<String>, registered: bool) {
        let mut guard = match self.registered_panic_hotkey.write() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        *guard = Some((label, registered));
    }

    pub async fn notify_registered_panic_hotkey(&self, label: Option<String>, registered: bool) {
        self.set_registered_panic_hotkey(label.clone(), registered);
        let mut conn_rx = self.connection_state_tx.subscribe();
        let mut shutdown_rx = self.lifecycle.subscribe_shutdown();
        for _ in 0..10 {
            if self.lifecycle.is_shutting_down() {
                return;
            }
            let _ = conn_rx.borrow_and_update();
            if self
                .invoke(
                    "sidecar.set_panic_hotkey",
                    Some(json!({ "label": label, "registered": registered })),
                )
                .await
                .is_ok()
            {
                return;
            }
            tokio::select! {
                changed = conn_rx.changed() => {
                    if changed.is_err() {
                        return;
                    }
                }
                _ = shutdown_rx.wait_for(|&s| s) => return,
                _ = sleep(Duration::from_millis(150)) => {}
            }
        }
    }

    /// Records whether the native system tray initialized cleanly so sidecar `WindowCraftState`
    /// and pushed window events publish the authoritative `closeEffect`.
    pub fn set_tray_available(&self, available: bool) {
        let mut guard = match self.tray_available.write() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        *guard = Some(available);
    }

    pub async fn notify_tray_available(&self, available: bool) {
        self.set_tray_available(available);
        let mut conn_rx = self.connection_state_tx.subscribe();
        let mut shutdown_rx = self.lifecycle.subscribe_shutdown();
        for _ in 0..10 {
            if self.lifecycle.is_shutting_down() {
                return;
            }
            let _ = conn_rx.borrow_and_update();
            if self
                .invoke(
                    "sidecar.set_tray_available",
                    Some(json!({ "available": available })),
                )
                .await
                .is_ok()
            {
                return;
            }
            tokio::select! {
                changed = conn_rx.changed() => {
                    if changed.is_err() {
                        return;
                    }
                }
                _ = shutdown_rx.wait_for(|&s| s) => return,
                _ = sleep(Duration::from_millis(150)) => {}
            }
        }
    }

    /// Signals the sidecar to enter graceful update drain (`sidecar.update_begin_drain` with
    /// `externalInstaller: true`), pausing local execution and marking the WSS node as
    /// `draining` so in-flight turns can finish cleanly before the installer replaces binaries.
    pub async fn begin_update_drain(&self) -> bool {
        self.update_drain
            .begin_with(self.lifecycle.is_shutting_down(), || {
                self.invoke(
                    "sidecar.update_begin_drain",
                    Some(json!({ "externalInstaller": true })),
                )
            })
            .await
    }

    /// Cancels an active external update drain (`sidecar.update_cancel_drain`) when the owner
    /// declines an upgrade quit or the installer exits early, restoring normal online dispatch.
    pub async fn cancel_update_drain(&self) -> bool {
        self.update_drain
            .cancel_with(self.lifecycle.is_shutting_down(), || {
                self.invoke("sidecar.update_cancel_drain", None)
            })
            .await
    }

    pub fn endpoint(&self) -> &SidecarEndpoint {
        &self.endpoint
    }

    pub fn is_shutting_down(&self) -> bool {
        self.lifecycle.is_shutting_down()
    }

    /// Revoke the crashed launch before a reconnect can replay its credential to a reused port.
    pub(crate) fn invalidate_local_gateway(self: &Arc<Self>, generation: u64) {
        let mut guard = self
            .local_gateway_state
            .write()
            .unwrap_or_else(|p| p.into_inner());
        if guard
            .as_ref()
            .is_some_and(|binding| binding.generation >= generation)
        {
            return;
        }
        let cleared = LocalGatewayBinding {
            url: String::new(),
            generation,
            passphrase: None,
        };
        let params = cleared.ipc_params();
        *guard = Some(cleared);
        drop(guard);
        let sup = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let _ = sup.invoke("sidecar.set_gateway_url", Some(params)).await;
        });
    }

    /// Updates both stored local Gateway URL and any already-running sidecar process via IPC,
    /// awaiting positive acknowledgement matching both `gatewayUrl` and `generation` (bounded retry
    /// while sidecar boots) so WebView onboarding never races an unbound or stale sidecar.
    pub async fn notify_local_gateway_url(
        &self,
        url: String,
        generation: u64,
        passphrase: Option<String>,
    ) -> Result<(), HostBridgeRpcError> {
        let binding =
            update_local_gateway_state(&self.local_gateway_state, &url, generation, passphrase)
                .ok_or_else(|| {
                    HostBridgeRpcError::fail_closed("empty or stale local gateway binding")
                })?;
        let trimmed = &binding.url;
        let mut last_err =
            HostBridgeRpcError::unavailable("sidecar did not acknowledge gateway URL");
        let mut conn_rx = self.connection_state_tx.subscribe();
        let mut shutdown_rx = self.lifecycle.subscribe_shutdown();
        for attempt in 0..30 {
            if self.lifecycle.is_shutting_down() {
                return Err(HostBridgeRpcError::unavailable(
                    "sidecar supervisor is shutting down",
                ));
            }
            let _ = conn_rx.borrow_and_update();
            match self
                .invoke("sidecar.set_gateway_url", Some(binding.ipc_params()))
                .await
            {
                Ok(val) => {
                    let ok = val.get("ok").and_then(Value::as_bool) == Some(true);
                    let acked_url = val
                        .get("gatewayUrl")
                        .and_then(Value::as_str)
                        .map(|s| s.trim().trim_end_matches('/'));
                    let acked_gen = val.get("generation").and_then(Value::as_u64);
                    if ok && acked_url == Some(trimmed.as_str()) && acked_gen == Some(generation) {
                        return Ok(());
                    }
                    last_err = HostBridgeRpcError::fail_closed(format!(
                        "sidecar.set_gateway_url returned mismatched acknowledgement (expected url={trimmed}, gen={generation})"
                    ));
                }
                Err(err) if err.code == "fail_closed" => return Err(err),
                Err(err) => {
                    last_err = err;
                }
            }
            if attempt + 1 < 30 {
                tokio::select! {
                    changed = conn_rx.changed() => {
                        if changed.is_err() {
                            break;
                        }
                    }
                    _ = shutdown_rx.wait_for(|&s| s) => {
                        return Err(HostBridgeRpcError::unavailable(
                            "sidecar supervisor is shutting down",
                        ));
                    }
                    _ = sleep(Duration::from_millis(50)) => {}
                }
            }
        }
        eprintln!(
            "[leaf-desktop] error: sidecar.set_gateway_url handoff failed ({}): {}",
            last_err.code, last_err.message
        );
        Err(last_err)
    }

    pub(crate) fn configure_embedded_ipc(&self, cmd: &mut Command) -> Result<(), String> {
        let entry = resolve_sidecar_script_path(self.resource_dir.as_deref())
            .ok_or_else(|| "bundle_incomplete: missing desktop IPC worker".to_string())?;
        cmd.env("LEAF_DESKTOP_IPC_ENTRY", entry)
            .env("LEAF_DESKTOP_SIDECAR_SOCK", &self.endpoint.address)
            .env_remove(SIDECAR_AUTH_TOKEN_ENV_VAR);
        Ok(())
    }

    pub(crate) fn bind_embedded_ipc(&self, pid: u32, token: String) {
        self.embedded_boot.send_replace(Some((pid, token)));
    }

    // A single pump serializes reconnects and cached state replay across runtime restarts.
    async fn bridge_embedded_once(self: &Arc<Self>) -> Result<(), String> {
        let mut boot = self.embedded_boot.subscribe();
        let mut shutdown = self.lifecycle.subscribe_shutdown();
        let binding = tokio::select! {
            _ = shutdown.wait_for(|&s| s) => return Ok(()),
            value = boot.wait_for(Option::is_some) => value.ok().and_then(|v| (*v).clone()),
        };
        let Some((pid, token)) = binding else {
            return Ok(());
        };
        self.connect_and_pump(Some(pid), &token, None).await
    }

    /// Only an external Gateway needs a standalone IPC process.
    pub fn start_supervisor_loop(self: &Arc<Self>, embedded: bool) {
        let supervisor = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let mut backoff = SidecarBackoffState::new();
            run_sidecar_supervisor_loop(&supervisor.lifecycle, &mut backoff, |retry| {
                let sup = Arc::clone(&supervisor);
                async move {
                    let run_result = if embedded {
                        sup.bridge_embedded_once().await
                    } else {
                        sup.spawn_and_bridge_once(retry).await
                    };
                    sup.clear_connection("Desktop sidecar disconnected").await;
                    run_result
                }
            })
            .await;
        });
    }

    async fn spawn_and_bridge_once(self: &Arc<Self>, retry: bool) -> Result<(), String> {
        if self.lifecycle.is_shutting_down() {
            return Ok(());
        }

        let (node_bin, node_source) = match self.resolve_node_runtime(retry).await {
            NodeRuntimeResolution::Ready {
                binary,
                version,
                source,
                ..
            } => {
                eprintln!(
                    "[leaf-desktop] sidecar selected Node.js runtime source={} binary={} version={}",
                    source.as_str(),
                    binary,
                    version
                );
                (binary, source)
            }
            NodeRuntimeResolution::TooOld {
                version, probed, ..
            } => {
                let summary = format_probed_node_candidates(&probed);
                return Err(format!(
                    "Node.js >= {} is required for desktop sidecar (best detected: {version}; detected: {summary})",
                    minimum_node_version()
                ));
            }
            NodeRuntimeResolution::Missing { detail, .. } => {
                return Err(format!(
                    "Node.js >= {} was not found for desktop sidecar ({detail})",
                    minimum_node_version()
                ));
            }
        };
        let data_dir = resolve_local_data_dir();
        let stderr_log_path = resolve_sidecar_stderr_log_path(&data_dir);
        #[cfg(any(unix, windows))]
        cleanup_stale_sidecar_pid(&data_dir, &self.endpoint.address, &stderr_log_path).await;

        let enriched_path = build_enriched_runtime_path(&node_bin, node_source, None);
        let Some(entry) = resolve_sidecar_script_path(self.resource_dir.as_deref()) else {
            return Err(
                "bundle_incomplete: desktop sidecar entry script is missing from application bundle"
                    .to_string(),
            );
        };
        let runtime_paths = resolve_local_runtime_paths(self.resource_dir.as_deref());
        let endpoint_address = self.endpoint.address.clone();
        let boot_auth_token = generate_sidecar_auth_token()?;
        let local_gw_url = self
            .local_gateway_state
            .read()
            .ok()
            .and_then(|g| g.as_ref().map(|binding| binding.url.clone()))
            .filter(|url| !url.is_empty());
        let env_has_gateway_url = std::env::var("LEAF_GATEWAY_URL")
            .ok()
            .map(|v| !v.trim().is_empty())
            .unwrap_or(false);
        let pid_path = resolve_sidecar_pid_path(&data_dir);
        let _ = crate::local_runtime::ensure_private_state_parent_dir(&pid_path);
        let desktop_pid = std::process::id();
        let desktop_started_at = crate::local_runtime::current_process_start_time();
        let mut written_pid: Option<u32> = None;
        let job_object = self.job_object.as_ref();
        let mut child_stdout: Option<tokio::process::ChildStdout> = None;
        let mut child_stderr: Option<tokio::process::ChildStderr> = None;

        let spawn_result = self
            .lifecycle
            .spawn_and_register(
                || {
                    let mut cmd = Command::new(&node_bin);
                    cmd.arg(&entry)
                        .arg("--socket")
                        .arg(&endpoint_address)
                        .arg(SIDECAR_AUTH_STDIN_FLAG)
                        .env("PATH", &enriched_path)
                        .env("LEAF_NODE_BIN", &node_bin)
                        .env("LEAF_NODE_SOURCE", node_source.as_str())
                        .env("LEAF_DESKTOP_SIDECAR_SOCK", &endpoint_address)
                        .env("LEAF_DESKTOP_SIDECAR_READY_STDOUT", "1")
                        .env_remove("LEAF_AUTH_PASSPHRASE")
                        .env_remove(SIDECAR_AUTH_TOKEN_ENV_VAR)
                        .env("LEAF_DESKTOP_EXIT_ON_STDIN_EOF", "1")
                        .stdin(Stdio::piped())
                        .stdout(Stdio::piped())
                        .stderr(Stdio::piped())
                        .kill_on_drop(true);

                    // Sidecar chunks live outside the runtime tree that owns skills and prompts.
                    if let Some(paths) = &runtime_paths {
                        cmd.env("LEAF_RUNTIME_ROOT", &paths.runtime_root);
                    }
                    if !crate::instance::isolated() && !env_has_gateway_url {
                        if let Some(ref gw_url) = local_gw_url {
                            cmd.env("LEAF_GATEWAY_URL", gw_url);
                        }
                    }

                    #[cfg(unix)]
                    {
                        // Spawn sidecar in its own process group so teardown kills the entire
                        // process tree (`-pid`) and never leaks orphan grandchildren.
                        cmd.process_group(0);
                    }

                    #[cfg(target_os = "windows")]
                    {
                        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                        cmd.creation_flags(CREATE_NO_WINDOW);
                    }

                    let mut spawned = cmd.spawn().map_err(|err| {
                        format!("failed to spawn Node 24 sidecar ({node_bin}): {err}")
                    })?;

                    if let (Some(job), Some(pid)) = (job_object, spawned.id()) {
                        if let Err(err) = job.assign_pid(pid) {
                            log_desktop_process_event(&format!(
                                "sidecar Job Object assignment failed for PID {pid}: {err}"
                            ));
                        }
                    }
                    // Persist PID metadata atomically right after spawn() to minimize the
                    // crash window before the child is registered and handed its auth token.
                    if let Some(pid) = spawned.id() {
                        let pid_record = SidecarPidRecord {
                            desktop_pid,
                            desktop_started_at: desktop_started_at.clone(),
                            sidecar_pid: pid,
                            sidecar_started_at: crate::local_runtime::process_start_time_for_pid(
                                pid,
                            ),
                            pgid: pid,
                            entry_script: entry.to_string_lossy().into_owned(),
                            socket_address: endpoint_address.clone(),
                            data_dir: data_dir.to_string_lossy().into_owned(),
                        };
                        if let Err(err) = write_sidecar_pid_file(&pid_path, &pid_record) {
                            log_desktop_process_event(&format!(
                                "warning: could not write sidecar PID file {}: {err}",
                                pid_path.display()
                            ));
                        } else {
                            written_pid = Some(pid);
                            self.record_tracked_pid(pid_path.clone(), pid);
                        }
                    }
                    child_stdout = spawned.stdout.take();
                    child_stderr = spawned.stderr.take();
                    Ok(spawned)
                },
                Duration::from_millis(SIDECAR_GRACEFUL_EXIT_TIMEOUT_MS),
            )
            .await;

        let child_pid = match spawn_result {
            Ok(Some(pid)) => {
                if written_pid != Some(pid) {
                    let pid_record = SidecarPidRecord {
                        desktop_pid,
                        desktop_started_at: desktop_started_at.clone(),
                        sidecar_pid: pid,
                        sidecar_started_at: crate::local_runtime::process_start_time_for_pid(pid),
                        pgid: pid,
                        entry_script: entry.to_string_lossy().into_owned(),
                        socket_address: endpoint_address.clone(),
                        data_dir: data_dir.to_string_lossy().into_owned(),
                    };
                    if let Err(err) = write_sidecar_pid_file(&pid_path, &pid_record) {
                        log_desktop_process_event(&format!(
                            "warning: could not write sidecar PID file {}: {err}",
                            pid_path.display()
                        ));
                    } else {
                        self.record_tracked_pid(pid_path.clone(), pid);
                    }
                }
                pid
            }
            Ok(None) => {
                if let Some(pid) = written_pid {
                    remove_sidecar_pid_file_if_matches(&pid_path, Some(pid));
                }
                self.cleanup_tracked_pid_file();
                return Ok(());
            }
            Err(err) => {
                if let Some(pid) = written_pid {
                    remove_sidecar_pid_file_if_matches(&pid_path, Some(pid));
                }
                self.cleanup_tracked_pid_file();
                return Err(err);
            }
        };

        if let Some(stderr) = child_stderr {
            spawn_sidecar_stderr_logger(stderr, stderr_log_path, Some(child_pid));
        }

        let token_frame = format!("{boot_auth_token}\n");
        let stdin_write = timeout(
            Duration::from_millis(2_000),
            self.lifecycle
                .write_active_child_stdin(child_pid, token_frame.as_bytes()),
        )
        .await;
        match stdin_write {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                self.terminate_child().await;
                return Err(err);
            }
            Err(_) => {
                self.terminate_child().await;
                return Err("timed out writing sidecar auth token to stdin".to_string());
            }
        }

        let bridge_outcome = self
            .connect_and_pump(Some(child_pid), &boot_auth_token, child_stdout)
            .await;
        self.terminate_child().await;
        bridge_outcome
    }

    async fn connect_and_pump(
        self: &Arc<Self>,
        expected_server_pid: Option<u32>,
        auth_token: &str,
        child_stdout: Option<tokio::process::ChildStdout>,
    ) -> Result<(), String> {
        let deadline = tokio::time::Instant::now() + Duration::from_millis(CONNECT_WAIT_TIMEOUT_MS);
        let mut shutdown_rx = self.lifecycle.subscribe_shutdown();
        let mut ready_rx = child_stdout.map(spawn_sidecar_ready_stdout_watcher);
        let mut connect_retry_ms: u64 = 10;
        let (mut reader, mut writer) = loop {
            if self.lifecycle.is_shutting_down() {
                return Ok(());
            }
            if self
                .embedded_boot
                .borrow()
                .as_ref()
                .is_some_and(|(pid, token)| {
                    Some(*pid) != expected_server_pid || token != auth_token
                })
            {
                return Ok(());
            }
            match connect_local_ipc(&self.endpoint, expected_server_pid).await {
                Ok(pair) => break pair,
                Err(err) => {
                    if let Some(status) = self.lifecycle.try_wait_child().await {
                        return Err(format!(
                            "sidecar exited before IPC ready (status: {status}); last connect error: {err}"
                        ));
                    }
                    if tokio::time::Instant::now() >= deadline {
                        return Err(format!(
                            "timed out connecting to sidecar IPC {}: {err}",
                            self.endpoint.address
                        ));
                    }
                    if let Some(rx) = ready_rx.as_mut() {
                        tokio::select! {
                            biased;
                            _ = shutdown_rx.wait_for(|&s| s) => return Ok(()),
                            _ = rx => {
                                // Sidecar emitted `sidecar.ready` (or closed stdout on early exit):
                                // wake immediately without waiting for the fallback timer.
                                ready_rx = None;
                                connect_retry_ms = 10;
                                continue;
                            }
                            _ = sleep(Duration::from_millis(connect_retry_ms)) => {}
                        }
                    } else {
                        tokio::select! {
                            _ = sleep(Duration::from_millis(connect_retry_ms)) => {}
                            _ = shutdown_rx.wait_for(|&s| s) => return Ok(()),
                        }
                    }
                    connect_retry_ms = (connect_retry_ms * 2).min(60);
                }
            }
        };

        // Fail-closed: authenticate this IPC stream with the per-boot cryptographic token before
        // publishing `ActiveConnection` or allowing any JSON-RPC commands/events.
        authenticate_sidecar_ipc_stream(&mut reader, &mut writer, auth_token).await?;

        let (writer_tx, mut writer_rx) = mpsc::unbounded_channel::<String>();
        {
            let mut conn_guard = self.connection.lock().await;
            if self.lifecycle.is_shutting_down() {
                return Ok(());
            }
            // Restore the binding before replaying the cached pause or accepting new RPCs.
            if let Some(binding) = self
                .local_gateway_state
                .read()
                .unwrap_or_else(|p| p.into_inner())
                .as_ref()
            {
                let frame = json!({
                    "jsonrpc": "2.0",
                    "method": "sidecar.set_gateway_url",
                    "params": binding.ipc_params(),
                });
                let _ = writer_tx.send(format!("{frame}\n"));
            }
            if self.node_paused.load(Ordering::SeqCst) {
                let frame = json!({
                    "jsonrpc": "2.0",
                    "method": "leaf_desktop_pause_node",
                    "params": { "request": { "paused": true } },
                });
                let _ = writer_tx.send(format!("{frame}\n"));
            }
            *conn_guard = Some(ActiveConnection { writer_tx });
        }
        let next_gen = *self.connection_state_tx.borrow() + 1;
        let _ = self.connection_state_tx.send(next_gen);

        let writer_task = tokio::spawn(async move {
            while let Some(frame) = writer_rx.recv().await {
                if writer.write_all(frame.as_bytes()).await.is_err() {
                    break;
                }
            }
        });

        // Always push the registered panic hotkey, tray availability, and active update drain onto each fresh/reconnected sidecar session.
        self.maybe_sync_registered_panic_hotkey();
        self.maybe_sync_tray_available();
        self.maybe_sync_update_drain();
        let active_poll_sup = Arc::clone(self);
        let active_poll_task = tokio::spawn(async move {
            #[cfg(any(target_os = "macos", windows, target_os = "linux"))]
            let power = {
                let wake_sup = Arc::clone(&active_poll_sup);
                crate::power::monitor(active_poll_sup.app_handle.clone(), move |sleep_ms| {
                    let sup = Arc::clone(&wake_sup);
                    tauri::async_runtime::spawn(async move {
                        if sup.lifecycle.is_shutting_down() {
                            return;
                        }
                        let _ = sup
                            .invoke(
                                "sidecar.system_wake",
                                Some(serde_json::json!({ "sleepMs": sleep_ms })),
                            )
                            .await;
                    });
                })
            };
            loop {
                if active_poll_sup.lifecycle.is_shutting_down() {
                    break;
                }
                let tasks = active_poll_sup.query_live_active_tasks(900).await;
                #[cfg(any(target_os = "macos", windows, target_os = "linux"))]
                power.send(tasks);
                #[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
                let _ = &tasks;
                // Keep active work responsive, while a hidden idle tray no longer wakes every
                // three seconds to traverse UDS -> HTTP -> SQLite -> disk. A later visible-window
                // probe naturally refreshes the count and active work returns to the fast cadence.
                let hidden = active_poll_sup
                    .app_handle
                    .get_webview_window("main")
                    .and_then(|window| window.is_visible().ok())
                    .map(|visible| !visible)
                    .unwrap_or(false);
                let delay = match tasks {
                    crate::tray_and_hotkeys::ActiveTaskState::Known(0) if hidden => 60,
                    crate::tray_and_hotkeys::ActiveTaskState::Known(0) => 30,
                    crate::tray_and_hotkeys::ActiveTaskState::Unknown => 30,
                    crate::tray_and_hotkeys::ActiveTaskState::Known(_) => 3,
                };
                tokio::time::sleep(Duration::from_secs(delay)).await;
            }
        });

        let read_result: Result<(), String> = loop {
            match read_bounded_line(&mut reader, MAX_IPC_LINE_BYTES).await {
                Ok(None) => break Ok(()),
                Ok(Some(line)) => self.handle_incoming_line(&line).await,
                Err(err) => break Err(format!("sidecar IPC read error: {err}")),
            }
        };

        active_poll_task.abort();
        // Close the disconnect-vs-`invoke` race window BEFORE aborting `writer_task`:
        // atomically clear `self.connection` and drain `self.pending` first so no `invoke`
        // can enqueue a frame onto a doomed writer or wait until RPC timeout.
        self.clear_connection("Desktop sidecar disconnected").await;
        writer_task.abort();
        read_result
    }

    fn maybe_sync_registered_panic_hotkey(self: &Arc<Self>) {
        if self.lifecycle.is_shutting_down() {
            return;
        }
        let hotkey_info = self
            .registered_panic_hotkey
            .read()
            .ok()
            .and_then(|g| g.clone());
        let Some((label, registered)) = hotkey_info else {
            return;
        };
        let sup = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let _ = sup
                .invoke(
                    "sidecar.set_panic_hotkey",
                    Some(json!({ "label": label, "registered": registered })),
                )
                .await;
        });
    }

    fn maybe_sync_tray_available(self: &Arc<Self>) {
        if self.lifecycle.is_shutting_down() {
            return;
        }
        let tray_available = self.tray_available.read().ok().and_then(|g| *g);
        let Some(available) = tray_available else {
            return;
        };
        let sup = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let _ = sup
                .invoke(
                    "sidecar.set_tray_available",
                    Some(json!({ "available": available })),
                )
                .await;
        });
    }

    fn maybe_sync_update_drain(self: &Arc<Self>) {
        if self.lifecycle.is_shutting_down() {
            return;
        }
        let sup = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let _ = sup
                .update_drain
                .sync_on_reconnect_with(
                    || sup.lifecycle.is_shutting_down(),
                    || {
                        sup.invoke(
                            "sidecar.update_begin_drain",
                            Some(json!({ "externalInstaller": true })),
                        )
                    },
                )
                .await;
        });
    }

    async fn handle_incoming_line(self: &Arc<Self>, raw: &str) {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return;
        }
        let parsed: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(_) => return,
        };

        if let Some(id) = parsed.get("id").and_then(Value::as_str) {
            let waiter = {
                let mut map = self.pending.lock().unwrap();
                map.remove(id)
            };
            if let Some(tx) = waiter {
                if let Some(err_obj) = parsed.get("error") {
                    let data = err_obj.get("data");
                    let code = data
                        .and_then(|d| d.get("code"))
                        .and_then(Value::as_str)
                        .unwrap_or("unavailable")
                        .to_string();
                    let message = data
                        .and_then(|d| d.get("message"))
                        .and_then(Value::as_str)
                        .or_else(|| err_obj.get("message").and_then(Value::as_str))
                        .unwrap_or("Desktop sidecar request failed")
                        .to_string();
                    let _ = tx.send(Err(HostBridgeRpcError { code, message }));
                } else {
                    let _ = tx.send(Ok(parsed.get("result").cloned().unwrap_or(Value::Null)));
                }
            }
            return;
        }

        if parsed.get("method").and_then(Value::as_str) == Some(HOST_BRIDGE_EVENT_CHANNEL) {
            if let Some(mut params) = parsed.get("params").cloned() {
                sync_native_state_from_event(
                    &params,
                    &self.node_paused,
                    &self.active_task_count,
                    |config| refresh_tray_tooltip(&self.app_handle, config),
                );
                self.enrich_window_event_close_effect(&mut params);
                let _ = self.app_handle.emit(HOST_BRIDGE_EVENT_CHANNEL, params);
            }
        }
    }

    fn enrich_window_event_close_effect(&self, event: &mut Value) {
        let tray_available = self.tray_available.read().ok().and_then(|g| *g);
        stamp_window_event_close_effect(event, tray_available);
    }

    async fn enqueue_rpc_frame(
        &self,
        id: String,
        line: String,
        tx: RpcSender,
        connect_wait_ms: u64,
    ) -> Result<PendingRpc<'_>, HostBridgeRpcError> {
        let deadline = Instant::now() + Duration::from_millis(connect_wait_ms);
        let mut rx = self.connection_state_tx.subscribe();
        loop {
            if self.lifecycle.is_shutting_down() {
                return Err(HostBridgeRpcError::unavailable(
                    "Desktop host shutting down",
                ));
            }
            let _ = rx.borrow_and_update();
            {
                let conn_guard = self.connection.lock().await;
                if let Some(conn) = conn_guard.as_ref() {
                    let registration = PendingRpc::register(&self.pending, id, tx);
                    if conn.writer_tx.send(line).is_err() {
                        return Err(HostBridgeRpcError::unavailable(
                            "Desktop sidecar IPC channel closed",
                        ));
                    }
                    return Ok(registration);
                }
            }
            if Instant::now() >= deadline {
                return Err(HostBridgeRpcError::unavailable(
                    "Desktop sidecar is starting or reconnecting",
                ));
            }
            match timeout_at(deadline, rx.changed()).await {
                Ok(Ok(())) => continue,
                _ => {
                    return Err(HostBridgeRpcError::unavailable(
                        "Desktop sidecar is starting or reconnecting",
                    ));
                }
            }
        }
    }

    /// Invokes a JSON-RPC 2.0 command on the Node 24 sidecar (`leaf_desktop_*` or `sidecar.*`).
    pub async fn invoke(
        &self,
        method: &str,
        params: Option<Value>,
    ) -> Result<Value, HostBridgeRpcError> {
        let seq = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        let id = format!("tauri-{seq}");
        let (tx, rx) = oneshot::channel();

        let mut frame_obj = serde_json::Map::new();
        frame_obj.insert("jsonrpc".to_string(), json!("2.0"));
        frame_obj.insert("id".to_string(), json!(id));
        frame_obj.insert("method".to_string(), json!(method));
        if let Some(p) = params {
            if p.is_object() {
                frame_obj.insert("params".to_string(), p);
            }
        }
        let mut line = serde_json::to_string(&Value::Object(frame_obj))
            .map_err(|e| HostBridgeRpcError::fail_closed(e.to_string()))?;
        line.push('\n');

        let connect_wait_ms = connect_wait_timeout_ms_for_method(method);
        // An outer timeout (e.g. status polling) may cancel us before our own deadline.
        let _registration = self
            .enqueue_rpc_frame(id, line, tx, connect_wait_ms)
            .await?;

        let timeout_ms = rpc_timeout_ms_for_method(method);
        let outcome = match timeout(Duration::from_millis(timeout_ms), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(HostBridgeRpcError::unavailable(
                "Desktop sidecar disconnected before responding",
            )),
            Err(_) => Err(HostBridgeRpcError::unavailable(format!(
                "Desktop sidecar RPC timed out ({method})"
            ))),
        };
        if method == "leaf_desktop_pause_node" {
            if let Ok(ref val) = outcome {
                if let Some(paused) = val.get("paused").and_then(Value::as_bool) {
                    self.node_paused.store(paused, Ordering::SeqCst);
                }
            }
        }
        outcome
    }

    /// Immediately requests the sidecar panic-stop command from the native emergency shortcut.
    pub async fn emergency_panic_stop(&self, source: &str) -> Result<Value, HostBridgeRpcError> {
        self.invoke(
            "leaf_desktop_panic_stop",
            Some(json!({ "request": { "source": source } })),
        )
        .await
    }

    /// Cleanly tears down IPC connections and terminates the sidecar process on host exit,
    /// always awaiting any in-flight spawn, child termination, or concurrent `shutdown()` caller.
    pub async fn shutdown(&self) {
        let _ = self
            .shutdown_with_timeouts(Duration::from_millis(SIDECAR_GRACEFUL_EXIT_TIMEOUT_MS))
            .await;
    }

    /// Bounded host-exit teardown that caps total wall-clock blocking (preventing multi-second
    /// GUI main-thread freezes in `RunEvent::Exit`) and escalates immediately to process-group
    /// SIGKILL if the budget expires.
    pub async fn shutdown_bounded(&self, total_budget: Duration) -> TeardownState {
        let grace = total_budget
            .saturating_sub(Duration::from_secs(1))
            .min(Duration::from_millis(5_500));
        let outcome = match timeout(total_budget, self.shutdown_with_timeouts(grace)).await {
            Ok(state) => state,
            Err(_) => {
                eprintln!(
                    "[leaf-desktop] warning: bounded shutdown exceeded {:?}; force-killing sidecar process group",
                    total_budget
                );
                self.lifecycle.try_force_kill_active_child_now();
                TeardownState::Aborted
            }
        };
        self.cleanup_tracked_pid_file();
        outcome
    }

    async fn shutdown_with_timeouts(&self, grace_timeout: Duration) -> TeardownState {
        let state = self
            .lifecycle
            .shutdown(grace_timeout, async {
                self.clear_connection("Desktop host shutting down").await;
            })
            .await;
        self.cleanup_tracked_pid_file();
        state
    }

    fn record_tracked_pid(&self, pid_path: PathBuf, pid: u32) {
        let mut guard = self
            .tracked_pid_file
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        *guard = Some((pid_path, pid));
    }

    fn cleanup_tracked_pid_file(&self) {
        let tracked = {
            let mut guard = self
                .tracked_pid_file
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            guard.take()
        };
        if let Some((pid_path, pid)) = tracked {
            remove_sidecar_pid_file_if_matches(&pid_path, Some(pid));
        }
    }

    async fn clear_connection(&self, reason: &str) {
        // Hold `connection` while draining `pending` (matching `enqueue_rpc_frame` lock order)
        // so an in-flight `invoke` can never register a waiter after disconnect cleanup ran.
        let drained: Vec<_> = {
            let mut conn_guard = self.connection.lock().await;
            *conn_guard = None;
            let mut map = self.pending.lock().unwrap();
            map.drain().collect()
        };
        let next_gen = *self.connection_state_tx.borrow() + 1;
        let _ = self.connection_state_tx.send(next_gen);
        for (_, waiter) in drained {
            let _ = waiter.send(Err(HostBridgeRpcError::unavailable(reason)));
        }
    }

    async fn terminate_child(&self) {
        self.lifecycle
            .terminate_active_child(Duration::from_millis(SIDECAR_GRACEFUL_EXIT_TIMEOUT_MS))
            .await;
        self.cleanup_tracked_pid_file();
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ChildTerminationOutcome {
    ExitedGracefully,
    KilledAfterTimeout,
    KillReapTimedOut,
}

#[cfg(unix)]
pub(crate) fn kill_process_group(pid: u32, sig: i32) {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    if let Ok(pgid) = i32::try_from(pid) {
        if pgid > 0 {
            // SAFETY: `kill(-pgid, sig)` signals the child's dedicated process group created by `process_group(0)`.
            unsafe {
                let _ = kill(-pgid, sig);
            }
        }
    }
}

#[cfg(unix)]
pub(crate) fn process_group_is_alive(pid: u32) -> bool {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    if let Ok(pgid) = i32::try_from(pid) {
        if pgid > 0 {
            // SAFETY: `kill(-pgid, 0)` probes whether any process remains in process group `pgid`.
            let rc = unsafe { kill(-pgid, 0) };
            if rc == 0 {
                return true;
            }
            return std::io::Error::last_os_error().kind() == std::io::ErrorKind::PermissionDenied;
        }
    }
    false
}

#[cfg(unix)]
async fn sweep_process_group_after_graceful_exit(pid: u32) {
    if !process_group_is_alive(pid) {
        return;
    }
    const SIGTERM: i32 = 15;
    const SIGKILL: i32 = 9;
    kill_process_group(pid, SIGTERM);
    let deadline = Instant::now() + Duration::from_millis(SIDECAR_PGID_SWEEP_GRACE_MS);
    while Instant::now() < deadline {
        if !process_group_is_alive(pid) {
            return;
        }
        sleep(Duration::from_millis(15)).await;
    }
    if process_group_is_alive(pid) {
        kill_process_group(pid, SIGKILL);
    }
}

/// Signals the Unix group and closes piped stdio so both registered and rejected children
/// get the same graceful shutdown window. Sweeps any
/// surviving descendants in `-pgid` (`SIGTERM` -> `SIGKILL`) even after graceful leader exit, and
/// escalates to process-group `SIGKILL` (`-pid` on Unix) + `start_kill()` + bounded reap on timeout.
async fn terminate_child_process(
    mut child: Child,
    grace_timeout: Duration,
) -> ChildTerminationOutcome {
    let child_pid = child.id();
    #[cfg(unix)]
    if let Some(pid) = child_pid {
        const SIGTERM: i32 = 15;
        kill_process_group(pid, SIGTERM);
    }
    drop(child.stdin.take());
    drop(child.stdout.take());
    drop(child.stderr.take());
    if let Ok(Ok(_status)) = timeout(grace_timeout, child.wait()).await {
        #[cfg(unix)]
        if let Some(pid) = child_pid {
            sweep_process_group_after_graceful_exit(pid).await;
        }
        #[cfg(windows)]
        if let Some(pid) = child_pid {
            log_desktop_process_event(&format!(
                "child PID {pid} exited during grace period: {_status}"
            ));
        }
        return ChildTerminationOutcome::ExitedGracefully;
    }
    #[cfg(unix)]
    if let Some(pid) = child_pid {
        const SIGKILL: i32 = 9;
        kill_process_group(pid, SIGKILL);
    }
    #[cfg(windows)]
    if let Some(pid) = child_pid {
        log_desktop_process_event(&format!(
            "child PID {pid} did not exit cleanly, forcing termination"
        ));
    }
    let _ = child.start_kill();
    match timeout(
        Duration::from_millis(SIDECAR_KILL_REAP_TIMEOUT_MS),
        child.wait(),
    )
    .await
    {
        Ok(Ok(_status)) => ChildTerminationOutcome::KilledAfterTimeout,
        _ => ChildTerminationOutcome::KillReapTimedOut,
    }
}

#[cfg(unix)]
pub(crate) fn verify_unix_socket_parent_safe(socket_path: &Path) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt;

    let parent = socket_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "socket path has no parent directory".to_string())?;
    let meta = std::fs::symlink_metadata(parent)
        .map_err(|e| format!("cannot stat socket parent directory ({e})"))?;
    if meta.file_type().is_symlink() {
        return Err("refusing symlinked socket parent directory".to_string());
    }
    if !meta.is_dir() {
        return Err("socket parent path is not a directory".to_string());
    }
    let expected_uid = current_euid();
    if meta.uid() != expected_uid {
        return Err(format!(
            "socket parent directory UID {} does not match current user UID {}",
            meta.uid(),
            expected_uid
        ));
    }
    if (meta.mode() & 0o077) != 0 {
        return Err(format!(
            "socket parent directory must be mode 0700 (got 0o{:o})",
            meta.mode() & 0o7777
        ));
    }
    Ok(())
}

#[cfg(unix)]
fn verify_unix_socket_safe(path: &str) -> Result<(), String> {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};

    verify_unix_socket_parent_safe(Path::new(path))?;
    let meta = std::fs::symlink_metadata(path)
        .map_err(|e| format!("cannot stat sidecar IPC socket ({e})"))?;
    if meta.file_type().is_symlink() || !meta.file_type().is_socket() {
        return Err("refusing symlink or non-socket desktop sidecar IPC endpoint".to_string());
    }
    let expected_uid = current_euid();
    if meta.uid() != expected_uid {
        return Err(format!(
            "sidecar IPC socket UID {} does not match current user UID {}",
            meta.uid(),
            expected_uid
        ));
    }
    if (meta.mode() & 0o077) != 0 {
        return Err(format!(
            "sidecar IPC socket must be mode 0600 (got 0o{:o})",
            meta.mode() & 0o777
        ));
    }
    Ok(())
}

#[cfg(unix)]
pub(crate) fn verify_unix_peer_uid(
    stream: &tokio::net::UnixStream,
    label: &str,
) -> Result<(), String> {
    let cred = stream
        .peer_cred()
        .map_err(|e| format!("failed to read {label} peer credentials ({e})"))?;
    let expected_uid = current_euid();
    if cred.uid() != expected_uid {
        return Err(format!(
            "{label} peer UID {} does not match current user UID {}",
            cred.uid(),
            expected_uid
        ));
    }
    Ok(())
}

#[cfg(unix)]
pub(crate) fn verify_unix_peer_pid(
    stream: &tokio::net::UnixStream,
    expected_server_pid: Option<u32>,
    label: &str,
) -> Result<(), String> {
    let Some(expected_pid) = expected_server_pid else {
        return Ok(());
    };
    let cred = stream
        .peer_cred()
        .map_err(|e| format!("failed to read {label} peer credentials ({e})"))?;
    let actual_pid = cred.pid().ok_or_else(|| {
        format!("{label} peer PID unavailable while expecting spawned child PID {expected_pid}")
    })?;
    if actual_pid <= 0 || u32::try_from(actual_pid).ok() != Some(expected_pid) {
        return Err(format!(
            "{label} peer PID {actual_pid} does not match spawned child PID {expected_pid}"
        ));
    }
    Ok(())
}

/// Performs the first-frame JSON-RPC 2.0 `sidecar.auth` handshake on a newly connected sidecar
/// IPC stream using the per-boot cryptographic random token. Fails closed on timeout, disconnect,
/// error response, mismatched request ID, or missing `result.authenticated == true`.
pub(crate) async fn authenticate_sidecar_ipc_stream<R, W>(
    reader: &mut R,
    writer: &mut W,
    auth_token: &str,
) -> Result<(), String>
where
    R: AsyncBufRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    let token = auth_token.trim();
    if token.is_empty() {
        return Err("refusing sidecar IPC auth handshake with empty token".to_string());
    }
    const AUTH_REQ_ID: &str = "tauri-auth-0";
    let mut frame = serde_json::to_string(&json!({
        "jsonrpc": "2.0",
        "id": AUTH_REQ_ID,
        "method": SIDECAR_AUTH_METHOD,
        "params": { "token": token },
    }))
    .map_err(|e| format!("failed to serialize sidecar auth frame: {e}"))?;
    frame.push('\n');

    timeout(Duration::from_millis(CONNECT_WAIT_TIMEOUT_MS), async {
        writer
            .write_all(frame.as_bytes())
            .await
            .map_err(|e| format!("failed to send sidecar auth frame: {e}"))?;
        writer
            .flush()
            .await
            .map_err(|e| format!("failed to flush sidecar auth frame: {e}"))?;
        let line = read_bounded_line(reader, MAX_IPC_LINE_BYTES)
            .await?
            .ok_or_else(|| "sidecar closed IPC stream during auth handshake".to_string())?;
        let parsed: Value = serde_json::from_str(line.trim())
            .map_err(|e| format!("invalid sidecar auth response JSON: {e}"))?;
        if parsed.get("id").and_then(Value::as_str) != Some(AUTH_REQ_ID) {
            return Err("sidecar auth response id mismatch".to_string());
        }
        if let Some(err_obj) = parsed.get("error") {
            let msg = err_obj
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("unauthorized");
            return Err(format!("sidecar rejected IPC auth token: {msg}"));
        }
        if parsed
            .pointer("/result/authenticated")
            .and_then(Value::as_bool)
            != Some(true)
        {
            return Err("sidecar auth response missing result.authenticated=true".to_string());
        }
        Ok(())
    })
    .await
    .map_err(|_| "timed out waiting for sidecar IPC auth handshake".to_string())?
}

#[cfg(unix)]
async fn connect_local_ipc(
    endpoint: &SidecarEndpoint,
    expected_server_pid: Option<u32>,
) -> Result<
    (
        BufReader<tokio::io::ReadHalf<tokio::net::UnixStream>>,
        tokio::io::WriteHalf<tokio::net::UnixStream>,
    ),
    String,
> {
    if endpoint.kind != SidecarEndpointKind::UnixSocket {
        return Err(format!(
            "refusing non-Unix IPC endpoint on Unix host: {}",
            endpoint.address
        ));
    }
    verify_unix_socket_safe(&endpoint.address)?;
    let stream = tokio::net::UnixStream::connect(&endpoint.address)
        .await
        .map_err(|e| e.to_string())?;
    verify_unix_peer_uid(&stream, "sidecar IPC")?;
    verify_unix_peer_pid(&stream, expected_server_pid, "sidecar IPC")?;
    let (read_half, write_half) = tokio::io::split(stream);
    Ok((BufReader::new(read_half), write_half))
}

#[cfg(windows)]
async fn connect_local_ipc(
    endpoint: &SidecarEndpoint,
    expected_server_pid: Option<u32>,
) -> Result<
    (
        BufReader<tokio::io::ReadHalf<tokio::net::windows::named_pipe::NamedPipeClient>>,
        tokio::io::WriteHalf<tokio::net::windows::named_pipe::NamedPipeClient>,
    ),
    String,
> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{SECURITY_ANONYMOUS, SECURITY_SQOS_PRESENT};

    if endpoint.kind != SidecarEndpointKind::WindowsNamedPipe {
        return Err(format!(
            "refusing non-Named-Pipe IPC endpoint on Windows host: {}",
            endpoint.address
        ));
    }
    let validated = validate_windows_named_pipe(&endpoint.address)?;
    let client = tokio::net::windows::named_pipe::ClientOptions::new()
        .security_qos_flags(SECURITY_SQOS_PRESENT | SECURITY_ANONYMOUS)
        .open(&validated)
        .map_err(|e| e.to_string())?;
    crate::platform_windows::verify_named_pipe_server_identity(
        client.as_raw_handle(),
        expected_server_pid,
    )?;
    let (read_half, write_half) = tokio::io::split(client);
    Ok((BufReader::new(read_half), write_half))
}

#[cfg(all(test, unix))]
pub(crate) fn write_fake_node_script(path: &Path, body: &str, executable: bool) {
    use std::os::unix::fs::PermissionsExt;

    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    // A concurrent spawn can inherit even a CLOEXEC writer until exec, making
    // Linux reject the probe with ETXTBSY. Only the child opens the script for
    // writing, and we wait for it to exit before exposing the executable.
    let status = std::process::Command::new("/bin/sh")
        .args(["-c", r#"printf '%s' "$1" > "$2""#, "write-fake-node"])
        .arg(body)
        .arg(path)
        .status()
        .expect("start fake Node script writer");
    assert!(status.success(), "failed to write {path:?}: {status}");
    let mode = if executable { 0o755 } else { 0o644 };
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn posix_cli_dirs_include_antigravity_claude_and_go_bins() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        for macos in [false, true] {
            let dirs = posix_standard_cli_dirs(Some(home), PosixStandardPathEnv::default(), macos);
            assert!(dirs.contains(&home.join(".gemini").join("antigravity-cli").join("bin")));
            assert!(dirs.contains(&home.join(".claude").join("bin")));
            assert!(dirs.contains(&home.join("go").join("bin")));
        }
    }

    #[test]
    fn ipc_entry_requires_the_staged_bundle_and_preserves_explicit_debug_overrides() {
        let temp = tempfile::tempdir().unwrap();
        let manifest = temp.path().join("src-tauri");
        let resource_dir = temp.path().join("resources");
        let staged = resource_dir.join("resources/sidecar/ipc-transport.mjs");
        let dev_entry = manifest.join("resources/sidecar/ipc-transport.mjs");
        for source in [
            staged.with_extension("ts"),
            resource_dir.join("sidecar/ipc-transport.ts"),
            temp.path().join("src/ipc-transport.ts"),
        ] {
            std::fs::create_dir_all(source.parent().unwrap()).unwrap();
            std::fs::write(source, "").unwrap();
        }
        let resolve =
            || resolve_sidecar_script_path_for(Some(&resource_dir), None, None, Some(&manifest));
        assert_eq!(resolve(), None);
        std::fs::create_dir_all(dev_entry.parent().unwrap()).unwrap();
        std::fs::write(&dev_entry, "").unwrap();
        assert_eq!(resolve(), Some(dev_entry));
        std::fs::write(&staged, "").unwrap();
        assert_eq!(resolve(), Some(staged));
        let explicit = temp.path().join("debug-ipc.ts");
        assert_eq!(
            resolve_sidecar_script_path_for(
                Some(&resource_dir),
                None,
                Some(&explicit),
                Some(&manifest)
            ),
            Some(explicit)
        );
    }

    #[test]
    fn ipc_entry_resolves_each_packaged_executable_layout() {
        for relative in [
            "resources/sidecar",
            "sidecar",
            "../Resources/resources/sidecar",
            "../Resources/sidecar",
            "../lib/Leaf Agent/resources/sidecar",
            "../lib/Leaf Agent/sidecar",
            "../lib/leaf-desktop/resources/sidecar",
            "../lib/leaf-desktop/sidecar",
        ] {
            let temp = tempfile::tempdir().unwrap();
            let exe_dir = temp.path().join("bin");
            std::fs::create_dir(&exe_dir).unwrap();
            let entry = exe_dir.join(relative).join("ipc-transport.mjs");
            std::fs::create_dir_all(entry.parent().unwrap()).unwrap();
            std::fs::write(entry.with_extension("ts"), "").unwrap();
            assert_eq!(
                resolve_sidecar_script_path_for(None, Some(&exe_dir), None, None),
                None
            );
            std::fs::write(&entry, "").unwrap();
            assert_eq!(
                resolve_sidecar_script_path_for(None, Some(&exe_dir), None, None),
                Some(entry)
            );
        }
    }

    #[test]
    fn windows_sidecar_pipe_match_ignores_only_the_random_boot_suffix() {
        assert!(windows_sidecar_pipe_matches_workspace(
            r"\\.\pipe\leaf-desktop-sidecar-0123456789abcdef-aaaaaaaaaaaaaaaa",
            r"\\.\pipe\leaf-desktop-sidecar-0123456789abcdef-bbbbbbbbbbbbbbbb",
        ));
        assert!(!windows_sidecar_pipe_matches_workspace(
            r"\\.\pipe\leaf-desktop-sidecar-0123456789abcdef-aaaaaaaaaaaaaaaa",
            r"\\.\pipe\leaf-desktop-sidecar-fedcba9876543210-bbbbbbbbbbbbbbbb",
        ));
        assert!(windows_sidecar_pipe_matches_workspace(
            r"\\.\pipe\leaf-desktop-sidecar-debug",
            r"\\.\pipe\leaf-desktop-sidecar-debug",
        ));
    }

    #[test]
    fn config_events_refresh_native_state_without_changing_runtime_task_count() {
        let paused = AtomicBool::new(false);
        let tasks = AtomicUsize::new(0);
        let runtime = json!({
            "type": "runtime", "status": { "paused": false, "activeTaskCount": 3 }
        });
        sync_native_state_from_event(&runtime, &paused, &tasks, |_| panic!("unexpected refresh"));

        for (pause, engaged, enabled) in [
            (true, false, true),
            (false, true, true),
            (false, false, false),
        ] {
            let event = json!({
                "type": "config",
                "config": {
                    "paused": pause,
                    "panic": { "engaged": engaged },
                    "desktopControl": { "quickDispatchHotkeyEnabled": enabled }
                }
            });
            let mut refreshed = false;
            sync_native_state_from_event(&event, &paused, &tasks, |config| {
                assert_eq!(config, &event["config"]);
                refreshed = true;
            });
            assert!(refreshed);
            assert_eq!(paused.load(Ordering::SeqCst), pause);
            assert_eq!(tasks.load(Ordering::SeqCst), 3);
        }
    }

    #[test]
    fn malformed_or_unrelated_events_do_not_resume_the_node_or_refresh_the_tray() {
        let paused = AtomicBool::new(true);
        let tasks = AtomicUsize::new(2);
        for event in [
            json!({ "type": "config" }),
            json!({ "type": "config", "config": { "paused": false } }),
            json!({
                "type": "config", "config": { "paused": null, "panic": { "engaged": false } }
            }),
            json!({
                "type": "window", "config": { "paused": false, "panic": { "engaged": false } }
            }),
        ] {
            sync_native_state_from_event(&event, &paused, &tasks, |_| panic!("unexpected refresh"));
            assert!(paused.load(Ordering::SeqCst));
            assert_eq!(tasks.load(Ordering::SeqCst), 2);
        }
    }

    #[test]
    fn sidecar_pid_record_deserializes_legacy_format_and_roundtrips_fingerprints() {
        let legacy = r#"{"desktopPid":1234,"sidecarPid":5678,"pgid":5678,"entryScript":"/opt/leaf/ipc-transport.mjs","socketAddress":"/tmp/desktop-sidecar.sock","dataDir":"/tmp/leaf"}"#;
        let parsed = parse_sidecar_pid_file(legacy).expect("legacy sidecar pid file must parse");
        assert_eq!(parsed.desktop_started_at, None);
        assert_eq!(parsed.sidecar_started_at, None);

        let with_fingerprints = SidecarPidRecord {
            desktop_started_at: Some("linux:boot-a:111".to_string()),
            sidecar_started_at: Some("linux:boot-a:222".to_string()),
            ..parsed
        };
        let encoded = serde_json::to_string(&with_fingerprints).expect("serialize");
        assert!(encoded.contains("\"desktopStartedAt\":\"linux:boot-a:111\""));
        assert!(encoded.contains("\"sidecarStartedAt\":\"linux:boot-a:222\""));
        assert_eq!(parse_sidecar_pid_file(&encoded), Some(with_fingerprints));
    }

    #[cfg(unix)]
    async fn spawn_fake_sidecar_process(
        base: &Path,
        socket_address: &str,
    ) -> (tokio::process::Child, PathBuf) {
        let bin_dir = base.join("fake-sidecar").join("bin");
        std::fs::create_dir_all(&bin_dir).expect("mkdir fake sidecar bin");
        let fake_node = bin_dir.join("node");
        let _ = std::fs::remove_file(&fake_node);
        std::os::unix::fs::symlink("/bin/sh", &fake_node).expect("symlink fake node -> /bin/sh");
        let entry_script = bin_dir.join("ipc-transport.mjs");
        std::fs::write(&entry_script, "sleep 30\n").expect("write fake ipc-transport.mjs");

        let mut cmd = Command::new(&fake_node);
        cmd.arg(&entry_script)
            .arg("--socket")
            .arg(socket_address)
            .arg(SIDECAR_AUTH_STDIN_FLAG)
            .env("LEAF_DESKTOP_SIDECAR_SOCK", socket_address)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0);
        let child = cmd.spawn().expect("spawn fake sidecar process");
        tokio::time::sleep(Duration::from_millis(25)).await;
        (child, entry_script)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cleanup_stale_sidecar_reaps_orphan_when_desktop_pid_reused_with_mismatched_start_time()
    {
        use crate::local_runtime::{read_unix_process_start_time, unix_pid_is_alive};

        let temp = tempfile::tempdir().unwrap();
        let base = temp.path();
        let socket_address = base
            .join("run")
            .join("desktop-sidecar.sock")
            .to_string_lossy()
            .into_owned();
        let stderr_log = resolve_sidecar_stderr_log_path(base);
        let pid_path = resolve_sidecar_pid_path(base);

        let (mut sidecar_child, entry_script) =
            spawn_fake_sidecar_process(base, &socket_address).await;
        let sidecar_pid = sidecar_child.id().expect("sidecar pid");
        let live_desktop_started_at =
            read_unix_process_start_time(std::process::id()).expect("desktop start time");
        let live_sidecar_started_at =
            read_unix_process_start_time(sidecar_pid).expect("sidecar start time");

        let record = SidecarPidRecord {
            desktop_pid: std::process::id(),
            desktop_started_at: Some(format!("{live_desktop_started_at}-previous-instance")),
            sidecar_pid,
            sidecar_started_at: Some(live_sidecar_started_at),
            pgid: sidecar_pid,
            entry_script: entry_script.to_string_lossy().into_owned(),
            socket_address: socket_address.clone(),
            data_dir: base.to_string_lossy().into_owned(),
        };
        write_sidecar_pid_file(&pid_path, &record).expect("write sidecar pid file");

        let waiter = tokio::spawn(async move { sidecar_child.wait().await });
        let reaped = cleanup_stale_sidecar_pid(base, &socket_address, &stderr_log).await;
        assert!(
            reaped,
            "must detect recycled desktop_pid via mismatched start time and reap verified sidecar orphan"
        );
        assert!(
            !pid_path.exists(),
            "stale sidecar PID file must be removed after reaping"
        );

        let exit_status = timeout(Duration::from_secs(2), waiter)
            .await
            .expect("sidecar waiter timed out")
            .expect("sidecar waiter join")
            .expect("sidecar child wait");
        assert!(!exit_status.success());
        assert!(!unix_pid_is_alive(sidecar_pid));

        let log_contents = std::fs::read_to_string(&stderr_log).unwrap_or_default();
        assert!(
            log_contents.contains("(pid-reused)"),
            "expected pid-reused audit entry in stderr log, got: {log_contents}"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cleanup_stale_sidecar_skips_when_desktop_pid_alive_with_matching_start_time_or_legacy()
    {
        use crate::local_runtime::{read_unix_process_start_time, unix_pid_is_alive};

        let temp = tempfile::tempdir().unwrap();
        let base = temp.path();
        let socket_address = base
            .join("run")
            .join("desktop-sidecar.sock")
            .to_string_lossy()
            .into_owned();
        let stderr_log = resolve_sidecar_stderr_log_path(base);
        let pid_path = resolve_sidecar_pid_path(base);

        let (mut sidecar_child, entry_script) =
            spawn_fake_sidecar_process(base, &socket_address).await;
        let sidecar_pid = sidecar_child.id().expect("sidecar pid");

        // Case 1: Matching desktop_started_at protects the active sidecar.
        let active_record = SidecarPidRecord {
            desktop_pid: std::process::id(),
            desktop_started_at: read_unix_process_start_time(std::process::id()),
            sidecar_pid,
            sidecar_started_at: read_unix_process_start_time(sidecar_pid),
            pgid: sidecar_pid,
            entry_script: entry_script.to_string_lossy().into_owned(),
            socket_address: socket_address.clone(),
            data_dir: base.to_string_lossy().into_owned(),
        };
        write_sidecar_pid_file(&pid_path, &active_record).expect("write active sidecar pid file");
        assert!(
            !cleanup_stale_sidecar_pid(base, &socket_address, &stderr_log).await,
            "must preserve live sidecar when desktop_pid is alive and start time matches"
        );
        assert!(pid_path.exists());
        assert!(unix_pid_is_alive(sidecar_pid));

        // Case 2: Legacy PID file without desktop_started_at also stays conservative.
        let legacy_record = SidecarPidRecord {
            desktop_started_at: None,
            sidecar_started_at: None,
            ..active_record
        };
        write_sidecar_pid_file(&pid_path, &legacy_record).expect("write legacy sidecar pid file");
        assert!(
            !cleanup_stale_sidecar_pid(base, &socket_address, &stderr_log).await,
            "must preserve live sidecar for legacy PID file without desktop_started_at"
        );
        assert!(pid_path.exists());
        assert!(unix_pid_is_alive(sidecar_pid));

        kill_process_group(sidecar_pid, 9);
        let _ = sidecar_child.kill().await;
        let _ = sidecar_child.wait().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cleanup_stale_sidecar_refuses_to_signal_when_sidecar_start_time_mismatches() {
        use crate::local_runtime::{read_unix_process_start_time, unix_pid_is_alive};

        let temp = tempfile::tempdir().unwrap();
        let base = temp.path();
        let socket_address = base
            .join("run")
            .join("desktop-sidecar.sock")
            .to_string_lossy()
            .into_owned();
        let stderr_log = resolve_sidecar_stderr_log_path(base);
        let pid_path = resolve_sidecar_pid_path(base);

        let (mut sidecar_child, entry_script) =
            spawn_fake_sidecar_process(base, &socket_address).await;
        let sidecar_pid = sidecar_child.id().expect("sidecar pid");
        let live_desktop_started_at =
            read_unix_process_start_time(std::process::id()).expect("desktop start time");
        let live_sidecar_started_at =
            read_unix_process_start_time(sidecar_pid).expect("sidecar start time");

        let mismatched_child_record = SidecarPidRecord {
            desktop_pid: std::process::id(),
            desktop_started_at: Some(format!("{live_desktop_started_at}-old-owner")),
            sidecar_pid,
            sidecar_started_at: Some(format!("{live_sidecar_started_at}-old-sidecar")),
            pgid: sidecar_pid,
            entry_script: entry_script.to_string_lossy().into_owned(),
            socket_address: socket_address.clone(),
            data_dir: base.to_string_lossy().into_owned(),
        };
        write_sidecar_pid_file(&pid_path, &mismatched_child_record)
            .expect("write mismatched sidecar pid file");

        assert!(
            !cleanup_stale_sidecar_pid(base, &socket_address, &stderr_log).await,
            "must refuse to signal live sidecar when sidecar_started_at mismatches"
        );
        assert!(!pid_path.exists(), "stale PID file must be removed");
        assert!(
            unix_pid_is_alive(sidecar_pid),
            "process with mismatched sidecar_started_at must remain alive"
        );

        kill_process_group(sidecar_pid, 9);
        let _ = sidecar_child.kill().await;
        let _ = sidecar_child.wait().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn atomic_pid_file_write_during_spawn_cleans_up_on_shutdown_and_leaves_no_temp_files() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path();
        let pid_path = resolve_sidecar_pid_path(base);
        let _ = crate::local_runtime::ensure_private_state_parent_dir(&pid_path);

        let lifecycle = SidecarLifecycleCoordinator::new();
        let mut written_pid: Option<u32> = None;

        // Simulate concurrent shutdown triggered right after spawn() writes the PID file inside spawn_fn.
        let spawn_result = lifecycle
            .spawn_and_register(
                || {
                    let spawned = Command::new("/bin/sh")
                        .args(["-c", "sleep 30"])
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .process_group(0)
                        .spawn()
                        .map_err(|e| e.to_string())?;
                    let pid = spawned.id().expect("spawned pid");
                    let record = SidecarPidRecord {
                        desktop_pid: std::process::id(),
                        desktop_started_at: crate::local_runtime::current_process_start_time(),
                        sidecar_pid: pid,
                        sidecar_started_at: crate::local_runtime::process_start_time_for_pid(pid),
                        pgid: pid,
                        entry_script: "/opt/leaf/ipc-transport.mjs".to_string(),
                        socket_address: base
                            .join("run/desktop-sidecar.sock")
                            .to_string_lossy()
                            .into_owned(),
                        data_dir: base.to_string_lossy().into_owned(),
                    };
                    write_sidecar_pid_file(&pid_path, &record).map_err(|e| e.to_string())?;
                    assert!(
                        pid_path.exists(),
                        "PID file must already exist atomically before spawn_fn returns"
                    );
                    written_pid = Some(pid);
                    // Trigger shutdown before `spawn_and_register` registers the child.
                    lifecycle.shutting_down.store(true, Ordering::SeqCst);
                    Ok(spawned)
                },
                Duration::from_millis(500),
            )
            .await
            .expect("spawn_and_register should succeed with Ok(None)");

        assert_eq!(spawn_result, None);
        if let Some(pid) = written_pid {
            remove_sidecar_pid_file_if_matches(&pid_path, Some(pid));
        }
        assert!(
            !pid_path.exists(),
            "PID file must be removed when concurrent shutdown rejects spawn"
        );
        let leftovers: Vec<_> = std::fs::read_dir(pid_path.parent().unwrap())
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        assert!(
            leftovers.is_empty(),
            "atomic write + cleanup must leave zero temp or pid files behind, found: {leftovers:?}"
        );
    }
}
