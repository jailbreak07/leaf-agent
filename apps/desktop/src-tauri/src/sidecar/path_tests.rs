use super::*;

#[test]
fn posix_cli_dirs_include_antigravity_claude_and_go_bins() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    for macos in [false, true] {
        let dirs = posix_standard_cli_dirs(Some(home), PosixStandardPathEnv::default(), macos);
        assert!(dirs.contains(&home.join(".gemini").join("antigravity-cli").join("bin")));
        assert!(dirs.contains(&home.join(".claude").join("bin")));
        assert!(dirs.contains(&home.join("go").join("bin")));
    }
}

#[test]
fn ipc_entry_requires_the_staged_bundle_and_preserves_explicit_debug_overrides() {
    let temp = tempfile::tempdir().unwrap();
    let manifest = temp.path().join("src-tauri");
    let resource_dir = temp.path().join("resources");
    let staged = resource_dir.join("resources/sidecar/ipc-transport.mjs");
    let dev_entry = manifest.join("resources/sidecar/ipc-transport.mjs");
    for source in [
        staged.with_extension("ts"),
        resource_dir.join("sidecar/ipc-transport.ts"),
        temp.path().join("src/ipc-transport.ts"),
    ] {
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        std::fs::write(source, "").unwrap();
    }
    let resolve =
        || resolve_sidecar_script_path_for(Some(&resource_dir), None, None, Some(&manifest));
    assert_eq!(resolve(), None);
    std::fs::create_dir_all(dev_entry.parent().unwrap()).unwrap();
    std::fs::write(&dev_entry, "").unwrap();
    assert_eq!(resolve(), Some(dev_entry));
    std::fs::write(&staged, "").unwrap();
    assert_eq!(resolve(), Some(staged));
    let explicit = temp.path().join("debug-ipc.ts");
    assert_eq!(
        resolve_sidecar_script_path_for(
            Some(&resource_dir),
            None,
            Some(&explicit),
            Some(&manifest)
        ),
        Some(explicit)
    );
}

#[test]
fn ipc_entry_resolves_each_packaged_executable_layout() {
    for relative in [
        "resources/sidecar",
        "sidecar",
        "../Resources/resources/sidecar",
        "../Resources/sidecar",
        "../lib/Leaf Agent/resources/sidecar",
        "../lib/Leaf Agent/sidecar",
        "../lib/leaf-desktop/resources/sidecar",
        "../lib/leaf-desktop/sidecar",
    ] {
        let temp = tempfile::tempdir().unwrap();
        let exe_dir = temp.path().join("bin");
        std::fs::create_dir(&exe_dir).unwrap();
        let entry = exe_dir.join(relative).join("ipc-transport.mjs");
        std::fs::create_dir_all(entry.parent().unwrap()).unwrap();
        std::fs::write(entry.with_extension("ts"), "").unwrap();
        assert_eq!(
            resolve_sidecar_script_path_for(None, Some(&exe_dir), None, None),
            None
        );
        std::fs::write(&entry, "").unwrap();
        assert_eq!(
            resolve_sidecar_script_path_for(None, Some(&exe_dir), None, None),
            Some(entry)
        );
    }
}

#[test]
fn windows_sidecar_pipe_match_ignores_only_the_random_boot_suffix() {
    assert!(windows_sidecar_pipe_matches_workspace(
        r"\\.\pipe\leaf-desktop-sidecar-0123456789abcdef-aaaaaaaaaaaaaaaa",
        r"\\.\pipe\leaf-desktop-sidecar-0123456789abcdef-bbbbbbbbbbbbbbbb",
    ));
    assert!(!windows_sidecar_pipe_matches_workspace(
        r"\\.\pipe\leaf-desktop-sidecar-0123456789abcdef-aaaaaaaaaaaaaaaa",
        r"\\.\pipe\leaf-desktop-sidecar-fedcba9876543210-bbbbbbbbbbbbbbbb",
    ));
    assert!(windows_sidecar_pipe_matches_workspace(
        r"\\.\pipe\leaf-desktop-sidecar-debug",
        r"\\.\pipe\leaf-desktop-sidecar-debug",
    ));
}

