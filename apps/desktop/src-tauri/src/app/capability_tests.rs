use super::*;

#[test]
fn core_defaults_cover_inherited_desktop_permissions() {
    // Tauri resolves remote URL patterns for every command, including duplicate grants.
    // Verify the effective grants against the actual dependency on each target.
    let manifests: serde_json::Value = serde_json::from_str(include_str!(concat!(
        env!("OUT_DIR"),
        "/acl-manifests.json"
    )))
    .unwrap();
    let defaults = |key: &str| {
        manifests[key]["default_permission"]["permissions"]
            .as_array()
            .unwrap()
    };
    for group in [
        "core:event:default",
        "core:tray:default",
        "core:window:default",
    ] {
        assert!(defaults("core").contains(&json!(group)), "missing {group}");
    }
    for command in ["allow-is-fullscreen", "allow-is-focused"] {
        assert!(
            defaults("core:window").contains(&json!(command)),
            "missing {command}"
        );
    }
}

#[test]
fn tauri_acl_manifest_and_capabilities_match_generate_handler_exactly() {
    use serde_json::Value;
    use std::collections::BTreeSet;

    let lib_src = include_str!("../lib.rs");
    let marker = concat!("tauri::generate_handler!", "[");
    let start = lib_src
        .find(marker)
        .expect("lib.rs must contain generate_handler")
        + marker.len();
    let end = lib_src[start..]
        .find(']')
        .expect("generate_handler must have closing bracket")
        + start;
    let handler_cmds: BTreeSet<String> = lib_src[start..end]
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.starts_with("//"))
        .map(str::to_string)
        .collect();
    assert_eq!(
        handler_cmds.len(),
        19,
        "registered Tauri command count changed unexpectedly"
    );

    let build_src = include_str!("../../build.rs");
    let build_marker = "const APP_COMMANDS: &[&str] = &[";
    let b_start = build_src
        .find(build_marker)
        .expect("build.rs must declare APP_COMMANDS")
        + build_marker.len();
    let b_end = build_src[b_start..]
        .find("];")
        .expect("APP_COMMANDS must end with ];")
        + b_start;
    let manifest_cmds: BTreeSet<String> = build_src[b_start..b_end]
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.starts_with("//"))
        .map(|s| s.trim_matches('"').to_string())
        .collect();
    assert_eq!(
        manifest_cmds, handler_cmds,
        "build.rs AppManifest APP_COMMANDS must match lib.rs generate_handler![] exactly"
    );
    assert!(
        build_src.contains("tauri_build::AppManifest::new().commands(APP_COMMANDS)"),
        "build.rs must pass APP_COMMANDS into AppManifest::new().commands(...)"
    );

    let cap: Value = serde_json::from_str(include_str!("../../capabilities/default.json"))
        .expect("capabilities/default.json must be valid JSON");
    assert_eq!(
        cap.get("local").and_then(Value::as_bool),
        Some(true),
        "capabilities/default.json must explicitly set local: true"
    );
    let remote_urls: Vec<&str> = cap
        .pointer("/remote/urls")
        .and_then(Value::as_array)
        .expect("capabilities/default.json must define remote.urls")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(remote_urls.contains(&"http://127.0.0.1:*/*"));
    assert!(remote_urls.contains(&"http://localhost:*/*"));
    assert!(remote_urls.contains(&r"http://[\:\:1]:*/*"));
    assert!(
        !remote_urls.iter().any(|u| u.contains("[::1]")),
        "remote.urls must escape IPv6 colons as [\\:\\:1] so URLPattern tokenizer does not panic"
    );
    let default_perms = default_capability_permissions();
    assert!(default_perms.contains(&"core:default".to_string()));
    for cmd in &handler_cmds {
        let allow_perm = format!("allow-{}", cmd.replace('_', "-"));
        assert!(
            default_perms.contains(&allow_perm),
            "default_capability_permissions missing {allow_perm}"
        );
    }

    let cap_allow_cmds: BTreeSet<String> = cap
        .get("permissions")
        .and_then(Value::as_array)
        .expect("capabilities/default.json must define permissions")
        .iter()
        .filter_map(Value::as_str)
        .filter(|p| p.starts_with("allow-leaf-desktop-"))
        .map(str::to_string)
        .collect();
    let expected_allow_cmds: BTreeSet<String> = handler_cmds
        .iter()
        .map(|cmd| format!("allow-{}", cmd.replace('_', "-")))
        .collect();
    assert_eq!(
        cap_allow_cmds, expected_allow_cmds,
        "capabilities/default.json allow-leaf-desktop-* permissions must match generate_handler![] 1:1"
    );
}

