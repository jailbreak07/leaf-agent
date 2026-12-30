use super::*;

pub(super) enum RuntimeLaunch {
    Startup(tokio::sync::oneshot::Receiver<()>),
    Retry,
    AutoRestart { attempt: u32, max_attempts: u32 },
}

pub(super) enum LaunchAttemptOutcome {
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
    pub(super) async fn await_handoff(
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

/// A live Console recovers via boot-status. Navigating it would discard the
/// renderer (including unsaved input) and reset the native download streams.
pub(super) fn gateway_navigation_target(current: Option<&Url>, mut gateway: Url) -> Option<Url> {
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

    pub(super) fn record_tracked_pid(&self, pid_path: PathBuf, pid: u32) {
        self.state.record_tracked_pid(pid_path, pid);
    }

    pub(super) fn cleanup_tracked_pid_file(&self) {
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

    pub(super) fn record_runtime_ready(self: &Arc<Self>, ready_status: &LocalRuntimeBootStatus) {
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

    pub(super) fn update_status(&self, next: LocalRuntimeBootStatus) {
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

    pub(super) fn handle_unexpected_runtime_crash(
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

    pub(super) async fn handoff_gateway_to_sidecar(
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

    pub(super) fn navigate_main_window_to_gateway(&self, gateway_url: &str) {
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
