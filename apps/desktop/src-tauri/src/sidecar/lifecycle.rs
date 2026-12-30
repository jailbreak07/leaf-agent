use super::*;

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
    pub(super) shutting_down: AtomicBool,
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
