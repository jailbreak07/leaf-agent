use super::*;

#[cfg(target_os = "linux")]
pub(super) fn launch_pending_linux_upgrade(app: &tauri::AppHandle, guard: &QuitGuardState) {
    use std::process::{Command, Stdio};

    let binary = std::path::Path::new("/usr/bin/leaf-desktop");
    let graphical = has_linux_graphical_session_env(
        std::env::var("DISPLAY").ok().as_deref(),
        std::env::var("WAYLAND_DISPLAY").ok().as_deref(),
    );
    if !guard.take_linux_relaunch(graphical, binary.is_file()) {
        return;
    }

    // Tauri normally releases the session bus name *after* RunEvent::Exit.
    // A fast replacement would otherwise forward to this dying process.
    tauri_plugin_single_instance::destroy(app);
    if let Err(err) = Command::new(binary)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        eprintln!("[leaf-desktop] failed to launch upgraded package: {err}");
    }
}

#[derive(Debug, Default)]
struct PackageUpgradeDrainState {
    generation: u64,
    active_generation: Option<u64>,
}

/// Tracks confirmed package-upgrade drain watchers (e.g. Linux
/// `leaf_desktop_restart_after_upgrade`) with monotonic generations so cancel,
/// force-quit, superseding signals, or timeout always clean up and never leave
/// the desktop host permanently frozen in `update_drain`.
#[derive(Debug, Default)]
pub struct PackageUpgradeDrainCoordinator {
    state: Mutex<PackageUpgradeDrainState>,
}

impl PackageUpgradeDrainCoordinator {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn begin_drain(&self) -> u64 {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.generation = guard.generation.saturating_add(1);
        let generation = guard.generation;
        guard.active_generation = Some(generation);
        generation
    }

    pub fn is_active_for(&self, generation: u64) -> bool {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.active_generation == Some(generation)
    }

    pub fn clear_if_generation(&self, generation: u64) -> bool {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.active_generation == Some(generation) {
            guard.active_generation = None;
            true
        } else {
            false
        }
    }

    pub fn cancel(&self) -> bool {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.active_generation.take().is_some()
    }

    pub fn mark_completed(&self) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.active_generation = None;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum UpgradeDrainWatchOutcome {
    Drained,
    TimedOut,
    Cancelled,
}

pub(super) async fn poll_package_upgrade_drain_until_idle<P, PFut, S, SFut, G>(
    coordinator: &PackageUpgradeDrainCoordinator,
    generation: u64,
    max_polls: usize,
    mut still_pending: G,
    mut poll_tasks: P,
    mut sleep_tick: S,
) -> UpgradeDrainWatchOutcome
where
    G: FnMut() -> bool,
    P: FnMut() -> PFut,
    PFut: std::future::Future<Output = ActiveTaskState>,
    S: FnMut() -> SFut,
    SFut: std::future::Future<Output = ()>,
{
    for _ in 0..max_polls {
        sleep_tick().await;
        if !coordinator.is_active_for(generation) || !still_pending() {
            return UpgradeDrainWatchOutcome::Cancelled;
        }
        let live = poll_tasks().await;
        if !coordinator.is_active_for(generation) || !still_pending() {
            return UpgradeDrainWatchOutcome::Cancelled;
        }
        if live == ActiveTaskState::Known(0) {
            return if coordinator.clear_if_generation(generation) {
                UpgradeDrainWatchOutcome::Drained
            } else {
                UpgradeDrainWatchOutcome::Cancelled
            };
        }
    }
    if coordinator.clear_if_generation(generation) {
        UpgradeDrainWatchOutcome::TimedOut
    } else {
        UpgradeDrainWatchOutcome::Cancelled
    }
}

pub(super) fn spawn_package_upgrade_drain_watcher(
    app_handle: tauri::AppHandle,
    sidecar: Arc<SidecarSupervisor>,
    local_runtime: Arc<LocalRuntimeManager>,
    quit_guard: Arc<QuitGuardState>,
    package_upgrade: Arc<PackageUpgradeDrainCoordinator>,
    generation: u64,
) {
    let max_polls = ((PACKAGE_UPGRADE_DRAIN_TIMEOUT_SECS * 1_000)
        / PACKAGE_UPGRADE_DRAIN_POLL_INTERVAL_MS)
        .max(1) as usize;
    tauri::async_runtime::spawn(async move {
        let outcome = poll_package_upgrade_drain_until_idle(
            &package_upgrade,
            generation,
            max_polls,
            || quit_guard.upgrade_pending() && !sidecar.is_shutting_down(),
            || sidecar.query_live_active_tasks(QUIT_STATUS_POLL_TIMEOUT_MS),
            || {
                tokio::time::sleep(Duration::from_millis(
                    PACKAGE_UPGRADE_DRAIN_POLL_INTERVAL_MS,
                ))
            },
        )
        .await;
        match outcome {
            UpgradeDrainWatchOutcome::Drained => {
                quit_guard.reset();
                refresh_quit_menu(&app_handle);
                eprintln!(
                    "[leaf-desktop] active tasks drained during package upgrade; running bounded shutdown and relaunch"
                );
                cleanup_webview_downloads(&app_handle);
                shutdown_services_bounded(&sidecar, &local_runtime).await;
                app_handle.exit(0);
                tokio::time::sleep(Duration::from_millis(EXIT_FALLBACK_PROCESS_EXIT_WAIT_MS)).await;
                cleanup_webview_downloads(&app_handle);
                std::process::exit(0);
            }
            UpgradeDrainWatchOutcome::TimedOut => {
                eprintln!(
                    "[leaf-desktop] package-upgrade drain timed out while tasks remained active; cancelling update drain"
                );
                sidecar.cancel_update_drain().await;
            }
            UpgradeDrainWatchOutcome::Cancelled => {}
        }
    });
}

pub(super) fn emit_pending_upgrade(app: &tauri::AppHandle, guard: &QuitGuardState) {
    if guard.upgrade_pending() {
        let _ = app.emit("leaf-desktop://upgrade-pending", true);
    }
}

// Both the installer signal and a later restart click need a fresh task
// count. Neither can confirm a previous quit on the user's behalf.
pub(super) async fn defer_upgrade_shutdown_if_busy(
    app: &tauri::AppHandle,
    sidecar: &SidecarSupervisor,
    source: &str,
) -> bool {
    let live = sidecar
        .query_live_active_tasks(QUIT_STATUS_POLL_TIMEOUT_MS)
        .await;
    let decision = QuitDecision::for_tasks(live);
    apply_quit_confirmation_decision(app, source, decision)
}

pub(super) async fn defer_upgrade_if_busy(
    app: &tauri::AppHandle,
    sidecar: &SidecarSupervisor,
    guard: &QuitGuardState,
) -> bool {
    if !defer_upgrade_shutdown_if_busy(app, sidecar, "package_upgrade").await {
        return false;
    }
    emit_pending_upgrade(app, guard);
    true
}