#[test]
fn config_events_refresh_native_state_without_changing_runtime_task_count() {
    let paused = AtomicBool::new(false);
    let tasks = AtomicUsize::new(0);
    let runtime = json!({
        "type": "runtime", "status": { "paused": false, "activeTaskCount": 3 }
    });
    sync_native_state_from_event(&runtime, &paused, &tasks, |_| panic!("unexpected refresh"));

    for (pause, engaged, enabled) in [
        (true, false, true),
        (false, true, true),
        (false, false, false),
    ] {
        let event = json!({
            "type": "config",
            "config": {
                "paused": pause,
                "panic": { "engaged": engaged },
                "desktopControl": { "quickDispatchHotkeyEnabled": enabled }
            }
        });
        let mut refreshed = false;
        sync_native_state_from_event(&event, &paused, &tasks, |config| {
            assert_eq!(config, &event["config"]);
            refreshed = true;
        });
        assert!(refreshed);
        assert_eq!(paused.load(Ordering::SeqCst), pause);
        assert_eq!(tasks.load(Ordering::SeqCst), 3);
    }
}

#[test]
fn malformed_or_unrelated_events_do_not_resume_the_node_or_refresh_the_tray() {
    let paused = AtomicBool::new(true);
    let tasks = AtomicUsize::new(2);
    for event in [
        json!({ "type": "config" }),
        json!({ "type": "config", "config": { "paused": false } }),
        json!({
            "type": "config", "config": { "paused": null, "panic": { "engaged": false } }
        }),
        json!({
            "type": "window", "config": { "paused": false, "panic": { "engaged": false } }
        }),
    ] {
        sync_native_state_from_event(&event, &paused, &tasks, |_| panic!("unexpected refresh"));
        assert!(paused.load(Ordering::SeqCst));
        assert_eq!(tasks.load(Ordering::SeqCst), 2);
    }
}

#[test]
fn sidecar_pid_record_deserializes_legacy_format_and_roundtrips_fingerprints() {
    let legacy = r#"{"desktopPid":1234,"sidecarPid":5678,"pgid":5678,"entryScript":"/opt/leaf/ipc-transport.mjs","socketAddress":"/tmp/desktop-sidecar.sock","dataDir":"/tmp/leaf"}"#;
    let parsed = parse_sidecar_pid_file(legacy).expect("legacy sidecar pid file must parse");
    assert_eq!(parsed.desktop_started_at, None);
    assert_eq!(parsed.sidecar_started_at, None);

    let with_fingerprints = SidecarPidRecord {
        desktop_started_at: Some("linux:boot-a:111".to_string()),
        sidecar_started_at: Some("linux:boot-a:222".to_string()),
        ..parsed
    };
    let encoded = serde_json::to_string(&with_fingerprints).expect("serialize");
    assert!(encoded.contains("\"desktopStartedAt\":\"linux:boot-a:111\""));
    assert!(encoded.contains("\"sidecarStartedAt\":\"linux:boot-a:222\""));
    assert_eq!(parse_sidecar_pid_file(&encoded), Some(with_fingerprints));
}

#[cfg(unix)]
async fn spawn_fake_sidecar_process(
    base: &Path,
    socket_address: &str,
) -> (tokio::process::Child, PathBuf) {
    let bin_dir = base.join("fake-sidecar").join("bin");
    std::fs::create_dir_all(&bin_dir).expect("mkdir fake sidecar bin");
    let fake_node = bin_dir.join("node");
    let _ = std::fs::remove_file(&fake_node);
    std::os::unix::fs::symlink("/bin/sh", &fake_node).expect("symlink fake node -> /bin/sh");
    let entry_script = bin_dir.join("ipc-transport.mjs");
    std::fs::write(&entry_script, "sleep 30\n").expect("write fake ipc-transport.mjs");

    let mut cmd = Command::new(&fake_node);
    cmd.arg(&entry_script)
        .arg("--socket")
        .arg(socket_address)
        .arg(SIDECAR_AUTH_STDIN_FLAG)
        .env("LEAF_DESKTOP_SIDECAR_SOCK", socket_address)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0);
    let child = cmd.spawn().expect("spawn fake sidecar process");
    tokio::time::sleep(Duration::from_millis(25)).await;
    (child, entry_script)
}

