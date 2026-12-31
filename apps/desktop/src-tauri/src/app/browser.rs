use super::*;

const MAX_EXTERNAL_BROWSER_URL_BYTES: usize = 8_192;

fn has_unsafe_external_url_chars(raw: &str) -> bool {
    // External openers invoke OS APIs directly (open / xdg-open / ShellExecuteW) without a shell.
    // Permit valid RFC 3986 sub-delims (`'`, `;`, `$`) so filenames like `Owner's-report.html`
    // and docs/API query URLs work, while still rejecting control chars, ASCII whitespace,
    // double quotes (Win32 argv splitting), and non-RFC-3986 metacharacters.
    raw.bytes().any(|b| {
        b < 0x20
            || b == 0x7f
            || b.is_ascii_whitespace()
            || matches!(
                b,
                b'`' | b'|' | b'<' | b'>' | b'"' | b'\\' | b'^' | b'{' | b'}'
            )
    })
}

/// Strictly validates a raw external URL string before passing it to the OS default browser.
/// Allows ONLY `http://` and `https://` URLs with a non-empty host, rejecting dangerous schemes
/// (`file:`, `javascript:`, `data:`, etc.), control characters, whitespace, and command-injection
/// metacharacters before `Url::parse` can silently strip ASCII tabs or newlines.
pub fn validate_external_browser_url_str(raw: &str) -> Result<Url, String> {
    if raw.is_empty() {
        return Err("external URL must not be empty".to_string());
    }
    if raw.len() > MAX_EXTERNAL_BROWSER_URL_BYTES {
        return Err("external URL exceeds maximum safe length".to_string());
    }
    if has_unsafe_external_url_chars(raw) {
        return Err(
            "external URL contains unsafe control or command-injection characters".to_string(),
        );
    }
    let parsed = Url::parse(raw).map_err(|e| format!("invalid external URL: {e}"))?;
    let _ = validate_external_browser_url(&parsed)?;
    Ok(parsed)
}

/// Strictly validates a parsed `Url` for launching in the user's system default browser.
pub fn validate_external_browser_url(url: &Url) -> Result<String, String> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err(format!(
            "refusing non-http(s) external URL scheme: {}",
            url.scheme()
        ));
    }
    let Some(host) = url.host_str() else {
        return Err("external URL is missing host".to_string());
    };
    if host.is_empty() {
        return Err("external URL host must not be empty".to_string());
    }
    let raw = url.as_str();
    if raw.len() > MAX_EXTERNAL_BROWSER_URL_BYTES {
        return Err("external URL exceeds maximum safe length".to_string());
    }
    if !(raw.starts_with("http://") || raw.starts_with("https://")) {
        return Err("external URL must start with http:// or https://".to_string());
    }
    if has_unsafe_external_url_chars(raw) {
        return Err(
            "external URL contains unsafe control or command-injection characters".to_string(),
        );
    }
    Ok(raw.to_string())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WebviewExternalLinkDecision {
    AllowInWebview,
    OpenInViewerWindow(String),
    OpenInSystemBrowser(String),
    BlockDangerous(String),
}

pub(crate) fn gateway_relative_path<'a>(
    url: &'a Url,
    allowed_gateway_url: Option<&str>,
    dev_url: Option<&str>,
) -> Option<&'a str> {
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    let base = [allowed_gateway_url, dev_url]
        .into_iter()
        .flatten()
        .find(|base| url_matches_allowed_origin(url, base))?;
    let parsed = Url::parse(base.trim()).ok()?;
    let path = url.path();
    Some(
        path.strip_prefix(parsed.path().trim_end_matches('/'))
            .unwrap_or(path),
    )
}

/// The viewer shares LAN pairing cookies but has no desktop IPC permissions.
pub fn is_same_origin_authenticated_viewer_url(
    url: &Url,
    allowed_gateway_url: Option<&str>,
    dev_url: Option<&str>,
) -> bool {
    gateway_relative_path(url, allowed_gateway_url, dev_url).is_some_and(|path| {
        path.starts_with("/api/deliverables/")
            || path.starts_with("/api/files/")
            || path.starts_with("/api/images/")
            || path.starts_with("/api/attachments/")
    })
}

