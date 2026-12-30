use super::*;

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
