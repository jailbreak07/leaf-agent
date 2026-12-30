use super::*;

use std::net::TcpListener;

#[test]
fn same_gateway_origin_recovers_without_navigation() {
    let current = Url::parse("http://127.0.0.1:17820/issue/I123?tab=files#top").unwrap();
    let gateway = Url::parse("http://127.0.0.1:17820").unwrap();
    assert_eq!(gateway_navigation_target(Some(&current), gateway), None);
    for target in ["http://localhost:17820", "https://127.0.0.1:17820"] {
        let gateway = Url::parse(target).unwrap();
        assert_eq!(
            gateway_navigation_target(Some(&current), gateway.clone()),
            Some(gateway)
        );
    }
}

#[test]
fn local_gateway_port_change_preserves_route_on_new_origin() {
    let gateway = Url::parse("http://127.0.0.1:17821").unwrap();
    for host in ["127.0.0.1", "localhost"] {
        for route in ["/issue/I123?tab=files#top", "//example.org/a%2Fb?x=%23#%20"] {
            let current = Url::parse(&format!("http://{host}:17820{route}")).unwrap();
            let target = gateway_navigation_target(Some(&current), gateway.clone()).unwrap();
            assert_eq!(target.as_str(), format!("http://127.0.0.1:17821{route}"));
        }
    }
}

#[test]
fn bootstrap_and_unrelated_pages_open_the_gateway_directly() {
    let gateway = Url::parse("http://127.0.0.1:17820").unwrap();
    for source in [
        "tauri://localhost/index.html",
        "http://tauri.localhost/index.html?boot=1",
        "about:blank",
        "https://example.org/private?q=1",
    ] {
        let current = Url::parse(source).unwrap();
        assert_eq!(
            gateway_navigation_target(Some(&current), gateway.clone()),
            Some(gateway.clone())
        );
    }
    assert_eq!(
        gateway_navigation_target(None, gateway.clone()),
        Some(gateway)
    );
}

#[test]
fn viewer_gateway_migration_preserves_authenticated_routes_and_rejects_non_viewer_urls() {
    let gateway = Url::parse("http://127.0.0.1:17821").unwrap();

    // Same origin -> no-op (avoid unnecessary reload when Gateway restarts on same port)
    let same = Url::parse("http://127.0.0.1:17821/api/deliverables/I104/report.html").unwrap();
    assert_eq!(
        viewer_gateway_migration_target(Some(&same), gateway.clone()),
        None
    );

    // Port change across loopback hosts migrates all 4 authenticated viewer prefixes
    for host in ["127.0.0.1", "localhost"] {
        for route in [
            "/api/deliverables/I104/report.html?v=2#sec-1",
            "/api/files/doc.pdf?download=1",
            "/api/images/diagram.png",
            "/api/attachments/att-42",
        ] {
            let current = Url::parse(&format!("http://{host}:17820{route}")).unwrap();
            let migrated =
                viewer_gateway_migration_target(Some(&current), gateway.clone()).unwrap();
            assert_eq!(migrated.as_str(), format!("http://127.0.0.1:17821{route}"));
        }
    }

    // Same-host LAN port change also migrates authenticated viewer routes
    let lan_current = Url::parse("http://192.168.1.42:17820/api/deliverables/I1/out.html").unwrap();
    let lan_next = Url::parse("http://192.168.1.42:17821").unwrap();
    assert_eq!(
        viewer_gateway_migration_target(Some(&lan_current), lan_next)
            .unwrap()
            .as_str(),
        "http://192.168.1.42:17821/api/deliverables/I1/out.html"
    );

    // Non-viewer routes, blank pages, external origins, and protocol-relative paths stay untouched
    for ignored in [
        "about:blank",
        "tauri://localhost/index.html",
        "http://127.0.0.1:17820/",
        "http://127.0.0.1:17820/issue/I104",
        "http://127.0.0.1:17820/settings",
        "http://127.0.0.1:17820//evil.example/api/files/x",
        "https://evil.example.com/api/deliverables/I1/report.html",
    ] {
        let current = Url::parse(ignored).unwrap();
        assert_eq!(
            viewer_gateway_migration_target(Some(&current), gateway.clone()),
            None,
            "viewer migration must ignore {ignored}"
        );
    }
    assert_eq!(viewer_gateway_migration_target(None, gateway), None);
}