#[cfg(unix)]
#[tokio::test]
async fn cleanup_stale_sidecar_reaps_orphan_when_desktop_pid_reused_with_mismatched_start_time() {
    use crate::local_runtime::{read_unix_process_start_time, unix_pid_is_alive};

    let temp = tempfile::tempdir().unwrap();
    let base = temp.path();
    let socket_address = base
        .join("run")
        .join("desktop-sidecar.sock")
        .to_string_lossy()
        .into_owned();
    let stderr_log = resolve_sidecar_stderr_log_path(base);
    let pid_path = resolve_sidecar_pid_path(base);

    let (mut sidecar_child, entry_script) = spawn_fake_sidecar_process(base, &socket_address).await;
    let sidecar_pid = sidecar_child.id().expect("sidecar pid");
    let live_desktop_started_at =
        read_unix_process_start_time(std::process::id()).expect("desktop start time");
    let live_sidecar_started_at =
        read_unix_process_start_time(sidecar_pid).expect("sidecar start time");

    let record = SidecarPidRecord {
        desktop_pid: std::process::id(),
        desktop_started_at: Some(format!("{live_desktop_started_at}-previous-instance")),
        sidecar_pid,
        sidecar_started_at: Some(live_sidecar_started_at),
        pgid: sidecar_pid,
        entry_script: entry_script.to_string_lossy().into_owned(),
        socket_address: socket_address.clone(),
        data_dir: base.to_string_lossy().into_owned(),
    };
    write_sidecar_pid_file(&pid_path, &record).expect("write sidecar pid file");

    let waiter = tokio::spawn(async move { sidecar_child.wait().await });
    let reaped = cleanup_stale_sidecar_pid(base, &socket_address, &stderr_log).await;
    assert!(
        reaped,
        "must detect recycled desktop_pid via mismatched start time and reap verified sidecar orphan"
    );
    assert!(
        !pid_path.exists(),
        "stale sidecar PID file must be removed after reaping"
    );

    let exit_status = timeout(Duration::from_secs(2), waiter)
        .await
        .expect("sidecar waiter timed out")
        .expect("sidecar waiter join")
        .expect("sidecar child wait");
    assert!(!exit_status.success());
    assert!(!unix_pid_is_alive(sidecar_pid));

    let log_contents = std::fs::read_to_string(&stderr_log).unwrap_or_default();
    assert!(
        log_contents.contains("(pid-reused)"),
        "expected pid-reused audit entry in stderr log, got: {log_contents}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn cleanup_stale_sidecar_skips_when_desktop_pid_alive_with_matching_start_time_or_legacy() {
    use crate::local_runtime::{read_unix_process_start_time, unix_pid_is_alive};

    let temp = tempfile::tempdir().unwrap();
    let base = temp.path();
    let socket_address = base
        .join("run")
        .join("desktop-sidecar.sock")
        .to_string_lossy()
        .into_owned();
    let stderr_log = resolve_sidecar_stderr_log_path(base);
    let pid_path = resolve_sidecar_pid_path(base);

    let (mut sidecar_child, entry_script) = spawn_fake_sidecar_process(base, &socket_address).await;
    let sidecar_pid = sidecar_child.id().expect("sidecar pid");

    // Case 1: Matching desktop_started_at protects the active sidecar.
    let active_record = SidecarPidRecord {
        desktop_pid: std::process::id(),
        desktop_started_at: read_unix_process_start_time(std::process::id()),
        sidecar_pid,
        sidecar_started_at: read_unix_process_start_time(sidecar_pid),
        pgid: sidecar_pid,
        entry_script: entry_script.to_string_lossy().into_owned(),
        socket_address: socket_address.clone(),
        data_dir: base.to_string_lossy().into_owned(),
    };
    write_sidecar_pid_file(&pid_path, &active_record).expect("write active sidecar pid file");
    assert!(
        !cleanup_stale_sidecar_pid(base, &socket_address, &stderr_log).await,
        "must preserve live sidecar when desktop_pid is alive and start time matches"
    );
    assert!(pid_path.exists());
    assert!(unix_pid_is_alive(sidecar_pid));

    // Case 2: Legacy PID file without desktop_started_at also stays conservative.
    let legacy_record = SidecarPidRecord {
        desktop_started_at: None,
        sidecar_started_at: None,
        ..active_record
    };
    write_sidecar_pid_file(&pid_path, &legacy_record).expect("write legacy sidecar pid file");
    assert!(
        !cleanup_stale_sidecar_pid(base, &socket_address, &stderr_log).await,
        "must preserve live sidecar for legacy PID file without desktop_started_at"
    );
    assert!(pid_path.exists());
    assert!(unix_pid_is_alive(sidecar_pid));

    kill_process_group(sidecar_pid, 9);
    let _ = sidecar_child.kill().await;
    let _ = sidecar_child.wait().await;
}

#[cfg(unix)]
#[tokio::test]
async fn cleanup_stale_sidecar_refuses_to_signal_when_sidecar_start_time_mismatches() {
    use crate::local_runtime::{read_unix_process_start_time, unix_pid_is_alive};

    let temp = tempfile::tempdir().unwrap();
    let base = temp.path();
    let socket_address = base
        .join("run")
        .join("desktop-sidecar.sock")
        .to_string_lossy()
        .into_owned();
    let stderr_log = resolve_sidecar_stderr_log_path(base);
    let pid_path = resolve_sidecar_pid_path(base);

    let (mut sidecar_child, entry_script) = spawn_fake_sidecar_process(base, &socket_address).await;
    let sidecar_pid = sidecar_child.id().expect("sidecar pid");
    let live_desktop_started_at =
        read_unix_process_start_time(std::process::id()).expect("desktop start time");
    let live_sidecar_started_at =
        read_unix_process_start_time(sidecar_pid).expect("sidecar start time");

    let mismatched_child_record = SidecarPidRecord {
        desktop_pid: std::process::id(),
        desktop_started_at: Some(format!("{live_desktop_started_at}-old-owner")),
        sidecar_pid,
        sidecar_started_at: Some(format!("{live_sidecar_started_at}-old-sidecar")),
        pgid: sidecar_pid,
        entry_script: entry_script.to_string_lossy().into_owned(),
        socket_address: socket_address.clone(),
        data_dir: base.to_string_lossy().into_owned(),
    };
    write_sidecar_pid_file(&pid_path, &mismatched_child_record)
        .expect("write mismatched sidecar pid file");

    assert!(
        !cleanup_stale_sidecar_pid(base, &socket_address, &stderr_log).await,
        "must refuse to signal live sidecar when sidecar_started_at mismatches"
    );
    assert!(!pid_path.exists(), "stale PID file must be removed");
    assert!(
        unix_pid_is_alive(sidecar_pid),
        "process with mismatched sidecar_started_at must remain alive"
    );

    kill_process_group(sidecar_pid, 9);
    let _ = sidecar_child.kill().await;
    let _ = sidecar_child.wait().await;
}

#[cfg(unix)]
#[tokio::test]
async fn atomic_pid_file_write_during_spawn_cleans_up_on_shutdown_and_leaves_no_temp_files() {
    let temp = tempfile::tempdir().unwrap();
    let base = temp.path();
    let pid_path = resolve_sidecar_pid_path(base);
    let _ = crate::local_runtime::ensure_private_state_parent_dir(&pid_path);

    let lifecycle = SidecarLifecycleCoordinator::new();
    let mut written_pid: Option<u32> = None;

    // Simulate concurrent shutdown triggered right after spawn() writes the PID file inside spawn_fn.
    let spawn_result = lifecycle
        .spawn_and_register(
            || {
                let spawned = Command::new("/bin/sh")
                    .args(["-c", "sleep 30"])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .process_group(0)
                    .spawn()
                    .map_err(|e| e.to_string())?;
                let pid = spawned.id().expect("spawned pid");
                let record = SidecarPidRecord {
                    desktop_pid: std::process::id(),
                    desktop_started_at: crate::local_runtime::current_process_start_time(),
                    sidecar_pid: pid,
                    sidecar_started_at: crate::local_runtime::process_start_time_for_pid(pid),
                    pgid: pid,
                    entry_script: "/opt/leaf/ipc-transport.mjs".to_string(),
                    socket_address: base
                        .join("run/desktop-sidecar.sock")
                        .to_string_lossy()
                        .into_owned(),
                    data_dir: base.to_string_lossy().into_owned(),
                };
                write_sidecar_pid_file(&pid_path, &record).map_err(|e| e.to_string())?;
                assert!(
                    pid_path.exists(),
                    "PID file must already exist atomically before spawn_fn returns"
                );
                written_pid = Some(pid);
                // Trigger shutdown before `spawn_and_register` registers the child.
                lifecycle.shutting_down.store(true, Ordering::SeqCst);
                Ok(spawned)
            },
            Duration::from_millis(500),
        )
        .await
        .expect("spawn_and_register should succeed with Ok(None)");

    assert_eq!(spawn_result, None);
    if let Some(pid) = written_pid {
        remove_sidecar_pid_file_if_matches(&pid_path, Some(pid));
    }
    assert!(
        !pid_path.exists(),
        "PID file must be removed when concurrent shutdown rejects spawn"
    );
    let leftovers: Vec<_> = std::fs::read_dir(pid_path.parent().unwrap())
        .unwrap()
        .filter_map(Result::ok)
        .collect();
    assert!(
        leftovers.is_empty(),
        "atomic write + cleanup must leave zero temp or pid files behind, found: {leftovers:?}"
    );
}
