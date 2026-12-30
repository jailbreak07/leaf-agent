use super::*;

#[test]
fn r69_restart_tracker_applies_bounded_exponential_backoff_and_trips_circuit_breaker() {
    let mut tracker = LocalRuntimeRestartTracker::new();
    let t0 = std::time::Instant::now();

    let expected_delays_ms = [500u64, 1_000, 2_000, 4_000, 8_000];
    for (idx, expected_ms) in expected_delays_ms.iter().enumerate() {
        let attempt = (idx + 1) as u32;
        let decision = tracker.record_failure_at(t0 + Duration::from_secs(idx as u64));
        assert_eq!(
            decision,
            RestartDecision::ScheduleRestart {
                attempt,
                max_attempts: LOCAL_RUNTIME_RESTART_MAX_ATTEMPTS,
                delay: Duration::from_millis(*expected_ms),
            }
        );
        // A short-lived ready period (< 30s) must NOT reset consecutive_failures
        tracker.record_ready_at(t0 + Duration::from_secs(idx as u64));
    }

    // Next failure after max_attempts must trip the circuit breaker
    let tripped = tracker.record_failure_at(t0 + Duration::from_secs(10));
    assert_eq!(
        tripped,
        RestartDecision::CircuitOpen {
            attempts: LOCAL_RUNTIME_RESTART_MAX_ATTEMPTS,
            max_attempts: LOCAL_RUNTIME_RESTART_MAX_ATTEMPTS,
        }
    );

    // Manual retry reset clears circuit breaker and consecutive failure counter
    tracker.reset();
    assert_eq!(tracker.consecutive_failures(), 0);

    // Verify backoff capping with custom config
    let mut capped =
        LocalRuntimeRestartTracker::with_config(1_000, 3_000, 4, Duration::from_secs(30));
    assert_eq!(
        capped.record_failure_at(t0),
        RestartDecision::ScheduleRestart {
            attempt: 1,
            max_attempts: 4,
            delay: Duration::from_millis(1_000),
        }
    );
    assert_eq!(
        capped.record_failure_at(t0 + Duration::from_secs(1)),
        RestartDecision::ScheduleRestart {
            attempt: 2,
            max_attempts: 4,
            delay: Duration::from_millis(2_000),
        }
    );
    assert_eq!(
        capped.record_failure_at(t0 + Duration::from_secs(2)),
        RestartDecision::ScheduleRestart {
            attempt: 3,
            max_attempts: 4,
            delay: Duration::from_millis(3_000),
        }
    );

    // Stable uptime >= 30s resets backoff & failure counter cleanly
    capped.record_ready_at(t0 + Duration::from_secs(5));
    assert_eq!(
        capped.record_failure_at(t0 + Duration::from_secs(35)),
        RestartDecision::ScheduleRestart {
            attempt: 1,
            max_attempts: 4,
            delay: Duration::from_millis(1_000),
        }
    );

    // Immediate trip_circuit opens breaker on non-retryable fatal errors
    assert_eq!(
        capped.trip_circuit(),
        RestartDecision::CircuitOpen {
            attempts: 1,
            max_attempts: 4,
        }
    );
}

#[test]
fn r69_non_retryable_boot_errors_are_classified_distinctly() {
    for fatal in ["node_missing", "node_too_old", "runtime_missing"] {
        assert!(
            is_non_retryable_boot_error(Some(fatal)),
            "{fatal} must be non-retryable"
        );
    }
    for transient in [
        Some("boot_failed"),
        Some("boot_timeout"),
        Some("port_in_use"),
        Some("ipc_in_use"),
        Some("sidecar_handoff_failed"),
        Some("runtime_crashed"),
        None,
    ] {
        assert!(
            !is_non_retryable_boot_error(transient),
            "{transient:?} must remain retryable"
        );
    }
}

#[test]
fn r69_tray_status_and_runtime_exited_payload_reflect_restarting_and_circuit_open_states() {
    let (restarting_label, restarting_tip) =
        format_local_runtime_tray_status("crashed", true, 2, 5, false)
            .expect("restarting tray status");
    assert!(restarting_label.contains("2/5"));
    assert!(restarting_tip.contains("自动重启"));

    let (open_label, open_tip) = format_local_runtime_tray_status("crashed", false, 5, 5, true)
        .expect("circuit-open tray status");
    assert!(open_label.contains("5/5"));
    assert!(open_label.contains("已停止"));
    assert!(open_tip.contains("熔断"));

    let (ready_label, _) =
        format_local_runtime_tray_status("ready", false, 0, 5, false).expect("ready status");
    assert!(ready_label.contains("运行中"));

    let base_crashed = super::handoff_tests::make_test_boot_status("crashed", None, 7);
    let retrying = annotate_status_for_restart(
        base_crashed.clone(),
        &RestartDecision::ScheduleRestart {
            attempt: 2,
            max_attempts: 5,
            delay: Duration::from_millis(1_000),
        },
    );
    let retrying_payload = build_runtime_exited_event_payload(&retrying, Some(137), true);
    assert_eq!(retrying.auto_restarting, Some(true));
    assert_eq!(retrying_payload["phase"], "crashed");
    assert_eq!(retrying_payload["generation"], 7);
    assert_eq!(retrying_payload["launchGeneration"], 7);
    assert_eq!(retrying_payload["exitCode"], 137);
    assert_eq!(retrying_payload["autoRestarting"], true);
    assert_eq!(retrying_payload["circuitOpen"], false);
    assert_eq!(retrying_payload["restartAttempt"], 2);
    assert_eq!(retrying_payload["maxRestartAttempts"], 5);
    assert_eq!(retrying_payload["nextRetryDelayMs"], 1_000);
    assert_eq!(retrying_payload["canRestart"], false);
    let retrying_detail = retrying_payload["detail"].as_str().unwrap_or("");
    assert!(retrying_detail.contains("第 2/5 次"));
    assert!(!retrying_detail.contains("请点击一键重启恢复"));
    assert!(!retrying_detail.contains(" / "));

    let exhausted = annotate_status_for_restart(
        base_crashed,
        &RestartDecision::CircuitOpen {
            attempts: 5,
            max_attempts: 5,
        },
    );
    let exhausted_payload = build_runtime_exited_event_payload(&exhausted, Some(1), false);
    assert_eq!(exhausted.auto_restarting, Some(false));
    assert_eq!(exhausted_payload["phase"], "crashed");
    assert_eq!(exhausted_payload["errorCode"], "runtime_restart_exhausted");
    assert_eq!(exhausted_payload["autoRestarting"], false);
    assert_eq!(exhausted_payload["circuitOpen"], true);
    assert_eq!(exhausted_payload["restartAttempt"], 5);
    assert_eq!(exhausted_payload["maxRestartAttempts"], 5);
    assert!(exhausted_payload["nextRetryDelayMs"].is_null());
    assert_eq!(exhausted_payload["canRestart"], true);
    let exhausted_detail = exhausted_payload["detail"].as_str().unwrap_or("");
    assert!(!exhausted_detail.contains(" / "));
}

