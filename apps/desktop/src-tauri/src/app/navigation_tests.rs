use super::*;

#[test]
fn webview_navigation_guard_allows_only_bundled_and_active_local_origin() {
    let gw = Some("http://127.0.0.1:17820");

    // Allowed bundled Tauri origins & about:blank
    assert!(is_allowed_webview_navigation_url(
        &Url::parse("tauri://localhost/index.html").unwrap(),
        gw,
        None,
    ));
    #[cfg(target_os = "windows")]
    {
        assert!(is_allowed_webview_navigation_url(
            &Url::parse("http://tauri.localhost/index.html").unwrap(),
            gw,
            None,
        ));
        assert!(is_allowed_webview_navigation_url(
            &Url::parse("https://tauri.localhost/index.html").unwrap(),
            gw,
            None,
        ));
    }
    #[cfg(not(target_os = "windows"))]
    {
        assert!(!is_allowed_webview_navigation_url(
            &Url::parse("http://tauri.localhost/index.html").unwrap(),
            gw,
            None,
        ));
        assert!(!is_allowed_webview_navigation_url(
            &Url::parse("https://tauri.localhost/index.html").unwrap(),
            gw,
            None,
        ));
    }
    assert!(is_allowed_webview_navigation_url(
        &Url::parse("about:blank").unwrap(),
        None,
        None,
    ));

    // Blocked: arbitrary/non-default ports or userinfo on tauri.localhost / tauri://localhost
    for blocked_tauri in [
        "http://tauri.localhost:9999/",
        "http://tauri.localhost:17820/",
        "https://tauri.localhost:8443/index.html",
        "http://tauri.localhost:443/index.html",
        "https://tauri.localhost:80/index.html",
        "http://user:pass@tauri.localhost/index.html",
        "tauri://localhost:9999/index.html",
    ] {
        assert!(
            !is_allowed_webview_navigation_url(&Url::parse(blocked_tauri).unwrap(), gw, None),
            "expected navigation guard to reject {blocked_tauri}"
        );
    }

    // Allowed active local gateway origin (127.0.0.1 and localhost on exact port)
    assert!(is_allowed_webview_navigation_url(
        &Url::parse("http://127.0.0.1:17820/workspace").unwrap(),
        gw,
        None,
    ));
    assert!(is_allowed_webview_navigation_url(
        &Url::parse("http://localhost:17820/settings").unwrap(),
        gw,
        None,
    ));

    // Blocked: wrong local port, external sites, file://, javascript:, data:, or uninitialized gw
    assert!(!is_allowed_webview_navigation_url(
        &Url::parse("http://127.0.0.1:9999/evil").unwrap(),
        gw,
        None,
    ));
    assert!(!is_allowed_webview_navigation_url(
        &Url::parse("http://127.0.0.1:17820/").unwrap(),
        None,
        None,
    ));
    assert!(!is_allowed_webview_navigation_url(
        &Url::parse("https://evil.example.com/phish").unwrap(),
        gw,
        None,
    ));
    assert!(!is_allowed_webview_navigation_url(
        &Url::parse("http://evil.example.com:17820/").unwrap(),
        gw,
        None,
    ));
    assert!(!is_allowed_webview_navigation_url(
        &Url::parse("file:///etc/passwd").unwrap(),
        gw,
        None,
    ));
    assert!(!is_allowed_webview_navigation_url(
        &Url::parse("javascript:alert(1)").unwrap(),
        gw,
        None,
    ));
}

