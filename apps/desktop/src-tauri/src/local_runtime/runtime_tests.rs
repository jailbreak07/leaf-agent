use super::*;

#[test]
fn resolves_explicit_gateway_override_safely() {
    assert_eq!(
        resolve_explicit_gateway_override_from(Some("http://127.0.0.1:4123/"), None, None),
        Some("http://127.0.0.1:4123".to_string())
    );
    assert_eq!(
        resolve_explicit_gateway_override_from(None, Some("http://127.0.0.1:3140"), Some("1")),
        Some("http://127.0.0.1:3140".to_string())
    );
    assert_eq!(
        resolve_explicit_gateway_override_from(None, Some("http://127.0.0.1:3140"), None),
        None
    );
    assert_eq!(
        resolve_explicit_gateway_override_from(Some("javascript:alert(1)"), None, None),
        None
    );
}

#[test]
fn extracts_ready_gateway_url_strictly_from_leaf_ready_event() {
    let ready = r#"{"event":"leaf.ready","mode":"local","gateway":{"url":"http://127.0.0.1:49152/","pid":123}}"#;
    assert_eq!(
        ready_gateway_url(ready, None),
        Some("http://127.0.0.1:49152".to_string())
    );
    assert_eq!(
        ready_gateway_url(
            r#"{"event":"other","gateway":{"url":"http://127.0.0.1:49152"}}"#,
            None,
        ),
        None
    );
    assert_eq!(
        ready_gateway_url(
            r#"{"event":"leaf.ready","gateway":{"url":"file:///etc/passwd"}}"#,
            None,
        ),
        None
    );
    assert_eq!(ready_gateway_url("plain log line", None), None);
    assert_eq!(
        ready_gateway_url(
            r#"{"event":"leaf.ready","mode":"local","gateway":{"url":"http://0.0.0.0:17820/","pid":123}}"#,
            None,
        ),
        Some("http://127.0.0.1:17820".to_string())
    );
    assert_eq!(
        ready_gateway_url(
            r#"{"event":"leaf.ready","mode":"local","gateway":{"url":"http://[::]:17820/","pid":123}}"#,
            None,
        ),
        Some("http://127.0.0.1:17820".to_string())
    );
    assert_eq!(
        ready_gateway_url(
            r#"{"event":"leaf.ready","mode":"local","gateway":{"url":"http://[0:0:0:0:0:0:0:0]:17820/","pid":123}}"#,
            None,
        ),
        Some("http://127.0.0.1:17820".to_string())
    );
    assert_eq!(
        ready_gateway_url(
            r#"{"event":"leaf.ready","mode":"local","gateway":{"url":"http://[::0]:17820","pid":123}}"#,
            None,
        ),
        Some("http://127.0.0.1:17820".to_string())
    );
    assert_eq!(
        ready_gateway_url(
            r#"{"event":"leaf.ready","mode":"local","gateway":{"url":"https://0.0.0.0:17820/","pid":123}}"#,
            None,
        ),
        Some("https://127.0.0.1:17820".to_string())
    );
    assert_eq!(
        ready_gateway_url(
            r#"{"event":"leaf.ready","mode":"local","gateway":{"url":"https://[::]:17820/","pid":123}}"#,
            None,
        ),
        Some("https://127.0.0.1:17820".to_string())
    );
    // Specific LAN / Tailscale interface IPs must be preserved as-is because Gateway
    // binds exclusively to that interface (not 127.0.0.1); Sidecar verifies the IP
    // belongs to a local interface before authenticating.
    assert_eq!(
        ready_gateway_url(
            r#"{"event":"leaf.ready","mode":"local","gateway":{"url":"http://192.168.1.10:17820/","pid":123}}"#,
            None,
        ),
        Some("http://192.168.1.10:17820".to_string())
    );
    assert_eq!(
        ready_gateway_url(
            r#"{"event":"leaf.ready","mode":"local","gateway":{"url":"http://100.64.0.8:17820","pid":123}}"#,
            None,
        ),
        Some("http://100.64.0.8:17820".to_string())
    );
    assert_eq!(
        ready_gateway_url(
            r#"{"event":"leaf.ready","mode":"local","gateway":{"url":"http://[fd7a:115c:a1e0::8]:17820/","pid":123}}"#,
            None,
        ),
        Some("http://[fd7a:115c:a1e0::8]:17820".to_string())
    );
}

