use super::*;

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
