use super::*;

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
pub(super) async fn sweep_process_group_after_graceful_exit(pid: u32) {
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
pub(super) async fn terminate_child_process(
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