#[test]
fn transient_port_fallback_never_overwrites_persisted_desktop_port() {
    let base = tempfile::tempdir().expect("tempdir");

    // Explicit LEAF_GATEWAY_PORT=0 (e.g. isolated instance) never writes desktop-port.
    assert!(!persist_desktop_port_if_unset(base.path(), 17820, Some("0")).unwrap());
    assert_eq!(read_persisted_desktop_port(base.path()), None);

    // Initial launch writes preferred port 17820.
    assert!(persist_desktop_port_if_unset(base.path(), 17820, None).unwrap());
    assert_eq!(read_persisted_desktop_port(base.path()), Some(17820));

    // Transient fallback to 17821 must NOT overwrite persisted 17820.
    assert!(!persist_desktop_port_if_unset(base.path(), 17821, None).unwrap());
    assert_eq!(read_persisted_desktop_port(base.path()), Some(17820));

    // Explicit override port also preserves existing persisted desktop-port.
    assert!(!persist_desktop_port_if_unset(base.path(), 19000, Some("19000")).unwrap());
    assert_eq!(read_persisted_desktop_port(base.path()), Some(17820));

    // Once 17820 is free again on the next launch, selection returns to 17820.
    assert_eq!(
        select_stable_local_gateway_port_with_probe(base.path(), None, |p| p != 17820),
        17821
    );
    assert_eq!(
        select_stable_local_gateway_port_with_probe(base.path(), None, |_| true),
        17820
    );

    // Corrupt desktop-port file recovers cleanly on next launch.
    std::fs::write(resolve_desktop_port_path(base.path()), "corrupt\n").unwrap();
    assert_eq!(read_persisted_desktop_port(base.path()), None);
    assert!(persist_desktop_port_if_unset(base.path(), 17822, None).unwrap());
    assert_eq!(read_persisted_desktop_port(base.path()), Some(17822));
}

#[test]
fn isolated_ready_requires_the_spawned_inline_child_and_its_own_database() {
    let profile = Path::new("isolated");
    let child = Some((42, profile));
    let mut ready = serde_json::json!({
        "event": "leaf.ready",
        "gateway": {"pid": 42, "url": "http://127.0.0.1:54321"},
        "kernel": {"pid": 42, "stateDbPath": profile.join("state.db")}
    });
    assert_eq!(
        ready_gateway_url(&ready.to_string(), child).as_deref(),
        Some("http://127.0.0.1:54321")
    );
    for (field, value) in [
        ("/gateway/pid", Value::from(123)),
        ("/kernel/pid", Value::from(123)),
        ("/kernel/stateDbPath", Value::from("daily/state.db")),
        ("/gateway/url", Value::from("http://0.0.0.0:54321")),
        ("/gateway/url", Value::from("http://127.0.0.1:0")),
    ] {
        let original = std::mem::replace(ready.pointer_mut(field).unwrap(), value);
        assert_eq!(ready_gateway_url(&ready.to_string(), child), None);
        *ready.pointer_mut(field).unwrap() = original;
    }
}

#[test]
fn translocation_requires_exact_bundle_and_independent_process_evidence() {
    let path = "/private/var/folders/aa/abc_123/T/AppTranslocation/01234567-89AB-CDEF-0123-456789ABCDEF/d/Leaf Agent.app/Contents/Resources/resources/runtime/bin/leaf.mjs";
    let identity = translocated_entry(path).unwrap();
    assert_eq!(
        translocated_entry(&path.replace("89AB", "ffff")),
        Some(identity)
    );
    assert_ne!(
        translocated_entry(&path.replace("abc_123", "other")),
        Some(identity)
    );
    assert_ne!(
        translocated_entry(&path.replace("bin/leaf.mjs", "packages/cli/dist/leaf.js")),
        Some(identity)
    );
    for bad in [
        path.replace("89AB", "oops"),
        path.replace("Leaf Agent", "Other"),
        path.replace("bin/", "../bin/"),
        path.replace("/private/var", "/tmp"),
    ] {
        assert!(translocated_entry(&bad).is_none());
    }
    let mut bytes = 7i32.to_ne_bytes().to_vec();
    bytes.extend_from_slice(
        format!("/bin/node\0\0node\0{path}\0up\0--mode\0local\0--process-model\0inline\0")
            .as_bytes(),
    );
    assert!(!translocated_snapshot_matches(&bytes, path, "/data"));
    bytes.extend_from_slice(b"LEAF_DATA_DIR=/data\0");
    assert!(translocated_snapshot_matches(&bytes, path, "/data"));
    assert!(!translocated_snapshot_matches(&bytes, path, "/other"));
    assert!(!translocated_snapshot_matches(&bytes, "leaf.mjs", "/data"));
    bytes[..4].copy_from_slice(&8i32.to_ne_bytes());
    assert!(!translocated_snapshot_matches(&bytes, path, "/data"));
}