#[test]
fn webview_navigation_guard_rejects_arbitrary_ports_and_enforces_platform_tauri_localhost_policy() {
    let gw = Some("http://127.0.0.1:17820");

    // Windows WebView2 allows default-port http(s)://tauri.localhost bundled origin only
    for win_allowed in [
        "tauri://localhost/index.html",
        "http://tauri.localhost/index.html",
        "https://tauri.localhost/index.html",
        "http://tauri.localhost:80/index.html",
        "https://tauri.localhost:443/index.html",
    ] {
        assert!(
            is_allowed_webview_navigation_url_for_platform(
                &Url::parse(win_allowed).unwrap(),
                gw,
                None,
                true,
            ),
            "expected Windows navigation guard to allow {win_allowed}"
        );
    }

    // Windows WebView2 MUST reject non-default ports and userinfo on tauri.localhost / tauri://
    for win_blocked in [
        "http://tauri.localhost:9999/",
        "http://tauri.localhost:17820/workspace",
        "https://tauri.localhost:8443/index.html",
        "http://tauri.localhost:443/index.html",
        "https://tauri.localhost:80/index.html",
        "http://user@tauri.localhost/index.html",
        "tauri://localhost:9999/index.html",
        "tauri://evil.localhost/index.html",
    ] {
        assert!(
            !is_allowed_webview_navigation_url_for_platform(
                &Url::parse(win_blocked).unwrap(),
                gw,
                None,
                true,
            ),
            "expected Windows navigation guard to reject {win_blocked}"
        );
    }

    // macOS/Linux use tauri://localhost and MUST reject http(s)://tauri.localhost even on default ports
    assert!(is_allowed_webview_navigation_url_for_platform(
        &Url::parse("tauri://localhost/index.html").unwrap(),
        gw,
        None,
        false,
    ));
    for posix_blocked in [
        "http://tauri.localhost/index.html",
        "https://tauri.localhost/index.html",
        "http://tauri.localhost:9999/",
        "https://tauri.localhost:8443/",
        "tauri://localhost:9999/index.html",
    ] {
        assert!(
            !is_allowed_webview_navigation_url_for_platform(
                &Url::parse(posix_blocked).unwrap(),
                gw,
                None,
                false,
            ),
            "expected macOS/Linux navigation guard to reject {posix_blocked}"
        );
    }

    // End-to-end decision for arbitrary port on tauri.localhost must NEVER be AllowInWebview or launch external browser
    let arbitrary_port = Url::parse("http://tauri.localhost:9999/").unwrap();
    assert!(matches!(
        decide_webview_navigation(&arbitrary_port, gw, None),
        WebviewExternalLinkDecision::BlockDangerous(_)
    ));
}

#[test]
fn runtime_recovery_origin_is_limited_to_the_main_session_owned_loopback_port() {
    let recovery = Some("http://127.0.0.1:17820");
    assert!(is_local_runtime_recovery_webview_url(
        "main",
        &Url::parse("http://localhost:17820/workspace").unwrap(),
        recovery,
    ));
    assert!(!is_local_runtime_recovery_webview_url(
        "main",
        &Url::parse("http://127.0.0.1:17821/").unwrap(),
        recovery,
    ));
    assert!(!is_local_runtime_recovery_webview_url(
        "viewer-1",
        &Url::parse("http://127.0.0.1:17820/").unwrap(),
        recovery,
    ));
    assert!(!is_local_runtime_recovery_webview_url(
        "main",
        &Url::parse("https://gateway.example.com/").unwrap(),
        recovery,
    ));
    assert!(!is_local_runtime_recovery_webview_url(
        "main",
        &Url::parse("http://127.0.0.1:17820/").unwrap(),
        None,
    ));
}

#[test]
fn sandboxed_artifact_srcdoc_is_allowed_in_console_only() {
    use WebviewExternalLinkDecision::*;
    let gw = Some("http://127.0.0.1:17820");
    let srcdoc = Url::parse("about:srcdoc").unwrap();
    assert_eq!(
        decide_window_navigation("main", &srcdoc, gw, None),
        AllowInWebview
    );
    assert!(matches!(
        decide_window_navigation("viewer-17", &srcdoc, gw, None),
        BlockDangerous(_)
    ));
    assert!(matches!(
        decide_webview_new_window_for_origin(&srcdoc, gw, None),
        BlockDangerous(_)
    ));
    for raw in ["about:config", "about:srcdoc/other", "about:srcdoc?x=1"] {
        assert!(
            matches!(
                decide_window_navigation("main", &Url::parse(raw).unwrap(), gw, None),
                BlockDangerous(_)
            ),
            "{raw}"
        );
    }
}