pub(super) fn viewer_issue_target<'a>(
    url: &'a Url,
    allowed_gateway_url: Option<&str>,
    dev_url: Option<&str>,
) -> Option<&'a str> {
    if url.query().is_some() || url.fragment().is_some() {
        return None;
    }
    let id = gateway_relative_path(url, allowed_gateway_url, dev_url)?.strip_prefix("/issue/")?;
    let digits = id.strip_prefix('I')?;
    ((1..=12).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit())).then_some(id)
}

/// Decides how `leaf-nav-guard` (`.on_navigation`) handles a WebView navigation request:
/// - Allowlisted origins and internal blank/srcdoc documents stay inside the WebView.
/// - Non-allowlisted / external URLs are ALWAYS blocked (`BlockDangerous`) in `.on_navigation`
///   without launching the system browser, because WebKit routes sandboxed child `<iframe>`
///   navigations (`FrameHost` HTML deliverables) through `.on_navigation` without user-gesture
///   state. Legitimate external & OAuth links open exclusively via gesture-protected `on_new_window`.
pub fn decide_webview_navigation(
    url: &Url,
    allowed_gateway_url: Option<&str>,
    dev_url: Option<&str>,
) -> WebviewExternalLinkDecision {
    if is_allowed_webview_navigation_url(url, allowed_gateway_url, dev_url) {
        return WebviewExternalLinkDecision::AllowInWebview;
    }
    WebviewExternalLinkDecision::BlockDangerous(
        "non-allowlisted or child-frame external navigation blocked; external links require user-gesture new-window".to_string(),
    )
}

pub(super) fn decide_window_navigation(
    label: &str,
    url: &Url,
    allowed_gateway_url: Option<&str>,
    dev_url: Option<&str>,
) -> WebviewExternalLinkDecision {
    let decision = decide_webview_navigation(url, allowed_gateway_url, dev_url);
    if label.starts_with("viewer-")
        && decision == WebviewExternalLinkDecision::AllowInWebview
        && url.as_str() != "about:blank"
        && !is_same_origin_authenticated_viewer_url(url, allowed_gateway_url, dev_url)
    {
        return WebviewExternalLinkDecision::BlockDangerous("outside viewer routes".into());
    }
    decision
}

/// Decides how `on_new_window` (`target="_blank"` / `window.open`) handles a popup URL:
/// - Same-origin authenticated deliverable/file/image/attachment routes open in a secondary
///   unprivileged desktop WebView window (sharing the session cookie jar, zero `leaf_desktop_*`
///   IPC permissions).
/// - Other validated `http://`/`https://` URLs open in the user's system browser.
/// - Dangerous schemes or unsafe URLs are blocked fail-closed.
pub fn decide_webview_new_window_for_origin(
    url: &Url,
    allowed_gateway_url: Option<&str>,
    dev_url: Option<&str>,
) -> WebviewExternalLinkDecision {
    match validate_external_browser_url(url) {
        Ok(safe_url) => {
            if is_same_origin_authenticated_viewer_url(url, allowed_gateway_url, dev_url) {
                WebviewExternalLinkDecision::OpenInViewerWindow(safe_url)
            } else {
                WebviewExternalLinkDecision::OpenInSystemBrowser(safe_url)
            }
        }
        Err(reason) => WebviewExternalLinkDecision::BlockDangerous(reason),
    }
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
pub(crate) fn spawn_and_reap_command_bounded(
    cmd: &mut std::process::Command,
    label: &str,
    wait_timeout: Duration,
) -> Result<(), String> {
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to launch {label}: {e}"))?;
    let deadline = std::time::Instant::now() + wait_timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if status.success() {
                    return Ok(());
                }
                return Err(format!("{label} exited with {status}"));
            }
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!(
                        "{label} timed out after {}ms and was terminated",
                        wait_timeout.as_millis()
                    ));
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(e) => {
                let _ = child.wait();
                return Err(format!("failed waiting for {label}: {e}"));
            }
        }
    }
}