#[test]
fn parses_node_version_output_across_formats() {
    assert_eq!(parse_node_version_output("v24.21.0\n"), Some((24, 21, 0)));
    assert_eq!(parse_node_version_output("v22.14.0"), Some((22, 14, 0)));
    assert_eq!(
        parse_node_version_output("24.0.0-nightly"),
        Some((24, 0, 0))
    );
    assert_eq!(parse_node_version_output(""), None);
    assert_eq!(parse_node_version_output("not-a-version"), None);
}

#[test]
fn formats_node_too_old_diagnostic_with_all_probed_candidates() {
    use crate::sidecar::NodeCandidateProbe;

    let probed = vec![
        ProbedNodeCandidate {
            binary: "/usr/bin/node".to_string(),
            probe: NodeCandidateProbe::Version {
                raw: "v18.20.0".to_string(),
                major: 18,
                minor: 20,
                patch: 0,
            },
        },
        ProbedNodeCandidate {
            binary: "/usr/local/bin/node".to_string(),
            probe: NodeCandidateProbe::Version {
                raw: "v20.19.0".to_string(),
                major: 20,
                minor: 19,
                patch: 0,
            },
        },
    ];
    let detail = format_node_too_old_detail("v20.19.0", &probed);
    assert!(detail.contains("v20.19.0"));
    assert!(detail.contains("已探测：/usr/bin/node (v18.20.0), /usr/local/bin/node (v20.19.0)"));
    assert!(detail.contains("Node.js >= 24.15.0"));
    assert!(!detail.contains(" / "));
}

#[test]
fn provides_safe_platform_specific_install_commands() {
    let mac_cmd = default_node_install_command_for("macos");
    assert!(mac_cmd.contains("brew install node@24"));
    assert!(
        !mac_cmd.contains("--overwrite") && !mac_cmd.contains("--force"),
        "macOS install command must never overwrite user's global node symlink: {mac_cmd}"
    );

    assert!(default_node_install_command_for("windows").contains("winget"));

    let linux_cmd = default_node_install_command_for("linux");
    assert_eq!(linux_cmd, "fnm install 24 && fnm default 24");
    assert!(
        !linux_cmd.contains("curl ")
            && !linux_cmd.contains("| bash")
            && !linux_cmd.contains("| sh"),
        "Linux install command must never suggest curl | bash: {linux_cmd}"
    );
    assert!(!linux_cmd.contains('#'));
    assert!(linux_cmd.contains("24"));
}

