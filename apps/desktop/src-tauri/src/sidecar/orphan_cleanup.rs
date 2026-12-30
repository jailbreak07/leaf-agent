use super::*;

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