fn open_validated_url_in_system_browser(safe_url: &str) -> Result<(), String> {
    let validated = validate_external_browser_url_str(safe_url)?;
    let href = validated.as_str();
    #[cfg(target_os = "macos")]
    {
        let mut cmd = std::process::Command::new("/usr/bin/open");
        cmd.arg(href)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        spawn_and_reap_command_bounded(
            &mut cmd,
            "/usr/bin/open",
            Duration::from_millis(EXTERNAL_BROWSER_REAP_TIMEOUT_MS),
        )
    }
    #[cfg(target_os = "linux")]
    {
        let mut cmd = std::process::Command::new("xdg-open");
        cmd.arg(href)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        spawn_and_reap_command_bounded(
            &mut cmd,
            "xdg-open",
            Duration::from_millis(EXTERNAL_BROWSER_REAP_TIMEOUT_MS),
        )
    }
    #[cfg(target_os = "windows")]
    {
        #[link(name = "shell32")]
        extern "system" {
            fn ShellExecuteW(
                hwnd: isize,
                lp_operation: *const u16,
                lp_file: *const u16,
                lp_parameters: *const u16,
                lp_directory: *const u16,
                n_show_cmd: i32,
            ) -> isize;
        }
        const SW_SHOWNORMAL: i32 = 1;
        let op_wide: Vec<u16> = "open\0".encode_utf16().collect();
        let url_wide: Vec<u16> = href.encode_utf16().chain(std::iter::once(0)).collect();
        // SAFETY: `op_wide` and `url_wide` are NUL-terminated UTF-16 buffers valid for the call.
        let rc = unsafe {
            ShellExecuteW(
                0,
                op_wide.as_ptr(),
                url_wide.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        if rc <= 32 {
            return Err(format!("ShellExecuteW failed with code {rc}"));
        }
        Ok(())
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        let _ = href;
        Err("unsupported OS for system browser opener".to_string())
    }
}

struct ExternalBrowserLimiterInner {
    in_flight: usize,
    last_launch_ms: Option<u64>,
}

/// Bounds concurrent OS browser-opener tasks and enforces a minimum cooldown between external URL
/// launches so burst clicks or compromised renderer loops can never spawn unbounded OS threads.
pub(crate) struct ExternalBrowserLaunchLimiter {
    max_in_flight: usize,
    cooldown_ms: u64,
    inner: Mutex<ExternalBrowserLimiterInner>,
}

pub(crate) struct ExternalBrowserLaunchPermit<'a> {
    limiter: &'a ExternalBrowserLaunchLimiter,
}

impl Drop for ExternalBrowserLaunchPermit<'_> {
    fn drop(&mut self) {
        let mut guard = self.limiter.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.in_flight = guard.in_flight.saturating_sub(1);
    }
}

impl ExternalBrowserLaunchLimiter {
    pub(crate) const fn new(max_in_flight: usize, cooldown_ms: u64) -> Self {
        Self {
            max_in_flight,
            cooldown_ms,
            inner: Mutex::new(ExternalBrowserLimiterInner {
                in_flight: 0,
                last_launch_ms: None,
            }),
        }
    }

    pub(crate) fn try_acquire(&self, now_ms: u64) -> Option<ExternalBrowserLaunchPermit<'_>> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.in_flight >= self.max_in_flight {
            return None;
        }
        if let Some(last) = guard.last_launch_ms {
            if now_ms.saturating_sub(last) < self.cooldown_ms {
                return None;
            }
        }
        guard.in_flight += 1;
        guard.last_launch_ms = Some(now_ms);
        Some(ExternalBrowserLaunchPermit { limiter: self })
    }
}

static EXTERNAL_BROWSER_LIMITER: ExternalBrowserLaunchLimiter = ExternalBrowserLaunchLimiter::new(
    MAX_INFLIGHT_EXTERNAL_BROWSER_OPENERS,
    EXTERNAL_BROWSER_COOLDOWN_MS,
);

fn monotonic_millis() -> u64 {
    static EPOCH: OnceLock<std::time::Instant> = OnceLock::new();
    EPOCH
        .get_or_init(std::time::Instant::now)
        .elapsed()
        .as_millis() as u64
}

pub(super) fn open_external_url_in_background(safe_url: String) {
    let Some(permit) = EXTERNAL_BROWSER_LIMITER.try_acquire(monotonic_millis()) else {
        eprintln!(
            "[leaf-desktop] throttled external browser launch request (max_in_flight={}, cooldown={}ms)",
            MAX_INFLIGHT_EXTERNAL_BROWSER_OPENERS, EXTERNAL_BROWSER_COOLDOWN_MS
        );
        return;
    };
    drop(tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        if let Err(err) = open_validated_url_in_system_browser(&safe_url) {
            eprintln!("[leaf-desktop] failed to open external URL in system browser: {err}");
        }
    }));
}