#[test]
fn viewer_navigation_stays_on_authenticated_content_and_out_of_console() {
    use WebviewExternalLinkDecision::*;
    let gw = Some("https://gateway.test/team/");
    let decide =
        |label, raw: &str| decide_window_navigation(label, &Url::parse(raw).unwrap(), gw, None);
    for raw in [
        "about:blank",
        "https://gateway.test/team/api/deliverables/a%2Fb.html/1/page?standalone=1",
        "https://gateway.test/team/api/deliverables/a%2Fb.html/1/page?frame=1",
        "https://gateway.test/team/api/deliverables/a%2Fb.html/1/page/cap/image.png",
        "https://gateway.test/api/files/a",
        "https://gateway.test/team/api/attachments/b",
        "https://gateway.test/team/api/images/c",
    ] {
        assert_eq!(decide("viewer-17", raw), AllowInWebview, "{raw}");
    }
    for raw in [
        "https://gateway.test/",
        "https://gateway.test/team/issue/I42",
        "https://gateway.test/team/api/issues/I42",
        "https://gateway.test/team/api/deliverables/../settings",
        "https://gateway.test/team/api/deliverables-other/1",
        "tauri://localhost/index.html",
    ] {
        assert_eq!(decide("main", raw), AllowInWebview, "{raw}");
        assert!(
            matches!(decide("viewer-17", raw), BlockDangerous(_)),
            "{raw}"
        );
    }
    let external = "https://docs.test/guide";
    assert!(matches!(decide("viewer-17", external), BlockDangerous(_)));
    assert_eq!(
        decide_webview_new_window_for_origin(&Url::parse(external).unwrap(), gw, None),
        OpenInSystemBrowser(external.into())
    );
    assert!(matches!(
        decide("viewer-17", "file:///etc/passwd"),
        BlockDangerous(_)
    ));
}

#[test]
fn viewer_issue_popup_only_forwards_an_exact_gateway_issue_id() {
    let gw = Some("http://127.0.0.1:17820/team");
    let issue =
        |raw: &str| viewer_issue_target(&Url::parse(raw).unwrap(), gw, None).map(str::to_owned);
    assert_eq!(
        issue("http://localhost:17820/team/issue/I42").as_deref(),
        Some("I42")
    );
    for raw in [
        "http://localhost:17821/team/issue/I42",
        "https://example.org/issue/I42",
        "http://localhost:17820/issue/I",
        "http://localhost:17820/issue/I1234567890123",
        "http://localhost:17820/issue/I42/other",
        "http://localhost:17820/issue/I42?extra",
        "http://localhost:17820/issue/I42#other",
    ] {
        assert_eq!(issue(raw), None, "{raw}");
    }
}

