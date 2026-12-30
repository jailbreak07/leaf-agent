use super::*;

#[cfg(unix)]
pub(super) fn install_unix_signal_shutdown_handler(
    app_handle: tauri::AppHandle,
    sidecar: Arc<SidecarSupervisor>,
    local_runtime: Arc<LocalRuntimeManager>,
    #[cfg_attr(not(target_os = "linux"), allow(unused_variables))] quit_guard: Arc<QuitGuardState>,
    #[cfg_attr(not(target_os = "linux"), allow(unused_variables))] package_upgrade: Arc<
        PackageUpgradeDrainCoordinator,
    >,
) {
    tauri::async_runtime::spawn(async move {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = match signal(SignalKind::terminate()) {
            Ok(s) => s,
            Err(err) => {
                eprintln!("[leaf-desktop] warning: could not install SIGTERM handler: {err}");
                return;
            }
        };
        let mut sigint = match signal(SignalKind::interrupt()) {
            Ok(s) => s,
            Err(err) => {
                eprintln!("[leaf-desktop] warning: could not install SIGINT handler: {err}");
                return;
            }
        };
        #[cfg(target_os = "linux")]
        let mut sigusr1 = match signal(SignalKind::user_defined1()) {
            Ok(s) => Some(s),
            Err(err) => {
                eprintln!("[leaf-desktop] warning: could not install SIGUSR1 handler: {err}");
                None
            }
        };

        #[cfg(target_os = "linux")]
        let sig_name = loop {
            tokio::select! {
                _ = sigterm.recv() => {
                    // prerm remove/purge can follow a previously deferred upgrade.
                    quit_guard.set_linux_relaunch(false);
                    let _ = package_upgrade.cancel();
                    break "SIGTERM";
                }
                _ = sigint.recv() => {
                    quit_guard.set_linux_relaunch(false);
                    let _ = package_upgrade.cancel();
                    break "SIGINT";
                }
                Some(_) = async {
                    match sigusr1.as_mut() {
                        Some(s) => s.recv().await,
                        None => std::future::pending().await,
                    }
                } => {
                    quit_guard.set_linux_relaunch(true);
                    let initial_tasks = sidecar
                        .query_live_active_tasks(QUIT_STATUS_POLL_TIMEOUT_MS)
                        .await;
                    if initial_tasks == ActiveTaskState::Known(0) {
                        // Engage update_drain only for the final quiescent idle cutover,
                        // and release immediately if a task raced in before exit.
                        sidecar.begin_update_drain().await;
                        if defer_upgrade_if_busy(&app_handle, &sidecar, &quit_guard).await {
                            sidecar.cancel_update_drain().await;
                            eprintln!(
                                "[leaf-desktop] deferred package-upgrade shutdown on SIGUSR1 because active tasks started during idle cutover"
                            );
                            continue;
                        }
                        package_upgrade.mark_completed();
                        break "SIGUSR1 (package upgrade, idle)";
                    }
                    // Do not hold update_drain while merely showing the interactive prompt;
                    // active multi-step tasks keep running until the user confirms restart.
                    let decision = QuitDecision::for_tasks(initial_tasks);
                    if apply_quit_confirmation_decision(&app_handle, "package_upgrade", decision) {
                        emit_pending_upgrade(&app_handle, &quit_guard);
                        eprintln!(
                            "[leaf-desktop] deferred package-upgrade shutdown on SIGUSR1 because active tasks are running or unconfirmed"
                        );
                        continue;
                    }
                    sidecar.begin_update_drain().await;
                    package_upgrade.mark_completed();
                    break "SIGUSR1 (package upgrade, idle)";
                }
            }
        };
        #[cfg(not(target_os = "linux"))]
        let sig_name = tokio::select! {
            _ = sigterm.recv() => "SIGTERM",
            _ = sigint.recv() => "SIGINT",
        };
        eprintln!(
            "[leaf-desktop] received {sig_name}; running bounded shutdown for sidecar and local runtime"
        );
        cleanup_webview_downloads(&app_handle);
        shutdown_services_bounded(&sidecar, &local_runtime).await;
        app_handle.exit(0);
        // Allow RunEvent::Exit to drain services (up to EXIT_SHUTDOWN_MAX_BLOCK_MS) and launch
        // any pending Linux/macOS upgrade replacement before the process-exit safety net fires.
        tokio::time::sleep(Duration::from_millis(EXIT_FALLBACK_PROCESS_EXIT_WAIT_MS)).await;
        cleanup_webview_downloads(&app_handle);
        std::process::exit(0);
    });
}

