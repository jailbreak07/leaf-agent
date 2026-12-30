use super::*;

#[test]
fn ipc_selftest_report_replaces_the_file_atomically_with_private_permissions() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir
        .path()
        .join("logs")
        .join(super::IPC_SELFTEST_REPORT_FILENAME);
    super::persist_ipc_selftest_report(dir.path(), &json!({"ok": false})).unwrap();
    #[cfg(unix)]
    let old = std::fs::File::open(&path).unwrap();

    let report = json!({"ok": true});
    super::persist_ipc_selftest_report(dir.path(), &report).unwrap();
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        serde_json::to_string_pretty(&report).unwrap() + "\n"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let previous: serde_json::Value = serde_json::from_reader(old).unwrap();
        assert_eq!(previous, json!({"ok": false}));
        assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o600);
    }
}

#[test]
fn ipc_selftest_report_cleans_up_after_failed_replacement() {
    let dir = tempfile::tempdir().unwrap();
    let logs = dir.path().join("logs");
    let target = logs.join(super::IPC_SELFTEST_REPORT_FILENAME);
    std::fs::create_dir_all(&target).unwrap();
    assert!(super::persist_ipc_selftest_report(dir.path(), &json!({})).is_err());
    assert!(target.is_dir());
    assert_eq!(std::fs::read_dir(logs).unwrap().count(), 1);
}

#[test]
fn ipc_selftest_target_url_matches_loopback_http_origins_only() {
    assert!(is_ipc_selftest_target_url(
        &Url::parse("http://127.0.0.1:41234/").unwrap()
    ));
    assert!(is_ipc_selftest_target_url(
        &Url::parse("http://localhost:3140/workspace").unwrap()
    ));
    assert!(is_ipc_selftest_target_url(
        &Url::parse("http://[::1]:17820/workspace").unwrap()
    ));
    assert!(!is_ipc_selftest_target_url(
        &Url::parse("tauri://localhost/index.html").unwrap()
    ));
    assert!(!is_ipc_selftest_target_url(
        &Url::parse("http://tauri.localhost/index.html").unwrap()
    ));
    assert!(!is_ipc_selftest_target_url(
        &Url::parse("https://github.com/jailbreak07/leaf-agent/releases/latest").unwrap()
    ));
}

#[test]
fn linux_webkit_dmabuf_fallback_and_fatal_boot_log() {
    use super::LinuxWebkitDmabufDecision;

    assert!(super::has_disable_gpu_cli_arg([
        "leaf-desktop",
        "--disable-gpu"
    ]));
    assert!(!super::has_disable_gpu_cli_arg(["leaf-desktop", "--other"]));

    assert_eq!(
        super::decide_linux_webkit_dmabuf_fallback(true, None, Some("0"), None, false, false),
        LinuxWebkitDmabufDecision::DisableDmabuf("cli_flag_disable_gpu")
    );
    assert_eq!(
        super::decide_linux_webkit_dmabuf_fallback(false, Some("1"), Some("0"), None, false, false),
        LinuxWebkitDmabufDecision::DisableDmabuf("env_leaf_desktop_disable_gpu")
    );
    assert_eq!(
        super::decide_linux_webkit_dmabuf_fallback(
            false,
            None,
            Some("0"),
            Some("wayland-0"),
            true,
            true
        ),
        LinuxWebkitDmabufDecision::RespectExplicitUserEnv
    );
    assert_eq!(
        super::decide_linux_webkit_dmabuf_fallback(false, None, None, None, false, true),
        LinuxWebkitDmabufDecision::DisableDmabuf("previous_webview_boot_crash_inflight")
    );
    assert_eq!(
        super::decide_linux_webkit_dmabuf_fallback(
            false,
            None,
            None,
            Some("wayland-0"),
            true,
            false
        ),
        LinuxWebkitDmabufDecision::DisableDmabuf("wayland_nvidia_auto_fallback")
    );
    assert_eq!(
        super::decide_linux_webkit_dmabuf_fallback(
            false,
            None,
            None,
            Some("wayland-0"),
            false,
            false
        ),
        LinuxWebkitDmabufDecision::KeepDefault
    );

    let dir = tempfile::tempdir().unwrap();
    super::write_webview_boot_inflight_marker_at(dir.path()).unwrap();
    assert!(super::webview_boot_inflight_marker_path_for(dir.path()).is_file());
    super::clear_webview_boot_inflight_marker_at(dir.path());
    assert!(!super::webview_boot_inflight_marker_path_for(dir.path()).exists());

    let log_path =
        super::persist_fatal_boot_log(dir.path(), "tauri_host_build", "WebView2 missing");
    let log_text = std::fs::read_to_string(&log_path).unwrap();
    assert!(log_text.contains("stage=tauri_host_build"));
    assert!(log_text.contains("WebView2 missing"));
    let dialog_msg =
        super::format_fatal_boot_dialog_message("tauri_host_build", "WebView2 missing", &log_path);
    assert!(dialog_msg.contains("Microsoft Edge WebView2 Runtime"));
    assert!(dialog_msg.contains(&log_path.display().to_string()));
}

#[tokio::test]
async fn package_upgrade_drain_watcher_completes_cancels_and_times_out_cleanly() {
    let coord = super::PackageUpgradeDrainCoordinator::new();

    // 1. Reaches Known(0) -> Drained and clears generation.
    let gen1 = coord.begin_drain();
    assert!(coord.is_active_for(gen1));
    let mut polls = std::collections::VecDeque::from([
        super::ActiveTaskState::Known(2),
        super::ActiveTaskState::Known(1),
        super::ActiveTaskState::Known(0),
    ]);
    let drained = super::poll_package_upgrade_drain_until_idle(
        &coord,
        gen1,
        10,
        || true,
        || {
            let next = polls
                .pop_front()
                .unwrap_or(super::ActiveTaskState::Known(0));
            async move { next }
        },
        || async {},
    )
    .await;
    assert_eq!(drained, super::UpgradeDrainWatchOutcome::Drained);
    assert!(!coord.is_active_for(gen1));

    // 2. Tasks never reach 0 within budget -> TimedOut and clears generation so drain cancels.
    let gen2 = coord.begin_drain();
    let timed_out = super::poll_package_upgrade_drain_until_idle(
        &coord,
        gen2,
        3,
        || true,
        || async { super::ActiveTaskState::Known(1) },
        || async {},
    )
    .await;
    assert_eq!(timed_out, super::UpgradeDrainWatchOutcome::TimedOut);
    assert!(!coord.is_active_for(gen2));

    // 3. Explicit cancel (or superseding generation) stops old watcher cleanly.
    let gen3 = coord.begin_drain();
    assert!(coord.cancel());
    let cancelled = super::poll_package_upgrade_drain_until_idle(
        &coord,
        gen3,
        5,
        || true,
        || async { super::ActiveTaskState::Known(0) },
        || async {},
    )
    .await;
    assert_eq!(cancelled, super::UpgradeDrainWatchOutcome::Cancelled);

    // 4. Superseding begin_drain invalidates the older generation.
    let gen4 = coord.begin_drain();
    let gen5 = coord.begin_drain();
    assert!(!coord.is_active_for(gen4));
    assert!(coord.is_active_for(gen5));
    assert!(!coord.clear_if_generation(gen4));
    assert!(coord.clear_if_generation(gen5));
}
