use super::*;

pub(super) fn is_ipc_selftest_enabled() -> bool {
    std::env::var(IPC_SELFTEST_ENV_VAR).as_deref() == Ok("1")
}

pub(super) fn is_ipc_selftest_target_url(url: &Url) -> bool {
    url.scheme() == "http" && url.host_str().map(is_loopback_host_str).unwrap_or(false)
}

pub(super) fn is_loopback_host_str(host: &str) -> bool {
    matches!(
        host.to_ascii_lowercase().as_str(),
        "127.0.0.1" | "localhost" | "[::1]" | "::1"
    )
}

/// Returns the canonical permission list from `capabilities/default.json` so dynamic
/// runtime capabilities for loopback custom origins (e.g. `https://127.0.0.1:*`) stay 1:1 with
/// the static loopback capability without duplicating permission strings.
pub fn default_capability_permissions() -> Vec<String> {
    let cap: Value = serde_json::from_str(include_str!("../../capabilities/default.json"))
        .expect("capabilities/default.json must be valid JSON");
    cap.get("permissions")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// Returns the strictly minimal window-helper permission subset allowed for non-loopback
/// `https://` remote Gateway origins (`LEAF_DESKTOP_GATEWAY_URL`).
///
/// Never grants `core:default`, event eavesdropping, or any local Sidecar / local runtime
/// control-plane commands (`scan_local_tools`, `save_capability_config`,
/// `panic_stop`, etc.).
pub fn remote_gateway_capability_permissions() -> Vec<String> {
    vec![
        "allow-leaf-desktop-focus-main-window".to_string(),
        "allow-leaf-desktop-send-notification".to_string(),
        "allow-leaf-desktop-set-unread-count".to_string(),
        "allow-leaf-desktop-save-text-file".to_string(),
        "allow-leaf-desktop-confirm-quit".to_string(),
        "allow-leaf-desktop-cancel-quit".to_string(),
    ]
}

/// Selects the dynamic capability permission set for `gateway_url`:
/// - Loopback origins (`127.0.0.1`, `localhost`, `[::1]`) receive `default_capability_permissions()`.
/// - Non-loopback `https://` remote origins receive ONLY `remote_gateway_capability_permissions()`.
pub fn dynamic_gateway_capability_permissions(gateway_url: &Url) -> Vec<String> {
    if gateway_url.host_str().is_some_and(is_loopback_host_str) {
        default_capability_permissions()
    } else {
        remote_gateway_capability_permissions()
    }
}

/// Returns `true` when `url` is already statically covered by `capabilities/default.json`
/// (`http://127.0.0.1:*/*`, `http://localhost:*/*`, `http://[\:\:1]:*/*`).
pub fn is_statically_covered_by_default_capability(url: &Url) -> bool {
    url.scheme() == "http"
        && url.username().is_empty()
        && url.password().is_none()
        && url.host_str().map(is_loopback_host_str).unwrap_or(false)
}

/// Builds a strict WHATWG `URLPattern` string matching ONLY the exact origin
/// (scheme + host + explicit port) of `gateway_url` across all paths (`/*`),
/// escaping colons inside IPv6 host literals (e.g. `[::1]` -> `[\:\:1]`) so
/// Tauri v2's `urlpattern` tokenizer never treats IPv6 colons as named groups.
///
/// Non-loopback origins MUST use `https://`; cleartext `http://` is permitted ONLY for loopback.
pub fn build_remote_origin_url_pattern(gateway_url: &str) -> Option<String> {
    let parsed = Url::parse(gateway_url.trim()).ok()?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    let host = parsed.host_str()?.trim();
    if host.is_empty() {
        return None;
    }
    let is_loopback = is_loopback_host_str(host);
    let scheme_ok = if is_loopback {
        matches!(parsed.scheme(), "http" | "https")
    } else {
        parsed.scheme() == "https"
    };
    if !scheme_ok {
        return None;
    }
    let escaped_host = if host.starts_with('[') && host.ends_with(']') {
        host.replace(':', "\\:")
    } else {
        host.to_string()
    };
    match parsed.port() {
        Some(port) => Some(format!("{}://{escaped_host}:{port}/*", parsed.scheme())),
        None => Some(format!("{}://{escaped_host}/*", parsed.scheme())),
    }
}

static REGISTERED_DYNAMIC_CAPABILITIES: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

/// Dynamically grants `"main"` window an exact-origin runtime capability before WebView navigation:
/// - Loopback HTTPS origins receive `default_capability_permissions()`.
/// - Non-loopback HTTPS origins receive ONLY `remote_gateway_capability_permissions()` (pure window helpers).
/// - Non-loopback cleartext `http://` origins are rejected fail-closed.
pub(crate) fn ensure_dynamic_gateway_capability(
    app_handle: &tauri::AppHandle,
    gateway_url: &str,
) -> Result<bool, String> {
    let parsed = Url::parse(gateway_url.trim())
        .map_err(|e| format!("invalid gateway URL for dynamic capability: {e}"))?;
    if is_statically_covered_by_default_capability(&parsed) {
        return Ok(false);
    }
    let Some(pattern) = build_remote_origin_url_pattern(gateway_url) else {
        return Err(format!(
            "refusing to grant dynamic capability to unsupported or non-HTTPS remote gateway URL: {gateway_url}"
        ));
    };
    let perms = dynamic_gateway_capability_permissions(&parsed);
    let is_loopback = parsed.host_str().is_some_and(is_loopback_host_str);
    let cap_id = format!(
        "dynamic-gateway-{}-{}",
        if is_loopback { "local" } else { "remote" },
        crate::sidecar::sha256_hex_16(&pattern)
    );
    let registry = REGISTERED_DYNAMIC_CAPABILITIES.get_or_init(|| Mutex::new(HashSet::new()));
    {
        let guard = match registry.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if guard.contains(&cap_id) {
            return Ok(false);
        }
    }
    let mut builder = tauri::ipc::CapabilityBuilder::new(cap_id.clone())
        .local(false)
        .window("main")
        .remote(pattern.clone());
    for perm in perms {
        builder = builder.permission(perm);
    }
    app_handle
        .add_capability(builder)
        .map_err(|e| format!("failed to add dynamic capability for {pattern}: {e}"))?;
    let mut guard = match registry.lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };
    guard.insert(cap_id);
    Ok(true)
}