pub(super) fn apply_quit_confirmation_decision(
    app_handle: &tauri::AppHandle,
    source: &str,
    decision: QuitDecision,
) -> bool {
    match decision {
        QuitDecision::Proceed => false,
        QuitDecision::NeedsConfirmation { active_task_count } => {
            show_and_focus_main_window(app_handle);
            let message = format_quit_confirmation_message(decision, source).unwrap_or_default();
            let _ = app_handle.emit(
                QUIT_CONFIRMATION_EVENT_CHANNEL,
                json!({
                    "activeTaskCount": active_task_count,
                    "unknown": false,
                    "source": source,
                    "message": message,
                }),
            );
            true
        }
        QuitDecision::NeedsConfirmationUnknown => {
            show_and_focus_main_window(app_handle);
            let message = format_quit_confirmation_message(decision, source).unwrap_or_default();
            let _ = app_handle.emit(
                QUIT_CONFIRMATION_EVENT_CHANNEL,
                json!({
                    "activeTaskCount": Value::Null,
                    "unknown": true,
                    "source": source,
                    "message": message,
                }),
            );
            true
        }
    }
}

// A disconnected sidecar alone cannot establish that the runtime is idle. A
// Gateway may already be serving work while its handoff is still in progress.
pub(super) fn can_skip_user_quit_probe(
    phase: &str,
    gateway_bound: bool,
    cached_tasks: usize,
    sidecar_connected: bool,
) -> bool {
    matches!(phase, "starting" | "error" | "crashed")
        && !gateway_bound
        && cached_tasks == 0
        && !sidecar_connected
}

pub(super) async fn emit_quit_confirmation_if_needed(
    app_handle: &tauri::AppHandle,
    source: &str,
) -> bool {
    let Some(state) = app_handle.try_state::<AppState>() else {
        return false;
    };
    let connected = state.sidecar.is_connected().await;
    let boot = state.local_runtime.status();
    let live_state = if can_skip_user_quit_probe(
        &boot.phase,
        boot.gateway_url.is_some() || state.local_runtime.allowed_gateway_url().is_some(),
        state.sidecar.active_task_count(),
        connected,
    ) {
        ActiveTaskState::Known(0)
    } else {
        state
            .sidecar
            .query_live_active_tasks(QUIT_STATUS_POLL_TIMEOUT_MS)
            .await
    };
    let decision = state.quit_guard.evaluate_quit_state(app_handle, live_state);
    apply_quit_confirmation_decision(app_handle, source, decision)
}

pub(super) fn main_window_close_effect(
    tray_available: bool,
    outcome: Option<&Value>,
) -> WindowCloseEffect {
    if outcome
        .and_then(|v| v.get("shouldExitProcess"))
        .and_then(Value::as_bool)
        == Some(true)
    {
        return WindowCloseEffect::Quit;
    }
    let hide_on_close = outcome.and_then(|v| {
        v.pointer("/state/hideOnClose")
            .and_then(Value::as_bool)
            .or_else(|| v.get("hidden").and_then(Value::as_bool))
    });
    // Only hide on a confirmed preference. A missing reply still goes through
    // the normal quit guard instead of leaving the intercepted close inert.
    match tray_and_hotkeys::resolve_window_close_effect(tray_available, hide_on_close) {
        WindowCloseEffect::Unknown => WindowCloseEffect::Quit,
        effect => effect,
    }
}

pub(super) async fn handle_main_window_close(window: tauri::Window) {
    let app = window.app_handle();
    let state = app.state::<AppState>();
    let outcome = if !state.tray_available {
        None
    } else {
        state
            .sidecar
            .invoke("sidecar.window_close_requested", None)
            .await
            .ok()
    };
    if main_window_close_effect(state.tray_available, outcome.as_ref()) == WindowCloseEffect::Hide {
        let _ = window.hide();
        return;
    }
    if !emit_quit_confirmation_if_needed(app, "window_close").await {
        shutdown_services_bounded(&state.sidecar, &state.local_runtime).await;
        // Exit the entire app, including any viewer-* windows. The explicit
        // exit code identifies this checked request without a sticky approval.
        app.exit(0);
    }
}

pub(super) async fn shutdown_services_bounded(
    sidecar: &SidecarSupervisor,
    local_runtime: &LocalRuntimeManager,
) {
    clear_webview_boot_inflight_marker();
    let budget = Duration::from_millis(EXIT_SHUTDOWN_MAX_BLOCK_MS);
    tokio::join!(
        sidecar.shutdown_bounded(budget),
        local_runtime.shutdown_bounded(budget),
    );
}

pub(super) fn shutdown_services(sidecar: &SidecarSupervisor, local_runtime: &LocalRuntimeManager) {
    tauri::async_runtime::block_on(shutdown_services_bounded(sidecar, local_runtime));
}