#[test]
fn dynamic_gateway_capability_origin_patterns_cover_ipv6_and_custom_urls_safely() {
    // Static default.json covers plain http loopback (127.0.0.1, localhost, [::1])
    assert!(is_statically_covered_by_default_capability(
        &Url::parse("http://127.0.0.1:17820/workspace").unwrap()
    ));
    assert!(is_statically_covered_by_default_capability(
        &Url::parse("http://localhost:3140/").unwrap()
    ));
    assert!(is_statically_covered_by_default_capability(
        &Url::parse("http://[::1]:17820/workspace").unwrap()
    ));

    // Custom LEAF_DESKTOP_GATEWAY_URL origins (HTTPS, LAN IP, remote domain) require dynamic ACL
    for non_static in [
        "https://127.0.0.1:8443/workspace",
        "https://[::1]:8443/workspace",
        "http://192.168.1.50:3140/workspace",
        "https://gw.example.com/workspace",
        "https://gw.example.com:8443/workspace",
    ] {
        assert!(
            !is_statically_covered_by_default_capability(&Url::parse(non_static).unwrap()),
            "expected {non_static} to require dynamic gateway capability"
        );
    }

    // Exact origin URLPattern generation (with WHATWG IPv6 colon escaping)
    assert_eq!(
        build_remote_origin_url_pattern("http://[::1]:17820/workspace").as_deref(),
        Some(r"http://[\:\:1]:17820/*")
    );
    assert_eq!(
        build_remote_origin_url_pattern("https://[::1]:8443/app").as_deref(),
        Some(r"https://[\:\:1]:8443/*")
    );
    assert_eq!(
        build_remote_origin_url_pattern("https://gw.example.com/app?x=1").as_deref(),
        Some("https://gw.example.com/*")
    );
    assert_eq!(
        build_remote_origin_url_pattern("https://gw.example.com:443/app").as_deref(),
        Some("https://gw.example.com/*")
    );
    assert_eq!(
        build_remote_origin_url_pattern("https://gw.example.com:8443/app").as_deref(),
        Some("https://gw.example.com:8443/*")
    );
    assert_eq!(
        build_remote_origin_url_pattern("https://192.168.1.50:3140/").as_deref(),
        Some("https://192.168.1.50:3140/*")
    );
    // Non-loopback cleartext http:// MUST be rejected fail-closed for dynamic IPC capabilities
    assert_eq!(
        build_remote_origin_url_pattern("http://192.168.1.50:3140/"),
        None
    );
    assert_eq!(
        build_remote_origin_url_pattern("http://gw.example.com/workspace"),
        None
    );

    // Dangerous schemes or userinfo are rejected fail-closed
    assert_eq!(build_remote_origin_url_pattern("javascript:alert(1)"), None);
    assert_eq!(build_remote_origin_url_pattern("file:///etc/passwd"), None);
    assert_eq!(
        build_remote_origin_url_pattern("https://user:pass@gw.example.com:8443/"),
        None
    );
}