pub(super) fn url_matches_allowed_origin(candidate: &Url, allowed_raw: &str) -> bool {
    let Ok(allowed) = Url::parse(allowed_raw.trim()) else {
        return false;
    };
    if candidate.scheme() != allowed.scheme() {
        return false;
    }
    if candidate.port_or_known_default() != allowed.port_or_known_default() {
        return false;
    }
    let (Some(cand_host), Some(allowed_host)) = (candidate.host_str(), allowed.host_str()) else {
        return false;
    };
    if cand_host.eq_ignore_ascii_case(allowed_host) {
        return true;
    }
    // Treat 127.0.0.1 and localhost as equivalent ONLY when both are loopback on the exact same port.
    is_loopback_host_str(cand_host) && is_loopback_host_str(allowed_host)
}

pub(super) fn is_allowed_webview_navigation_url_for_platform(
    url: &Url,
    allowed_gateway_url: Option<&str>,
    dev_url: Option<&str>,
    allow_windows_tauri_localhost: bool,
) -> bool {
    // WebKit also sends FrameHost's sandboxed iframe navigation through this guard.
    // Rejecting the exact about:srcdoc URL leaves the fetched HTML preview blank.
    if matches!(url.as_str(), "about:blank" | "about:srcdoc") {
        return true;
    }
    if url.scheme() == "tauri" {
        return url.port().is_none()
            && url.username().is_empty()
            && url.password().is_none()
            && matches!(url.host_str(), None | Some("localhost"));
    }
    if allow_windows_tauri_localhost
        && matches!(url.scheme(), "http" | "https")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url
            .host_str()
            .map(|h| h.eq_ignore_ascii_case("tauri.localhost"))
            .unwrap_or(false)
    {
        return true;
    }
    if let Some(gw) = allowed_gateway_url.map(str::trim).filter(|s| !s.is_empty()) {
        if url_matches_allowed_origin(url, gw) {
            return true;
        }
    }
    if let Some(dev) = dev_url.map(str::trim).filter(|s| !s.is_empty()) {
        if url_matches_allowed_origin(url, dev) {
            return true;
        }
    }
    false
}

/// Enforces a strict navigation allowlist inside the privileged Tauri WebView so external
/// untrusted origins (or unrelated local ports) cannot navigate inside the main window and
/// invoke `leaf_desktop_*` commands.
pub fn is_allowed_webview_navigation_url(
    url: &Url,
    allowed_gateway_url: Option<&str>,
    dev_url: Option<&str>,
) -> bool {
    is_allowed_webview_navigation_url_for_platform(
        url,
        allowed_gateway_url,
        dev_url,
        cfg!(target_os = "windows"),
    )
}