#[test]
fn classifies_ipc_in_use_and_port_in_use_distinctly_from_boot_failed() {
    let (code, detail) = classify_local_runtime_boot_error(
        "Error: IPC endpoint already in use by a live server (/home/user/.leaf/kernel.sock)",
    );
    assert_eq!(code, "ipc_in_use");
    assert!(detail.contains("leaf up"));

    let (win_pipe_code, win_pipe_detail) = classify_local_runtime_boot_error(
        r"Error: listen EADDRINUSE: address already in use \\.\pipe\leaf-kernel-1a2b3c4d",
    );
    assert_eq!(win_pipe_code, "ipc_in_use");
    assert!(win_pipe_detail.contains("leaf up"));

    let (win_pipe_slash_code, _) = classify_local_runtime_boot_error(
        "Error: listen EADDRINUSE: address already in use //./pipe/leaf-kernel-1a2b3c4d",
    );
    assert_eq!(win_pipe_slash_code, "ipc_in_use");

    let (named_pipe_code, _) =
        classify_local_runtime_boot_error("Error: Windows named pipe address already in use");
    assert_eq!(named_pipe_code, "ipc_in_use");

    let (port_code, port_detail) = classify_local_runtime_boot_error(
        "Error: listen EADDRINUSE: address already in use 127.0.0.1:17820",
    );
    assert_eq!(port_code, "port_in_use");
    assert!(port_detail.contains("EADDRINUSE"));

    let (generic_code, generic_detail) =
        classify_local_runtime_boot_error("SyntaxError: unexpected token");
    assert_eq!(generic_code, "boot_failed");
    assert!(generic_detail.contains("SyntaxError"));

    let (empty_code, empty_detail) = classify_local_runtime_boot_error("   ");
    assert_eq!(empty_code, "boot_failed");
    assert!(!empty_detail.contains(" / "));
    assert!(!detail.contains(" / "));

    // `leaf up --json` single-instance lock (`cli.fatal` wrapping `Leaf is already running in ...`)
    // must classify as `ipc_in_use` and unwrap raw JSON into human-readable summary.
    let cli_fatal_already_running = r#"{"event":"cli.fatal","ts":1766633297000,"error":"Leaf is already running in /home/user/.leaf (PID 12345, http://127.0.0.1:3140, state DB /home/user/.leaf/state.db). Stop it before starting another instance."}"#;
    let (running_code, running_detail) =
        classify_local_runtime_boot_error(cli_fatal_already_running);
    assert_eq!(running_code, "ipc_in_use");
    assert!(running_detail.contains("Leaf is already running in /home/user/.leaf"));
    assert!(running_detail.contains("http://127.0.0.1:3140"));
    assert!(!running_detail.contains(r#""event":"cli.fatal""#));

    // Plain-text `already running in` and `State DB already in use` + JSON-escaped Windows named pipes
    let (plain_running_code, _) = classify_local_runtime_boot_error(
        "leaf: Leaf is already running in /Users/alice/.leaf (PID 99, http://127.0.0.1:17820, state DB /Users/alice/.leaf/state.db). Stop it before starting another instance.",
    );
    assert_eq!(plain_running_code, "ipc_in_use");

    let (state_db_code, state_db_detail) = classify_local_runtime_boot_error(
        r#"{"event":"cli.fatal","ts":123,"error":"State DB already in use by another Kernel: /home/user/.leaf/state.db"}"#,
    );
    assert_eq!(state_db_code, "ipc_in_use");
    assert!(!state_db_detail.contains(r#""event":"cli.fatal""#));

    let (json_win_pipe_code, json_win_pipe_detail) = classify_local_runtime_boot_error(
        r#"{"event":"cli.fatal","ts":123,"error":"listen EADDRINUSE: address already in use \\\\.\\pipe\\leaf-kernel-1a2b3c4d"}"#,
    );
    assert_eq!(json_win_pipe_code, "ipc_in_use");
    assert!(json_win_pipe_detail.contains(r"\\.\pipe\leaf-kernel-1a2b3c4d"));
    assert!(!json_win_pipe_detail.contains(r#""event":"cli.fatal""#));

    let (json_generic_code, json_generic_detail) = classify_local_runtime_boot_error(
        r#"{"event":"cli.fatal","ts":123,"error":"SyntaxError: Unexpected end of JSON input"}"#,
    );
    assert_eq!(json_generic_code, "boot_failed");
    assert_eq!(
        json_generic_detail,
        "本地 Leaf Agent 启动失败：SyntaxError: Unexpected end of JSON input"
    );
}

#[test]
fn only_nonprivileged_tcp_listen_eacces_is_a_port_conflict() {
    let fatal = r#"{"event":"cli.fatal","ts":123,"error":"listen EACCES: permission denied 127.0.0.1:17820"}"#;
    assert_eq!(classify_local_runtime_boot_error(fatal).0, "port_in_use");
    for endpoint in [
        "127.0.0.1:17820",
        "0.0.0.0:1024",
        "::1:65535",
        "[::1]:17820",
    ] {
        let stderr =
            format!("Error: listen EACCES: permission denied {endpoint}\n    at Server.listen");
        let (code, detail) = classify_local_runtime_boot_error(&stderr);
        assert_eq!(code, "port_in_use", "{endpoint}");
        assert!(detail.contains("Hyper-V") && detail.contains(endpoint));
    }
    for stderr in [
        "listen EACCES: permission denied 127.0.0.1:1023",
        "listen EACCES: permission denied 127.0.0.1:65536",
        "connect EACCES: permission denied 127.0.0.1:17820",
        "listen EACCES: permission denied /tmp/kernel.sock\nat Server.listen (node:net:17820:1)",
        r"listen EACCES: permission denied \\.\pipe\leaf-kernel-17820",
        "EACCES: permission denied, open 'desktop-port'",
    ] {
        assert_eq!(
            classify_local_runtime_boot_error(stderr).0,
            "boot_failed",
            "{stderr}"
        );
    }
}

#[test]
fn loopback_probe_rejects_a_port_held_by_a_wildcard_listener() {
    let listener = TcpListener::bind(("0.0.0.0", 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    assert!(!is_loopback_port_available("localhost", port));
    assert!(is_loopback_port_available("127.0.0.1", 0));
}

#[test]
fn selects_and_persists_stable_local_gateway_port_across_restarts() {
    let base =
        std::env::temp_dir().join(format!("leaf-rust-stable-port-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&base).expect("mkdir base");

    // 1. First launch picks preferred port 17820 when all preferred ports are free
    let first_port = select_stable_local_gateway_port_with_probe(&base, None, |_| true);
    assert_eq!(first_port, PREFERRED_LOCAL_GATEWAY_PORT_START);

    // 2. When 17820 is occupied, picks 17821
    let second_port = select_stable_local_gateway_port_with_probe(&base, None, |p| {
        p != PREFERRED_LOCAL_GATEWAY_PORT_START
    });
    assert_eq!(second_port, PREFERRED_LOCAL_GATEWAY_PORT_START + 1);

    // 3. Persist 17823 -> subsequent restart reuses exact same persisted port 17823
    write_persisted_desktop_port(&base, 17823).expect("persist desktop port");
    assert_eq!(read_persisted_desktop_port(&base), Some(17823));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let metadata = resolve_desktop_port_path(&base).metadata().unwrap();
        assert_eq!(metadata.permissions().mode() & 0o777, 0o600);
    }
    let restarted_port = select_stable_local_gateway_port_with_probe(&base, None, |_| true);
    assert_eq!(restarted_port, 17823);

    // 4. If persisted port 17823 is occupied, falls through to first free preferred port
    let fallback_pref = select_stable_local_gateway_port_with_probe(&base, None, |p| p != 17823);
    assert_eq!(fallback_pref, PREFERRED_LOCAL_GATEWAY_PORT_START);

    // 5. If ALL preferred ports (and persisted port) are occupied, falls back to 0
    let all_busy = select_stable_local_gateway_port_with_probe(&base, None, |_| false);
    assert_eq!(all_busy, 0);

    // 6. Explicit LEAF_GATEWAY_PORT always wins
    assert_eq!(
        select_stable_local_gateway_port_with_probe(&base, Some("4123"), |_| false),
        4123
    );
    assert_eq!(
        select_stable_local_gateway_port_with_probe(&base, Some("0"), |_| true),
        0
    );

    // Real loopback probe must skip a busy persisted port. Keep the listener
    // bound throughout. Once dropped, another process can claim the port.
    let occupied = TcpListener::bind(("127.0.0.1", 0)).expect("bind ephemeral port");
    let busy_port = occupied.local_addr().expect("local addr").port();
    write_persisted_desktop_port(&base, busy_port).expect("persist busy port");
    let (_, chosen_str) = resolve_local_gateway_bind_for_data_dir(Some("127.0.0.1"), None, &base);
    let chosen: u16 = chosen_str.parse().expect("valid u16");
    assert_ne!(chosen, busy_port, "must not select occupied port");
    // Model a restart where only this persisted (non-preferred) port is free.
    let reused = select_stable_local_gateway_port_with_probe(&base, None, |p| p == busy_port);
    assert_eq!(reused, busy_port);

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn resolves_writable_work_dir_preferring_home_over_data_dir() {
    let data_dir = PathBuf::from("/Users/ada/.leaf");
    assert_eq!(
        resolve_local_runtime_work_dir_with(Some("/Users/ada"), &data_dir),
        PathBuf::from("/Users/ada")
    );
    assert_eq!(
        resolve_local_runtime_work_dir_with(Some("   "), &data_dir),
        data_dir
    );
    assert_eq!(
        resolve_local_runtime_work_dir_with(None, &data_dir),
        data_dir
    );
}

#[test]
fn resolves_local_data_dir_without_polluting_cwd() {
    // Explicit LEAF_DATA_DIR always takes precedence across all platforms
    assert_eq!(
        resolve_local_data_dir_with(
            Some("/custom/leaf-data"),
            Some(r"C:\Users\Ada\AppData\Local"),
            Some("/home/ada/.local/share"),
            Some("/home/ada"),
            "linux",
        ),
        PathBuf::from("/custom/leaf-data")
    );
    // Windows: %LOCALAPPDATA%\leaf, fallback %USERPROFILE%\AppData\Local\leaf
    assert_eq!(
        resolve_local_data_dir_with(
            None,
            Some(r"C:\Users\Ada\AppData\Local"),
            Some("/ignored/xdg"),
            Some(r"C:\Users\Ada"),
            "windows",
        ),
        PathBuf::from(r"C:\Users\Ada\AppData\Local").join("leaf")
    );
    assert_eq!(
        resolve_local_data_dir_with(
            None,
            None,
            Some("/ignored/xdg"),
            Some(r"C:\Users\Ada"),
            "windows",
        ),
        PathBuf::from(r"C:\Users\Ada")
            .join("AppData")
            .join("Local")
            .join("leaf")
    );
    // Linux: $XDG_DATA_HOME/leaf when absolute, else ~/.leaf (relative XDG_DATA_HOME ignored)
    assert_eq!(
        resolve_local_data_dir_with(
            None,
            None,
            Some("/home/ada/.local/share"),
            Some("/home/ada"),
            "linux",
        ),
        PathBuf::from("/home/ada/.local/share").join("leaf")
    );
    assert_eq!(
        resolve_local_data_dir_with(None, None, Some("relative/xdg"), Some("/home/ada"), "linux",),
        PathBuf::from("/home/ada").join(".leaf")
    );
    assert_eq!(
        resolve_local_data_dir_with(None, None, None, Some("/home/ada"), "linux"),
        PathBuf::from("/home/ada").join(".leaf")
    );
    // macOS: respects absolute XDG_DATA_HOME when $XDG_DATA_HOME/leaf exists or ~/.leaf does not
    assert_eq!(
        resolve_local_data_dir_with(
            None,
            None,
            Some("/Users/ada/.local/share"),
            Some("/Users/ada"),
            "macos",
        ),
        PathBuf::from("/Users/ada/.local/share").join("leaf")
    );
    assert_eq!(
        resolve_local_data_dir_with(
            None,
            None,
            Some("relative/xdg"),
            Some("/Users/ada"),
            "macos",
        ),
        PathBuf::from("/Users/ada").join(".leaf")
    );
    let mac_tmp = tempfile::tempdir().unwrap();
    let mac_home = mac_tmp.path().join("home");
    let mac_xdg = mac_tmp.path().join("xdg");
    std::fs::create_dir_all(mac_home.join(".leaf")).unwrap();
    assert_eq!(
        resolve_local_data_dir_with(None, None, mac_xdg.to_str(), mac_home.to_str(), "macos"),
        mac_home.join(".leaf")
    );
    std::fs::create_dir_all(mac_xdg.join("leaf")).unwrap();
    assert_eq!(
        resolve_local_data_dir_with(None, None, mac_xdg.to_str(), mac_home.to_str(), "macos"),
        mac_xdg.join("leaf")
    );
}
