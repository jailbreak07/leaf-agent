use super::*;

pub(super) fn make_test_boot_status(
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
            WatcherProbeResult::StillAlive => tokio::time::sleep(Duration::from_millis(25)).await,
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
        other => {
            panic!("expected CrashedBeforeReady when child died before ready commit, got {other:?}")
        }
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
            WatcherProbeResult::StillAlive => tokio::time::sleep(Duration::from_millis(25)).await,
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
    let state =
        LocalRuntimeStateCoordinator::new(lifecycle, make_test_boot_status("starting", None, 0));
    let generation = state.begin_launch().await;
    state
        .begin_gateway_handoff(generation, "https://gateway.example.com")
        .await
        .expect("remote gateway handoff");
    state.claim_handoff_failure_generation(generation).await;
    assert_eq!(state.allowed_gateway_url(), None);
    assert_eq!(state.recovery_gateway_url(), None);
}