/// Verifies at the `#[tauri::command]` boundary that a local control-plane IPC caller is the
/// `"main"` WebView currently loaded on a bundled local Tauri origin (`tauri://localhost` or
/// Windows default-port `http(s)://tauri.localhost`) or an active bound **loopback** Gateway/dev
/// origin (`127.0.0.1`, `localhost`, `[::1]`).
///
/// Non-loopback remote Gateway origins (`https://gw.example.com`, `https://192.168.x.x:*`),
/// secondary `"viewer-*"` windows, `about:blank`/`about:srcdoc`, and unbound loopback ports are
/// rejected fail-closed even if `withGlobalTauri` is enabled.
pub fn is_local_control_plane_webview_url_for_platform(
    label: &str,
    url: &Url,
    allowed_gateway_url: Option<&str>,
    dev_url: Option<&str>,
    allow_windows_tauri_localhost: bool,
) -> bool {
    if label != "main" {
        return false;
    }
    if url.scheme() == "tauri" {
        return url.port().is_none()
            && url.username().is_empty()
            && url.password().is_none()
            && matches!(url.host_str(), None | Some("localhost"));
    }
    if allow_windows_tauri_localhost
        && matches!(url.scheme(), "http" | "https")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url
            .host_str()
            .is_some_and(|h| h.eq_ignore_ascii_case("tauri.localhost"))
    {
        return true;
    }
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || !url.host_str().is_some_and(is_loopback_host_str)
    {
        return false;
    }
    if let Some(gw) = allowed_gateway_url.map(str::trim).filter(|s| !s.is_empty()) {
        if url_matches_allowed_origin(url, gw) {
            return true;
        }
    }
    if let Some(dev) = dev_url.map(str::trim).filter(|s| !s.is_empty()) {
        if url_matches_allowed_origin(url, dev) {
            return true;
        }
    }
    false
}

/// Allows the main Console to call only the two local-runtime recovery commands while the
/// renderer is still loaded on the last loopback Gateway origin from this Desktop session.
/// The origin is kept separate from the active navigation allowlist and is never accepted for
/// remote hosts, secondary windows, or a healthy runtime.
pub(super) fn is_local_runtime_recovery_webview_url(
    label: &str,
    url: &Url,
    recovery_gateway_url: Option<&str>,
) -> bool {
    if label != "main"
        || !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || !url.host_str().is_some_and(is_loopback_host_str)
    {
        return false;
    }
    recovery_gateway_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some_and(|gateway| url_matches_allowed_origin(url, gateway))
}

fn ensure_local_control_plane_origin_with_recovery(
    label: &str,
    current_url: Option<&Url>,
    state: &AppState,
    allow_recovery: bool,
) -> Result<(), HostBridgeRpcError> {
    let Some(url) = current_url else {
        return Err(HostBridgeRpcError::fail_closed(
            "无法校验桌面宿主控制面调用来源 URL",
        ));
    };
    let allowed_gateway = state.local_runtime.allowed_gateway_url();
    let recovery_gateway = if allow_recovery {
        match state.local_runtime.status().phase.as_str() {
            "starting" | "error" | "crashed" => state.local_runtime.recovery_gateway_url(),
            _ => None,
        }
    } else {
        None
    };
    #[cfg(debug_assertions)]
    let dev_url: Option<&str> = Some("http://localhost:5173");
    #[cfg(not(debug_assertions))]
    let dev_url: Option<&str> = None;

    let active_origin_allowed = is_local_control_plane_webview_url_for_platform(
        label,
        url,
        allowed_gateway.as_deref(),
        dev_url,
        cfg!(target_os = "windows"),
    );
    let recovery_origin_allowed =
        is_local_runtime_recovery_webview_url(label, url, recovery_gateway.as_deref());
    if !active_origin_allowed && !recovery_origin_allowed {
        return Err(HostBridgeRpcError::fail_closed(
            "拒绝非本机回环来源调用桌面宿主特权控制命令",
        ));
    }
    Ok(())
}

pub(super) fn ensure_local_control_plane_origin(
    label: &str,
    current_url: Option<&Url>,
    state: &AppState,
) -> Result<(), HostBridgeRpcError> {
    ensure_local_control_plane_origin_with_recovery(label, current_url, state, false)
}

pub(super) fn ensure_local_control_plane_webview(
    webview: &tauri::Webview,
    state: &AppState,
) -> Result<(), HostBridgeRpcError> {
    let url = webview.url().ok();
    ensure_local_control_plane_origin(webview.label(), url.as_ref(), state)
}

pub(super) fn ensure_local_runtime_recovery_webview(
    webview: &tauri::Webview,
    state: &AppState,
) -> Result<(), HostBridgeRpcError> {
    let url = webview.url().ok();
    ensure_local_control_plane_origin_with_recovery(webview.label(), url.as_ref(), state, true)
}