#[test]
fn startup_timeout_is_relaxed_on_windows_and_macos_and_preserved_on_linux() {
    #[cfg(target_os = "windows")]
    assert_eq!(LOCAL_RUNTIME_STARTUP_TIMEOUT_MS, 60_000);
    #[cfg(target_os = "macos")]
    assert_eq!(LOCAL_RUNTIME_STARTUP_TIMEOUT_MS, 45_000);
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    assert_eq!(LOCAL_RUNTIME_STARTUP_TIMEOUT_MS, 25_000);
}

#[tokio::test]
async fn bounded_shutdown_grace_exceeds_inline_shutdown_budget() {
    assert_eq!(
        compute_bounded_shutdown_grace(Duration::from_millis(0)),
        Duration::from_millis(0)
    );
    assert_eq!(
        compute_bounded_shutdown_grace(Duration::from_millis(4_000)),
        Duration::from_millis(3_500)
    );
    assert_eq!(
        compute_bounded_shutdown_grace(Duration::from_millis(10_000)),
        Duration::from_millis(5_500)
    );
    assert_eq!(LOCAL_RUNTIME_SHUTDOWN_TIMEOUT_MS, 5_000);
    assert_eq!(LOCAL_RUNTIME_GRACEFUL_EXIT_TIMEOUT_MS, 5_500);
    const _: () =
        assert!(LOCAL_RUNTIME_GRACEFUL_EXIT_TIMEOUT_MS > LOCAL_RUNTIME_SHUTDOWN_TIMEOUT_MS);

    // Verify a child that needs ~700ms to drain requests and checkpoint SQLite WAL on SIGTERM
    // exits gracefully within the host's 3500ms window instead of being SIGKILLed early.
    #[cfg(unix)]
    {
        let tmp = tempfile::tempdir().expect("create tempdir");
        let marker = tmp.path().join("wal-checkpoint-done");
        let script = format!(
            "trap 'sleep 0.7; echo ok > \"{}\"; exit 0' TERM; while :; do sleep 0.05; done",
            marker.display()
        );
        let lifecycle = SidecarLifecycleCoordinator::new();
        let _pid = lifecycle
            .spawn_and_register(
                || {
                    let mut cmd = Command::new("sh");
                    cmd.arg("-c").arg(&script);
                    cmd.process_group(0);
                    cmd.stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null());
                    cmd.kill_on_drop(true).spawn().map_err(|e| e.to_string())
                },
                Duration::from_millis(500),
            )
            .await
            .expect("spawn trap child")
            .expect("trap child pid");
        tokio::time::sleep(Duration::from_millis(80)).await;

        let total_budget = Duration::from_millis(4_000);
        let grace = compute_bounded_shutdown_grace(total_budget);
        let outcome = timeout(total_budget, lifecycle.shutdown(grace, async {}))
            .await
            .expect("shutdown must finish within total_budget");
        assert_eq!(outcome, TeardownState::Completed);
        assert!(
            marker.exists(),
            "child must have time to finish graceful drain/checkpoint before exit"
        );
    }
}

#[test]
fn r83_local_runtime_rolling_log_pool_rotates_and_caps_backups() {
    assert_eq!(LOCAL_RUNTIME_LOG_MAX_BYTES, 5 * 1024 * 1024);
    assert_eq!(LOCAL_RUNTIME_LOG_MAX_BACKUPS, 3);

    let tmp = tempfile::tempdir().expect("create tempdir");
    let log_path = resolve_local_runtime_log_path(tmp.path());
    let pool = RollingLogPool::new(20, 3);
    for i in 1..=6 {
        pool.append(&log_path, &format!("line-0000{i}"));
    }

    let rotated = |idx: usize| {
        let mut os = log_path.as_os_str().to_os_string();
        os.push(format!(".{idx}"));
        PathBuf::from(os)
    };

    assert!(std::fs::read_to_string(&log_path)
        .expect("active log")
        .contains("line-00006"));
    assert!(std::fs::read_to_string(rotated(1))
        .expect("backup .1")
        .contains("line-00005"));
    assert!(std::fs::read_to_string(rotated(2))
        .expect("backup .2")
        .contains("line-00004"));
    assert!(std::fs::read_to_string(rotated(3))
        .expect("backup .3")
        .contains("line-00003"));
    assert!(
        !rotated(4).exists(),
        "backups beyond LOCAL_RUNTIME_LOG_MAX_BACKUPS (3) must be pruned"
    );
}
