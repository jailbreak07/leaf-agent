use super::*;

#[cfg(unix)]
#[tokio::test]
async fn cleanup_stale_local_runtime_escalates_to_sigkill_and_sweeps_process_group_descendants() {
    let base = std::env::temp_dir().join(format!(
        "leaf-rust-reap-sigkill-pgid-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&base);
    let log_path = resolve_local_runtime_log_path(&base);
    let pid_path = resolve_local_runtime_pid_path(&base);
    let descendant_pid_file = base.join("descendant.pid");

    let bin_dir = base.join("fake-runtime").join("bin");
    std::fs::create_dir_all(&bin_dir).expect("mkdir fake runtime bin");
    let fake_node = bin_dir.join("node");
    std::os::unix::fs::symlink("/bin/sh", &fake_node).expect("symlink fake node -> /bin/sh");
    let entry_script = bin_dir.join("leaf.mjs");
    // Trap SIGTERM in both leader and background descendant so only SIGKILL to `-pgid` can reap them.
    let script = format!(
        "trap '' TERM\n/bin/sh -c 'trap \"\" TERM; sleep 30' &\necho $! > '{}'\nwhile :; do sleep 1; done\n",
        descendant_pid_file.display()
    );
    std::fs::write(&entry_script, script).expect("write sigterm-ignoring fake leaf.mjs");

    let mut child = Command::new(&fake_node)
        .arg(&entry_script)
        .args([
            "up",
            "--mode",
            "local",
            "--process-model",
            "inline",
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--json",
        ])
        .env("LEAF_DATA_DIR", &base)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .expect("spawn sigterm-ignoring fake leaf runtime");
    let runtime_pid = child.id().expect("runtime pid");

    // Wait deterministically for the background descendant PID file to be written.
    let mut descendant_pid = 0u32;
    for _ in 0..80 {
        if let Ok(raw) = std::fs::read_to_string(&descendant_pid_file) {
            if let Ok(parsed) = raw.trim().parse::<u32>() {
                if parsed > 1 && unix_pid_is_alive(parsed) {
                    descendant_pid = parsed;
                    break;
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert!(
        descendant_pid > 1,
        "descendant process must be alive in orphan process group"
    );

    let dead_desktop_pid = super::pid_tests::allocate_confirmed_dead_pid().await;
    let orphan_record = LocalRuntimePidRecord {
        desktop_pid: dead_desktop_pid,
        desktop_started_at: None,
        runtime_pid,
        runtime_started_at: None,
        pgid: runtime_pid,
        entry_script: entry_script.to_string_lossy().into_owned(),
        data_dir: base.to_string_lossy().into_owned(),
    };
    write_local_runtime_pid_file(&pid_path, &orphan_record).expect("write orphan pid file");

    let waiter = tokio::spawn(async move { child.wait().await });
    let reaped = cleanup_stale_local_runtime_pid(&base, &log_path).await;
    assert!(
        reaped,
        "must escalate to SIGKILL and reap SIGTERM-ignoring orphan"
    );
    assert!(
        !pid_path.exists(),
        "stale PID file must be removed after SIGKILL escalation"
    );

    let exit_status = timeout(Duration::from_secs(2), waiter)
        .await
        .expect("waiter timed out")
        .expect("waiter join")
        .expect("child wait");
    assert!(!exit_status.success());
    assert!(
        !unix_pid_is_alive(runtime_pid),
        "orphan leader must be dead"
    );
    assert!(
        !unix_pid_is_alive(descendant_pid),
        "orphan process-group descendant pid={descendant_pid} must also be swept"
    );
    assert!(!crate::sidecar::process_group_is_alive(runtime_pid));

    let log_contents = std::fs::read_to_string(&log_path).unwrap_or_default();
    assert!(
        log_contents.contains("ignored SIGTERM; escalating to SIGKILL"),
        "expected SIGKILL escalation audit entry in log, got: {log_contents}"
    );

    let _ = std::fs::remove_dir_all(&base);
}

#[cfg(unix)]
#[tokio::test]
async fn cleanup_stale_local_runtime_purges_corrupt_dangerous_or_dead_pid_files_without_signaling()
{
    let base = std::env::temp_dir().join(format!(
        "leaf-rust-reap-corrupt-edge-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&base);
    let log_path = resolve_local_runtime_log_path(&base);
    let pid_path = resolve_local_runtime_pid_path(&base);
    std::fs::create_dir_all(pid_path.parent().unwrap()).expect("mkdir pid parent");

    let dead_desktop_pid = super::pid_tests::allocate_confirmed_dead_pid().await;
    let dead_runtime_pid = super::pid_tests::allocate_confirmed_dead_pid().await;

    // 1. Corrupt / truncated JSON and dangerous low PIDs (0, 1) are rejected by parser and removed.
    for bad_payload in [
        "{truncated-json",
        r#"{"desktopPid":1,"runtimePid":9999,"pgid":9999,"entryScript":"/a/leaf.mjs","dataDir":"/tmp"}"#,
        r#"{"desktopPid":9999,"runtimePid":1,"pgid":1,"entryScript":"/a/leaf.mjs","dataDir":"/tmp"}"#,
        r#"{"desktopPid":0,"runtimePid":0,"pgid":0,"entryScript":"/a/leaf.mjs","dataDir":"/tmp"}"#,
    ] {
        std::fs::write(&pid_path, bad_payload).expect("write bad pid file");
        assert!(parse_local_runtime_pid_file(bad_payload).is_none());
        assert!(!cleanup_stale_local_runtime_pid(&base, &log_path).await);
        assert!(
            !pid_path.exists(),
            "invalid PID file must be unlinked: {bad_payload}"
        );
    }

    // 2. Self-PID reuse (`runtime_pid == std::process::id()`) must NEVER signal self and must unlink stale file.
    let self_reuse = LocalRuntimePidRecord {
        desktop_pid: dead_desktop_pid,
        desktop_started_at: None,
        runtime_pid: std::process::id(),
        runtime_started_at: None,
        pgid: std::process::id(),
        entry_script: "/opt/leaf/bin/leaf.mjs".to_string(),
        data_dir: base.to_string_lossy().into_owned(),
    };
    write_local_runtime_pid_file(&pid_path, &self_reuse).expect("write self-reuse pid file");
    assert!(!cleanup_stale_local_runtime_pid(&base, &log_path).await);
    assert!(!pid_path.exists());

    // 3. Both `desktop_pid` and `runtime_pid` already dead -> clean removal without error.
    let both_dead = LocalRuntimePidRecord {
        desktop_pid: dead_desktop_pid,
        desktop_started_at: None,
        runtime_pid: dead_runtime_pid,
        runtime_started_at: None,
        pgid: dead_runtime_pid,
        entry_script: "/opt/leaf/bin/leaf.mjs".to_string(),
        data_dir: base.to_string_lossy().into_owned(),
    };
    write_local_runtime_pid_file(&pid_path, &both_dead).expect("write dead runtime pid file");
    assert!(!cleanup_stale_local_runtime_pid(&base, &log_path).await);
    assert!(!pid_path.exists());

    // 4. Generation-fenced `remove_local_runtime_pid_file_if_matches` preserves a newer runtime PID.
    let active_new = LocalRuntimePidRecord {
        desktop_pid: std::process::id(),
        desktop_started_at: None,
        runtime_pid: 42_424,
        runtime_started_at: None,
        pgid: 42_424,
        entry_script: "/opt/leaf/bin/leaf.mjs".to_string(),
        data_dir: base.to_string_lossy().into_owned(),
    };
    write_local_runtime_pid_file(&pid_path, &active_new).expect("write newer runtime pid file");
    remove_local_runtime_pid_file_if_matches(&pid_path, Some(dead_runtime_pid));
    assert!(
        pid_path.exists(),
        "stale cleanup for an older PID must never delete a newer generation's PID file"
    );
    remove_local_runtime_pid_file_if_matches(&pid_path, Some(42_424));
    assert!(!pid_path.exists());

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn restart_tracker_and_tray_status_handle_exact_uptime_boundaries_and_abnormal_phase_flags() {
    let t0 = std::time::Instant::now();
    let mut tracker =
        LocalRuntimeRestartTracker::with_config(250, 2_000, 3, Duration::from_secs(30));

    // Failure #1 (250ms), becomes ready, crashes at 29,999ms (< 30s) -> does NOT reset, escalates to #2 (500ms)!
    assert_eq!(
        tracker.record_failure_at(t0),
        RestartDecision::ScheduleRestart {
            attempt: 1,
            max_attempts: 3,
            delay: Duration::from_millis(250),
        }
    );
    let ready_t1 = t0 + Duration::from_secs(1);
    tracker.record_ready_at(ready_t1);
    assert_eq!(
        tracker.record_failure_at(ready_t1 + Duration::from_millis(29_999)),
        RestartDecision::ScheduleRestart {
            attempt: 2,
            max_attempts: 3,
            delay: Duration::from_millis(500),
        }
    );

    // Becomes ready again, survives exact 30,000ms boundary -> resets back to attempt #1 (250ms)!
    let ready_t2 = t0 + Duration::from_secs(40);
    tracker.record_ready_at(ready_t2);
    assert_eq!(
        tracker.record_failure_at(ready_t2 + Duration::from_millis(30_000)),
        RestartDecision::ScheduleRestart {
            attempt: 1,
            max_attempts: 3,
            delay: Duration::from_millis(250),
        }
    );

    // Zero / inverted config clamps safely (`max_attempts = 0` trips circuit immediately; high attempts saturate shift).
    let mut zero_budget = LocalRuntimeRestartTracker::with_config(0, 0, 0, Duration::from_secs(10));
    assert_eq!(
        zero_budget.record_failure_at(t0),
        RestartDecision::CircuitOpen {
            attempts: 0,
            max_attempts: 0,
        }
    );

    let mut high_shift =
        LocalRuntimeRestartTracker::with_config(100, 1_500, 25, Duration::from_secs(10));
    for attempt in 1..=22 {
        let decision = high_shift.record_failure_at(t0 + Duration::from_millis(attempt as u64));
        if attempt >= 5 {
            assert_eq!(
                decision,
                RestartDecision::ScheduleRestart {
                    attempt,
                    max_attempts: 25,
                    delay: Duration::from_millis(1_500),
                }
            );
        }
    }

    // Abnormal tray status combinations:
    // - `circuit_open = true` MUST dominate even if `auto_restarting = true` or `phase = "ready"`.
    let (contradictory_label, contradictory_tip) =
        format_local_runtime_tray_status("ready", true, 5, 5, true)
            .expect("circuit_open must dominate contradictory flags");
    assert!(contradictory_label.contains("已停止"));
    assert!(!contradictory_label.contains("运行中"));
    assert!(contradictory_tip.contains("熔断"));

    // - Error phase without auto_restarting surfaces abnormal alert; transient boot/stop phases return None.
    let (err_label, _) =
        format_local_runtime_tray_status("error", false, 0, 5, false).expect("error status");
    assert!(err_label.contains("本地服务异常"));
    assert_eq!(
        format_local_runtime_tray_status("starting", false, 0, 5, false),
        None
    );
    assert_eq!(
        format_local_runtime_tray_status("stopping", false, 0, 5, false),
        None
    );
    assert_eq!(
        format_local_runtime_tray_status("", false, 0, 5, false),
        None
    );
}

#[test]
fn collect_local_runtime_candidates_excludes_manifest_dir_in_release() {
    let tmp = tempfile::tempdir().unwrap();
    let res_dir = tmp.path().join("res");
    let exe_dir = tmp.path().join("exe");
    std::fs::create_dir_all(&res_dir).unwrap();
    std::fs::create_dir_all(&exe_dir).unwrap();

    let release_candidates =
        collect_local_runtime_candidate_roots(Some(&res_dir), Some(&exe_dir), None, None);
    assert!(
        !release_candidates
            .iter()
            .any(|p| p.starts_with(env!("CARGO_MANIFEST_DIR"))),
        "Release candidate list must never embed CARGO_MANIFEST_DIR fallback paths"
    );
    assert!(
        resolve_local_runtime_paths_from_candidates(&release_candidates).is_none(),
        "Incomplete bundle in Release must fail closed with None instead of falling back to checkout"
    );
}

#[test]
fn linux_proc_stat_start_ticks_parses_comm_with_spaces_and_parens_and_rejects_zombies() {
    let normal = "238572 (bash) S 215196 238572 238572 34817 238572 4194304 160 0 0 0 0 0 0 0 20 0 1 0 126584739 7925760 864";
    assert_eq!(parse_linux_proc_stat_start_ticks(normal), Some(126_584_739));

    let tricky_comm = "4242 (Leaf (Desktop) v2) R 1 4242 4242 0 -1 4194304 10 0 0 0 1 2 0 0 20 0 4 0 987654321 1024 128";
    assert_eq!(
        parse_linux_proc_stat_start_ticks(tricky_comm),
        Some(987_654_321)
    );

    let zombie = "4242 (leaf-desktop) Z 1 4242 4242 0 -1 4194304 10 0 0 0 1 2 0 0 20 0 4 0 987654321 1024 128";
    assert_eq!(parse_linux_proc_stat_start_ticks(zombie), None);
    assert_eq!(parse_linux_proc_stat_start_ticks("4242 (broken"), None);
    assert_eq!(
        parse_linux_proc_stat_start_ticks("4242 (short) S 1 2 3"),
        None
    );

    assert_eq!(
        format_linux_start_fingerprint(Some("boot-uuid-1"), 42),
        "linux:boot-uuid-1:42"
    );
    assert_eq!(format_linux_start_fingerprint(None, 42), "linux:42");
}

#[test]
fn unix_ps_lstart_parser_normalizes_whitespace_and_rejects_headers() {
    assert_eq!(
        parse_unix_ps_lstart_output("  Tue Dec  3 05:10:19 2026\n"),
        Some("ps-lstart:Tue Dec 3 05:10:19 2026".to_string())
    );
    assert_eq!(parse_unix_ps_lstart_output(""), None);
    assert_eq!(parse_unix_ps_lstart_output("   \n\t "), None);
    assert_eq!(parse_unix_ps_lstart_output("STARTED\n"), None);
}

#[test]
fn unix_owner_and_child_start_time_classification_handles_reuse_match_and_legacy() {
    assert_eq!(
        classify_unix_owner_status(false, Some("linux:boot:100"), Some("linux:boot:100")),
        UnixOwnerStatus::Dead
    );
    assert_eq!(
        classify_unix_owner_status(true, Some("linux:boot:100"), Some("linux:boot:100")),
        UnixOwnerStatus::Alive
    );
    assert_eq!(
        classify_unix_owner_status(true, Some("linux:boot:100"), Some("linux:boot:200")),
        UnixOwnerStatus::PidReused
    );
    // Legacy PID file without desktopStartedAt stays conservative when PID is alive.
    assert_eq!(
        classify_unix_owner_status(true, None, Some("linux:boot:200")),
        UnixOwnerStatus::Alive
    );
    // Fail safe when process is alive but live start time is unreadable.
    assert_eq!(
        classify_unix_owner_status(true, Some("linux:boot:100"), None),
        UnixOwnerStatus::Alive
    );

    assert!(unix_child_start_time_matches(None, Some("linux:boot:100")));
    assert!(unix_child_start_time_matches(None, None));
    assert!(unix_child_start_time_matches(
        Some("linux:boot:100"),
        Some("linux:boot:100")
    ));
    assert!(!unix_child_start_time_matches(
        Some("linux:boot:100"),
        Some("linux:boot:999")
    ));
    assert!(!unix_child_start_time_matches(Some("linux:boot:100"), None));
}

#[test]
fn local_runtime_pid_record_deserializes_legacy_format_and_roundtrips_fingerprints() {
    let legacy = r#"{"desktopPid":1234,"runtimePid":5678,"pgid":5678,"entryScript":"/opt/leaf/leaf.mjs","dataDir":"/tmp/leaf"}"#;
    let parsed = parse_local_runtime_pid_file(legacy).expect("legacy pid file must parse");
    assert_eq!(parsed.desktop_started_at, None);
    assert_eq!(parsed.runtime_started_at, None);

    let with_fingerprints = LocalRuntimePidRecord {
        desktop_started_at: Some("linux:boot-a:111".to_string()),
        runtime_started_at: Some("linux:boot-a:222".to_string()),
        ..parsed
    };
    let encoded = serde_json::to_string(&with_fingerprints).expect("serialize");
    assert!(encoded.contains("\"desktopStartedAt\":\"linux:boot-a:111\""));
    assert!(encoded.contains("\"runtimeStartedAt\":\"linux:boot-a:222\""));
    assert_eq!(
        parse_local_runtime_pid_file(&encoded),
        Some(with_fingerprints)
    );
}

#[cfg(unix)]
#[tokio::test]
async fn cleanup_stale_local_runtime_reaps_orphan_when_desktop_pid_reused_with_mismatched_start_time(
) {
    let base =
        std::env::temp_dir().join(format!("leaf-rust-reap-pid-reuse-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let log_path = resolve_local_runtime_log_path(&base);
    let pid_path = resolve_local_runtime_pid_path(&base);

    let (mut runtime_child, entry_script) =
        super::pid_tests::spawn_fake_leaf_runtime_process(&base, Some(&base)).await;
    let runtime_pid = runtime_child.id().expect("runtime pid");
    let runtime_started_at =
        read_unix_process_start_time(runtime_pid).expect("read runtime start time");
    let live_desktop_started_at =
        read_unix_process_start_time(std::process::id()).expect("read desktop start time");
    let stale_desktop_started_at = format!("{live_desktop_started_at}-stale-previous-boot");

    let orphan_record = LocalRuntimePidRecord {
        desktop_pid: std::process::id(),
        desktop_started_at: Some(stale_desktop_started_at),
        runtime_pid,
        runtime_started_at: Some(runtime_started_at),
        pgid: runtime_pid,
        entry_script: entry_script.to_string_lossy().into_owned(),
        data_dir: base.to_string_lossy().into_owned(),
    };
    write_local_runtime_pid_file(&pid_path, &orphan_record).expect("write orphan pid file");

    let waiter = tokio::spawn(async move { runtime_child.wait().await });
    let reaped = cleanup_stale_local_runtime_pid(&base, &log_path).await;
    assert!(
        reaped,
        "must recognize recycled desktop_pid via mismatched start time and reap verified orphan"
    );
    assert!(
        !pid_path.exists(),
        "stale PID file must be removed after reaping"
    );

    let exit_status = timeout(Duration::from_secs(2), waiter)
        .await
        .expect("orphan child wait timed out")
        .expect("waiter task panicked")
        .expect("wait on orphan child failed");
    assert!(!exit_status.success());
    assert!(!unix_pid_is_alive(runtime_pid));

    let log_contents = std::fs::read_to_string(&log_path).unwrap_or_default();
    assert!(
        log_contents.contains("(pid-reused)"),
        "expected pid-reused audit reason in log, got: {log_contents}"
    );

    let _ = std::fs::remove_dir_all(&base);
}

#[cfg(unix)]
#[tokio::test]
async fn cleanup_stale_local_runtime_skips_when_desktop_pid_alive_with_matching_start_time() {
    let base = std::env::temp_dir().join(format!(
        "leaf-rust-reap-live-start-match-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&base);
    let log_path = resolve_local_runtime_log_path(&base);
    let pid_path = resolve_local_runtime_pid_path(&base);

    let (mut runtime_child, entry_script) =
        super::pid_tests::spawn_fake_leaf_runtime_process(&base, Some(&base)).await;
    let runtime_pid = runtime_child.id().expect("runtime pid");

    let active_record = LocalRuntimePidRecord {
        desktop_pid: std::process::id(),
        desktop_started_at: read_unix_process_start_time(std::process::id()),
        runtime_pid,
        runtime_started_at: read_unix_process_start_time(runtime_pid),
        pgid: runtime_pid,
        entry_script: entry_script.to_string_lossy().into_owned(),
        data_dir: base.to_string_lossy().into_owned(),
    };
    write_local_runtime_pid_file(&pid_path, &active_record).expect("write active pid file");

    let reaped = cleanup_stale_local_runtime_pid(&base, &log_path).await;
    assert!(
        !reaped,
        "must preserve live runtime when desktop_pid is alive and start time matches"
    );
    assert!(pid_path.exists(), "must preserve active instance PID file");
    assert!(unix_pid_is_alive(runtime_pid));

    crate::sidecar::kill_process_group(runtime_pid, 9);
    let _ = runtime_child.kill().await;
    let _ = runtime_child.wait().await;
    let _ = std::fs::remove_dir_all(&base);
}

#[cfg(unix)]
#[tokio::test]
async fn cleanup_stale_local_runtime_refuses_to_signal_when_runtime_start_time_mismatches() {
    let base = std::env::temp_dir().join(format!(
        "leaf-rust-reap-child-start-mismatch-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&base);
    let log_path = resolve_local_runtime_log_path(&base);
    let pid_path = resolve_local_runtime_pid_path(&base);

    let (mut runtime_child, entry_script) =
        super::pid_tests::spawn_fake_leaf_runtime_process(&base, Some(&base)).await;
    let runtime_pid = runtime_child.id().expect("runtime pid");
    let live_desktop_started_at =
        read_unix_process_start_time(std::process::id()).expect("read desktop start time");
    let live_runtime_started_at =
        read_unix_process_start_time(runtime_pid).expect("read runtime start time");

    let mismatched_child_record = LocalRuntimePidRecord {
        desktop_pid: std::process::id(),
        desktop_started_at: Some(format!("{live_desktop_started_at}-old-owner")),
        runtime_pid,
        runtime_started_at: Some(format!("{live_runtime_started_at}-old-runtime")),
        pgid: runtime_pid,
        entry_script: entry_script.to_string_lossy().into_owned(),
        data_dir: base.to_string_lossy().into_owned(),
    };
    write_local_runtime_pid_file(&pid_path, &mismatched_child_record)
        .expect("write mismatched child pid file");

    let reaped = cleanup_stale_local_runtime_pid(&base, &log_path).await;
    assert!(
        !reaped,
        "must refuse to signal live child when runtime_started_at mismatches"
    );
    assert!(!pid_path.exists(), "stale PID file must be removed");
    assert!(
        unix_pid_is_alive(runtime_pid),
        "process with mismatched runtime_started_at must remain alive"
    );

    crate::sidecar::kill_process_group(runtime_pid, 9);
    let _ = runtime_child.kill().await;
    let _ = runtime_child.wait().await;
    let _ = std::fs::remove_dir_all(&base);
}