#[test]
fn webview_navigation_and_new_window_decisions_open_safe_external_and_block_dangerous() {
    let gw = Some("http://127.0.0.1:17820");

    // Top-level navigation: allowlisted origins stay inside WebView
    assert_eq!(
        decide_webview_navigation(
            &Url::parse("http://127.0.0.1:17820/workspace").unwrap(),
            gw,
            None,
        ),
        WebviewExternalLinkDecision::AllowInWebview
    );
    assert_eq!(
        decide_webview_navigation(
            &Url::parse("tauri://localhost/index.html").unwrap(),
            gw,
            None,
        ),
        WebviewExternalLinkDecision::AllowInWebview
    );

    // Top-level / child-frame .on_navigation: external URLs are blocked (no zero-gesture browser auto-open);
    // gesture-gated on_new_window opens validated http(s) URLs in the system browser.
    let oauth =
        Url::parse("https://auth.example.com/o/oauth2/v2/auth?client_id=1&state=2").unwrap();
    assert!(matches!(
        decide_webview_navigation(&oauth, gw, None),
        WebviewExternalLinkDecision::BlockDangerous(_)
    ));
    assert_eq!(
        decide_webview_new_window_for_origin(&oauth, gw, None),
        WebviewExternalLinkDecision::OpenInSystemBrowser(oauth.as_str().to_string())
    );

    // Top-level navigation: dangerous schemes are blocked without invoking system browser
    assert!(matches!(
        decide_webview_navigation(&Url::parse("file:///etc/passwd").unwrap(), gw, None),
        WebviewExternalLinkDecision::BlockDangerous(_)
    ));
    assert!(matches!(
        decide_webview_navigation(&Url::parse("javascript:alert(1)").unwrap(), gw, None),
        WebviewExternalLinkDecision::BlockDangerous(_)
    ));
    assert!(matches!(
        decide_webview_navigation(&Url::parse("data:text/html,hi").unwrap(), gw, None),
        WebviewExternalLinkDecision::BlockDangerous(_)
    ));

    let blob = Url::parse("blob:http://127.0.0.1:17820/download").unwrap();
    assert!(matches!(
        decide_webview_navigation(&blob, gw, None),
        WebviewExternalLinkDecision::BlockDangerous(_)
    ));

    // New window (`target="_blank"` / `window.open`): safe http(s) opens in system browser; dangerous blocked
    let docs = Url::parse("https://docs.example.com/guide?ref=leaf&lang=zh").unwrap();
    assert_eq!(
        decide_webview_new_window_for_origin(&docs, None, None),
        WebviewExternalLinkDecision::OpenInSystemBrowser(docs.as_str().to_string())
    );
    assert!(matches!(
        decide_webview_new_window_for_origin(
            &Url::parse("file:///etc/passwd").unwrap(),
            None,
            None
        ),
        WebviewExternalLinkDecision::BlockDangerous(_)
    ));
    assert!(matches!(
        decide_webview_new_window_for_origin(
            &Url::parse("javascript:alert(1)").unwrap(),
            None,
            None
        ),
        WebviewExternalLinkDecision::BlockDangerous(_)
    ));
    assert!(matches!(
        decide_webview_new_window_for_origin(&Url::parse("data:text/html,x").unwrap(), None, None),
        WebviewExternalLinkDecision::BlockDangerous(_)
    ));
    assert!(matches!(
        decide_webview_new_window_for_origin(&Url::parse("about:blank").unwrap(), None, None),
        WebviewExternalLinkDecision::BlockDangerous(_)
    ));

    // Same-origin authenticated deliverables/files/images/attachments open inside an
    // authenticated desktop viewer window (preserving LAN pairing cookies, avoiding 401 JSON).
    let lan_gw = Some("http://192.168.1.50:3140");
    for viewer_url in [
        "http://192.168.1.50:3140/api/deliverables/Owner's-report.html/1/page?standalone=1",
        "http://192.168.1.50:3140/api/deliverables/deliver%2Fchart.png/1/raw",
        "http://192.168.1.50:3140/api/files/abc123",
        "http://192.168.1.50:3140/api/images/deadbeef",
        "http://192.168.1.50:3140/api/attachments/screenshot.png",
    ] {
        let parsed = Url::parse(viewer_url).unwrap();
        assert!(is_same_origin_authenticated_viewer_url(
            &parsed, lan_gw, None
        ));
        assert_eq!(
            decide_webview_new_window_for_origin(&parsed, lan_gw, None),
            WebviewExternalLinkDecision::OpenInViewerWindow(parsed.as_str().to_string())
        );
    }
    // Loopback alias localhost <-> 127.0.0.1 on exact port also matches viewer window
    let local_deliv =
        Url::parse("http://localhost:17820/api/deliverables/a.html/1/page?standalone=1").unwrap();
    assert_eq!(
        decide_webview_new_window_for_origin(&local_deliv, gw, None),
        WebviewExternalLinkDecision::OpenInViewerWindow(local_deliv.as_str().to_string())
    );
    // Different port, external host, or non-viewer path stay out of the viewer window
    for browser_url in [
        "http://192.168.1.50:9999/api/files/abc123",
        "http://192.168.1.50:3140/settings",
        "https://docs.example.com/api/deliverables/x/1/raw",
    ] {
        let parsed = Url::parse(browser_url).unwrap();
        assert!(!is_same_origin_authenticated_viewer_url(
            &parsed, lan_gw, None
        ));
        assert_eq!(
            decide_webview_new_window_for_origin(&parsed, lan_gw, None),
            WebviewExternalLinkDecision::OpenInSystemBrowser(parsed.as_str().to_string())
        );
    }
    // Native download URL & filename sanitization helpers
    assert!(is_allowed_download_url(
        &Url::parse("http://127.0.0.1:17820/api/files/f1?download=1").unwrap()
    ));
    assert!(is_allowed_download_url(
        &Url::parse("blob:http://127.0.0.1:17820/abc").unwrap()
    ));
    assert!(!is_allowed_download_url(
        &Url::parse("file:///etc/passwd").unwrap()
    ));
    assert_eq!(
        suggested_download_filename(
            &Url::parse("http://127.0.0.1:17820/api/files/abc").unwrap(),
            std::path::Path::new("/tmp/Owner's report.pdf"),
        ),
        "Owner's report.pdf"
    );
    assert_eq!(
        suggested_download_filename(
            &Url::parse("http://127.0.0.1:17820/api/attachments/chart%201.png").unwrap(),
            std::path::Path::new(""),
        ),
        "chart 1.png"
    );
}