#[test]
fn scan_local_tools_rpc_params_forward_quick_and_preserve_omitted_opts() {
    assert_eq!(build_scan_local_tools_rpc_params(None), None);
    assert_eq!(build_scan_local_tools_rpc_params(Some(Value::Null)), None);
    assert_eq!(build_scan_local_tools_rpc_params(Some(json!({}))), None);
    assert_eq!(
        build_scan_local_tools_rpc_params(Some(json!("invalid"))),
        None
    );
    assert_eq!(
        build_scan_local_tools_rpc_params(Some(json!({ "quick": "true" }))),
        None
    );
    assert_eq!(
        build_scan_local_tools_rpc_params(Some(json!({ "quick": true }))),
        Some(json!({ "opts": { "quick": true } }))
    );
    assert_eq!(
        build_scan_local_tools_rpc_params(Some(json!({ "quick": false, "extra": 123 }))),
        Some(json!({ "opts": { "quick": false } }))
    );
}

#[test]
fn remote_capability_and_local_control_plane_origin_guards() {
    let remote_perms = super::remote_gateway_capability_permissions();
    let window_helpers = [
        "allow-leaf-desktop-focus-main-window",
        "allow-leaf-desktop-send-notification",
        "allow-leaf-desktop-set-unread-count",
        "allow-leaf-desktop-save-text-file",
        "allow-leaf-desktop-confirm-quit",
        "allow-leaf-desktop-cancel-quit",
    ];
    assert_eq!(remote_perms.len(), window_helpers.len());
    for helper in window_helpers {
        assert!(remote_perms.iter().any(|p| p == helper), "missing {helper}");
    }

    // Loopback HTTPS gets full local capability permissions; remote HTTPS gets only window helpers.
    assert_eq!(
        super::dynamic_gateway_capability_permissions(
            &Url::parse("https://127.0.0.1:8443/workspace").unwrap()
        ),
        default_capability_permissions()
    );
    assert_eq!(
        super::dynamic_gateway_capability_permissions(
            &Url::parse("https://[::1]:8443/workspace").unwrap()
        ),
        default_capability_permissions()
    );
    assert_eq!(
        super::dynamic_gateway_capability_permissions(
            &Url::parse("https://gw.example.com:8443/workspace").unwrap()
        ),
        remote_perms
    );

    // Command-layer loopback origin check:
    let local_gw = Some("http://127.0.0.1:17820");
    assert!(super::is_local_control_plane_webview_url_for_platform(
        "main",
        &Url::parse("tauri://localhost/index.html").unwrap(),
        None,
        None,
        false,
    ));
    assert!(super::is_local_control_plane_webview_url_for_platform(
        "main",
        &Url::parse("http://tauri.localhost/index.html").unwrap(),
        None,
        None,
        true,
    ));
    assert!(!super::is_local_control_plane_webview_url_for_platform(
        "main",
        &Url::parse("http://tauri.localhost/index.html").unwrap(),
        None,
        None,
        false,
    ));
    assert!(super::is_local_control_plane_webview_url_for_platform(
        "main",
        &Url::parse("http://localhost:17820/settings").unwrap(),
        local_gw,
        None,
        false,
    ));
    // Secondary viewer-* windows, about:blank/srcdoc, unbound loopback ports, and ANY remote gateway MUST be rejected!
    assert!(!super::is_local_control_plane_webview_url_for_platform(
        "viewer-1",
        &Url::parse("http://127.0.0.1:17820/api/deliverables/I1/a.html").unwrap(),
        local_gw,
        None,
        false,
    ));
    assert!(!super::is_local_control_plane_webview_url_for_platform(
        "main",
        &Url::parse("about:srcdoc").unwrap(),
        local_gw,
        None,
        false,
    ));
    assert!(!super::is_local_control_plane_webview_url_for_platform(
        "main",
        &Url::parse("http://127.0.0.1:19999/settings").unwrap(),
        local_gw,
        None,
        false,
    ));
    let remote_gw = Some("https://192.168.1.50:8443");
    assert!(!super::is_local_control_plane_webview_url_for_platform(
        "main",
        &Url::parse("https://192.168.1.50:8443/settings").unwrap(),
        remote_gw,
        None,
        true,
    ));
}