#[test]
fn enforces_auth_passphrase_for_lan_bind_policy_and_defaults_to_loopback() {
    let base = std::env::temp_dir().join(format!("leaf-rust-lan-bind-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&base).expect("mkdir base");

    // 1. Default stays safely on 127.0.0.1
    assert_eq!(
        resolve_local_gateway_lan_bind_policy(None, None, None, &base),
        ("127.0.0.1".to_string(), None, false)
    );

    // 2. Opting into LAN without passphrase fails closed to 127.0.0.1 (never unauthenticated 0.0.0.0)
    assert_eq!(
        resolve_local_gateway_lan_bind_policy(None, Some("1"), None, &base),
        ("127.0.0.1".to_string(), None, false)
    );
    assert_eq!(
        resolve_local_gateway_lan_bind_policy(Some("0.0.0.0"), None, None, &base),
        ("127.0.0.1".to_string(), None, false)
    );

    // 3. Opting into LAN with env passphrase allows 0.0.0.0 with auth enforced
    assert_eq!(
        resolve_local_gateway_lan_bind_policy(
            None,
            Some("1"),
            Some("super-secret-lan-passphrase"),
            &base
        ),
        (
            "0.0.0.0".to_string(),
            Some("super-secret-lan-passphrase".to_string()),
            true
        )
    );

    // 4. Persisted desktop-lan-bind.json + desktop-lan-auth-passphrase enables 0.0.0.0
    std::fs::write(resolve_desktop_lan_bind_path(&base), r#"{"enabled":true}"#)
        .expect("write lan bind");
    std::fs::write(
        resolve_desktop_lan_auth_passphrase_path(&base),
        "persisted-strong-passphrase-1234",
    )
    .expect("write lan passphrase");
    assert_eq!(
        resolve_local_gateway_lan_bind_policy(None, None, None, &base),
        (
            "0.0.0.0".to_string(),
            Some("persisted-strong-passphrase-1234".to_string()),
            true
        )
    );

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn resolves_bundled_runtime_paths_from_staged_directory() {
    let base = std::env::temp_dir().join(format!("leaf-rust-runtime-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let rt = base.join("resources").join("runtime");
    std::fs::create_dir_all(rt.join("bin")).expect("mkdir bin");
    std::fs::create_dir_all(rt.join("apps").join("console").join("dist")).expect("mkdir console");
    std::fs::write(rt.join("bin").join("desktop-runtime.mjs"), "// leaf")
        .expect("write desktop-runtime.mjs");
    std::fs::write(
        rt.join("apps")
            .join("console")
            .join("dist")
            .join("index.html"),
        "<!doctype html>",
    )
    .expect("write index.html");

    let resolved =
        resolve_local_runtime_paths_from_candidates(&[base.join("nonexistent"), rt.clone()])
            .expect("should resolve staged runtime");
    assert_eq!(resolved.runtime_root, rt);
    assert_eq!(
        resolved.entry_script,
        rt.join("bin").join("desktop-runtime.mjs")
    );
    assert_eq!(
        resolved.console_dist_dir,
        rt.join("apps").join("console").join("dist")
    );
    assert_eq!(resolved.skills_dir, rt.join("skills"));

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn injects_leaf_skills_dir_into_local_runtime_command() {
    let rt = PathBuf::from("/Applications/Leaf Agent.app/Contents/Resources/resources/runtime");
    let paths = LocalRuntimePaths {
        runtime_root: rt.clone(),
        entry_script: rt.join("bin").join("desktop-runtime.mjs"),
        console_dist_dir: rt.join("apps").join("console").join("dist"),
        skills_dir: rt.join("skills"),
    };

    assert_eq!(
        resolve_local_runtime_skills_dir_with(None, &paths),
        rt.join("skills")
    );
    assert_eq!(
        resolve_local_runtime_skills_dir_with(Some("   "), &paths),
        rt.join("skills")
    );
    assert_eq!(
        resolve_local_runtime_skills_dir_with(Some("/custom/leaf-skills"), &paths),
        PathBuf::from("/custom/leaf-skills")
    );

    let data_dir = PathBuf::from("/Users/ada/.leaf");
    let work_dir = PathBuf::from("/Users/ada");
    let skills_dir = resolve_local_runtime_skills_dir_with(None, &paths);
    let cmd = build_local_runtime_command(
        "/opt/homebrew/opt/node@24/bin/node",
        &paths,
        "127.0.0.1",
        "17820",
        &work_dir,
        std::ffi::OsStr::new("/usr/bin"),
        &data_dir,
        &skills_dir,
        "0.1.1+test",
        false,
    );
    let envs: std::collections::HashMap<&std::ffi::OsStr, Option<&std::ffi::OsStr>> =
        cmd.as_std().get_envs().collect();
    assert_eq!(
        envs.get(std::ffi::OsStr::new("LEAF_RUNTIME_ROOT"))
            .copied()
            .flatten(),
        Some(paths.runtime_root.as_os_str())
    );
    assert_eq!(
        envs.get(std::ffi::OsStr::new("LEAF_SKILLS_DIR"))
            .copied()
            .flatten(),
        Some(paths.skills_dir.as_os_str()),
        "local runtime command must inject LEAF_SKILLS_DIR pointing to bundled skills/"
    );
    assert_eq!(
        envs.get(std::ffi::OsStr::new("LEAF_CONSOLE_DIST_DIR"))
            .copied()
            .flatten(),
        Some(paths.console_dist_dir.as_os_str())
    );
    assert_eq!(
        envs.get(std::ffi::OsStr::new("LEAF_GATEWAY_PORT_AUTO"))
            .copied()
            .flatten(),
        Some(std::ffi::OsStr::new("1"))
    );
    assert_eq!(
        envs.get(std::ffi::OsStr::new("LEAF_DESKTOP_BUILT_AT")).copied().flatten(),
        Some(std::ffi::OsStr::new(DESKTOP_BUILT_AT)),
        "local runtime command must inject compile-time LEAF_DESKTOP_BUILT_AT for same-version anti-downgrade protection"
    );
    assert_eq!(
        envs.get(std::ffi::OsStr::new("LEAF_DESKTOP_BUILD_SEQ")).copied().flatten(),
        Some(std::ffi::OsStr::new(DESKTOP_BUILD_SEQ)),
        "local runtime command must inject compile-time LEAF_DESKTOP_BUILD_SEQ for same-version anti-downgrade protection"
    );

    assert_eq!(
        envs.get(std::ffi::OsStr::new("LEAF_SHUTDOWN_ON_STDIN_EOF"))
            .copied()
            .flatten(),
        Some(std::ffi::OsStr::new("1"))
    );
    assert_eq!(
        envs.get(std::ffi::OsStr::new("LEAF_SHUTDOWN_TIMEOUT_MS"))
            .copied()
            .flatten(),
        Some(std::ffi::OsStr::new("5000")),
        "local-inline must receive the bounded shutdown budget used by Tauri teardown"
    );
    let args: Vec<_> = cmd.as_std().get_args().collect();
    let timeout_arg = args
        .windows(2)
        .find(|pair| pair[0] == std::ffi::OsStr::new("--shutdown-timeout-ms"));
    assert_eq!(
        timeout_arg,
        Some(
            [
                std::ffi::OsStr::new("--shutdown-timeout-ms"),
                std::ffi::OsStr::new("5000")
            ]
            .as_slice()
        ),
        "local-inline must receive an explicit CLI shutdown budget"
    );

    let cmd_explicit_port = build_local_runtime_command(
        "/opt/homebrew/opt/node@24/bin/node",
        &paths,
        "127.0.0.1",
        "17820",
        &work_dir,
        std::ffi::OsStr::new("/usr/bin"),
        &data_dir,
        &skills_dir,
        "0.1.1+test",
        true,
    );
    let explicit_envs: std::collections::HashMap<&std::ffi::OsStr, Option<&std::ffi::OsStr>> =
        cmd_explicit_port.as_std().get_envs().collect();
    assert_eq!(
        explicit_envs
            .get(std::ffi::OsStr::new("LEAF_GATEWAY_PORT_AUTO"))
            .copied(),
        Some(None)
    );
}

#[cfg(unix)]
#[tokio::test]
async fn local_runtime_stdin_stays_open_until_host_drops_writer() {
    use tokio::io::AsyncBufReadExt;
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let paths = LocalRuntimePaths {
        runtime_root: root.into(),
        entry_script: root.join("leaf.sh"),
        console_dist_dir: root.into(),
        skills_dir: root.into(),
    };
    std::fs::write(
        &paths.entry_script,
        r#"test "$LEAF_SHUTDOWN_ON_STDIN_EOF" = 1 || exit 1
echo ready
read line && exit 2
exit 0"#,
    )
    .unwrap();
    let mut child = build_local_runtime_command(
        "/bin/sh",
        &paths,
        "127.0.0.1",
        "0",
        root,
        std::ffi::OsStr::new("/usr/bin"),
        root,
        root,
        "test",
        false,
    )
    .spawn()
    .unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap()).lines();
    assert_eq!(stdout.next_line().await.unwrap().as_deref(), Some("ready"));
    assert!(child.try_wait().unwrap().is_none());
    // Child::wait closes stdin itself. Drop the writer explicitly, as on host death.
    drop(child.stdin.take().expect("host must own the pipe writer"));
    let status = timeout(Duration::from_secs(2), child.wait())
        .await
        .unwrap()
        .unwrap();
    assert!(status.success());
}

#[test]
fn enriches_runtime_path_with_spaced_bin_dir_and_node_dir() {
    let base = std::env::temp_dir().join(format!("Leaf Agent Test Path {}", std::process::id()));
    let runtime_bin = base.join("resources").join("runtime").join("bin");
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&runtime_bin).expect("mkdir runtime bin");

    let existing = std::env::join_paths(["/usr/bin", "/bin"]).expect("join_paths");
    let enriched = crate::sidecar::build_enriched_runtime_path_with(
        "/opt/homebrew/opt/node@24/bin/node",
        crate::sidecar::NodeRuntimeSource::System,
        Some(&runtime_bin),
        Some(existing.as_os_str()),
        None,
        cfg!(target_os = "windows"),
    );
    let entries: Vec<PathBuf> = std::env::split_paths(&enriched).collect();
    assert_eq!(entries.first(), Some(&runtime_bin));
    assert_eq!(
        entries.get(1),
        Some(&PathBuf::from("/opt/homebrew/opt/node@24/bin"))
    );
    assert!(entries.contains(&PathBuf::from("/usr/bin")));
    assert!(entries.contains(&PathBuf::from("/bin")));

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn exposes_non_empty_app_version_and_build_sha() {
    assert!(!DESKTOP_APP_VERSION.trim().is_empty());
    assert!(!DESKTOP_BUILD_SHA.trim().is_empty());
    assert!(
        DESKTOP_BUILT_AT.len() >= 20 && DESKTOP_BUILT_AT.contains('T'),
        "DESKTOP_BUILT_AT must be a non-empty ISO-8601 timestamp, got: {DESKTOP_BUILT_AT}"
    );
    assert!(
        !DESKTOP_BUILD_SEQ.is_empty() && DESKTOP_BUILD_SEQ.bytes().all(|b| b.is_ascii_digit()),
        "DESKTOP_BUILD_SEQ must be a non-empty numeric build sequence, got: {DESKTOP_BUILD_SEQ}"
    );
    let build_id = desktop_build_id();
    assert!(build_id.starts_with(DESKTOP_APP_VERSION));
    assert!(build_id.contains('+'));
}
