use super::*;

#[test]
fn external_browser_url_validator_allows_safe_http_https_and_rejects_dangerous_schemes_and_injection(
) {
    // Safe external http(s) URLs including OAuth query strings with `&`, `%`, `=`, `+`, `-`, `_`, `~`
    let oauth_url = "https://auth.example.com/o/oauth2/v2/auth?client_id=123.example.com&redirect_uri=http%3A%2F%2F127.0.0.1%3A17820%2Fcb&response_type=code&scope=openid%20email&state=abc_123-XYZ~1";
    assert_eq!(
        validate_external_browser_url_str(oauth_url)
            .unwrap()
            .as_str(),
        oauth_url
    );
    assert_eq!(
        validate_external_browser_url(&Url::parse(oauth_url).unwrap()).unwrap(),
        oauth_url
    );
    assert!(validate_external_browser_url_str("http://example.com/docs?q=a+b#section-1").is_ok());
    assert!(validate_external_browser_url_str("https://github.com/org/repo/issues/42").is_ok());
    // Valid RFC 3986 sub-delims (`'`, `;`, `$`) must be permitted (direct OS API, no shell)
    for valid_subdelim in [
        "https://en.wikipedia.org/wiki/Moore's_law",
        "http://127.0.0.1:17820/api/deliverables/Owner's-report.html/1/page?standalone=1",
        "https://api.example.com/v1/items?$filter=active&$top=10",
        "https://example.com/docs/path;v=2?ref=a;b",
    ] {
        assert_eq!(
            validate_external_browser_url_str(valid_subdelim)
                .unwrap()
                .as_str(),
            valid_subdelim,
            "expected valid RFC 3986 sub-delim URL to be allowed: {valid_subdelim}"
        );
        let parsed = Url::parse(valid_subdelim).unwrap();
        assert_eq!(
            validate_external_browser_url(&parsed).unwrap(),
            valid_subdelim
        );
    }

    // Dangerous schemes MUST be rejected fail-closed
    for bad in [
        "file:///etc/passwd",
        "file://C:/Windows/win.ini",
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "vbscript:msgbox(1)",
        "blob:https://example.com/550e8400-e29b-41d4-a716-446655440000",
        "about:blank",
        "tauri://localhost/index.html",
        "ftp://example.com/file.tar.gz",
        "ms-msdt:/id%20PCWDiagnostic",
        "smb://10.0.0.1/share",
        "",
    ] {
        assert!(
            validate_external_browser_url_str(bad).is_err(),
            "expected dangerous URL to be rejected: {bad}"
        );
        if let Ok(parsed) = Url::parse(bad) {
            assert!(
                validate_external_browser_url(&parsed).is_err(),
                "expected parsed dangerous URL to be rejected: {bad}"
            );
        }
    }

    // Control chars, whitespace, double quotes, and non-RFC-3986 metacharacters MUST be rejected fail-closed
    for injection in [
        "https://example.com/?x=`id`",
        "https://example.com/?x=1|calc",
        "https://example.com/?x=\"evil\"",
        "https://example.com/?x=1^&calc",
        "https://example.com/path\\calc",
        "https://example.com/path\ncalc",
        "https://example.com/path\rcalc",
        "https://example.com/path\tfoo",
        "https://example.com/path\0null",
        "https://example.com/with space",
        "https://example.com/<script>",
        "https://example.com/{evil}",
    ] {
        assert!(
            validate_external_browser_url_str(injection).is_err(),
            "expected injection URL string to be rejected: {injection:?}"
        );
    }

    // Even after Url::parse, residual pipe/caret/brace characters are still rejected
    for parsed_injection in [
        "https://example.com/?x=1|calc",
        "https://example.com/?x=1^2",
        "https://example.com/?x={evil}",
    ] {
        let parsed = Url::parse(parsed_injection).unwrap();
        assert!(
            validate_external_browser_url(&parsed).is_err(),
            "expected parsed injection URL to be rejected: {parsed_injection}"
        );
    }
}

#[test]
fn external_browser_limiter_and_bounded_child_reaper_leave_zero_zombies() {
    let limiter = super::ExternalBrowserLaunchLimiter::new(2, 500);
    let p1 = limiter.try_acquire(1_000).expect("first launch allowed");
    // Cooldown blocks immediate second burst at t=1_200ms even when in_flight < max_in_flight.
    assert!(limiter.try_acquire(1_200).is_none());
    // After cooldown (t=1_500ms), second slot succeeds.
    let p2 = limiter
        .try_acquire(1_500)
        .expect("second launch allowed after cooldown");
    // Concurrency cap (2) blocks third launch even after cooldown (t=2_500ms).
    assert!(limiter.try_acquire(2_500).is_none());
    drop(p1);
    let p3 = limiter
        .try_acquire(2_500)
        .expect("slot freed on permit drop");
    drop((p2, p3));

    #[cfg(unix)]
    {
        let mut ok_cmd = std::process::Command::new("/bin/sh");
        ok_cmd.args(["-c", "exit 0"]);
        assert!(super::spawn_and_reap_command_bounded(
            &mut ok_cmd,
            "sh-ok",
            Duration::from_millis(1_000),
        )
        .is_ok());

        let mut fail_cmd = std::process::Command::new("/bin/sh");
        fail_cmd.args(["-c", "exit 3"]);
        assert!(super::spawn_and_reap_command_bounded(
            &mut fail_cmd,
            "sh-fail",
            Duration::from_millis(1_000),
        )
        .is_err());

        // Hung opener times out, is killed + waited, and leaves zero <defunct> zombie.
        let pid_file = tempfile::NamedTempFile::new().unwrap();
        let script = format!("echo $$ > '{}'; exec sleep 30", pid_file.path().display());
        let mut hung_cmd = std::process::Command::new("/bin/sh");
        hung_cmd.args(["-c", &script]);
        let err = super::spawn_and_reap_command_bounded(
            &mut hung_cmd,
            "sh-hung",
            Duration::from_millis(120),
        )
        .unwrap_err();
        assert!(err.contains("timed out"));
        let recorded_pid: u32 = std::fs::read_to_string(pid_file.path())
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        assert!(
            !crate::local_runtime::unix_pid_is_alive(recorded_pid),
            "timed-out browser opener child must be killed and reaped"
        );
        assert!(
            !std::path::Path::new(&format!("/proc/{recorded_pid}")).exists(),
            "reaped child must not remain as a /proc zombie entry"
        );
    }
}
