use super::*;

#[test]
fn writes_parses_and_conditionally_removes_local_runtime_pid_file() {
    let base = std::env::temp_dir().join(format!("leaf-rust-pid-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let pid_path = resolve_local_runtime_pid_path(&base);
    assert_eq!(pid_path, base.join("run").join("desktop-local-runtime.pid"));

    let record = LocalRuntimePidRecord {
        desktop_pid: 31337,
        desktop_started_at: None,
        runtime_pid: 42424,
        runtime_started_at: None,
        pgid: 42424,
        entry_script:
            "/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin/leaf.mjs"
                .to_string(),
        data_dir: base.to_string_lossy().into_owned(),
    };
    write_local_runtime_pid_file(&pid_path, &record).expect("write pid file");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let metadata = pid_path.metadata().unwrap();
        assert_eq!(metadata.permissions().mode() & 0o777, 0o600);
    }
    let raw = std::fs::read_to_string(&pid_path).expect("read pid file");
    assert!(raw.contains("\"desktopPid\": 31337"));
    assert!(raw.contains("\"runtimePid\": 42424"));
    assert_eq!(parse_local_runtime_pid_file(&raw), Some(record.clone()));

    // Mismatched runtime PID must NOT remove a newer instance's PID file
    remove_local_runtime_pid_file_if_matches(&pid_path, Some(99999));
    assert!(pid_path.exists());

    // Matching runtime PID removes the PID file cleanly
    remove_local_runtime_pid_file_if_matches(&pid_path, Some(42424));
    assert!(!pid_path.exists());

    // Reject invalid/init PIDs (0 or 1) and legacy records missing desktopPid
    assert_eq!(
        parse_local_runtime_pid_file(
            r#"{"desktopPid":1,"runtimePid":42424,"pgid":42424,"entryScript":"x","dataDir":"y"}"#
        ),
        None
    );
    assert_eq!(
        parse_local_runtime_pid_file(
            r#"{"desktopPid":31337,"runtimePid":1,"pgid":1,"entryScript":"x","dataDir":"y"}"#
        ),
        None
    );
    assert_eq!(
        parse_local_runtime_pid_file(
            r#"{"pid":42424,"pgid":42424,"entryScript":"x","dataDir":"y"}"#
        ),
        None
    );
    assert_eq!(parse_local_runtime_pid_file(""), None);

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn strictly_verifies_leaf_local_runtime_cmdline_and_metadata_match() {
    // Real Linux `/proc/<pid>/cmdline` (NUL-separated)
    let linux_entry = "/usr/lib/Leaf Agent/resources/runtime/bin/leaf.mjs";
    let linux_proc = "/usr/local/bin/node\0/usr/lib/Leaf Agent/resources/runtime/bin/leaf.mjs\0up\0--mode\0local\0--process-model\0inline\0--host\x00127.0.0.1\0--port\x000\0--json\0";
    assert_eq!(
        extract_verified_leaf_runtime_entry_script(linux_proc).as_deref(),
        Some(linux_entry)
    );

    let data_dir = PathBuf::from("/home/ada/.leaf");
    let rec = LocalRuntimePidRecord {
        desktop_pid: 31337,
        desktop_started_at: None,
        runtime_pid: 42424,
        runtime_started_at: None,
        pgid: 42424,
        entry_script: linux_entry.to_string(),
        data_dir: "/home/ada/.leaf/".to_string(),
    };
    assert!(is_verified_stale_leaf_runtime_match(
        &rec,
        &data_dir,
        linux_proc,
        Some("/home/ada/.leaf"),
    ));
    assert!(!is_verified_stale_leaf_runtime_match(
        &rec,
        &data_dir,
        linux_proc,
        Some("/home/other/.leaf"),
    ));
    assert!(!is_verified_stale_leaf_runtime_match(
        &rec,
        Path::new("/home/other/.leaf"),
        linux_proc,
        Some("/home/other/.leaf"),
    ));
    let wrong_entry_rec = LocalRuntimePidRecord {
        entry_script: "/opt/other/resources/runtime/bin/leaf.mjs".to_string(),
        ..rec.clone()
    };
    assert!(!is_verified_stale_leaf_runtime_match(
        &wrong_entry_rec,
        &data_dir,
        linux_proc,
        Some("/home/ada/.leaf"),
    ));

    // Real macOS `ps -ww -p <pid> -o command=` with spaces in both node and .app paths
    let mac_entry =
        "/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin/desktop-runtime.mjs";
    let mac_ps = "/Library/Application Support/fnm/aliases/default/bin/node /Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin/desktop-runtime.mjs up --mode local --process-model inline --host 127.0.0.1 --port 0 --json";
    let mac_rec = LocalRuntimePidRecord {
        desktop_pid: 31337,
        desktop_started_at: None,
        runtime_pid: 42424,
        runtime_started_at: None,
        pgid: 42424,
        entry_script: mac_entry.to_string(),
        data_dir: "/Users/ada/.leaf".to_string(),
    };
    assert!(is_verified_stale_leaf_runtime_match(
        &mac_rec,
        Path::new("/Users/ada/.leaf"),
        mac_ps,
        None,
    ));

    let mac_brew_ps = "/opt/homebrew/opt/node@24/bin/node /Applications/Leaf Agent.app/Contents/Resources/resources/runtime/packages/cli/dist/leaf.js up --mode=local --process-model=inline --json";
    assert!(extract_verified_leaf_runtime_entry_script(mac_brew_ps).is_some());

    // Linux `/proc/<pid>/environ` extractor
    let environ = b"PATH=/usr/bin\0LEAF_DATA_DIR=/home/ada/.leaf\0HOME=/home/ada\0";
    assert_eq!(
        extract_proc_environ_var(environ, "LEAF_DATA_DIR").as_deref(),
        Some("/home/ada/.leaf")
    );
    assert_eq!(extract_proc_environ_var(environ, "MISSING_KEY"), None);

    // Must NEVER match unrelated processes, shells, or non-inline leaf commands.
    for command in [
        "",
        "/usr/local/bin/node /Users/ada/server.js",
        "/usr/local/bin/node\0/Users/ada/server.js\0",
        "/opt/homebrew/bin/node /Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin/leaf.mjs doctor --json",
        "/bin/sh -c /usr/bin/node /tmp/leaf.mjs up --mode local --process-model inline",
        "/usr/bin/python3 /tmp/leaf.mjs up --mode local --process-model inline",
        "/usr/local/bin/node /tmp/leaf.mjs up --mode server --process-model multi",
    ] {
        assert!(extract_verified_leaf_runtime_entry_script(command).is_none());
    }
}

#[cfg(unix)]
pub(super) async fn allocate_confirmed_dead_pid() -> u32 {
    let mut exited = Command::new("/bin/sh")
        .args(["-c", "exit 0"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn short-lived process for dead desktop_pid");
    let dead_pid = exited.id().expect("dead pid");
    let _ = exited.wait().await;
    assert!(
        !unix_pid_is_alive(dead_pid),
        "allocated dead pid must not be alive"
    );
    dead_pid
}

#[cfg(unix)]
pub(super) async fn spawn_fake_leaf_runtime_process(
    base: &Path,
    leaf_data_dir_env: Option<&Path>,
) -> (tokio::process::Child, PathBuf) {
    let bin_dir = base.join("fake-runtime").join("bin");
    std::fs::create_dir_all(&bin_dir).expect("mkdir fake runtime bin");
    let fake_node = bin_dir.join("node");
    let _ = std::fs::remove_file(&fake_node);
    std::os::unix::fs::symlink("/bin/sh", &fake_node).expect("symlink fake node -> /bin/sh");
    let entry_script = bin_dir.join("leaf.mjs");
    std::fs::write(&entry_script, "sleep 30\n").expect("write fake leaf.mjs");

    let mut cmd = Command::new(&fake_node);
    cmd.arg(&entry_script)
        .arg("up")
        .arg("--mode")
        .arg("local")
        .arg("--process-model")
        .arg("inline")
        .arg("--host")
        .arg("127.0.0.1")
        .arg("--port")
        .arg("0")
        .arg("--json")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0);
    if let Some(dir) = leaf_data_dir_env {
        cmd.env("LEAF_DATA_DIR", dir);
    } else {
        cmd.env_remove("LEAF_DATA_DIR");
    }
    let child = cmd.spawn().expect("spawn fake leaf runtime process");
    tokio::time::sleep(Duration::from_millis(25)).await;
    (child, entry_script)
}

#[cfg(unix)]
#[tokio::test]
async fn cleanup_stale_local_runtime_skips_when_desktop_pid_is_alive() {
    let base = std::env::temp_dir().join(format!(
        "leaf-rust-reap-live-desktop-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&base);
    let log_path = resolve_local_runtime_log_path(&base);
    let pid_path = resolve_local_runtime_pid_path(&base);

    let (mut runtime_child, entry_script) =
        spawn_fake_leaf_runtime_process(&base, Some(&base)).await;
    let runtime_pid = runtime_child.id().expect("runtime pid");

    let active_record = LocalRuntimePidRecord {
        desktop_pid: std::process::id(),
        desktop_started_at: None,
        runtime_pid,
        runtime_started_at: None,
        pgid: runtime_pid,
        entry_script: entry_script.to_string_lossy().into_owned(),
        data_dir: base.to_string_lossy().into_owned(),
    };
    write_local_runtime_pid_file(&pid_path, &active_record).expect("write active pid file");

    let reaped = cleanup_stale_local_runtime_pid(&base, &log_path).await;
    assert!(
        !reaped,
        "must NEVER kill runtime when owning desktop_pid is still alive"
    );
    assert!(pid_path.exists(), "must preserve active instance PID file");
    assert!(
        unix_pid_is_alive(runtime_pid),
        "live instance runtime must remain alive"
    );

    crate::sidecar::kill_process_group(runtime_pid, 9);
    let _ = runtime_child.kill().await;
    let _ = runtime_child.wait().await;
    let _ = std::fs::remove_dir_all(&base);
}

#[cfg(unix)]
#[tokio::test]
async fn cleanup_stale_local_runtime_reaps_when_desktop_pid_dead_and_metadata_matches() {
    let base = std::env::temp_dir().join(format!(
        "leaf-rust-reap-dead-desktop-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&base);
    let log_path = resolve_local_runtime_log_path(&base);
    let pid_path = resolve_local_runtime_pid_path(&base);

    let dead_desktop_pid = allocate_confirmed_dead_pid().await;
    let (mut runtime_child, entry_script) =
        spawn_fake_leaf_runtime_process(&base, Some(&base)).await;
    let runtime_pid = runtime_child.id().expect("runtime pid");
    assert!(
        unix_pid_is_alive(runtime_pid),
        "fake runtime must be alive before cleanup"
    );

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

    // Reap the exited direct child promptly on both Linux and macOS so no zombie lingers.
    let waiter = tokio::spawn(async move { runtime_child.wait().await });

    let reaped = cleanup_stale_local_runtime_pid(&base, &log_path).await;
    assert!(
        reaped,
        "must reap verified orphan when desktop_pid is dead and entry_script/data_dir match"
    );
    assert!(
        !pid_path.exists(),
        "stale PID file should be removed after reaping"
    );

    let exit_status = timeout(Duration::from_secs(2), waiter)
        .await
        .expect("orphan child wait timed out")
        .expect("waiter task panicked")
        .expect("wait on orphan child failed");
    assert!(
        !exit_status.success(),
        "orphan child should be terminated by signal"
    );
    assert!(
        !unix_pid_is_alive(runtime_pid),
        "reaped runtime must no longer be alive"
    );

    let _ = std::fs::remove_dir_all(&base);
}

#[cfg(unix)]
#[tokio::test]
async fn cleanup_stale_local_runtime_skips_when_entry_script_or_data_dir_mismatches() {
    let base = std::env::temp_dir().join(format!("leaf-rust-reap-mismatch-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let log_path = resolve_local_runtime_log_path(&base);
    let pid_path = resolve_local_runtime_pid_path(&base);

    let dead_desktop_pid = allocate_confirmed_dead_pid().await;
    let (mut runtime_child, entry_script) =
        spawn_fake_leaf_runtime_process(&base, Some(&base)).await;
    let runtime_pid = runtime_child.id().expect("runtime pid");

    // Case 1: entry_script mismatch
    let bad_entry_record = LocalRuntimePidRecord {
        desktop_pid: dead_desktop_pid,
        desktop_started_at: None,
        runtime_pid,
        runtime_started_at: None,
        pgid: runtime_pid,
        entry_script: "/other/install/resources/runtime/bin/leaf.mjs".to_string(),
        data_dir: base.to_string_lossy().into_owned(),
    };
    write_local_runtime_pid_file(&pid_path, &bad_entry_record).expect("write bad entry pid file");
    assert!(
        !cleanup_stale_local_runtime_pid(&base, &log_path).await,
        "must refuse to signal runtime when entry_script mismatches"
    );
    assert!(
        unix_pid_is_alive(runtime_pid),
        "runtime must remain alive after entry_script mismatch"
    );

    // Case 2: data_dir mismatch
    let bad_dir_record = LocalRuntimePidRecord {
        desktop_pid: dead_desktop_pid,
        desktop_started_at: None,
        runtime_pid,
        runtime_started_at: None,
        pgid: runtime_pid,
        entry_script: entry_script.to_string_lossy().into_owned(),
        data_dir: base.join("other-data-dir").to_string_lossy().into_owned(),
    };
    write_local_runtime_pid_file(&pid_path, &bad_dir_record).expect("write bad data_dir pid file");
    assert!(
        !cleanup_stale_local_runtime_pid(&base, &log_path).await,
        "must refuse to signal runtime when data_dir mismatches"
    );
    assert!(
        unix_pid_is_alive(runtime_pid),
        "runtime must remain alive after data_dir mismatch"
    );

    crate::sidecar::kill_process_group(runtime_pid, 9);
    let _ = runtime_child.kill().await;
    let _ = runtime_child.wait().await;
    let _ = std::fs::remove_dir_all(&base);
}

#[cfg(unix)]
#[tokio::test]
async fn cleanup_stale_local_runtime_never_kills_unrelated_live_process() {
    let base = std::env::temp_dir().join(format!("leaf-rust-reap-safety-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let log_path = resolve_local_runtime_log_path(&base);
    let pid_path = resolve_local_runtime_pid_path(&base);

    let dead_desktop_pid = allocate_confirmed_dead_pid().await;
    // Spawn an unrelated benign process (`sleep 30`) and point the stale PID file at it.
    let mut child = Command::new("sleep")
        .arg("30")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn benign sleep process");
    let child_pid = child.id().expect("child pid");

    let bogus = LocalRuntimePidRecord {
        desktop_pid: dead_desktop_pid,
        desktop_started_at: None,
        runtime_pid: child_pid,
        runtime_started_at: None,
        pgid: child_pid,
        entry_script:
            "/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin/leaf.mjs"
                .to_string(),
        data_dir: base.to_string_lossy().into_owned(),
    };
    write_local_runtime_pid_file(&pid_path, &bogus).expect("write bogus pid file");

    let reaped = cleanup_stale_local_runtime_pid(&base, &log_path).await;
    assert!(!reaped, "must refuse to signal unrelated live process");
    assert!(
        !pid_path.exists(),
        "stale PID file pointing to unrelated PID should be cleaned up"
    );
    assert!(
        unix_pid_is_alive(child_pid),
        "unrelated process must still be alive"
    );

    let _ = child.kill().await;
    let _ = child.wait().await;
    let _ = std::fs::remove_dir_all(&base);
}
