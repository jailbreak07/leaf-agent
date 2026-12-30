//! Leaf Agent cross-platform Tauri v2 desktop host library (macOS + Windows + Linux).
//!
//! Exposes `leaf_desktop_*` commands matching
//! `HOST_BRIDGE_COMMANDS`, and `LocalRuntimeBootScreen` in
//! `apps/console/`, backed by the Node 24 `@leaf/desktop` sidecar over Unix Domain Socket
//! (macOS/Linux) or Named Pipe (Windows) plus the in-process `LocalRuntimeManager`.

mod instance;
#[cfg(target_os = "linux")]
mod linux_drop;
pub mod local_runtime;
#[cfg(any(target_os = "macos", test))]
mod macos_upgrade;
mod notification;
pub mod platform_windows;
mod power;
pub mod sidecar;
pub mod tray_and_hotkeys;

use crate::local_runtime::LocalRuntimeManager;
use crate::sidecar::{HostBridgeRpcError, SidecarSupervisor};
use crate::tray_and_hotkeys::{
    format_quit_confirmation_message, refresh_quit_menu, ActiveTaskState, GlobalHotkeyRegistration,
    QuitDecision, QuitGuardState, WindowCloseEffect, QUIT_CONFIRMATION_EVENT_CHANNEL,
    QUIT_STATUS_POLL_TIMEOUT_MS,
};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::webview::{Color, DownloadEvent, NewWindowResponse, PageLoadEvent};
use tauri::{
    Emitter, Listener, Manager, RunEvent, State, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};

// desktop-runtime.mjs reserves 5.5s for its graceful drain. Keep one second of host-side
// headroom so Rust cannot SIGKILL the Node process before that contract completes.
const EXIT_SHUTDOWN_MAX_BLOCK_MS: u64 = 6_500;
pub const EXIT_FALLBACK_PROCESS_EXIT_WAIT_MS: u64 = EXIT_SHUTDOWN_MAX_BLOCK_MS + 1_000;
const PACKAGE_UPGRADE_DRAIN_POLL_INTERVAL_MS: u64 = 1_000;
const PACKAGE_UPGRADE_DRAIN_TIMEOUT_SECS: u64 = 180;
pub const MAX_INFLIGHT_EXTERNAL_BROWSER_OPENERS: usize = 2;
pub const EXTERNAL_BROWSER_COOLDOWN_MS: u64 = 500;
pub const EXTERNAL_BROWSER_REAP_TIMEOUT_MS: u64 = 10_000;
pub const MAX_WEBVIEW_DOWNLOADS_PER_WINDOW: usize = 2;
pub const MAX_WEBVIEW_DOWNLOADS_GLOBAL: usize = 4;
pub const MAX_WEBVIEW_DOWNLOAD_BYTES: u64 = 512 * 1024 * 1024;
const WINDOWS_SAFE_NON_VERBATIM_MAX_LEN: usize = 260;
const IPC_SELFTEST_ENV_VAR: &str = "LEAF_DESKTOP_IPC_SELFTEST";
const IPC_SELFTEST_RESULT_EVENT: &str = "leaf-desktop://ipc-selftest-result";
pub const DOWNLOAD_RESULT_EVENT_CHANNEL: &str = "leaf-desktop://download-result";
pub const DEEP_LINK_EVENT_CHANNEL: &str = "leaf-desktop://deep-link";
pub const MAX_PENDING_DEEP_LINKS: usize = 16;
const BOOT_FATAL_LOG_FILENAME: &str = "boot-fatal.log";
#[cfg(any(target_os = "linux", test))]
const WEBVIEW_BOOT_INFLIGHT_FILENAME: &str = "webview-boot-inflight";
const ALLOWED_DEEP_LINK_ACTIONS: &[&str] = &[
    "open",
    "workbench",
    "issue",
    "issues",
    "onboarding",
    "oauth",
    "pair",
    "pairing",
    "settings",
];
const IPC_SELFTEST_REPORT_FILENAME: &str = "webview-acl-selftest.json";
const IPC_SELFTEST_TIMEOUT_SECS: u64 = 45;
const MAIN_WINDOW_BOUNDS_FILENAME: &str = "window-bounds.json";

#[derive(Debug, Clone, Copy, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedMainWindowBounds {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    maximized: bool,
    #[serde(default)]
    scale_factor: f64,
}

trait MainWindowGeometry {
    fn is_maximized(&self) -> tauri::Result<bool>;
    fn is_minimized(&self) -> tauri::Result<bool>;
    fn scale_factor(&self) -> tauri::Result<f64>;
    fn outer_position(&self) -> tauri::Result<tauri::PhysicalPosition<i32>>;
    fn outer_size(&self) -> tauri::Result<tauri::PhysicalSize<u32>>;
    fn available_monitors(&self) -> tauri::Result<Vec<tauri::Monitor>>;
    fn set_size(&self, size: tauri::Size) -> tauri::Result<()>;
    fn set_position(&self, position: tauri::Position) -> tauri::Result<()>;
    fn maximize(&self) -> tauri::Result<()>;
}

impl<R: tauri::Runtime> MainWindowGeometry for tauri::Window<R> {
    fn is_maximized(&self) -> tauri::Result<bool> {
        self.is_maximized()
    }
    fn is_minimized(&self) -> tauri::Result<bool> {
        self.is_minimized()
    }
    fn scale_factor(&self) -> tauri::Result<f64> {
        self.scale_factor()
    }
    fn outer_position(&self) -> tauri::Result<tauri::PhysicalPosition<i32>> {
        self.outer_position()
    }
    fn outer_size(&self) -> tauri::Result<tauri::PhysicalSize<u32>> {
        self.outer_size()
    }
    fn available_monitors(&self) -> tauri::Result<Vec<tauri::Monitor>> {
        self.available_monitors()
    }
    fn set_size(&self, size: tauri::Size) -> tauri::Result<()> {
        self.set_size(size)
    }
    fn set_position(&self, position: tauri::Position) -> tauri::Result<()> {
        self.set_position(position)
    }
    fn maximize(&self) -> tauri::Result<()> {
        self.maximize()
    }
}

impl<R: tauri::Runtime> MainWindowGeometry for tauri::WebviewWindow<R> {
    fn is_maximized(&self) -> tauri::Result<bool> {
        self.is_maximized()
    }
    fn is_minimized(&self) -> tauri::Result<bool> {
        self.is_minimized()
    }
    fn scale_factor(&self) -> tauri::Result<f64> {
        self.scale_factor()
    }
    fn outer_position(&self) -> tauri::Result<tauri::PhysicalPosition<i32>> {
        self.outer_position()
    }
    fn outer_size(&self) -> tauri::Result<tauri::PhysicalSize<u32>> {
        self.outer_size()
    }
    fn available_monitors(&self) -> tauri::Result<Vec<tauri::Monitor>> {
        self.available_monitors()
    }
    fn set_size(&self, size: tauri::Size) -> tauri::Result<()> {
        self.set_size(size)
    }
    fn set_position(&self, position: tauri::Position) -> tauri::Result<()> {
        self.set_position(position)
    }
    fn maximize(&self) -> tauri::Result<()> {
        self.maximize()
    }
}

fn main_window_bounds_path() -> PathBuf {
    local_runtime::resolve_local_data_dir().join(MAIN_WINDOW_BOUNDS_FILENAME)
}

fn save_main_window_bounds(window: &impl MainWindowGeometry) {
    if window.is_minimized().unwrap_or(false) {
        return;
    }
    if window.is_maximized().unwrap_or(false) {
        // Keep the last restored geometry while maximized so a later unmaximize does not lose it.
        if let Ok(raw) = std::fs::read_to_string(main_window_bounds_path()) {
            if let Ok(mut bounds) = serde_json::from_str::<PersistedMainWindowBounds>(&raw) {
                bounds.maximized = true;
                let _ = local_runtime::write_private_state_file(
                    &main_window_bounds_path(),
                    &serde_json::to_string(&bounds).unwrap_or_default(),
                );
                return;
            }
        }
    }
    let (Ok(position), Ok(size)) = (window.outer_position(), window.outer_size()) else {
        return;
    };
    // Win32 reports minimized windows at (-32000,-32000) with a tiny non-client size. Never
    // persist those sentinels or the next cold launch would restore a postage stamp.
    if position.x <= -30_000 || position.y <= -30_000 || size.width < 960 || size.height < 640 {
        return;
    }
    let bounds = PersistedMainWindowBounds {
        x: position.x,
        y: position.y,
        width: size.width,
        height: size.height,
        maximized: window.is_maximized().unwrap_or(false),
        scale_factor: window.scale_factor().unwrap_or(1.0),
    };
    if let Ok(raw) = serde_json::to_string(&bounds) {
        let _ = local_runtime::write_private_state_file(&main_window_bounds_path(), &raw);
    }
}

static PENDING_BOUNDS_SAVE_GENERATION: AtomicU64 = AtomicU64::new(0);

fn cancel_pending_main_window_bounds_save() {
    PENDING_BOUNDS_SAVE_GENERATION.fetch_add(1, Ordering::SeqCst);
}

fn schedule_main_window_bounds_save<R: tauri::Runtime>(window: tauri::Window<R>) {
    let generation = PENDING_BOUNDS_SAVE_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    tauri::async_runtime::spawn_blocking(move || {
        std::thread::sleep(Duration::from_millis(400));
        if PENDING_BOUNDS_SAVE_GENERATION.load(Ordering::SeqCst) == generation {
            save_main_window_bounds(&window);
        }
    });
}

fn restore_main_window_bounds(window: &impl MainWindowGeometry) {
    let Ok(raw) = std::fs::read_to_string(main_window_bounds_path()) else {
        return;
    };
    let Ok(mut bounds) = serde_json::from_str::<PersistedMainWindowBounds>(&raw) else {
        return;
    };
    let monitors = window.available_monitors().ok().unwrap_or_default();
    let matching_monitor = monitors.iter().position(|monitor| {
        let pos = monitor.position();
        let size = monitor.size();
        bounds.x < pos.x + size.width as i32
            && bounds.x + bounds.width as i32 > pos.x
            && bounds.y < pos.y + size.height as i32
            && bounds.y + bounds.height as i32 > pos.y
    });
    let monitor = matching_monitor
        .and_then(|index| monitors.get(index))
        .or_else(|| monitors.first());
    let Some(monitor) = monitor else {
        return;
    };
    // Clamp against the usable work area so a restored title bar never hides below a menu bar,
    // taskbar, or macOS notch. Scale physical dimensions when moving between DPI monitors.
    let work_area = monitor.work_area();
    let monitor_pos = work_area.position;
    let monitor_size = work_area.size;
    let saved_scale = bounds.scale_factor;
    let current_scale = monitor.scale_factor();
    if saved_scale.is_finite()
        && saved_scale > 0.0
        && current_scale.is_finite()
        && current_scale > 0.0
    {
        let ratio = current_scale / saved_scale;
        if (ratio - 1.0).abs() > f64::EPSILON {
            bounds.width = ((bounds.width as f64) * ratio)
                .round()
                .clamp(960.0, u32::MAX as f64) as u32;
            bounds.height = ((bounds.height as f64) * ratio)
                .round()
                .clamp(640.0, u32::MAX as f64) as u32;
        }
    }
    bounds.width = bounds.width.clamp(480, monitor_size.width.max(480));
    bounds.height = bounds.height.clamp(360, monitor_size.height.max(360));
    if matching_monitor.is_none() {
        // An unplugged external display leaves the saved rectangle off-screen. Center it on the
        // first visible monitor instead of restoring it against an arbitrary edge.
        bounds.x = monitor_pos.x + (monitor_size.width as i32 - bounds.width as i32).max(0) / 2;
        bounds.y = monitor_pos.y + (monitor_size.height as i32 - bounds.height as i32).max(0) / 2;
    } else {
        bounds.x = bounds.x.clamp(
            monitor_pos.x,
            monitor_pos.x + monitor_size.width as i32 - bounds.width as i32,
        );
        bounds.y = bounds.y.clamp(
            monitor_pos.y,
            monitor_pos.y + monitor_size.height as i32 - bounds.height as i32,
        );
    }
    let _ = window.set_size(tauri::Size::Physical(tauri::PhysicalSize {
        width: bounds.width,
        height: bounds.height,
    }));
    let _ = window.set_position(tauri::Position::Physical(tauri::PhysicalPosition {
        x: bounds.x,
        y: bounds.y,
    }));
    if bounds.maximized {
        let _ = window.maximize();
    }
}

const IPC_SELFTEST_SCRIPT: &str = r#"(function () {
  if (window.__LEAF_IPC_SELFTEST_STARTED__) return;
  window.__LEAF_IPC_SELFTEST_STARTED__ = true;
  (async function () {
    var commands = [
      "leaf_desktop_get_node_status",
      "leaf_desktop_get_capability_config",
      "leaf_desktop_get_local_runtime_status"
    ];
    function formatErr(err) {
      if (typeof err === "string") return err;
      if (err && typeof err.message === "string" && err.message.length > 0) {
        return err.code ? (String(err.code) + ": " + err.message) : err.message;
      }
      if (err && typeof err === "object") {
        try {
          var serialized = JSON.stringify(err);
          if (serialized && serialized !== "{}") return serialized;
        } catch (_) {}
      }
      return String(err);
    }
    var aclPattern = /not allowed|permission|acl|forbidden/i;
    var internals = window.__TAURI_INTERNALS__;
    var invoke = internals && typeof internals.invoke === "function"
      ? function (cmd, args) {
          return args === undefined ? internals.invoke(cmd) : internals.invoke(cmd, args);
        }
      : (window.__TAURI__ && window.__TAURI__.core && typeof window.__TAURI__.core.invoke === "function"
          ? function (cmd, args) {
              return args === undefined
                ? window.__TAURI__.core.invoke(cmd)
                : window.__TAURI__.core.invoke(cmd, args);
            }
          : null);
    var results = [];
    var passed = 0;
    var aclDeniedCount = 0;
    for (var i = 0; i < commands.length; i++) {
      var cmd = commands[i];
      if (!invoke) {
        results.push({ command: cmd, ok: false, aclDenied: false, error: "TAURI_INTERNALS_INVOKE_UNAVAILABLE" });
        continue;
      }
      try {
        await invoke(cmd);
        passed += 1;
        results.push({ command: cmd, ok: true, aclDenied: false });
      } catch (err) {
        var msg = formatErr(err);
        var aclDenied = aclPattern.test(msg);
        if (aclDenied) aclDeniedCount += 1;
        results.push({ command: cmd, ok: false, aclDenied: aclDenied, error: msg });
      }
    }
    var report = {
      ok: Boolean(invoke) && passed === commands.length,
      aclOk: Boolean(invoke) && aclDeniedCount === 0,
      passed: passed,
      aclDeniedCount: aclDeniedCount,
      total: commands.length,
      origin: String((window.location && window.location.origin) || ""),
      href: String((window.location && window.location.href) || ""),
      results: results
    };
    try {
      if (window.__TAURI__ && window.__TAURI__.event && typeof window.__TAURI__.event.emit === "function") {
        await window.__TAURI__.event.emit("leaf-desktop://ipc-selftest-result", report);
      } else if (invoke) {
        await invoke("plugin:event|emit", {
          event: "leaf-desktop://ipc-selftest-result",
          payload: report
        });
      }
    } catch (emitErr) {
      try {
        document.title = "LEAF_IPC_SELFTEST_EMIT_ERR:" + formatErr(emitErr);
      } catch (_) {}
    }
  })();
})();"#;

#[cfg(any(target_os = "macos", test))]
fn dock_reopen_needs_focus(
    has_visible_windows: bool,
    main_visible: bool,
    main_minimized: bool,
) -> bool {
    !has_visible_windows || !main_visible || main_minimized
}

fn reopen_main_window(app: &tauri::AppHandle, needs_focus: bool) {
    #[cfg(any(target_os = "macos", test))]
    if macos_upgrade::restart_if_updated(app) {
        return;
    }
    if needs_focus {
        show_and_focus_main_window(app);
    }
}

#[tauri::command]
fn leaf_desktop_focus_main_window(app: tauri::AppHandle) {
    reopen_main_window(&app, true);
}

#[tauri::command]
async fn leaf_desktop_send_notification(
    app: tauri::AppHandle,
    title: String,
    body: String,
    target: Option<String>,
) -> Result<(), String> {
    notification::send(app, title, body, target.unwrap_or_else(|| "test".into())).await
}

#[tauri::command]
fn leaf_desktop_set_unread_count(app: tauri::AppHandle, count: u32) {
    notification::set_unread_count(&app, count);
}

fn show_and_focus_main_window(app: &tauri::AppHandle) {
    tray_and_hotkeys::reveal_main_window(app);
    if let Some(state) = app.try_state::<AppState>() {
        let sup = Arc::clone(&state.sidecar);
        tauri::async_runtime::spawn(async move {
            let _ = sup.invoke("sidecar.window_show", None).await;
        });
    }
}

fn is_ipc_selftest_enabled() -> bool {
    std::env::var(IPC_SELFTEST_ENV_VAR).as_deref() == Ok("1")
}

fn is_ipc_selftest_target_url(url: &Url) -> bool {
    url.scheme() == "http" && url.host_str().map(is_loopback_host_str).unwrap_or(false)
}

fn is_loopback_host_str(host: &str) -> bool {
    matches!(
        host.to_ascii_lowercase().as_str(),
        "127.0.0.1" | "localhost" | "[::1]" | "::1"
    )
}

/// Returns the canonical permission list from `capabilities/default.json` so dynamic
/// runtime capabilities for loopback custom origins (e.g. `https://127.0.0.1:*`) stay 1:1 with
/// the static loopback capability without duplicating permission strings.
pub fn default_capability_permissions() -> Vec<String> {
    let cap: Value = serde_json::from_str(include_str!("../capabilities/default.json"))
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

fn url_matches_allowed_origin(candidate: &Url, allowed_raw: &str) -> bool {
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

fn is_allowed_webview_navigation_url_for_platform(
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
fn is_local_runtime_recovery_webview_url(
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

fn ensure_local_control_plane_origin(
    label: &str,
    current_url: Option<&Url>,
    state: &AppState,
) -> Result<(), HostBridgeRpcError> {
    ensure_local_control_plane_origin_with_recovery(label, current_url, state, false)
}

fn ensure_local_control_plane_webview(
    webview: &tauri::Webview,
    state: &AppState,
) -> Result<(), HostBridgeRpcError> {
    let url = webview.url().ok();
    ensure_local_control_plane_origin(webview.label(), url.as_ref(), state)
}

fn ensure_local_runtime_recovery_webview(
    webview: &tauri::Webview,
    state: &AppState,
) -> Result<(), HostBridgeRpcError> {
    let url = webview.url().ok();
    ensure_local_control_plane_origin_with_recovery(webview.label(), url.as_ref(), state, true)
}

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

fn gateway_relative_path<'a>(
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

fn viewer_issue_target<'a>(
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

fn decide_window_navigation(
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

fn open_external_url_in_background(safe_url: String) {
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

static VIEWER_WINDOW_SEQ: AtomicU64 = AtomicU64::new(1);

fn percent_decode_lossy(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn viewer_window_title_for_url(url: &Url) -> String {
    let candidate = url
        .path_segments()
        .and_then(|segments| {
            let parts: Vec<&str> = segments.filter(|s| !s.is_empty()).collect();
            if parts.len() >= 5 && parts[0] == "api" && parts[1] == "deliverables" {
                Some(parts[2])
            } else {
                parts.last().copied()
            }
        })
        .unwrap_or_default();
    let decoded = percent_decode_lossy(candidate);
    let base = decoded
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .trim();
    if base.is_empty() || base.chars().any(|c| c.is_control()) {
        "Leaf Agent".to_string()
    } else {
        format!("{base} — Leaf Agent")
    }
}

pub fn is_allowed_download_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https" | "blob" | "data")
}

pub fn suggested_download_filename(url: &Url, destination: &std::path::Path) -> String {
    if let Some(name) = destination
        .file_name()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return download_name(name);
    }
    if let Some(seg) = url
        .path_segments()
        .and_then(|mut s| s.next_back())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let decoded = percent_decode_lossy(seg);
        return download_name(&decoded);
    }
    "download".to_string()
}

// Wry needs an immediate destination and WKWebView omits the path on completion.
// Allocate the private directory once at setup. Callbacks only reserve/take names.
struct WebviewDownloads {
    directory: Option<tempfile::TempDir>,
    next: u64,
    active: HashMap<(String, Url), DownloadGroup>,
}

// The numeric staging path is the request ID. Only WKWebView successes
// and some failures omit it, so keep those callbacks together by URL.
#[derive(Default)]
struct DownloadGroup {
    requests: Vec<StagedDownload>,
    pathless: usize,
    succeeded: usize,
    rejected: usize,
}

type SaveChoice = Result<Option<PathBuf>, String>;

struct StagedDownload {
    source: tempfile::TempPath,
    suggested: String,
    choice: tokio::sync::oneshot::Receiver<SaveChoice>,
}

impl WebviewDownloads {
    fn new() -> Self {
        let mut builder = tempfile::Builder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(std::fs::Permissions::from_mode(0o700));
        }
        Self {
            directory: builder.prefix("leaf-download-").tempdir().ok(),
            next: 0,
            active: HashMap::new(),
        }
    }

    fn staged_bytes_on_disk(&self) -> u64 {
        self.active
            .values()
            .flat_map(|group| &group.requests)
            .filter_map(|item| std::fs::metadata(&item.source).ok().map(|m| m.len()))
            .fold(0u64, u64::saturating_add)
    }

    fn reserve(
        &mut self,
        key: (String, Url),
        suggested: String,
    ) -> Option<(PathBuf, tokio::sync::oneshot::Sender<SaveChoice>)> {
        self.reserve_with_limits(
            key,
            suggested,
            MAX_WEBVIEW_DOWNLOADS_PER_WINDOW,
            MAX_WEBVIEW_DOWNLOADS_GLOBAL,
            MAX_WEBVIEW_DOWNLOAD_BYTES,
        )
    }

    fn reserve_with_limits(
        &mut self,
        key: (String, Url),
        suggested: String,
        max_per_window: usize,
        max_global: usize,
        max_staged_bytes: u64,
    ) -> Option<(PathBuf, tokio::sync::oneshot::Sender<SaveChoice>)> {
        let total = self
            .active
            .values()
            .map(|g| g.requests.len())
            .sum::<usize>();
        let window_active = self
            .active
            .iter()
            .filter(|((label, _), _)| label == &key.0)
            .map(|(_, g)| g.requests.len())
            .sum::<usize>();
        if total >= max_global
            || window_active >= max_per_window
            || (key.1.scheme() == "data" && key.1.as_str().len() as u64 > max_staged_bytes)
            || self.staged_bytes_on_disk() >= max_staged_bytes
        {
            if let Some(group) = self.active.get_mut(&key) {
                // Wry may report a pathless failure for a request we refused.
                group.rejected += 1;
            }
            return None;
        }
        self.next += 1;
        let path = self.directory.as_ref()?.path().join(self.next.to_string());
        let source = tempfile::TempPath::try_from_path(path.clone()).ok()?;
        let (send, choice) = tokio::sync::oneshot::channel();
        self.active
            .entry(key)
            .or_default()
            .requests
            .push(StagedDownload {
                source,
                suggested,
                choice,
            });
        Some((path, send))
    }

    fn finish(
        &mut self,
        key: &(String, Url),
        path: Option<&std::path::Path>,
        success: bool,
    ) -> Vec<(StagedDownload, bool)> {
        let mut done = Vec::new();
        let Some(group) = self.active.get_mut(key) else {
            return done;
        };
        if let Some(path) = path {
            // WebKitGTK may return a file URI rather than a native path.
            let decoded = path
                .to_str()
                .filter(|s| s.starts_with("file:"))
                .and_then(|s| Url::parse(s).ok()?.to_file_path().ok());
            let path = decoded.as_deref().unwrap_or(path);
            let Some(i) = group.requests.iter().position(|item| &*item.source == path) else {
                return done;
            };
            done.push((group.requests.swap_remove(i), success));
        } else if !success && group.rejected > 0 {
            group.rejected -= 1;
            return done;
        } else {
            group.pathless += 1;
            group.succeeded += usize::from(success);
        }
        // No FIFO assumption: a pathless callback must never publish or
        // unlink a sibling while it is still writing. With mixed results,
        // publish only when the completed files are unambiguous.
        if group.pathless == group.requests.len() {
            let all_ok = group.pathless == group.succeeded;
            let identifiable = group.succeeded > 0
                && group.requests.iter().filter(|r| r.source.is_file()).count() == group.succeeded;
            for item in group.requests.drain(..) {
                let ok = all_ok || (identifiable && item.source.is_file());
                done.push((item, ok));
            }
            self.active.remove(key);
        }
        done
    }

    fn remove_for_window(&mut self, window_label: &str) -> usize {
        let mut removed = 0;
        self.active.retain(|(label, _), group| {
            if label != window_label {
                return true;
            }
            removed += group.requests.len();
            false
        });
        removed
    }

    fn clear_all_and_cleanup_dir(&mut self) {
        self.active.clear();
        drop(self.directory.take());
    }
}

fn cleanup_webview_downloads(app_handle: &tauri::AppHandle) {
    if let Some(state) = app_handle.try_state::<AppState>() {
        state
            .webview_downloads
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear_all_and_cleanup_dir();
    }
}

fn download_result(app: &tauri::AppHandle, suggested: &str, saved: Option<&std::path::Path>) {
    let name = saved
        .and_then(|path| path.file_name())
        .and_then(|s| s.to_str())
        .unwrap_or(suggested);
    let _ = app.emit(
        DOWNLOAD_RESULT_EVENT_CHANNEL,
        json!({
            "ok": saved.is_some(),
            "fileName": download_name(name),
            "path": saved.map(|p| p.display().to_string()),
        }),
    );
}

fn persist_staged_download_bounded(
    source: tempfile::TempPath,
    path: PathBuf,
    max_bytes: u64,
) -> std::io::Result<PathBuf> {
    use std::io::Read as _;
    let input = std::fs::File::open(&source)?;
    let len = input.metadata()?.len();
    if len > max_bytes {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("staged download exceeds {max_bytes} byte limit ({len} bytes)"),
        ));
    }
    let mut bounded = input.take(max_bytes.saturating_add(1));
    let mut pending = PendingDownload::new(path, true)?;
    let copied = std::io::copy(&mut bounded, &mut pending.file)?;
    if copied > max_bytes {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("staged download exceeded {max_bytes} byte limit while persisting"),
        ));
    }
    pending.complete()
}

fn persist_staged_download(source: tempfile::TempPath, path: PathBuf) -> std::io::Result<PathBuf> {
    persist_staged_download_bounded(source, path, MAX_WEBVIEW_DOWNLOAD_BYTES)
}

fn handle_webview_download_event(webview: tauri::Webview, event: DownloadEvent<'_>) -> bool {
    let state = webview.state::<AppState>();
    match event {
        DownloadEvent::Requested { url, destination } => {
            if !is_allowed_download_url(&url) {
                return false;
            }
            let suggested = suggested_download_filename(&url, destination);
            #[cfg(target_os = "linux")]
            if !has_linux_graphical_session_env(
                std::env::var("DISPLAY").ok().as_deref(),
                std::env::var("WAYLAND_DISPLAY").ok().as_deref(),
            ) {
                download_result(webview.app_handle(), &suggested, None);
                return false;
            }
            let key = (webview.label().to_owned(), url);
            let path = state
                .webview_downloads
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .reserve(key, suggested.clone());
            let Some((path, mut choice)) = path else {
                download_result(webview.app_handle(), &suggested, None);
                return false;
            };
            *destination = path;
            // Ask immediately, in parallel with the transfer. Wry needs a
            // synchronous destination, never block its event loop on a sheet.
            let window = webview.window();
            tauri::async_runtime::spawn(async move {
                tokio::select! {
                    biased;
                    _ = choice.closed() => (),
                    result = choose_download_path(window, suggested) => { let _ = choice.send(result); }
                }
            });
            true
        }
        DownloadEvent::Finished { url, path, success } => {
            let key = (webview.label().to_owned(), url);
            let active = state
                .webview_downloads
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .finish(&key, path.as_deref(), success);
            for (
                StagedDownload {
                    source,
                    suggested,
                    choice,
                },
                success,
            ) in active
            {
                let app = webview.app_handle().clone();
                tauri::async_runtime::spawn(async move {
                    if !success {
                        download_result(&app, &suggested, None);
                        return;
                    }
                    let path = match choice.await {
                        Ok(Ok(Some(path))) => path,
                        Ok(Ok(None)) => return,
                        _ => return download_result(&app, &suggested, None),
                    };
                    let saved =
                        tokio::task::spawn_blocking(move || persist_staged_download(source, path))
                            .await
                            .ok()
                            .and_then(Result::ok);
                    download_result(&app, &suggested, saved.as_deref());
                });
            }
            true
        }
        _ => true,
    }
}

#[cfg(not(target_os = "linux"))]
fn native_window_theme(window: &tauri::WebviewWindow) -> Option<tauri::Theme> {
    window.theme().ok()
}

// Tao has already applied the portal preference to GTK when it created the window.
// Calling window.theme() here would make a second synchronous D-Bus request (up to 5s).
#[cfg(target_os = "linux")]
fn native_window_theme(_window: &tauri::WebviewWindow) -> Option<tauri::Theme> {
    use std::ffi::{c_char, c_int, c_void};

    extern "C" {
        fn gtk_settings_get_default() -> *mut c_void;
        fn g_object_get(object: *mut c_void, property: *const c_char, ...);
    }

    if std::env::var("GTK_THEME").is_ok_and(|theme| theme.to_ascii_lowercase().contains("dark")) {
        return Some(tauri::Theme::Dark);
    }
    // SAFETY: Both setup and WebKit navigation callbacks run on the GTK main thread.
    // GTK owns the settings object. The property is a gboolean (C int), and the null
    // property name terminates the variadic list.
    unsafe {
        let settings = gtk_settings_get_default();
        if settings.is_null() {
            return None;
        }
        let mut dark: c_int = 0;
        g_object_get(
            settings,
            c"gtk-application-prefer-dark-theme".as_ptr(),
            &mut dark as *mut c_int,
            std::ptr::null::<c_char>(),
        );
        Some(if dark != 0 {
            tauri::Theme::Dark
        } else {
            tauri::Theme::Light
        })
    }
}

fn open_authenticated_viewer_window(
    app_handle: tauri::AppHandle,
    safe_url: String,
    isolated: bool,
) {
    let native_theme = app_handle
        .get_webview_window("main")
        .as_ref()
        .and_then(native_window_theme);
    tauri::async_runtime::spawn(async move {
        let Ok(mut parsed) = Url::parse(&safe_url) else {
            return;
        };
        // If Gateway rotated ports while this spawn was queued, migrate to the live origin
        // before creating the viewer window so it never opens against a dead port.
        if let Some(current_gateway) = app_handle
            .try_state::<AppState>()
            .and_then(|s| s.local_runtime.allowed_gateway_url())
            .and_then(|raw| Url::parse(&raw).ok())
        {
            if let Some(migrated) =
                local_runtime::viewer_gateway_migration_target(Some(&parsed), current_gateway)
            {
                parsed = migrated;
            }
        }
        let seq = VIEWER_WINDOW_SEQ.fetch_add(1, Ordering::Relaxed);
        let label = format!("viewer-{seq}");
        let title = viewer_window_title_for_url(&parsed);
        let new_window_app = app_handle.clone();
        let mut builder =
            WebviewWindowBuilder::new(&app_handle, label.clone(), WebviewUrl::External(parsed))
                .title(title)
                .inner_size(1100.0, 760.0)
                .min_inner_size(480.0, 360.0)
                .resizable(true)
                .disable_drag_drop_handler()
                .on_new_window(move |url, _features| {
                    handle_webview_new_window_request(&new_window_app, &label, &url, isolated)
                })
                .on_download(handle_webview_download_event);
        let (r, g, b) = local_runtime::boot_window_background_rgb(
            &local_runtime::read_persisted_boot_appearance(),
            native_theme,
        );
        builder = builder.background_color(Color(r, g, b, 255));
        if isolated {
            builder = builder
                .data_directory(local_runtime::resolve_local_data_dir().join("webview"))
                .incognito(true);
        }
        if let Err(err) = builder.build().and_then(|window| {
            #[cfg(target_os = "linux")]
            linux_drop::attach(&window)?;
            Ok(window)
        }) {
            eprintln!("[leaf-desktop] failed to open authenticated viewer window: {err}");
        }
    });
}

fn handle_webview_new_window_request(
    app_handle: &tauri::AppHandle,
    source_label: &str,
    url: &Url,
    isolated: bool,
) -> NewWindowResponse<tauri::Wry> {
    let allowed_gateway = app_handle
        .try_state::<AppState>()
        .and_then(|s| s.local_runtime.allowed_gateway_url());
    #[cfg(debug_assertions)]
    let dev_url: Option<&str> = Some("http://localhost:5173");
    #[cfg(not(debug_assertions))]
    let dev_url: Option<&str> = None;

    // Only forward a validated ID to the already authenticated Console. Keep the
    // viewer and its draft in place, even when the main window is in the tray.
    if source_label.starts_with("viewer-") {
        if let Some(target) = viewer_issue_target(url, allowed_gateway.as_deref(), dev_url) {
            reopen_main_window(app_handle, true);
            let _ = app_handle.emit_to(
                "main",
                sidecar::HOST_BRIDGE_EVENT_CHANNEL,
                json!({ "type": "open_issue", "target": target }),
            );
            return NewWindowResponse::Deny;
        }
    }

    match decide_webview_new_window_for_origin(url, allowed_gateway.as_deref(), dev_url) {
        WebviewExternalLinkDecision::OpenInViewerWindow(safe_url) => {
            eprintln!(
                "[leaf-desktop] intercepted same-origin authenticated new-window request to {}; opening in viewer window",
                safe_url
            );
            open_authenticated_viewer_window(app_handle.clone(), safe_url, isolated);
        }
        WebviewExternalLinkDecision::OpenInSystemBrowser(safe_url) => {
            eprintln!(
                "[leaf-desktop] intercepted new-window request to {}; opening in system browser",
                safe_url
            );
            open_external_url_in_background(safe_url);
        }
        WebviewExternalLinkDecision::BlockDangerous(reason) => {
            eprintln!(
                "[leaf-desktop] blocked unsafe new-window request to {} ({reason})",
                url.as_str()
            );
        }
        WebviewExternalLinkDecision::AllowInWebview => {}
    }
    NewWindowResponse::Deny
}

fn persist_ipc_selftest_report(data_dir: &std::path::Path, report: &Value) -> std::io::Result<()> {
    let path = data_dir.join("logs").join(IPC_SELFTEST_REPORT_FILENAME);
    local_runtime::write_private_state_file(&path, &format!("{report:#}\n"))
}

fn write_ipc_selftest_report(report: &Value) {
    let data_dir = local_runtime::resolve_local_data_dir();
    if let Err(err) = persist_ipc_selftest_report(&data_dir, report) {
        local_runtime::log_desktop_process_event(&format!(
            "failed to save IPC selftest report: {err}"
        ));
    }
    local_runtime::log_desktop_process_event(&format!("webview_acl_selftest: {report}"));
}

#[cfg(target_os = "linux")]
fn launch_pending_linux_upgrade(app: &tauri::AppHandle, guard: &QuitGuardState) {
    use std::process::{Command, Stdio};

    let binary = std::path::Path::new("/usr/bin/leaf-desktop");
    let graphical = has_linux_graphical_session_env(
        std::env::var("DISPLAY").ok().as_deref(),
        std::env::var("WAYLAND_DISPLAY").ok().as_deref(),
    );
    if !guard.take_linux_relaunch(graphical, binary.is_file()) {
        return;
    }

    // Tauri normally releases the session bus name *after* RunEvent::Exit.
    // A fast replacement would otherwise forward to this dying process.
    tauri_plugin_single_instance::destroy(app);
    if let Err(err) = Command::new(binary)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        eprintln!("[leaf-desktop] failed to launch upgraded package: {err}");
    }
}

#[derive(Debug, Default)]
struct PackageUpgradeDrainState {
    generation: u64,
    active_generation: Option<u64>,
}

/// Tracks confirmed package-upgrade drain watchers (e.g. Linux
/// `leaf_desktop_restart_after_upgrade`) with monotonic generations so cancel,
/// force-quit, superseding signals, or timeout always clean up and never leave
/// the desktop host permanently frozen in `update_drain`.
#[derive(Debug, Default)]
pub struct PackageUpgradeDrainCoordinator {
    state: Mutex<PackageUpgradeDrainState>,
}

impl PackageUpgradeDrainCoordinator {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn begin_drain(&self) -> u64 {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.generation = guard.generation.saturating_add(1);
        let generation = guard.generation;
        guard.active_generation = Some(generation);
        generation
    }

    pub fn is_active_for(&self, generation: u64) -> bool {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.active_generation == Some(generation)
    }

    pub fn clear_if_generation(&self, generation: u64) -> bool {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.active_generation == Some(generation) {
            guard.active_generation = None;
            true
        } else {
            false
        }
    }

    pub fn cancel(&self) -> bool {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.active_generation.take().is_some()
    }

    pub fn mark_completed(&self) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.active_generation = None;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UpgradeDrainWatchOutcome {
    Drained,
    TimedOut,
    Cancelled,
}

async fn poll_package_upgrade_drain_until_idle<P, PFut, S, SFut, G>(
    coordinator: &PackageUpgradeDrainCoordinator,
    generation: u64,
    max_polls: usize,
    mut still_pending: G,
    mut poll_tasks: P,
    mut sleep_tick: S,
) -> UpgradeDrainWatchOutcome
where
    G: FnMut() -> bool,
    P: FnMut() -> PFut,
    PFut: std::future::Future<Output = ActiveTaskState>,
    S: FnMut() -> SFut,
    SFut: std::future::Future<Output = ()>,
{
    for _ in 0..max_polls {
        sleep_tick().await;
        if !coordinator.is_active_for(generation) || !still_pending() {
            return UpgradeDrainWatchOutcome::Cancelled;
        }
        let live = poll_tasks().await;
        if !coordinator.is_active_for(generation) || !still_pending() {
            return UpgradeDrainWatchOutcome::Cancelled;
        }
        if live == ActiveTaskState::Known(0) {
            return if coordinator.clear_if_generation(generation) {
                UpgradeDrainWatchOutcome::Drained
            } else {
                UpgradeDrainWatchOutcome::Cancelled
            };
        }
    }
    if coordinator.clear_if_generation(generation) {
        UpgradeDrainWatchOutcome::TimedOut
    } else {
        UpgradeDrainWatchOutcome::Cancelled
    }
}

fn spawn_package_upgrade_drain_watcher(
    app_handle: tauri::AppHandle,
    sidecar: Arc<SidecarSupervisor>,
    local_runtime: Arc<LocalRuntimeManager>,
    quit_guard: Arc<QuitGuardState>,
    package_upgrade: Arc<PackageUpgradeDrainCoordinator>,
    generation: u64,
) {
    let max_polls = ((PACKAGE_UPGRADE_DRAIN_TIMEOUT_SECS * 1_000)
        / PACKAGE_UPGRADE_DRAIN_POLL_INTERVAL_MS)
        .max(1) as usize;
    tauri::async_runtime::spawn(async move {
        let outcome = poll_package_upgrade_drain_until_idle(
            &package_upgrade,
            generation,
            max_polls,
            || quit_guard.upgrade_pending() && !sidecar.is_shutting_down(),
            || sidecar.query_live_active_tasks(QUIT_STATUS_POLL_TIMEOUT_MS),
            || {
                tokio::time::sleep(Duration::from_millis(
                    PACKAGE_UPGRADE_DRAIN_POLL_INTERVAL_MS,
                ))
            },
        )
        .await;
        match outcome {
            UpgradeDrainWatchOutcome::Drained => {
                quit_guard.reset();
                refresh_quit_menu(&app_handle);
                eprintln!(
                    "[leaf-desktop] active tasks drained during package upgrade; running bounded shutdown and relaunch"
                );
                cleanup_webview_downloads(&app_handle);
                shutdown_services_bounded(&sidecar, &local_runtime).await;
                app_handle.exit(0);
                tokio::time::sleep(Duration::from_millis(EXIT_FALLBACK_PROCESS_EXIT_WAIT_MS)).await;
                cleanup_webview_downloads(&app_handle);
                std::process::exit(0);
            }
            UpgradeDrainWatchOutcome::TimedOut => {
                eprintln!(
                    "[leaf-desktop] package-upgrade drain timed out while tasks remained active; cancelling update drain"
                );
                sidecar.cancel_update_drain().await;
            }
            UpgradeDrainWatchOutcome::Cancelled => {}
        }
    });
}

fn emit_pending_upgrade(app: &tauri::AppHandle, guard: &QuitGuardState) {
    if guard.upgrade_pending() {
        let _ = app.emit("leaf-desktop://upgrade-pending", true);
    }
}

// Both the installer signal and a later restart click need a fresh task
// count. Neither can confirm a previous quit on the user's behalf.
async fn defer_upgrade_shutdown_if_busy(
    app: &tauri::AppHandle,
    sidecar: &SidecarSupervisor,
    source: &str,
) -> bool {
    let live = sidecar
        .query_live_active_tasks(QUIT_STATUS_POLL_TIMEOUT_MS)
        .await;
    let decision = QuitDecision::for_tasks(live);
    apply_quit_confirmation_decision(app, source, decision)
}

async fn defer_upgrade_if_busy(
    app: &tauri::AppHandle,
    sidecar: &SidecarSupervisor,
    guard: &QuitGuardState,
) -> bool {
    if !defer_upgrade_shutdown_if_busy(app, sidecar, "package_upgrade").await {
        return false;
    }
    emit_pending_upgrade(app, guard);
    true
}

#[cfg(unix)]
fn install_unix_signal_shutdown_handler(
    app_handle: tauri::AppHandle,
    sidecar: Arc<SidecarSupervisor>,
    local_runtime: Arc<LocalRuntimeManager>,
    #[cfg_attr(not(target_os = "linux"), allow(unused_variables))] quit_guard: Arc<QuitGuardState>,
    #[cfg_attr(not(target_os = "linux"), allow(unused_variables))] package_upgrade: Arc<
        PackageUpgradeDrainCoordinator,
    >,
) {
    tauri::async_runtime::spawn(async move {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = match signal(SignalKind::terminate()) {
            Ok(s) => s,
            Err(err) => {
                eprintln!("[leaf-desktop] warning: could not install SIGTERM handler: {err}");
                return;
            }
        };
        let mut sigint = match signal(SignalKind::interrupt()) {
            Ok(s) => s,
            Err(err) => {
                eprintln!("[leaf-desktop] warning: could not install SIGINT handler: {err}");
                return;
            }
        };
        #[cfg(target_os = "linux")]
        let mut sigusr1 = match signal(SignalKind::user_defined1()) {
            Ok(s) => Some(s),
            Err(err) => {
                eprintln!("[leaf-desktop] warning: could not install SIGUSR1 handler: {err}");
                None
            }
        };

        #[cfg(target_os = "linux")]
        let sig_name = loop {
            tokio::select! {
                _ = sigterm.recv() => {
                    // prerm remove/purge can follow a previously deferred upgrade.
                    quit_guard.set_linux_relaunch(false);
                    let _ = package_upgrade.cancel();
                    break "SIGTERM";
                }
                _ = sigint.recv() => {
                    quit_guard.set_linux_relaunch(false);
                    let _ = package_upgrade.cancel();
                    break "SIGINT";
                }
                Some(_) = async {
                    match sigusr1.as_mut() {
                        Some(s) => s.recv().await,
                        None => std::future::pending().await,
                    }
                } => {
                    quit_guard.set_linux_relaunch(true);
                    let initial_tasks = sidecar
                        .query_live_active_tasks(QUIT_STATUS_POLL_TIMEOUT_MS)
                        .await;
                    if initial_tasks == ActiveTaskState::Known(0) {
                        // Engage update_drain only for the final quiescent idle cutover,
                        // and release immediately if a task raced in before exit.
                        sidecar.begin_update_drain().await;
                        if defer_upgrade_if_busy(&app_handle, &sidecar, &quit_guard).await {
                            sidecar.cancel_update_drain().await;
                            eprintln!(
                                "[leaf-desktop] deferred package-upgrade shutdown on SIGUSR1 because active tasks started during idle cutover"
                            );
                            continue;
                        }
                        package_upgrade.mark_completed();
                        break "SIGUSR1 (package upgrade, idle)";
                    }
                    // Do not hold update_drain while merely showing the interactive prompt;
                    // active multi-step tasks keep running until the user confirms restart.
                    let decision = QuitDecision::for_tasks(initial_tasks);
                    if apply_quit_confirmation_decision(&app_handle, "package_upgrade", decision) {
                        emit_pending_upgrade(&app_handle, &quit_guard);
                        eprintln!(
                            "[leaf-desktop] deferred package-upgrade shutdown on SIGUSR1 because active tasks are running or unconfirmed"
                        );
                        continue;
                    }
                    sidecar.begin_update_drain().await;
                    package_upgrade.mark_completed();
                    break "SIGUSR1 (package upgrade, idle)";
                }
            }
        };
        #[cfg(not(target_os = "linux"))]
        let sig_name = tokio::select! {
            _ = sigterm.recv() => "SIGTERM",
            _ = sigint.recv() => "SIGINT",
        };
        eprintln!(
            "[leaf-desktop] received {sig_name}; running bounded shutdown for sidecar and local runtime"
        );
        cleanup_webview_downloads(&app_handle);
        shutdown_services_bounded(&sidecar, &local_runtime).await;
        app_handle.exit(0);
        // Allow RunEvent::Exit to drain services (up to EXIT_SHUTDOWN_MAX_BLOCK_MS) and launch
        // any pending Linux/macOS upgrade replacement before the process-exit safety net fires.
        tokio::time::sleep(Duration::from_millis(EXIT_FALLBACK_PROCESS_EXIT_WAIT_MS)).await;
        cleanup_webview_downloads(&app_handle);
        std::process::exit(0);
    });
}

/// Strips Windows `\\?\` / `\\?\UNC\` verbatim path prefixes when the resulting
/// standard path fits MAX_PATH (260 UTF-16 units including NUL), preventing Node.js CLI args and env vars
/// (e.g. `LEAF_CONSOLE_DIST_DIR`) from receiving verbatim paths on Windows.
pub fn strip_windows_verbatim_prefix(path: PathBuf) -> PathBuf {
    let Some(raw) = path.to_str() else {
        return path;
    };
    let fits = |s: &str| s.encode_utf16().count() < WINDOWS_SAFE_NON_VERBATIM_MAX_LEN;
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        if rest
            .get(..4)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(r"UNC\"))
        {
            let unc = format!(r"\\{}", &rest[4..]);
            if fits(&unc) {
                return PathBuf::from(unc);
            }
            return path;
        }
        let bytes = rest.as_bytes();
        let has_drive_prefix = bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/');
        if has_drive_prefix && fits(rest) {
            return PathBuf::from(rest);
        }
    }
    path
}

pub struct AppState {
    // Swap the session on navigation, without waiting on disk writes in the old one.
    downloads: Mutex<Arc<DownloadStreams>>,
    webview_downloads: Mutex<WebviewDownloads>,
    pending_deep_links: Mutex<DeepLinkQueueState>,
    pub sidecar: Arc<SidecarSupervisor>,
    pub local_runtime: Arc<LocalRuntimeManager>,
    pub quit_guard: Arc<QuitGuardState>,
    pub windows_upgrade: Arc<platform_windows::WindowsUpgradeCoordinator>,
    pub package_upgrade: Arc<PackageUpgradeDrainCoordinator>,
    pub tray_available: bool,
    pub hotkey_registration: GlobalHotkeyRegistration,
}

// The renderer supplies a suggestion only. Never accept a destination path over IPC.
fn download_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let safe = base.replace(|c: char| c.is_control() || r#"<>:"|?*"#.contains(c), "_");
    match safe.trim_matches([' ', '.']) {
        "" => "download.txt".to_owned(),
        name => name.to_owned(),
    }
}

fn save_download(path: &std::path::Path, text: &str) -> std::io::Result<()> {
    let mut pending = PendingDownload::new(path.to_owned(), false)?;
    pending.file.write_all(text.as_bytes())?;
    pending.complete().map(|_| ())
}

#[derive(Default)]
struct DownloadStreams {
    active: Mutex<HashMap<String, PendingDownload>>,
}

impl DownloadStreams {
    fn begin(&self, id: String, path: PathBuf, binary: bool) -> Result<(), String> {
        let pending = PendingDownload::new(path, binary).map_err(|e| e.to_string())?;
        let mut downloads = self.active.lock().map_err(|e| e.to_string())?;
        if downloads.contains_key(&id) {
            return Err("Duplicate stream id".into());
        }
        downloads.insert(id, pending);
        Ok(())
    }

    fn advance(
        &self,
        id: &str,
        phase: &str,
        text: Option<String>,
        bytes: Option<Vec<u8>>,
    ) -> Result<Option<PathBuf>, String> {
        let mut downloads = self.active.lock().map_err(|e| e.to_string())?;
        match phase {
            "append" => {
                let active = downloads.get_mut(id).ok_or("No download in progress")?;
                active.append(text, bytes)?;
            }
            "abort" => {
                downloads.remove(id);
            }
            "finish" => {
                let pending = downloads.remove(id).ok_or("No download in progress")?;
                drop(downloads);
                // Backups display their own completion message after checking the trailer.
                let notify = pending.binary;
                let path = pending.complete().map_err(|e| e.to_string())?;
                return Ok(notify.then_some(path));
            }
            _ => return Err("Invalid download action".into()),
        }
        Ok(None)
    }
}

struct PendingDownload {
    binary: bool,
    path: PathBuf,
    file: tempfile::NamedTempFile,
}

impl PendingDownload {
    fn new(path: PathBuf, binary: bool) -> std::io::Result<Self> {
        let dir = path.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
        let file = tempfile::NamedTempFile::new_in(dir)?;
        Ok(Self { binary, path, file })
    }

    fn append(&mut self, text: Option<String>, bytes: Option<Vec<u8>>) -> Result<(), String> {
        let chunk = match (self.binary, text, bytes) {
            (true, None, Some(bytes)) if bytes.len() <= 65536 => bytes,
            (false, Some(text), None) => text.into_bytes(),
            _ => return Err("Invalid download chunk".into()),
        };
        self.file.write_all(&chunk).map_err(|e| e.to_string())
    }

    fn complete(self) -> std::io::Result<PathBuf> {
        self.file.as_file().sync_all()?;
        self.file.persist(&self.path)?;
        Ok(self.path)
    }
}

fn save_dialog_gate() -> &'static tokio::sync::Mutex<()> {
    static GATE: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    GATE.get_or_init(|| tokio::sync::Mutex::new(()))
}

async fn choose_download_path(
    window: tauri::Window,
    suggested: String,
) -> Result<Option<PathBuf>, String> {
    // Serialize native modal save sheets globally so rapid download bursts from sandboxed
    // deliverables cannot open dozens of concurrent OS save dialogs on the UI thread.
    let _dialog_guard = save_dialog_gate().lock().await;
    if window
        .app_handle()
        .get_webview_window(window.label())
        .is_none()
    {
        return Ok(None);
    }
    // rfd 0.15 accesses AppKit while constructing the future. Start the sheet on
    // the UI thread, then await its completion without blocking the event loop.
    let (send, receive) = tokio::sync::oneshot::channel();
    let parent = window.clone();
    window
        .run_on_main_thread(move || {
            let dialog = rfd::AsyncFileDialog::new()
                .set_parent(&parent)
                .set_file_name(suggested)
                .save_file();
            let _ = send.send(dialog);
        })
        .map_err(|err| err.to_string())?;
    let dialog = receive.await.map_err(|err| err.to_string())?;
    Ok(dialog.await.map(|handle| handle.path().to_path_buf()))
}

// Keep the existing ACL and command for text, backup streams and binary streams.
// Only the native picker can supply a destination; IPC carries a stream id and chunks.
#[tauri::command]
async fn leaf_desktop_save_text_file(
    window: tauri::WebviewWindow,
    name: String,
    text: Option<String>,
    bytes: Option<Vec<u8>>,
    stream: Option<String>,
    phase: Option<String>,
) -> Result<bool, String> {
    let streams = window
        .state::<AppState>()
        .downloads
        .lock()
        .map_err(|e| e.to_string())?
        .clone();
    let suggested = download_name(&name);
    let path = match phase.as_deref() {
        None | Some("start" | "startBinary") => {
            let Some(path) =
                choose_download_path(window.as_ref().window(), suggested.clone()).await?
            else {
                return Ok(false);
            };
            Some(path)
        }
        _ => None,
    };
    tokio::task::spawn_blocking(move || {
        let saved = match (path, phase.as_deref()) {
            (Some(path), None) => {
                save_download(&path, &text.ok_or("Missing text")?).map_err(|e| e.to_string())?;
                Some(path)
            }
            (Some(path), Some(action)) => {
                streams.begin(
                    stream.ok_or("Missing stream id")?,
                    path,
                    action == "startBinary",
                )?;
                None
            }
            (None, Some(action)) => {
                streams.advance(&stream.ok_or("Missing stream id")?, action, text, bytes)?
            }
            _ => return Err("Missing download path".into()),
        };
        if let Some(path) = saved {
            download_result(window.app_handle(), &suggested, Some(&path));
        }
        Ok(true)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn build_scan_local_tools_rpc_params(opts: Option<Value>) -> Option<Value> {
    let obj = opts.and_then(|v| match v {
        Value::Object(map) => Some(map),
        _ => None,
    })?;
    let mut sanitized = serde_json::Map::new();
    if let Some(quick) = obj.get("quick").and_then(Value::as_bool) {
        sanitized.insert("quick".to_string(), Value::Bool(quick));
    }
    if sanitized.is_empty() {
        None
    } else {
        Some(json!({ "opts": Value::Object(sanitized) }))
    }
}

#[tauri::command]
async fn leaf_desktop_scan_local_tools(
    webview: tauri::Webview,
    state: State<'_, AppState>,
    opts: Option<Value>,
) -> Result<Value, HostBridgeRpcError> {
    ensure_local_control_plane_webview(&webview, &state)?;
    let params = build_scan_local_tools_rpc_params(opts);
    state
        .sidecar
        .invoke("leaf_desktop_scan_local_tools", params)
        .await
}

#[tauri::command]
async fn leaf_desktop_get_capability_config(
    webview: tauri::Webview,
    state: State<'_, AppState>,
) -> Result<Value, HostBridgeRpcError> {
    ensure_local_control_plane_webview(&webview, &state)?;
    state
        .sidecar
        .invoke("leaf_desktop_get_capability_config", None)
        .await
}

#[tauri::command]
async fn leaf_desktop_save_capability_config(
    webview: tauri::Webview,
    state: State<'_, AppState>,
    patch: Value,
) -> Result<Value, HostBridgeRpcError> {
    ensure_local_control_plane_webview(&webview, &state)?;
    state
        .sidecar
        .invoke(
            "leaf_desktop_save_capability_config",
            Some(json!({ "patch": patch })),
        )
        .await
}

#[tauri::command]
async fn leaf_desktop_pause_node(
    webview: tauri::Webview,
    state: State<'_, AppState>,
    request: Value,
) -> Result<Value, HostBridgeRpcError> {
    ensure_local_control_plane_webview(&webview, &state)?;
    state
        .sidecar
        .invoke(
            "leaf_desktop_pause_node",
            Some(json!({ "request": request })),
        )
        .await
}

#[tauri::command]
async fn leaf_desktop_panic_stop(
    webview: tauri::Webview,
    state: State<'_, AppState>,
    request: Value,
) -> Result<Value, HostBridgeRpcError> {
    ensure_local_control_plane_webview(&webview, &state)?;
    let source = request
        .get("source")
        .and_then(Value::as_str)
        .unwrap_or("panel");
    state.sidecar.emergency_panic_stop(source).await
}

#[tauri::command]
async fn leaf_desktop_get_node_status(
    webview: tauri::Webview,
    state: State<'_, AppState>,
) -> Result<Value, HostBridgeRpcError> {
    ensure_local_control_plane_webview(&webview, &state)?;
    state
        .sidecar
        .invoke("leaf_desktop_get_node_status", None)
        .await
}

#[tauri::command]
async fn leaf_desktop_open_quick_dispatch(
    webview: tauri::Webview,
    state: State<'_, AppState>,
    request: Value,
) -> Result<Value, HostBridgeRpcError> {
    ensure_local_control_plane_webview(&webview, &state)?;
    state
        .sidecar
        .invoke(
            "leaf_desktop_open_quick_dispatch",
            Some(json!({ "request": request })),
        )
        .await
}

pub fn has_linux_graphical_session_env(
    display: Option<&str>,
    wayland_display: Option<&str>,
) -> bool {
    display.is_some_and(|s| !s.trim().is_empty())
        || wayland_display.is_some_and(|s| !s.trim().is_empty())
}

fn normalize_picked_workspace_path_str(raw: &str) -> Result<String, HostBridgeRpcError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(HostBridgeRpcError::fail_closed(
            "所选工作目录路径为空，请重新选择",
        ));
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err(HostBridgeRpcError::fail_closed(
            "所选工作目录路径包含非法控制字符，请重新选择",
        ));
    }
    if trimmed.starts_with('/') {
        let stripped = trimmed.trim_end_matches('/');
        return Ok(if stripped.is_empty() {
            "/".to_string()
        } else {
            stripped.to_string()
        });
    }
    let bytes = trimmed.as_bytes();
    let is_windows_drive = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/');
    if is_windows_drive {
        let drive = (bytes[0] as char).to_ascii_uppercase();
        let rest = trimmed[2..].replace('/', "\\");
        let stripped = rest.trim_end_matches('\\');
        return Ok(if stripped.is_empty() {
            format!("{drive}:\\")
        } else {
            format!("{drive}:{stripped}")
        });
    }
    Ok(trimmed.to_string())
}

fn workspace_picker_home() -> Option<PathBuf> {
    sidecar::resolve_user_home_dir_for(
        std::env::var_os("USERPROFILE").as_deref(),
        std::env::var_os("HOME").as_deref(),
        cfg!(windows),
    )
}

// Mirror the host's workspace-path-policy for existing native selections. Compare
// both names and canonical targets so an alias cannot turn a protected root green.
fn picker_path_key(path: PathBuf) -> PathBuf {
    let path = strip_windows_verbatim_prefix(path);
    if cfg!(any(windows, target_os = "macos")) {
        PathBuf::from(path.to_string_lossy().to_lowercase())
    } else {
        path
    }
}

fn picker_path_variants(path: PathBuf) -> impl Iterator<Item = PathBuf> {
    let real = path.canonicalize().ok();
    std::iter::once(path).chain(real).map(picker_path_key)
}

fn check_picked_workspace_root(path: &std::path::Path) -> Result<(), HostBridgeRpcError> {
    let fail = |message: &str| HostBridgeRpcError::fail_closed(message);
    if !path.is_absolute() || path.parent().is_none() {
        return Err(fail("工作目录不能设为文件系统根目录"));
    }
    if ["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"]
        .iter()
        .any(|p| path == std::path::Path::new(p))
        || picker_path_variants(std::env::temp_dir()).any(|tmp| path == tmp)
    {
        return Err(fail("工作目录不能直接设为系统临时根目录，请指定具体子目录"));
    }
    if [
        "/etc",
        "/private/etc",
        "/proc",
        "/sys",
        "/dev",
        "/root",
        "/run",
        "/var/run",
    ]
    .iter()
    .any(|p| path.starts_with(p))
    {
        return Err(fail("工作目录不能设为系统受保护目录或 Leaf 状态根目录"));
    }
    if let Some(home) = workspace_picker_home() {
        for dir in picker_path_variants(home) {
            if dir.starts_with(path) {
                return Err(fail("工作目录不能直接设为用户主目录（~）或其上级目录，请指定具体子目录（例如 ~/LeafAgent）"));
            }
            if path
                .strip_prefix(dir)
                .ok()
                .and_then(|p| p.iter().next())
                .is_some_and(|s| s.to_string_lossy().starts_with('.'))
            {
                return Err(fail("该目录不可用作工作目录，请更换其他路径"));
            }
        }
    }
    for dir in picker_path_variants(local_runtime::resolve_local_data_dir()) {
        if dir.starts_with(path) {
            return Err(fail("工作目录不能与 Leaf 运行数据目录重合或包含状态目录"));
        }
        if path.starts_with(&dir) && path != dir.join("workspace") {
            return Err(fail("工作目录不能位于 Leaf 运行数据目录内部"));
        }
    }
    if path.iter().any(|part| {
        matches!(
            part.to_string_lossy().to_ascii_lowercase().as_str(),
            ".git"
                | ".ssh"
                | ".gnupg"
                | ".aws"
                | ".kube"
                | ".docker"
                | ".config"
                | "secret"
                | "secrets"
                | "vault"
                | "browser-runs"
                | "keychain"
                | "keychains"
        )
    }) {
        return Err(fail("该目录不可用作工作目录，请更换其他路径"));
    }
    Ok(())
}

pub fn validate_picked_workspace_directory(
    raw: &std::path::Path,
) -> Result<String, HostBridgeRpcError> {
    let cleaned = strip_windows_verbatim_prefix(raw.to_path_buf());
    let raw_str = cleaned.to_str().ok_or_else(|| {
        HostBridgeRpcError::fail_closed("所选工作目录路径包含无效编码，请重新选择")
    })?;
    let normalized = normalize_picked_workspace_path_str(raw_str)?;
    if raw_str.split(['/', '\\']).any(|s| s == "." || s == "..") {
        return Err(HostBridgeRpcError::fail_closed(
            "工作目录路径不能包含 . 或 .. 相对段",
        ));
    }
    let selected = std::path::Path::new(&normalized);
    check_picked_workspace_root(&picker_path_key(selected.to_owned()))?;
    let real = selected.canonicalize().map_err(|_| {
        HostBridgeRpcError::fail_closed(format!("所选工作目录不存在或无法访问：{normalized}"))
    })?;
    check_picked_workspace_root(&picker_path_key(real.clone()))?;
    let meta = std::fs::metadata(&real).map_err(|_| {
        HostBridgeRpcError::fail_closed(format!("所选工作目录不存在或无法访问：{normalized}"))
    })?;
    if !meta.is_dir() {
        return Err(HostBridgeRpcError::fail_closed(format!(
            "所选路径不是目录：{normalized}"
        )));
    }
    Ok(normalized)
}

#[test]
fn picked_workspace_rejects_protected_roots_and_aliases() {
    let tmp = tempfile::tempdir().unwrap();
    let ssh = tmp.path().join(".ssh");
    let project = tmp.path().join("project");
    std::fs::create_dir(&ssh).unwrap();
    std::fs::create_dir(&project).unwrap();
    assert!(validate_picked_workspace_directory(&project).is_ok());
    for blocked in [
        PathBuf::from("/"),
        PathBuf::from(r"C:\"),
        PathBuf::from("/tmp"),
        std::env::temp_dir(),
        local_runtime::resolve_local_data_dir(),
        ssh.clone(),
    ]
    .into_iter()
    .chain(workspace_picker_home())
    {
        let err = validate_picked_workspace_directory(&blocked).unwrap_err();
        assert_eq!(err.code, "fail_closed");
    }
    #[cfg(unix)]
    {
        let alias = tmp.path().join("alias");
        std::os::unix::fs::symlink(ssh, &alias).unwrap();
        assert!(validate_picked_workspace_directory(&alias).is_err());
    }
}

pub(crate) fn resolve_explicit_pick_dir_override_for(
    allow_dev_overrides: bool,
    raw_env: Option<&str>,
) -> Option<PathBuf> {
    if !allow_dev_overrides {
        return None;
    }
    raw_env
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

fn resolve_explicit_pick_dir_override() -> Option<PathBuf> {
    #[cfg(any(debug_assertions, test))]
    {
        let raw = std::env::var("LEAF_DESKTOP_PICK_DIR").ok();
        resolve_explicit_pick_dir_override_for(true, raw.as_deref())
    }
    #[cfg(not(any(debug_assertions, test)))]
    {
        resolve_explicit_pick_dir_override_for(false, None)
    }
}

#[tauri::command]
async fn leaf_desktop_pick_workspace_directory(
    window: tauri::WebviewWindow,
) -> Result<Option<String>, HostBridgeRpcError> {
    {
        let state = window.state::<AppState>();
        let url = window.url().ok();
        ensure_local_control_plane_origin(window.label(), url.as_ref(), &state)?;
    }
    if let Some(override_path) = resolve_explicit_pick_dir_override() {
        let validated = tokio::task::spawn_blocking(move || {
            validate_picked_workspace_directory(&override_path)
        })
        .await
        .map_err(|err| HostBridgeRpcError::unavailable(err.to_string()))??;
        return Ok(Some(validated));
    }

    #[cfg(target_os = "linux")]
    {
        let display = std::env::var("DISPLAY").ok();
        let wayland = std::env::var("WAYLAND_DISPLAY").ok();
        if !has_linux_graphical_session_env(display.as_deref(), wayland.as_deref()) {
            return Err(HostBridgeRpcError::unavailable(
                "当前无图形桌面环境，请直接在输入框中填写工作目录路径",
            ));
        }
    }

    // rfd 0.15 accesses AppKit while constructing the future on macOS.
    // Start the native folder dialog on the UI thread, then await completion
    // without blocking the event loop (covers AppKit, Win32 IFileDialog, and Linux XDG Portal).
    let (send, receive) = tokio::sync::oneshot::channel();
    let parent = window.clone();
    // Do not create the suggested workspace before onboarding is confirmed.
    let start_dir = tokio::task::spawn_blocking(|| {
        let home = workspace_picker_home()?;
        let suggested = home.join("LeafAgent");
        Some(if validate_picked_workspace_directory(&suggested).is_ok() {
            suggested
        } else {
            home
        })
    })
    .await
    .map_err(|err| HostBridgeRpcError::unavailable(err.to_string()))?;
    window
        .run_on_main_thread(move || {
            let dialog = rfd::AsyncFileDialog::new()
                .set_parent(&parent)
                .set_title("选择 Leaf Agent 工作目录");
            let dialog = match start_dir {
                Some(dir) => dialog.set_directory(dir),
                None => dialog,
            }
            .pick_folder();
            let _ = send.send(dialog);
        })
        .map_err(|err| {
            HostBridgeRpcError::unavailable(format!(
                "系统目录选择器不可用，请直接在输入框中填写工作目录路径 ({err})"
            ))
        })?;
    let dialog = receive.await.map_err(|err| {
        HostBridgeRpcError::unavailable(format!(
            "系统目录选择器不可用，请直接在输入框中填写工作目录路径 ({err})"
        ))
    })?;
    let Some(handle) = dialog.await else {
        return Ok(None);
    };
    let picked_path = handle.path().to_path_buf();
    let validated =
        tokio::task::spawn_blocking(move || validate_picked_workspace_directory(&picked_path))
            .await
            .map_err(|err| HostBridgeRpcError::unavailable(err.to_string()))??;
    Ok(Some(validated))
}

#[tauri::command]
async fn leaf_desktop_get_local_runtime_status(
    webview: tauri::Webview,
    state: State<'_, AppState>,
) -> Result<Value, HostBridgeRpcError> {
    ensure_local_runtime_recovery_webview(&webview, &state)?;
    serde_json::to_value(state.local_runtime.status())
        .map_err(|e| HostBridgeRpcError::fail_closed(e.to_string()))
}

#[tauri::command]
async fn leaf_desktop_retry_local_runtime(
    webview: tauri::Webview,
    state: State<'_, AppState>,
) -> Result<Value, HostBridgeRpcError> {
    ensure_local_runtime_recovery_webview(&webview, &state)?;
    let status = state.local_runtime.retry().await;
    serde_json::to_value(status).map_err(|e| HostBridgeRpcError::fail_closed(e.to_string()))
}

#[tauri::command]
fn leaf_desktop_upgrade_pending(
    webview: tauri::Webview,
    state: State<'_, AppState>,
) -> Result<bool, HostBridgeRpcError> {
    ensure_local_control_plane_webview(&webview, &state)?;
    Ok(state.quit_guard.upgrade_pending())
}

#[tauri::command]
async fn leaf_desktop_restart_after_upgrade(
    webview: tauri::Webview,
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, HostBridgeRpcError> {
    ensure_local_control_plane_webview(&webview, &state)?;
    if !state.quit_guard.upgrade_pending() {
        return Err(HostBridgeRpcError::unavailable("没有待重启的新版安装包"));
    }
    state.sidecar.begin_update_drain().await;
    if defer_upgrade_if_busy(&app_handle, &state.sidecar, &state.quit_guard).await {
        let generation = state.package_upgrade.begin_drain();
        spawn_package_upgrade_drain_watcher(
            app_handle.clone(),
            Arc::clone(&state.sidecar),
            Arc::clone(&state.local_runtime),
            Arc::clone(&state.quit_guard),
            Arc::clone(&state.package_upgrade),
            generation,
        );
        return Ok(json!({ "deferred": true }));
    }
    leaf_desktop_confirm_quit(app_handle, state).await
}

#[tauri::command]
async fn leaf_desktop_confirm_quit(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, HostBridgeRpcError> {
    state.quit_guard.reset();
    state.windows_upgrade.mark_completed();
    state.package_upgrade.mark_completed();
    refresh_quit_menu(&app_handle);
    shutdown_services_bounded(&state.sidecar, &state.local_runtime).await;
    app_handle.exit(0);
    Ok(json!({ "ok": true }))
}

#[tauri::command]
async fn leaf_desktop_cancel_quit(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, HostBridgeRpcError> {
    state.quit_guard.reset();
    refresh_quit_menu(&app_handle);
    let _ = state.windows_upgrade.mark_cancelled();
    let _ = state.package_upgrade.cancel();
    state.sidecar.cancel_update_drain().await;
    emit_pending_upgrade(&app_handle, &state.quit_guard);
    Ok(json!({ "ok": true }))
}

fn apply_quit_confirmation_decision(
    app_handle: &tauri::AppHandle,
    source: &str,
    decision: QuitDecision,
) -> bool {
    match decision {
        QuitDecision::Proceed => false,
        QuitDecision::NeedsConfirmation { active_task_count } => {
            show_and_focus_main_window(app_handle);
            let message = format_quit_confirmation_message(decision, source).unwrap_or_default();
            let _ = app_handle.emit(
                QUIT_CONFIRMATION_EVENT_CHANNEL,
                json!({
                    "activeTaskCount": active_task_count,
                    "unknown": false,
                    "source": source,
                    "message": message,
                }),
            );
            true
        }
        QuitDecision::NeedsConfirmationUnknown => {
            show_and_focus_main_window(app_handle);
            let message = format_quit_confirmation_message(decision, source).unwrap_or_default();
            let _ = app_handle.emit(
                QUIT_CONFIRMATION_EVENT_CHANNEL,
                json!({
                    "activeTaskCount": Value::Null,
                    "unknown": true,
                    "source": source,
                    "message": message,
                }),
            );
            true
        }
    }
}

// A disconnected sidecar alone cannot establish that the runtime is idle. A
// Gateway may already be serving work while its handoff is still in progress.
fn can_skip_user_quit_probe(
    phase: &str,
    gateway_bound: bool,
    cached_tasks: usize,
    sidecar_connected: bool,
) -> bool {
    matches!(phase, "starting" | "error" | "crashed")
        && !gateway_bound
        && cached_tasks == 0
        && !sidecar_connected
}

async fn emit_quit_confirmation_if_needed(app_handle: &tauri::AppHandle, source: &str) -> bool {
    let Some(state) = app_handle.try_state::<AppState>() else {
        return false;
    };
    let connected = state.sidecar.is_connected().await;
    let boot = state.local_runtime.status();
    let live_state = if can_skip_user_quit_probe(
        &boot.phase,
        boot.gateway_url.is_some() || state.local_runtime.allowed_gateway_url().is_some(),
        state.sidecar.active_task_count(),
        connected,
    ) {
        ActiveTaskState::Known(0)
    } else {
        state
            .sidecar
            .query_live_active_tasks(QUIT_STATUS_POLL_TIMEOUT_MS)
            .await
    };
    let decision = state.quit_guard.evaluate_quit_state(app_handle, live_state);
    apply_quit_confirmation_decision(app_handle, source, decision)
}

fn main_window_close_effect(tray_available: bool, outcome: Option<&Value>) -> WindowCloseEffect {
    if outcome
        .and_then(|v| v.get("shouldExitProcess"))
        .and_then(Value::as_bool)
        == Some(true)
    {
        return WindowCloseEffect::Quit;
    }
    let hide_on_close = outcome.and_then(|v| {
        v.pointer("/state/hideOnClose")
            .and_then(Value::as_bool)
            .or_else(|| v.get("hidden").and_then(Value::as_bool))
    });
    // Only hide on a confirmed preference. A missing reply still goes through
    // the normal quit guard instead of leaving the intercepted close inert.
    match tray_and_hotkeys::resolve_window_close_effect(tray_available, hide_on_close) {
        WindowCloseEffect::Unknown => WindowCloseEffect::Quit,
        effect => effect,
    }
}

async fn handle_main_window_close(window: tauri::Window) {
    let app = window.app_handle();
    let state = app.state::<AppState>();
    let outcome = if !state.tray_available {
        None
    } else {
        state
            .sidecar
            .invoke("sidecar.window_close_requested", None)
            .await
            .ok()
    };
    if main_window_close_effect(state.tray_available, outcome.as_ref()) == WindowCloseEffect::Hide {
        let _ = window.hide();
        return;
    }
    if !emit_quit_confirmation_if_needed(app, "window_close").await {
        shutdown_services_bounded(&state.sidecar, &state.local_runtime).await;
        // Exit the entire app, including any viewer-* windows. The explicit
        // exit code identifies this checked request without a sticky approval.
        app.exit(0);
    }
}

async fn shutdown_services_bounded(
    sidecar: &SidecarSupervisor,
    local_runtime: &LocalRuntimeManager,
) {
    clear_webview_boot_inflight_marker();
    let budget = Duration::from_millis(EXIT_SHUTDOWN_MAX_BLOCK_MS);
    tokio::join!(
        sidecar.shutdown_bounded(budget),
        local_runtime.shutdown_bounded(budget),
    );
}

fn shutdown_services(sidecar: &SidecarSupervisor, local_runtime: &LocalRuntimeManager) {
    tauri::async_runtime::block_on(shutdown_services_bounded(sidecar, local_runtime));
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidatedLeafDeepLink {
    pub action: String,
    pub target_path: String,
    pub query: std::collections::BTreeMap<String, String>,
}

fn decode_hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Inspects the raw authority+path portion of a `leaf://` URL *before* `Url::parse` can silently
/// normalize/collapse WHATWG dot-segments (`/../`, `/./`, `/%2e%2e/`, `/.%2e/`, `/%2e./`), and
/// rejects backslashes (`\`, `%5c`) as well as percent-encoded slashes (`%2f`) or control bytes.
fn contains_raw_deep_link_path_traversal(raw_authority_and_path: &str) -> bool {
    if raw_authority_and_path.contains('\\') {
        return true;
    }
    let bytes = raw_authority_and_path.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (
                decode_hex_nibble(bytes[i + 1]),
                decode_hex_nibble(bytes[i + 2]),
            ) {
                let decoded = (hi << 4) | lo;
                if matches!(decoded, b'/' | b'\\' | 0) || decoded.is_ascii_control() {
                    return true;
                }
                i += 3;
                continue;
            }
        }
        i += 1;
    }

    for raw_seg in raw_authority_and_path.split('/') {
        if raw_seg.is_empty() {
            continue;
        }
        if raw_seg == "." || raw_seg == ".." {
            return true;
        }
        let seg_bytes = raw_seg.as_bytes();
        let mut decoded = Vec::with_capacity(seg_bytes.len());
        let mut idx = 0;
        while idx < seg_bytes.len() {
            if seg_bytes[idx] == b'%' && idx + 2 < seg_bytes.len() {
                if let (Some(hi), Some(lo)) = (
                    decode_hex_nibble(seg_bytes[idx + 1]),
                    decode_hex_nibble(seg_bytes[idx + 2]),
                ) {
                    decoded.push((hi << 4) | lo);
                    idx += 3;
                    continue;
                }
            }
            decoded.push(seg_bytes[idx]);
            idx += 1;
        }
        if decoded.as_slice() == b"." || decoded.as_slice() == b".." {
            return true;
        }
    }

    false
}

/// Strictly validates a `leaf://` deep-link URL against an explicit route action whitelist
/// and rejects credentials, ports, path traversal, and external redirect parameters.
pub fn parse_and_validate_leaf_deep_link(raw: &str) -> Result<ValidatedLeafDeepLink, &'static str> {
    const FORBIDDEN_REDIRECT_KEYS: &[&str] = &[
        "url",
        "redirect",
        "redirect_uri",
        "redirect_url",
        "next",
        "return_to",
        "returnto",
        "target",
        "href",
        "src",
        "callback",
        "callback_url",
    ];

    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err("deep_link_length_invalid");
    }
    // Reject embedded control characters (such as \t, \r, \n) before Url::parse, because the
    // WHATWG URL parser silently strips ASCII tabs/newlines and could otherwise synthesize `..`.
    if trimmed.chars().any(char::is_control) {
        return Err("deep_link_control_char_forbidden");
    }
    if let Some(after_scheme) = trimmed
        .get(..5)
        .filter(|prefix| prefix.eq_ignore_ascii_case("leaf:"))
        .and_then(|_| trimmed.get(5..))
    {
        let raw_hier_end = after_scheme.find(['?', '#']).unwrap_or(after_scheme.len());
        let raw_authority_and_path = &after_scheme[..raw_hier_end];
        if !raw_authority_and_path.starts_with("//") {
            return Err("deep_link_scheme_invalid");
        }
        if contains_raw_deep_link_path_traversal(raw_authority_and_path) {
            return Err("deep_link_path_traversal_forbidden");
        }
    }
    let url = Url::parse(trimmed).map_err(|_| "deep_link_parse_failed")?;
    if url.scheme() != "leaf" {
        return Err("deep_link_scheme_invalid");
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("deep_link_credentials_forbidden");
    }
    if url.port().is_some() {
        return Err("deep_link_port_forbidden");
    }

    let mut segments: Vec<String> = Vec::new();
    if let Some(host) = url.host_str().filter(|h| !h.is_empty()) {
        segments.push(host.to_string());
    }
    for seg in url.path().split('/').filter(|s| !s.is_empty()) {
        segments.push(seg.to_string());
    }
    if segments.len() > 5 {
        return Err("deep_link_path_too_deep");
    }
    for seg in &segments {
        if seg.is_empty()
            || seg.len() > 64
            || !seg
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return Err("deep_link_segment_invalid");
        }
    }

    let action = segments
        .first()
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_else(|| "open".to_string());
    if !ALLOWED_DEEP_LINK_ACTIONS.contains(&action.as_str()) {
        return Err("deep_link_action_not_whitelisted");
    }
    let target_path = if segments.len() > 1 {
        segments[1..].join("/")
    } else {
        String::new()
    };

    let mut query = std::collections::BTreeMap::new();
    for (k, v) in url.query_pairs() {
        if query.len() >= 16 {
            return Err("deep_link_too_many_query_params");
        }
        let key = k.trim();
        if key.is_empty()
            || key.len() > 64
            || !key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        {
            return Err("deep_link_query_key_invalid");
        }
        let key_lower = key.to_ascii_lowercase();
        if FORBIDDEN_REDIRECT_KEYS.contains(&key_lower.as_str()) {
            return Err("deep_link_redirect_param_forbidden");
        }
        if v.len() > 512 || v.chars().any(char::is_control) {
            return Err("deep_link_query_value_invalid");
        }
        let val_trimmed_lower = v.trim_start().to_ascii_lowercase();
        if val_trimmed_lower.starts_with("http://")
            || val_trimmed_lower.starts_with("https://")
            || val_trimmed_lower.starts_with("javascript:")
            || val_trimmed_lower.starts_with("data:")
            || val_trimmed_lower.starts_with("file:")
            || val_trimmed_lower.starts_with("vbscript:")
            || val_trimmed_lower.starts_with("blob:")
            || val_trimmed_lower.starts_with("//")
        {
            return Err("deep_link_external_url_value_forbidden");
        }
        query.insert(key.to_string(), v.into_owned());
    }

    Ok(ValidatedLeafDeepLink {
        action,
        target_path,
        query,
    })
}

pub(crate) fn extract_validated_deep_links_from_args<I, S>(args: I) -> Vec<ValidatedLeafDeepLink>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut out = Vec::new();
    for raw in args {
        if out.len() >= 4 {
            break;
        }
        let trimmed = raw.as_ref().trim();
        if trimmed
            .get(..7)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("leaf://"))
        {
            match parse_and_validate_leaf_deep_link(trimmed) {
                Ok(link) => out.push(link),
                Err(reason) => {
                    eprintln!("[leaf-desktop] rejected invalid leaf:// deep link ({reason})");
                }
            }
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedLeafDeepLink {
    pub action: String,
    pub target_path: String,
    pub query: std::collections::BTreeMap<String, String>,
    pub source: String,
    /// Process-local monotonic ordering token. It lets the WebView reject a stale replay
    /// when a live event and the cold-start pull cross the async IPC boundary.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sequence: Option<u64>,
}

impl QueuedLeafDeepLink {
    pub(crate) fn from_validated(link: ValidatedLeafDeepLink, source: &str) -> Self {
        Self::from_validated_with_sequence(link, source, None)
    }

    fn from_validated_with_sequence(
        link: ValidatedLeafDeepLink,
        source: &str,
        sequence: Option<u64>,
    ) -> Self {
        Self {
            action: link.action,
            target_path: link.target_path,
            query: link.query,
            source: source.to_string(),
            sequence,
        }
    }
}

/// Bounded FIFO deep-link buffer bridging cold start, WebView boot->Console navigation,
/// `single_instance`, and macOS `RunEvent::Opened` until a frontend consumer mounts and
/// calls `leaf_desktop_take_pending_deep_links`.
#[derive(Debug, Default)]
pub(crate) struct DeepLinkQueueState {
    pending: std::collections::VecDeque<QueuedLeafDeepLink>,
    consumer_ready: bool,
    next_sequence: u64,
}

impl DeepLinkQueueState {
    pub(crate) fn new(initial: Vec<ValidatedLeafDeepLink>) -> Self {
        let mut state = Self::default();
        let _ = state.enqueue_or_take_for_emit(initial, "startup_args");
        state
    }

    pub(crate) fn mark_consumer_not_ready(&mut self) {
        self.consumer_ready = false;
    }

    pub(crate) fn enqueue_or_take_for_emit(
        &mut self,
        links: Vec<ValidatedLeafDeepLink>,
        source: &str,
    ) -> Vec<QueuedLeafDeepLink> {
        let queued: Vec<QueuedLeafDeepLink> = links
            .into_iter()
            .map(|link| {
                let sequence = self.next_sequence;
                self.next_sequence = self.next_sequence.saturating_add(1);
                QueuedLeafDeepLink::from_validated_with_sequence(link, source, Some(sequence))
            })
            .collect();
        if self.consumer_ready {
            return queued;
        }
        for item in queued {
            while self.pending.len() >= MAX_PENDING_DEEP_LINKS {
                self.pending.pop_front();
            }
            self.pending.push_back(item);
        }
        Vec::new()
    }

    pub(crate) fn requeue_after_emit_failure(&mut self, failed: Vec<QueuedLeafDeepLink>) {
        if failed.is_empty() {
            return;
        }
        self.consumer_ready = false;
        for item in failed {
            while self.pending.len() >= MAX_PENDING_DEEP_LINKS {
                self.pending.pop_front();
            }
            self.pending.push_back(item);
        }
    }

    pub(crate) fn take_pending_and_mark_ready(&mut self) -> Vec<QueuedLeafDeepLink> {
        let pending = self.pending.drain(..).collect();
        self.consumer_ready = true;
        pending
    }
}

fn emit_queued_deep_link(
    app: &tauri::AppHandle,
    link: &QueuedLeafDeepLink,
) -> Result<(), tauri::Error> {
    app.emit(DEEP_LINK_EVENT_CHANNEL, link)
}

#[tauri::command]
fn leaf_desktop_take_pending_deep_links(
    webview: tauri::Webview,
    state: State<'_, AppState>,
) -> Result<Vec<QueuedLeafDeepLink>, HostBridgeRpcError> {
    ensure_local_control_plane_webview(&webview, &state)?;
    let pending = state
        .pending_deep_links
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take_pending_and_mark_ready();
    Ok(pending)
}

fn dispatch_validated_deep_links_from_args<I, S>(app: &tauri::AppHandle, args: I, source: &str)
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let links = extract_validated_deep_links_from_args(args);
    if links.is_empty() {
        return;
    }
    if let Some(state) = app.try_state::<AppState>() {
        let to_emit = state
            .pending_deep_links
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .enqueue_or_take_for_emit(links, source);
        if to_emit.is_empty() {
            return;
        }
        let mut failed = Vec::new();
        for link in to_emit {
            if emit_queued_deep_link(app, &link).is_err() {
                failed.push(link);
            }
        }
        if !failed.is_empty() {
            state
                .pending_deep_links
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .requeue_after_emit_failure(failed);
        }
        return;
    }
    for link in links {
        let queued = QueuedLeafDeepLink::from_validated(link, source);
        let _ = emit_queued_deep_link(app, &queued);
    }
}

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LinuxWebkitDmabufDecision {
    KeepDefault,
    RespectExplicitUserEnv,
    DisableDmabuf(&'static str),
}

#[cfg(any(target_os = "linux", test))]
pub(crate) fn has_disable_gpu_cli_arg<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter().any(|arg| {
        let trimmed = arg.as_ref().trim();
        trimmed == "--disable-gpu"
            || trimmed == "--disable-gpu=1"
            || trimmed.eq_ignore_ascii_case("--disable-gpu=true")
    })
}

#[cfg(any(target_os = "linux", test))]
pub(crate) fn decide_linux_webkit_dmabuf_fallback(
    cli_disable_gpu: bool,
    env_disable_gpu: Option<&str>,
    existing_webkit_dmabuf_env: Option<&str>,
    wayland_display: Option<&str>,
    nvidia_driver_present: bool,
    inflight_crash_marker_present: bool,
) -> LinuxWebkitDmabufDecision {
    if cli_disable_gpu {
        return LinuxWebkitDmabufDecision::DisableDmabuf("cli_flag_disable_gpu");
    }
    if env_disable_gpu
        .map(str::trim)
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
    {
        return LinuxWebkitDmabufDecision::DisableDmabuf("env_leaf_desktop_disable_gpu");
    }
    if existing_webkit_dmabuf_env
        .map(str::trim)
        .is_some_and(|v| !v.is_empty())
    {
        return LinuxWebkitDmabufDecision::RespectExplicitUserEnv;
    }
    if inflight_crash_marker_present {
        return LinuxWebkitDmabufDecision::DisableDmabuf("previous_webview_boot_crash_inflight");
    }
    if wayland_display
        .map(str::trim)
        .is_some_and(|v| !v.is_empty())
        && nvidia_driver_present
    {
        return LinuxWebkitDmabufDecision::DisableDmabuf("wayland_nvidia_auto_fallback");
    }
    LinuxWebkitDmabufDecision::KeepDefault
}

#[cfg(any(target_os = "linux", test))]
pub(crate) fn webview_boot_inflight_marker_path_for(data_dir: &std::path::Path) -> PathBuf {
    data_dir.join("run").join(WEBVIEW_BOOT_INFLIGHT_FILENAME)
}

#[cfg(any(target_os = "linux", test))]
pub(crate) fn write_webview_boot_inflight_marker_at(
    data_dir: &std::path::Path,
) -> std::io::Result<()> {
    let marker = webview_boot_inflight_marker_path_for(data_dir);
    let unix_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    local_runtime::write_private_state_file(
        &marker,
        &format!("pid={}\nts={unix_secs}\n", std::process::id()),
    )
}

#[cfg(any(target_os = "linux", test))]
pub(crate) fn clear_webview_boot_inflight_marker_at(data_dir: &std::path::Path) {
    let _ = std::fs::remove_file(webview_boot_inflight_marker_path_for(data_dir));
}

fn write_webview_boot_inflight_marker() {
    #[cfg(target_os = "linux")]
    {
        let _ = write_webview_boot_inflight_marker_at(&local_runtime::resolve_local_data_dir());
    }
}

fn clear_webview_boot_inflight_marker() {
    #[cfg(target_os = "linux")]
    {
        clear_webview_boot_inflight_marker_at(&local_runtime::resolve_local_data_dir());
    }
}

#[cfg(target_os = "linux")]
fn apply_linux_webkit_dmabuf_fallback() {
    let cli_disable_gpu = has_disable_gpu_cli_arg(std::env::args().skip(1));
    let env_disable_gpu = std::env::var("LEAF_DESKTOP_DISABLE_GPU").ok();
    let existing_dmabuf = std::env::var("WEBKIT_DISABLE_DMABUF_RENDERER").ok();
    let wayland_display = std::env::var("WAYLAND_DISPLAY").ok();
    let nvidia_present = std::path::Path::new("/proc/driver/nvidia/version").exists();
    let inflight_present =
        webview_boot_inflight_marker_path_for(&local_runtime::resolve_local_data_dir()).is_file();

    if let LinuxWebkitDmabufDecision::DisableDmabuf(reason) = decide_linux_webkit_dmabuf_fallback(
        cli_disable_gpu,
        env_disable_gpu.as_deref(),
        existing_dmabuf.as_deref(),
        wayland_display.as_deref(),
        nvidia_present,
        inflight_present,
    ) {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        eprintln!(
            "[leaf-desktop] enabled WEBKIT_DISABLE_DMABUF_RENDERER=1 for WebKitGTK software compositing fallback ({reason})"
        );
        local_runtime::log_desktop_process_event(&format!(
            "webkit_disable_dmabuf_renderer=1 reason={reason}"
        ));
    }
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
/// Environment variables that must never cross the GUI shell boundary.  All other valid
/// developer variables are inherited so tools such as Cargo, Codex, proxies and custom CA files
/// behave exactly as they do in the user's login shell.  Runtime-owned `LEAF_*` socket/database
/// paths are excluded below to prevent a shell profile from redirecting the desktop IPC stack.
const GUI_LOGIN_SHELL_ENV_DENYLIST: &[&str] = &[
    "NODE_OPTIONS",
    "LD_PRELOAD",
    "LD_AUDIT",
    "LD_LIBRARY_PATH",
    "LEAF_SHELL_PATH_PROBE",
    "LEAF_ENV_HYDRATED",
    "LEAF_LOGIN_SHELL_HYDRATED",
];

#[cfg(any(target_os = "macos", target_os = "linux", test))]
// Keep this in lockstep with packages/node/src/scan/shell-env.ts. These values
// describe the shell session that performed the probe, rather than stable user
// configuration that should be copied into the desktop process.
const GUI_LOGIN_SHELL_ENV_VOLATILE_EXACT: &[&str] = &[
    "PWD",
    "OLDPWD",
    "SHLVL",
    "PS1",
    "PS2",
    "PS3",
    "PS4",
    "PROMPT",
    "PROMPT2",
    "RPROMPT",
    "RPS1",
    "_",
    "IFS",
    "RANDOM",
    "LINENO",
    "SECONDS",
    "EPOCHSECONDS",
    "EPOCHREALTIME",
    "HISTCMD",
    "HISTFILE",
    "HISTSIZE",
    "SAVEHIST",
    "TERM_SESSION_ID",
    "TERM_PROGRAM",
    "TERM_PROGRAM_VERSION",
    "SHELL_SESSION_ID",
    "APPLE_PUBSUB_SOCKET_RENDER",
    "SECURITYSESSIONID",
    "COMMAND_MODE",
    "XPC_FLAGS",
    "XPC_SERVICE_NAME",
    "__CF_USER_TEXT_ENCODING",
    "__CFBUNDLEIDENTIFIER",
    "LS_COLORS",
    "LSCOLORS",
    "GREP_OPTIONS",
    "LEAF_SHELL_PATH_PROBE",
    "LEAF_ENV_HYDRATED",
    "ELECTRON_RUN_AS_NODE",
    "NODE_CHANNEL_FD",
    "NODE_CHANNEL_SERIALIZATION_MODE",
    "TMUX",
    "STY",
    "WINDOW",
    "STARSHIP_SHELL",
    "CLAUDECODE",
];

#[cfg(any(target_os = "macos", target_os = "linux", test))]
const GUI_LOGIN_SHELL_ENV_VOLATILE_PREFIXES: &[&str] = &[
    "ITERM_",
    "LEAF_ROOT_TOKEN",
    "TMUX_",
    "BASH_FUNC_",
    "ZSH_",
    "OMZ_",
    "POWERLEVEL9K_",
    "P9K_",
    "VSCODE_",
    "WT_",
    "KONSOLE_",
    "GHOSTTY_",
    "KITTY_",
    "WEZTERM_",
    "CLAUDE_CODE_",
];

#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn is_gui_login_shell_env_blocked(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    GUI_LOGIN_SHELL_ENV_DENYLIST.contains(&key)
        || GUI_LOGIN_SHELL_ENV_VOLATILE_EXACT.contains(&upper.as_str())
        || GUI_LOGIN_SHELL_ENV_VOLATILE_PREFIXES
            .iter()
            .any(|prefix| upper.starts_with(prefix))
        || upper.starts_with("DYLD_")
        || upper.starts_with("ELECTRON_")
        || upper.starts_with("LEAF_CTX_")
        || upper.starts_with("LEAF_KERNEL_")
        || upper.starts_with("LEAF_EXECD_")
        || upper.starts_with("LEAF_DESKTOP_SIDECAR_")
        || upper.starts_with("LEAF_SKIP_")
        || (upper.ends_with("_SOCK") && upper != "SSH_AUTH_SOCK")
        || upper.ends_with("_SOCKET")
        || upper.ends_with("_STATE_DB")
        || upper.ends_with("_TRACES_DIR")
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn parse_framed_login_shell_env(raw: impl AsRef<[u8]>) -> Option<HashMap<String, String>> {
    // `/usr/bin/env -0` keeps embedded newlines and `=` characters in values
    // opaque. The NUL-delimited frame also ignores profile banner noise.
    const START: &[u8] = b"__LEAF_HOST_ENV_START__\0";
    const END: &[u8] = b"\0__LEAF_HOST_ENV_END__\0";
    let raw = raw.as_ref();
    let start = raw
        .windows(START.len())
        .rposition(|window| window == START)?;
    let frame_start = start + START.len();
    let end_rel = raw[frame_start..]
        .windows(END.len())
        .position(|window| window == END)?;
    let frame = &raw[frame_start..frame_start + end_rel];
    let mut parsed = HashMap::new();
    for entry in frame.split(|byte| *byte == 0) {
        let Some(separator) = entry.iter().position(|byte| *byte == b'=') else {
            continue;
        };
        let Some(key) = std::str::from_utf8(&entry[..separator]).ok() else {
            continue;
        };
        if !key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
            || key.is_empty()
        {
            continue;
        }
        if is_gui_login_shell_env_blocked(key) {
            continue;
        }
        let Some(value) = std::str::from_utf8(&entry[separator + 1..]).ok() else {
            continue;
        };
        if value.trim().is_empty() {
            continue;
        }
        // Keep the value intact. Trimming here changes certificates, prompts and
        // other multiline user configuration. Node's merge layer trims only when
        // deciding whether a value is empty.
        parsed.insert(key.to_string(), value.to_string());
    }
    Some(parsed)
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn merge_posix_path_values(hydrated_path: &str, existing_path: Option<&str>) -> String {
    let mut seen = HashSet::new();
    let mut merged = Vec::new();
    for raw in std::iter::once(hydrated_path).chain(existing_path) {
        for entry in raw.split(':') {
            let trimmed = entry.trim();
            if trimmed.is_empty() || trimmed.contains('\0') {
                continue;
            }
            let normalized = if trimmed.len() > 1 {
                trimmed.trim_end_matches('/')
            } else {
                trimmed
            };
            if seen.insert(normalized.to_string()) {
                merged.push(trimmed);
            }
        }
    }
    merged.join(":")
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn read_login_shell_env_output(
    command: &mut std::process::Command,
    timeout: Duration,
) -> Option<HashMap<String, String>> {
    use std::os::unix::fs::FileExt;
    use std::os::unix::process::CommandExt;
    use std::process::Stdio;
    use std::time::Instant;

    const MAX_OUTPUT_BYTES: u64 = 256 * 1024;
    let deadline = Instant::now() + timeout;
    // A profile can leave descendants holding stdout open. An anonymous file lets us read
    // the final bytes at shell exit without waiting on a pipe or exposing the environment.
    let capture = tempfile::tempfile().ok()?;
    let mut child = command
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(Stdio::from(capture.try_clone().ok()?))
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let mut poll_ms = 2;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => return None,
            Ok(None)
                if !remaining.is_zero()
                    && capture
                        .metadata()
                        .is_ok_and(|m| m.len() <= MAX_OUTPUT_BYTES) =>
            {
                std::thread::sleep(remaining.min(Duration::from_millis(poll_ms)));
                poll_ms = if poll_ms == 2 { 5 } else { 10 };
            }
            Ok(None) | Err(_) => {
                // Give profile helpers a real graceful window to release locks.
                // Escalate only if the leader is still alive after SIGTERM, and
                // reap it before returning so its PID cannot be reused.
                const SIGTERM: i32 = 15;
                const SIGKILL: i32 = 9;
                crate::sidecar::kill_process_group(child.id(), SIGTERM);
                let cleanup_deadline = Instant::now() + Duration::from_millis(250);
                let mut exited = false;
                while Instant::now() < cleanup_deadline {
                    match child.try_wait() {
                        Ok(Some(_)) => {
                            exited = true;
                            break;
                        }
                        Ok(None) => std::thread::sleep(Duration::from_millis(10)),
                        Err(_) => break,
                    }
                }
                if !exited {
                    crate::sidecar::kill_process_group(child.id(), SIGKILL);
                    let _ = child.kill();
                }
                let _ = child.wait();
                return None;
            }
        }
    }

    // Read once after exit. A missing or incomplete frame cannot improve by waiting.
    let len = capture.metadata().ok()?.len();
    if len > MAX_OUTPUT_BYTES {
        return None;
    }
    let mut buf = vec![0; len as usize];
    capture.read_exact_at(&mut buf, 0).ok()?;
    parse_framed_login_shell_env(&buf)
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn hydrate_gui_login_shell_env_once() {
    use std::process::Command;
    use std::sync::Once;

    static HYDRATED: Once = Once::new();
    HYDRATED.call_once(|| {
        let has_non_empty = |k: &str| {
            std::env::var(k)
                .ok()
                .is_some_and(|v| !v.trim().is_empty())
        };
        if has_non_empty("TERM_PROGRAM") {
            return;
        }
        if std::env::var("LEAF_ISOLATED_INSTANCE").as_deref() == Ok("1")
            || std::env::var("LEAF_SHELL_PATH_PROBE").as_deref() == Ok("1")
            || std::env::var("LEAF_SKIP_SHELL_ENV_HYDRATION")
                .ok()
                .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true"))
        {
            return;
        }
        let shell = std::env::var("SHELL")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                if cfg!(target_os = "macos") {
                    "/bin/zsh".to_string()
                } else {
                    "/bin/sh".to_string()
                }
            });
        let shell_base = std::path::Path::new(&shell)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if matches!(shell_base.as_str(), "nologin" | "false") {
            return;
        }

        // Keep native window creation responsive when a shell profile hangs. A later desktop
        // process can retry through its normal shell-environment recovery path.
        const PROBE_TIMEOUT: Duration = Duration::from_millis(250);

        // Keep shell output machine-framed. `/usr/bin/env -0` prevents a
        // multiline export or an exported function from becoming fake keys.
        let script = "printf '%s\\0' '__LEAF_HOST_ENV_START__'; /usr/bin/env -0; printf '%s\\0' '__LEAF_HOST_ENV_END__'";
        // tcsh/csh and Nushell do not accept the POSIX `-l -c` script above.
        // Node's shell-env probe has dedicated fallbacks for these shells, so
        // let it own hydration instead of failing here.
        if matches!(shell_base.as_str(), "csh" | "tcsh" | "nu") {
            return;
        }
        // Probe a non-interactive login shell (`-l -c`) before window creation
        // so `XDG_*` and `LEAF_DATA_DIR` from `~/.zshenv` / `~/.zprofile` /
        // `~/.profile` are visible before Rust resolves `data_dir`, without
        // sourcing heavy interactive `.zshrc` plugins or `compinit` locks.
        // Node's `hydrateUserEnvironment` still runs the full retryable probe,
        // macOS `~/.zshenv` PATH ordering restoration, and `LC_CTYPE` fallback.
        let args: &[&str] = &["-l", "-c"];
        let mut command = Command::new(&shell);
        command
            .args(args)
            .arg(script)
            .env("LEAF_SHELL_PATH_PROBE", "1");
        let Some(parsed) = read_login_shell_env_output(&mut command, PROBE_TIMEOUT) else {
            return;
        };
        for (key, hydrated_val) in parsed {
            if key == "PATH" {
                let existing = std::env::var("PATH").ok();
                let merged = merge_posix_path_values(&hydrated_val, existing.as_deref());
                if !merged.is_empty() {
                    std::env::set_var("PATH", merged);
                }
            } else {
                // Match shell-env.ts merge semantics. Keep explicit launchd or
                // caller values, and only apply a nonempty profile value when
                // the GUI process did not already provide one.
                let candidate = hydrated_val.trim();
                if candidate.is_empty() {
                    continue;
                }
                if std::env::var(&key)
                    .ok()
                    .is_some_and(|existing| !existing.trim().is_empty())
                {
                    continue;
                }
                std::env::set_var(&key, candidate);
            }
        }
        // Do not publish LEAF_ENV_HYDRATED here. Node's shell-env layer still
        // needs to run its macOS ~/.zshenv PATH restoration and LC_CTYPE
        // fallback before it can mark the environment complete.
        std::env::set_var("LEAF_LOGIN_SHELL_HYDRATED", "1");
    });
}

/// Applies pre-GTK / pre-Tauri host guards (bounded non-interactive login-shell
/// `XDG_*`/`LEAF_DATA_DIR`/`PATH` hydration on macOS/Linux before worker threads
/// start, plus Linux Wayland+NVIDIA / `--disable-gpu` / previous boot crash
/// `WEBKIT_DISABLE_DMABUF_RENDERER=1` fallback).
pub fn prepare_host_environment() {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    hydrate_gui_login_shell_env_once();
    #[cfg(target_os = "linux")]
    apply_linux_webkit_dmabuf_fallback();
}

pub(crate) fn persist_fatal_boot_log(
    data_dir: &std::path::Path,
    stage: &str,
    detail: &str,
) -> PathBuf {
    let log_path = data_dir.join("logs").join(BOOT_FATAL_LOG_FILENAME);
    let unix_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let payload = format!(
        "[{unix_secs}] stage={stage} pid={}\nerror={detail}\n",
        std::process::id()
    );
    let _ = local_runtime::write_private_state_file(&log_path, &payload);
    log_path
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn format_fatal_boot_dialog_message(
    stage: &str,
    detail: &str,
    log_path: &std::path::Path,
) -> String {
    format!(
        "未检测到可用的 Microsoft Edge WebView2 Runtime 或桌面窗口初始化失败（{stage}）。\n\n\
请确认系统已安装或修复 Microsoft Edge WebView2 Runtime（Evergreen），然后重新启动 Leaf Agent。\n\n\
错误详情：{detail}\n\
诊断日志：{}",
        log_path.display()
    )
}

fn handle_fatal_boot_failure(stage: &str, detail: &str) -> ! {
    clear_webview_boot_inflight_marker();
    let data_dir = local_runtime::resolve_local_data_dir();
    let log_path = persist_fatal_boot_log(&data_dir, stage, detail);
    eprintln!(
        "[leaf-desktop] fatal desktop startup failure ({stage}): {detail} (log: {})",
        log_path.display()
    );
    local_runtime::log_desktop_process_event(&format!(
        "fatal_boot_failure stage={stage}: {detail}"
    ));
    #[cfg(target_os = "windows")]
    {
        let msg = format_fatal_boot_dialog_message(stage, detail, &log_path);
        platform_windows::show_fatal_boot_dialog("Leaf Agent 启动失败", &msg);
    }
    std::process::exit(1);
}

#[cfg(target_os = "macos")]
fn macos_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, SubmenuBuilder, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID};

    // Use AppKit actions so standard shortcuts and the existing close/quit guards still apply.
    let application = SubmenuBuilder::new(app, "Leaf Agent")
        .about_with_text("关于 Leaf Agent", None)
        .separator()
        .services_with_text("服务")
        .separator()
        .hide_with_text("隐藏 Leaf Agent")
        .hide_others_with_text("隐藏其他应用")
        .show_all_with_text("显示全部")
        .separator()
        .quit_with_text(tray_and_hotkeys::DEFAULT_QUIT_MENU_LABEL)
        .build()?;
    let file = SubmenuBuilder::new(app, "文件")
        .close_window_with_text("关闭窗口")
        .build()?;
    let edit = SubmenuBuilder::new(app, "编辑")
        .undo_with_text("撤销")
        .redo_with_text("重做")
        .separator()
        .cut_with_text("剪切")
        .copy_with_text("复制")
        .paste_with_text("粘贴")
        .select_all_with_text("全选")
        .build()?;
    let view = SubmenuBuilder::new(app, "显示")
        .fullscreen_with_text("切换全屏幕")
        .build()?;
    let window = SubmenuBuilder::with_id(app, WINDOW_SUBMENU_ID, "窗口")
        .minimize_with_text("最小化")
        .maximize_with_text("缩放")
        .separator()
        .close_window_with_text("关闭窗口")
        .build()?;
    let help = SubmenuBuilder::with_id(app, HELP_SUBMENU_ID, "帮助").build()?;
    Menu::with_items(app, &[&application, &file, &edit, &view, &window, &help])
}

pub fn run() {
    let isolated = match instance::configure() {
        Ok(isolated) => isolated,
        Err(err) => handle_fatal_boot_failure("profile_isolation", &err.to_string()),
    };
    prepare_host_environment();
    let selftest_enabled = is_ipc_selftest_enabled();
    let selftest_dispatched = Arc::new(AtomicBool::new(false));
    let selftest_real_reported = Arc::new(Mutex::new(false));
    let selftest_reported_for_setup = Arc::clone(&selftest_real_reported);

    let nav_guard_plugin: tauri::plugin::TauriPlugin<tauri::Wry> =
        tauri::plugin::Builder::<tauri::Wry, ()>::new("leaf-nav-guard")
            .on_navigation(move |webview, url| {
                let allowed_gateway = webview
                    .app_handle()
                    .try_state::<AppState>()
                    .and_then(|s| s.local_runtime.allowed_gateway_url());
                #[cfg(debug_assertions)]
                let dev_url: Option<&str> = Some("http://localhost:5173");
                #[cfg(not(debug_assertions))]
                let dev_url: Option<&str> = None;

                match decide_window_navigation(webview.label(), url, allowed_gateway.as_deref(), dev_url) {
                    WebviewExternalLinkDecision::AllowInWebview => true,
                    WebviewExternalLinkDecision::OpenInViewerWindow(safe_url) => {
                        eprintln!(
                            "[leaf-desktop] intercepted viewer webview navigation to {}; opening in viewer window",
                            safe_url
                        );
                        open_authenticated_viewer_window(webview.app_handle().clone(), safe_url, isolated);
                        false
                    }
                    WebviewExternalLinkDecision::OpenInSystemBrowser(safe_url) => {
                        eprintln!(
                            "[leaf-desktop] intercepted external webview navigation to {}; opening in system browser",
                            safe_url
                        );
                        open_external_url_in_background(safe_url);
                        false
                    }
                    WebviewExternalLinkDecision::BlockDangerous(reason) => {
                        eprintln!(
                            "[leaf-desktop] blocked untrusted webview navigation to {} ({reason}; allowed gateway: {:?})",
                            url.as_str(),
                            allowed_gateway
                        );
                        false
                    }
                }
            })
            .build();

    let mut builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    {
        builder = builder.menu(macos_menu);
    }
    if !isolated {
        builder = builder
            .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
                #[cfg(any(target_os = "macos", test))]
                let restarted_from_invocation = macos_upgrade::restart_if_updated_from_args(
                    app,
                    args.first().map(String::as_str),
                );
                #[cfg(not(any(target_os = "macos", test)))]
                let restarted_from_invocation = false;
                if !restarted_from_invocation {
                    reopen_main_window(app, true);
                }
                dispatch_validated_deep_links_from_args(app, &args, "single_instance");
            }))
            .plugin(tauri_plugin_global_shortcut::Builder::new().build());
    }
    let app = match builder
        .plugin(nav_guard_plugin)
        .setup(move |app| {
            let handle = app.handle().clone();
            #[cfg(any(target_os = "macos", test))]
            if !isolated {
                // LaunchServices restart can discard the isolated environment.
                macos_upgrade::remember_bundle(&handle);
            }
            #[cfg(target_os = "macos")]
            notification::install(&handle);
            let quit_guard = Arc::new(QuitGuardState::new());
            let windows_upgrade = Arc::new(platform_windows::WindowsUpgradeCoordinator::new(
                &app.config().identifier,
                platform_windows::should_listen_for_upgrade(isolated),
            ));
            let package_upgrade = Arc::new(PackageUpgradeDrainCoordinator::new());
            let resource_dir = app.path().resource_dir().ok().map(strip_windows_verbatim_prefix);
            let sidecar = SidecarSupervisor::new(
                handle.clone(),
                resource_dir.clone(),
            );
            let local_runtime = LocalRuntimeManager::new(
                handle.clone(),
                Arc::clone(&sidecar),
                resource_dir,
            );

            // Overlap both Node processes with
            // native setup, but keep the first navigation behind the main window build.
            #[cfg(unix)]
            install_unix_signal_shutdown_handler(
                handle.clone(),
                Arc::clone(&sidecar),
                Arc::clone(&local_runtime),
                Arc::clone(&quit_guard),
                Arc::clone(&package_upgrade),
            );
            #[cfg(windows)]
            if platform_windows::should_listen_for_upgrade(isolated) {
                let check_app = handle.clone();
                let check_sidecar = Arc::clone(&sidecar);
                let check_runtime = Arc::clone(&local_runtime);
                let check_upgrade = Arc::clone(&windows_upgrade);
                let installer_active_event = platform_windows::upgrade_installer_active_event_name(
                    &app.config().identifier,
                );
                let shutdown_app = handle.clone();
                let shutdown_sidecar = Arc::clone(&sidecar);
                let shutdown_runtime = Arc::clone(&local_runtime);
                let shutdown_upgrade = Arc::clone(&windows_upgrade);
                let event = platform_windows::upgrade_event_name(&app.config().identifier);
                if let Err(err) = platform_windows::listen_for_upgrade(
                    &event,
                    move || {
                        let generation = check_upgrade.prepare_for_signal();
                        if check_sidecar.is_shutting_down() {
                            check_upgrade.mark_completed();
                            return true;
                        }
                        let deferred = tauri::async_runtime::block_on(async {
                            check_sidecar.begin_update_drain().await;
                            defer_upgrade_shutdown_if_busy(
                                &check_app,
                                &check_sidecar,
                                "installer_upgrade",
                            )
                            .await
                        });
                        if deferred {
                            check_upgrade.mark_deferred(generation);
                            eprintln!(
                                "[leaf-desktop] deferred Windows installer shutdown because active tasks are running or unconfirmed (draining)"
                            );
                            if platform_windows::is_upgrade_installer_active(
                                &installer_active_event,
                            ) {
                                let drain_app = check_app.clone();
                                let drain_sidecar = Arc::clone(&check_sidecar);
                                let drain_runtime = Arc::clone(&check_runtime);
                                let drain_upgrade = Arc::clone(&check_upgrade);
                                let drain_installer_event = installer_active_event.clone();
                                tauri::async_runtime::spawn(async move {
                                    loop {
                                        tokio::time::sleep(Duration::from_secs(1)).await;
                                        if !drain_upgrade.is_active_for(generation)
                                            || drain_sidecar.is_shutting_down()
                                        {
                                            break;
                                        }
                                        if !platform_windows::is_upgrade_installer_active(
                                            &drain_installer_event,
                                        ) {
                                            if drain_upgrade.clear_if_generation(generation) {
                                                eprintln!(
                                                    "[leaf-desktop] Windows installer exited while tasks were active; cancelling update drain"
                                                );
                                                drain_sidecar.cancel_update_drain().await;
                                            }
                                            break;
                                        }
                                        let live = drain_sidecar
                                            .query_live_active_tasks(QUIT_STATUS_POLL_TIMEOUT_MS)
                                            .await;
                                        if live == ActiveTaskState::Known(0)
                                            && drain_upgrade.is_active_for(generation)
                                            && platform_windows::is_upgrade_installer_active(
                                                &drain_installer_event,
                                            )
                                            && !drain_sidecar.is_shutting_down()
                                        {
                                            drain_upgrade.mark_completed();
                                            eprintln!(
                                                "[leaf-desktop] active tasks drained during Windows installer upgrade; running bounded shutdown"
                                            );
                                            cleanup_webview_downloads(&drain_app);
                                            shutdown_services_bounded(
                                                &drain_sidecar,
                                                &drain_runtime,
                                            )
                                            .await;
                                            drain_app.exit(0);
                                            tokio::time::sleep(Duration::from_millis(
                                                EXIT_FALLBACK_PROCESS_EXIT_WAIT_MS,
                                            ))
                                            .await;
                                            cleanup_webview_downloads(&drain_app);
                                            std::process::exit(0);
                                        }
                                    }
                                });
                            } else if check_upgrade.clear_if_generation(generation) {
                                eprintln!(
                                    "[leaf-desktop] Windows installer exited before drain watcher started; cancelling update drain"
                                );
                                let cancel_sidecar = Arc::clone(&check_sidecar);
                                tauri::async_runtime::spawn(async move {
                                    cancel_sidecar.cancel_update_drain().await;
                                });
                            }
                            return false;
                        }
                        check_upgrade.mark_completed();
                        true
                    },
                    move || {
                        // The installer needs the whole host to exit, even with a
                        // hidden main window. Drain both Node children before exit,
                        // and keep a bounded process-exit fallback if the native loop stalls.
                        shutdown_upgrade.mark_completed();
                        eprintln!(
                            "[leaf-desktop] received Windows UpgradeShutdown (idle); running bounded shutdown for sidecar and local runtime"
                        );
                        tauri::async_runtime::block_on(async {
                            cleanup_webview_downloads(&shutdown_app);
                            shutdown_services_bounded(&shutdown_sidecar, &shutdown_runtime).await;
                            shutdown_app.exit(0);
                            tokio::time::sleep(Duration::from_millis(
                                EXIT_FALLBACK_PROCESS_EXIT_WAIT_MS,
                            ))
                            .await;
                            cleanup_webview_downloads(&shutdown_app);
                            std::process::exit(0);
                        });
                    },
                ) {
                    eprintln!("[leaf-desktop] warning: cannot listen for NSIS shutdown: {err}");
                }
            }
            let (window_ready, window_rx) = tokio::sync::oneshot::channel();
            sidecar.start_supervisor_loop(local_runtime::resolve_explicit_gateway_override().is_none());
            local_runtime.start_async(window_rx);
            let abort_setup = |_: &tauri::Error| shutdown_services(&sidecar, &local_runtime);

            let hotkey_registration = if isolated {
                GlobalHotkeyRegistration {
                    emergency_stop_label: None,
                    quick_dispatch_label: None,
                    warnings: Vec::new(),
                }
            } else {
                tray_and_hotkeys::register_global_hotkeys(&handle, Arc::clone(&sidecar))
                    .inspect_err(abort_setup)?
            };
            // Publish actual registered shortcut / fallback / unbound state from Rust to sidecar & UI
            let registered_panic_label = hotkey_registration.emergency_stop_label.clone();
            let panic_hotkey_registered = registered_panic_label.is_some();
            if !isolated {
                sidecar.set_registered_panic_hotkey(
                    registered_panic_label.clone(),
                    panic_hotkey_registered,
                );
            }
            let mut tray_available = true;
            if let Err(err) = tray_and_hotkeys::setup_tray_with_panic_label(
                &handle,
                Arc::clone(&sidecar),
                hotkey_registration.emergency_stop_label.as_deref(),
            ) {
                tray_available = false;
                eprintln!("[leaf-desktop] warning: could not initialize system tray icon: {err}");
            }
            sidecar.set_tray_available(tray_available);

            let startup_deep_links = if isolated {
                Vec::new()
            } else {
                extract_validated_deep_links_from_args(std::env::args().skip(1))
            };
            app.manage(AppState {
                downloads: Mutex::default(),
                webview_downloads: Mutex::new(WebviewDownloads::new()),
                pending_deep_links: Mutex::new(DeepLinkQueueState::new(startup_deep_links)),
                sidecar: Arc::clone(&sidecar),
                local_runtime: Arc::clone(&local_runtime),
                quit_guard,
                windows_upgrade,
                package_upgrade,
                tray_available,
                hotkey_registration,
            });

            // Construct the `"main"` WebView window via `WebviewWindowBuilder::from_config`
            // so `on_new_window` (`target="_blank"` / `window.open`) intercepts popup requests,
            // strictly validates `http://`/`https://`, and opens them in the OS default browser.
            if app.get_webview_window("main").is_none() {
                if let Some(main_cfg) = app
                    .config()
                    .app
                    .windows
                    .iter()
                    .find(|w| w.label == "main")
                    .cloned()
                {
                    write_webview_boot_inflight_marker();
                    let boot_appearance = local_runtime::read_persisted_boot_appearance();
                    let mut window = WebviewWindowBuilder::from_config(app, &main_cfg)
                        .inspect_err(abort_setup)?
                        .disable_drag_drop_handler();
                    // Explicit colors are available before build. Resolve the system palette
                    // from the native window once it exists, while it is still hidden.
                    let follows_system =
                        matches!(boot_appearance.theme.as_deref(), None | Some("system"));
                    if !follows_system {
                        let (r, g, b) =
                            local_runtime::boot_window_background_rgb(&boot_appearance, None);
                        window = window.background_color(Color(r, g, b, 255));
                    }
                    if let Some(init_script) =
                        local_runtime::build_boot_appearance_init_script(&boot_appearance)
                    {
                        window = window.initialization_script(init_script);
                    }
                    if isolated {
                        window = window
                            .data_directory(local_runtime::resolve_local_data_dir().join("webview"))
                            .incognito(true);
                    }
                    let new_window_handle = handle.clone();
                    let built_window = window
                        .on_new_window(move |url, _features| {
                            handle_webview_new_window_request(&new_window_handle, "main", &url, isolated)
                        })
                        .on_download(handle_webview_download_event)
                        .build()
                        .inspect_err(abort_setup)?;
                    if follows_system {
                        let (r, g, b) = local_runtime::boot_window_background_rgb(
                            &boot_appearance,
                            native_window_theme(&built_window),
                        );
                        let _ = built_window.set_background_color(Some(Color(r, g, b, 255)));
                    }
                    #[cfg(target_os = "linux")]
                    linux_drop::attach(&built_window).inspect_err(abort_setup)?;
                    restore_main_window_bounds(&built_window);
                    // Restore geometry while hidden, then expose the window at its final position.
                    built_window.show().inspect_err(abort_setup)?;
                } else {
                    shutdown_services(&sidecar, &local_runtime);
                    return Err("missing main window configuration".into());
                }
            }

            if !isolated {
                let sidecar_for_hotkey = Arc::clone(&sidecar);
                tauri::async_runtime::spawn(async move {
                    sidecar_for_hotkey
                        .notify_registered_panic_hotkey(registered_panic_label, panic_hotkey_registered)
                        .await;
                });
            }
            let sidecar_for_tray = Arc::clone(&sidecar);
            tauri::async_runtime::spawn(async move {
                sidecar_for_tray.notify_tray_available(tray_available).await;
            });

            if selftest_enabled {
                let reported = Arc::clone(&selftest_reported_for_setup);
                app.listen(IPC_SELFTEST_RESULT_EVENT, move |event| {
                    let mut guard = match reported.lock() {
                        Ok(g) => g,
                        Err(poisoned) => poisoned.into_inner(),
                    };
                    if *guard {
                        return;
                    }
                    *guard = true;
                    let parsed: Value = serde_json::from_str(event.payload()).unwrap_or_else(|err| {
                        json!({
                            "ok": false,
                            "passed": 0,
                            "total": 4,
                            "error": format!("invalid selftest payload JSON: {err}"),
                            "raw": event.payload(),
                            "results": [],
                        })
                    });
                    write_ipc_selftest_report(&parsed);
                });
            }

            let _ = window_ready.send(());
            Ok(())
        })
        .on_page_load(move |webview, payload| {
            if matches!(payload.event(), PageLoadEvent::Started) {
                if let Some(state) = webview.try_state::<AppState>() {
                    state
                        .webview_downloads
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove_for_window(webview.label());
                    if webview.label() == "main" {
                        state
                            .pending_deep_links
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .mark_consumer_not_ready();
                        let old = std::mem::take(
                            &mut *state.downloads.lock().unwrap_or_else(|e| e.into_inner()),
                        );
                        tauri::async_runtime::spawn_blocking(move || drop(old));
                    }
                }
            }
            if webview.label() != "main" {
                return;
            }
            if matches!(payload.event(), PageLoadEvent::Finished) {
                clear_webview_boot_inflight_marker();
            }
            if !selftest_enabled || !matches!(payload.event(), PageLoadEvent::Finished) {
                return;
            }
            let url = payload.url();
            let allowed_gateway = webview
                .app_handle()
                .try_state::<AppState>()
                .and_then(|s| s.local_runtime.allowed_gateway_url());
            if !is_ipc_selftest_target_url(url)
                && !allowed_gateway
                    .as_deref()
                    .map(|gw| url_matches_allowed_origin(url, gw))
                    .unwrap_or(false)
            {
                return;
            }
            if selftest_dispatched.swap(true, Ordering::SeqCst) {
                return;
            }
            let origin = url.as_str().to_string();
            if let Err(err) = webview.eval(IPC_SELFTEST_SCRIPT) {
                let mut guard = match selftest_real_reported.lock() {
                    Ok(g) => g,
                    Err(poisoned) => poisoned.into_inner(),
                };
                if !*guard {
                    *guard = true;
                    write_ipc_selftest_report(&json!({
                        "ok": false,
                        "passed": 0,
                        "total": 4,
                        "origin": origin,
                        "error": format!("webview.eval failed: {err}"),
                        "results": [],
                    }));
                }
                return;
            }
            let reported_timeout = Arc::clone(&selftest_real_reported);
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_secs(IPC_SELFTEST_TIMEOUT_SECS)).await;
                let guard = match reported_timeout.lock() {
                    Ok(g) => g,
                    Err(poisoned) => poisoned.into_inner(),
                };
                if !*guard {
                    // Timeout report does not set *guard = true, so a late real event can still overwrite it.
                    write_ipc_selftest_report(&json!({
                        "ok": false,
                        "timedOut": true,
                        "passed": 0,
                        "total": 4,
                        "origin": origin,
                        "error": "timed out waiting for webview-acl-selftest event (possible Tauri remote.urls ACL rejection)",
                        "results": [],
                    }));
                }
            });
        })
        .on_window_event(|window, event| match event {
            WindowEvent::Destroyed => {
                if window.label() == "main" {
                    cancel_pending_main_window_bounds_save();
                    save_main_window_bounds(window);
                }
                if let Some(state) = window.try_state::<AppState>() {
                    state
                        .webview_downloads
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove_for_window(window.label());
                }
            }
            WindowEvent::CloseRequested { api, .. } => {
                if window.label() != "main" {
                    return;
                }
                cancel_pending_main_window_bounds_save();
                save_main_window_bounds(window);
                // Keep main available for confirmation even when a viewer outlives it.
                api.prevent_close();
                tauri::async_runtime::spawn(handle_main_window_close(window.clone()));
            }
            WindowEvent::Moved(_) | WindowEvent::Resized(_) if window.label() == "main" => {
                schedule_main_window_bounds_save(window.clone());
            }
            #[cfg(any(target_os = "macos", test))]
            WindowEvent::Focused(true) => {
                let _ = macos_upgrade::check_on_window_focus(window.app_handle());
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            leaf_desktop_scan_local_tools,
            leaf_desktop_get_capability_config,
            leaf_desktop_save_capability_config,
            leaf_desktop_pause_node,
            leaf_desktop_panic_stop,
            leaf_desktop_get_node_status,
            leaf_desktop_open_quick_dispatch,
            leaf_desktop_pick_workspace_directory,
            leaf_desktop_get_local_runtime_status,
            leaf_desktop_retry_local_runtime,
            leaf_desktop_confirm_quit,
            leaf_desktop_cancel_quit,
            leaf_desktop_upgrade_pending,
            leaf_desktop_restart_after_upgrade,
            leaf_desktop_save_text_file,
            leaf_desktop_send_notification,
            leaf_desktop_set_unread_count,
            leaf_desktop_focus_main_window,
            leaf_desktop_take_pending_deep_links,
        ])
        .build(tauri::generate_context!())
    {
        Ok(built) => built,
        Err(err) => handle_fatal_boot_failure("tauri_host_build", &err.to_string()),
    };

    app.run(|app_handle, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } => {
            let raw_args: Vec<String> = urls.into_iter().map(|u| u.to_string()).collect();
            reopen_main_window(app_handle, true);
            dispatch_validated_deep_links_from_args(app_handle, &raw_args, "macos_open_url");
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows,
            ..
        } => {
            let needs_focus = app_handle.get_webview_window("main").is_some_and(|main| {
                dock_reopen_needs_focus(
                    has_visible_windows,
                    main.is_visible().unwrap_or(false),
                    main.is_minimized().unwrap_or(false),
                )
            });
            reopen_main_window(app_handle, needs_focus);
        }
        RunEvent::ExitRequested {
            api, code: None, ..
        } => {
            // Native quits (Cmd+Q / OS quit) always need their own live task check.
            if tauri::async_runtime::block_on(emit_quit_confirmation_if_needed(
                app_handle,
                "native_quit",
            )) {
                api.prevent_exit();
            }
        }
        RunEvent::Exit => {
            cleanup_webview_downloads(app_handle);
            if let Some(state) = app_handle.try_state::<AppState>() {
                shutdown_services(&state.sidecar, &state.local_runtime);
                #[cfg(target_os = "linux")]
                launch_pending_linux_upgrade(app_handle, &state.quit_guard);
            }
            #[cfg(any(target_os = "macos", test))]
            macos_upgrade::launch_pending_replacement_on_exit(app_handle);
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::{
        build_remote_origin_url_pattern, build_scan_local_tools_rpc_params,
        decide_webview_navigation, decide_webview_new_window_for_origin, decide_window_navigation,
        default_capability_permissions, has_linux_graphical_session_env, is_allowed_download_url,
        is_allowed_webview_navigation_url, is_allowed_webview_navigation_url_for_platform,
        is_ipc_selftest_target_url, is_local_runtime_recovery_webview_url,
        is_same_origin_authenticated_viewer_url, is_statically_covered_by_default_capability,
        normalize_picked_workspace_path_str, strip_windows_verbatim_prefix,
        suggested_download_filename, validate_external_browser_url,
        validate_external_browser_url_str, validate_picked_workspace_directory,
        viewer_issue_target, WebviewExternalLinkDecision, EXIT_SHUTDOWN_MAX_BLOCK_MS,
    };
    use serde_json::{json, Value};
    use std::path::PathBuf;
    use std::time::Duration;
    use tauri::Url;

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
    fn dock_reopens_hidden_or_minimized_main_even_with_visible_viewers() {
        assert!(super::dock_reopen_needs_focus(true, false, false));
        assert!(super::dock_reopen_needs_focus(true, true, true));
        assert!(super::dock_reopen_needs_focus(false, true, false));
        assert!(!super::dock_reopen_needs_focus(true, true, false));
    }

    #[test]
    fn main_close_only_hides_on_confirmed_tray_hide() {
        use super::{main_window_close_effect, WindowCloseEffect::*};

        let hide = json!({ "state": { "hideOnClose": true } });
        let quit = json!({ "state": { "hideOnClose": false }, "shouldExitProcess": false });
        let override_exit = json!({ "hidden": true, "shouldExitProcess": true });
        assert_eq!(main_window_close_effect(false, Some(&hide)), Quit);
        assert_eq!(main_window_close_effect(false, None), Quit);
        assert_eq!(main_window_close_effect(true, Some(&hide)), Hide);
        assert_eq!(main_window_close_effect(true, Some(&quit)), Quit);
        assert_eq!(main_window_close_effect(true, Some(&override_exit)), Quit);
        // A missing or malformed reply must still reach the quit guard.
        assert_eq!(main_window_close_effect(true, None), Quit);
        assert_eq!(main_window_close_effect(true, Some(&json!({}))), Quit);
    }

    #[test]
    fn skip_user_quit_probe_only_before_gateway_and_sidecar_can_report_work() {
        use super::can_skip_user_quit_probe;

        for phase in ["starting", "error", "crashed"] {
            assert!(can_skip_user_quit_probe(phase, false, 0, false));
            // A live Gateway can precede the sidecar handoff and publication of ready.
            assert!(!can_skip_user_quit_probe(phase, true, 0, false));
            assert!(!can_skip_user_quit_probe(phase, false, 1, false));
            // The connected sidecar may have its own remote execution leases.
            assert!(!can_skip_user_quit_probe(phase, false, 0, true));
        }
        for phase in ["ready", "unknown"] {
            assert!(!can_skip_user_quit_probe(phase, false, 0, false));
        }
    }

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
    fn webview_navigation_guard_rejects_arbitrary_ports_and_enforces_platform_tauri_localhost_policy(
    ) {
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
    fn strips_windows_verbatim_drive_and_unc_prefixes_when_safe() {
        assert_eq!(
            strip_windows_verbatim_prefix(PathBuf::from(
                r"\\?\C:\Program Files\Leaf Agent\resources"
            )),
            PathBuf::from(r"C:\Program Files\Leaf Agent\resources")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(PathBuf::from(r"\\?\UNC\fileserver\share\Leaf Agent")),
            PathBuf::from(r"\\fileserver\share\Leaf Agent")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(PathBuf::from(r"\\?\unc\nas\apps\leaf")),
            PathBuf::from(r"\\nas\apps\leaf")
        );
    }

    #[test]
    fn windows_verbatim_prefix_counts_utf16_units_including_the_terminator() {
        for (prefix, standard) in [
            (r"\\?\C:\", r"C:\"),
            (r"\\?\UNC\主机\共享\", r"\\主机\共享\"),
        ] {
            for len in [100, 259, 260] {
                // Start with a multibyte character immediately after the drive.
                // The last character occupies two UTF-16 units.
                let name = "叶".repeat(len - standard.encode_utf16().count() - 2) + "🌿";
                let verbatim = PathBuf::from(format!("{prefix}{name}"));
                let normal = PathBuf::from(format!("{standard}{name}"));
                assert_eq!(
                    strip_windows_verbatim_prefix(verbatim.clone()),
                    if len < 260 { normal } else { verbatim }
                );
            }
        }
    }

    #[test]
    fn preserves_long_verbatim_paths_and_posix_paths() {
        let long_path = format!(r"\\?\C:\{}\resources", "a".repeat(260));
        assert_eq!(
            strip_windows_verbatim_prefix(PathBuf::from(&long_path)),
            PathBuf::from(&long_path)
        );
        let posix = PathBuf::from("/Applications/Leaf Agent.app/Contents/Resources");
        assert_eq!(strip_windows_verbatim_prefix(posix.clone()), posix);
    }

    #[test]
    fn tauri_acl_manifest_and_capabilities_match_generate_handler_exactly() {
        use serde_json::Value;
        use std::collections::BTreeSet;

        let lib_src = include_str!("lib.rs");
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

        let build_src = include_str!("../build.rs");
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

        let cap: Value = serde_json::from_str(include_str!("../capabilities/default.json"))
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
        assert!(
            validate_external_browser_url_str("http://example.com/docs?q=a+b#section-1").is_ok()
        );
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
    fn download_uses_only_suggested_basename_and_persists_utf8() {
        assert_eq!(
            super::download_name(r"../folder\inbox:42.txt"),
            "inbox_42.txt"
        );
        assert_eq!(super::download_name(".."), "download.txt");
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("导出.json");
        let text = r#"{"data":"你好"}"#;
        super::save_download(&path, text).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
        super::save_download(&path, "replacement").unwrap();
        assert_eq!(std::fs::read_to_string(path).unwrap(), "replacement");
    }

    #[test]
    fn fallback_reserves_private_paths_and_ignores_duplicate_cancellation() {
        let mut staging = super::WebviewDownloads::new();
        let key = (
            "main".to_owned(),
            Url::parse("https://example.org/one").unwrap(),
        );
        let (staged, _) = staging.reserve(key.clone(), "../outside".into()).unwrap();
        let root = staging.directory.as_ref().unwrap().path();
        assert_eq!(staged.parent(), Some(root));
        assert_ne!(staged.file_name().unwrap(), "outside");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(root.metadata().unwrap().permissions().mode() & 0o077, 0);
        }
        assert!(!staged.exists());
        std::fs::write(&staged, [0, 255, 128]).unwrap();
        let (other, _) = staging.reserve(key.clone(), "dup".into()).unwrap();
        assert_ne!(staged, other);
        std::fs::write(&other, b"other").unwrap();
        assert!(staging.reserve(key.clone(), "over limit".into()).is_none());
        assert!(staging.finish(&key, None, false).is_empty());
        let uri = Url::from_file_path(&other).unwrap();
        let (completed, ok) = staging
            .finish(&key, Some(uri.as_str().as_ref()), true)
            .pop()
            .unwrap();
        assert!(ok);
        assert_eq!(completed.suggested, "dup");
        assert_eq!(std::fs::read(&completed.source).unwrap(), b"other");
        drop(completed);
        assert!(!other.exists());
        assert!(staging.finish(&key, Some(&other), true).is_empty());
        let source = staging
            .finish(&key, Some(&staged), true)
            .pop()
            .unwrap()
            .0
            .source;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("copy");
        super::persist_staged_download(source, path.clone()).unwrap();
        assert_eq!(std::fs::read(path).unwrap(), [0, 255, 128]);
        assert!(!staged.exists());
        let (next, _) = staging.reserve(key.clone(), "again".into()).unwrap();
        assert_ne!(next, staged);
        std::fs::write(&next, b"partial").unwrap();
        drop(staging.finish(&key, None, false));
        assert!(!next.exists());
    }

    #[test]
    fn pathless_downloads_never_consume_an_inflight_sibling() {
        let mut staging = super::WebviewDownloads::new();
        let key = (
            "main".to_owned(),
            Url::parse("https://example.org/shared").unwrap(),
        );
        let (a, _) = staging.reserve(key.clone(), "a".into()).unwrap();
        let (b, _) = staging.reserve(key.clone(), "b".into()).unwrap();
        std::fs::write(&b, b"complete").unwrap();
        assert!(staging.finish(&key, None, true).is_empty());
        assert!(b.exists());
        std::fs::write(&a, b"complete").unwrap();
        let done = staging.finish(&key, None, true);
        assert_eq!(done.len(), 2);
        assert!(done.iter().all(|(_, ok)| *ok));
        drop(done);
        assert!(!a.exists() && !b.exists());

        let (a, _) = staging.reserve(key.clone(), "a".into()).unwrap();
        let (_b, _) = staging.reserve(key.clone(), "b".into()).unwrap();
        std::fs::write(&a, b"complete").unwrap();
        assert!(staging.finish(&key, None, false).is_empty());
        assert!(a.exists());
        let done = staging.finish(&key, Some(&a), true);
        assert_eq!(done.len(), 2);
        assert_eq!(done[0].0.suggested, "a");
        assert!(done[0].1);
        assert!(!done[1].1);
    }

    #[test]
    fn binary_download_only_publishes_complete_byte_chunks_and_discards_abandoned_streams() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("file.bin");
        std::fs::write(&path, b"existing").unwrap();
        let streams = super::DownloadStreams::default();
        streams.begin("id".into(), path.clone(), true).unwrap();
        assert!(streams.begin("id".into(), path.clone(), true).is_err());
        assert!(streams.advance("other", "finish", None, None).is_err());
        assert!(streams
            .advance("id", "append", Some("text".into()), None)
            .is_err());
        assert!(streams
            .advance("id", "append", None, Some(vec![0; 65537]))
            .is_err());
        streams
            .advance("id", "append", None, Some(vec![0, 255]))
            .unwrap();
        streams
            .advance("id", "append", None, Some(vec![128]))
            .unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"existing");
        let saved = streams.advance("id", "finish", None, None).unwrap();
        assert_eq!(saved.as_ref(), Some(&path));
        assert_eq!(std::fs::read(&path).unwrap(), [0, 255, 128]);

        streams.begin("next".into(), path.clone(), true).unwrap();
        streams
            .advance("next", "append", None, Some(vec![1]))
            .unwrap();
        streams.begin("backup".into(), path.clone(), false).unwrap();
        streams.advance("backup", "abort", None, None).unwrap();
        assert!(streams.advance("backup", "finish", None, None).is_err());
        let partial = streams.active.lock().unwrap()["next"]
            .file
            .path()
            .to_owned();
        drop(streams);
        assert!(!partial.exists());
        assert_eq!(std::fs::read(&path).unwrap(), [0, 255, 128]);
    }

    #[test]
    fn streamed_backup_only_replaces_destination_on_completion() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("backup.json");
        std::fs::write(&path, "original").unwrap();
        let begin = || super::PendingDownload::new(path.clone(), false).unwrap();
        let mut cancelled = begin();
        cancelled.file.write_all(b"partial").unwrap();
        drop(cancelled);
        let mut saved = begin();
        saved.file.write_all("测试".as_bytes()).unwrap();
        saved.file.write_all(b"123").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "original");
        saved.complete().unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "测试123");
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
            decide_webview_new_window_for_origin(
                &Url::parse("data:text/html,x").unwrap(),
                None,
                None
            ),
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
            Url::parse("http://localhost:17820/api/deliverables/a.html/1/page?standalone=1")
                .unwrap();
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
    fn native_folder_picker_path_validation_and_linux_session_guards() {
        assert!(!has_linux_graphical_session_env(None, None));
        assert!(!has_linux_graphical_session_env(Some("   "), Some("")));
        assert!(has_linux_graphical_session_env(Some(":0"), None));
        assert!(has_linux_graphical_session_env(None, Some("wayland-0")));

        assert_eq!(
            normalize_picked_workspace_path_str("/Users/ada/workspace/").unwrap(),
            "/Users/ada/workspace"
        );
        assert_eq!(normalize_picked_workspace_path_str("/").unwrap(), "/");
        assert_eq!(
            normalize_picked_workspace_path_str(r"c:\Users\Ada\workspace\").unwrap(),
            r"C:\Users\Ada\workspace"
        );
        assert_eq!(normalize_picked_workspace_path_str(r"c:\").unwrap(), r"C:\");
        assert!(normalize_picked_workspace_path_str("   ").is_err());
        assert!(normalize_picked_workspace_path_str("/tmp/bad\npath").is_err());

        let tmp = tempfile::tempdir().expect("create tempdir");
        let picked = validate_picked_workspace_directory(tmp.path()).expect("valid directory");
        assert!(!picked.is_empty());

        let missing = tmp.path().join("does-not-exist");
        let missing_err = validate_picked_workspace_directory(&missing).unwrap_err();
        assert_eq!(missing_err.code, "fail_closed");

        let file_path = tmp.path().join("not-a-dir.txt");
        std::fs::write(&file_path, "hello").expect("write test file");
        let file_err = validate_picked_workspace_directory(&file_path).unwrap_err();
        assert_eq!(file_err.code, "fail_closed");
    }

    #[test]
    fn r83_exit_shutdown_budget_grants_graceful_wal_checkpoint_window() {
        assert_eq!(EXIT_SHUTDOWN_MAX_BLOCK_MS, 6_500);
        let budget = Duration::from_millis(EXIT_SHUTDOWN_MAX_BLOCK_MS);
        let grace = crate::local_runtime::compute_bounded_shutdown_grace(budget);
        assert_eq!(grace, Duration::from_millis(5_500));
        assert!(
            grace > Duration::from_millis(crate::local_runtime::LOCAL_RUNTIME_SHUTDOWN_TIMEOUT_MS),
            "host grace must exceed the inline child shutdown budget"
        );
        assert!(
            budget.saturating_sub(grace) >= Duration::from_millis(1_000),
            "must leave >= 1000ms headroom for force-kill and reap"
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

    #[test]
    fn release_pick_dir_override_is_disabled_outside_dev() {
        assert_eq!(
            super::resolve_explicit_pick_dir_override_for(false, Some("/tmp/preset-dir")),
            None
        );
        assert_eq!(
            super::resolve_explicit_pick_dir_override_for(true, Some("  /tmp/dev-dir  ")),
            Some(PathBuf::from("/tmp/dev-dir"))
        );
        assert_eq!(
            super::resolve_explicit_pick_dir_override_for(true, Some("   ")),
            None
        );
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

    #[test]
    fn webview_downloads_caps_window_destroy_cleanup_and_explicit_tempdir_teardown() {
        assert_eq!(
            super::EXIT_FALLBACK_PROCESS_EXIT_WAIT_MS,
            EXIT_SHUTDOWN_MAX_BLOCK_MS + 1_000
        );

        let mut downloads = super::WebviewDownloads::new();
        let temp_root = downloads.directory.as_ref().unwrap().path().to_path_buf();
        assert!(temp_root.is_dir());

        // Per-window cap = 2, global cap = 3, max staged bytes = 16
        let (p_v1, _) = downloads
            .reserve_with_limits(
                (
                    "viewer-1".into(),
                    Url::parse("https://example.org/a.bin").unwrap(),
                ),
                "a.bin".into(),
                2,
                3,
                16,
            )
            .expect("viewer-1 slot 1");
        let (p_v2, _) = downloads
            .reserve_with_limits(
                (
                    "viewer-1".into(),
                    Url::parse("https://example.org/b.bin").unwrap(),
                ),
                "b.bin".into(),
                2,
                3,
                16,
            )
            .expect("viewer-1 slot 2");
        std::fs::write(&p_v1, b"1234").unwrap();
        std::fs::write(&p_v2, b"5678").unwrap();
        // Exceeds per-window cap (2)
        assert!(downloads
            .reserve_with_limits(
                (
                    "viewer-1".into(),
                    Url::parse("https://example.org/c.bin").unwrap()
                ),
                "c.bin".into(),
                2,
                3,
                16,
            )
            .is_none());
        // Oversized data: URL rejected before staging
        assert!(downloads
            .reserve_with_limits(
                (
                    "main".into(),
                    Url::parse("data:text/plain,0123456789abcdef0123456789").unwrap()
                ),
                "big.txt".into(),
                2,
                3,
                16,
            )
            .is_none());
        let (p_main, _) = downloads
            .reserve_with_limits(
                (
                    "main".into(),
                    Url::parse("https://example.org/m.bin").unwrap(),
                ),
                "m.bin".into(),
                2,
                3,
                16,
            )
            .expect("main slot 1 (global 3/3)");
        std::fs::write(&p_main, b"abcd").unwrap();
        // Exceeds global cap (3)
        assert!(downloads
            .reserve_with_limits(
                (
                    "viewer-2".into(),
                    Url::parse("https://example.org/d.bin").unwrap()
                ),
                "d.bin".into(),
                2,
                3,
                16,
            )
            .is_none());

        // Closing viewer-1 cleans up ONLY viewer-1 staged entries & unlinks their temp files
        assert_eq!(downloads.remove_for_window("viewer-1"), 2);
        assert!(!p_v1.exists() && !p_v2.exists());
        assert!(p_main.exists());

        // Oversized staged file is rejected by persist_staged_download_bounded and unlinked
        let finished_main = downloads
            .finish(
                &(
                    "main".into(),
                    Url::parse("https://example.org/m.bin").unwrap(),
                ),
                None,
                true,
            )
            .pop()
            .unwrap()
            .0;
        let out_dir = tempfile::tempdir().unwrap();
        let dest = out_dir.path().join("too-big.bin");
        assert!(
            super::persist_staged_download_bounded(finished_main.source, dest.clone(), 2).is_err()
        );
        assert!(!dest.exists());
        assert!(!p_main.exists());

        // Explicit exit cleanup deletes active files AND removes /tmp/leaf-download-* before std::process::exit(0)
        let (p_exit, _) = downloads
            .reserve_with_limits(
                (
                    "main".into(),
                    Url::parse("https://example.org/exit.bin").unwrap(),
                ),
                "exit.bin".into(),
                2,
                3,
                1024,
            )
            .unwrap();
        std::fs::write(&p_exit, b"exit").unwrap();
        downloads.clear_all_and_cleanup_dir();
        assert!(!p_exit.exists());
        assert!(!temp_root.exists());
    }

    #[test]
    fn validates_leaf_deep_link_whitelist_and_rejects_redirects() {
        let open_root = super::parse_and_validate_leaf_deep_link("leaf://").unwrap();
        assert_eq!(open_root.action, "open");
        assert_eq!(open_root.target_path, "");

        let issue_link =
            super::parse_and_validate_leaf_deep_link("leaf://issue/I101?tab=comments").unwrap();
        assert_eq!(issue_link.action, "issue");
        assert_eq!(issue_link.target_path, "I101");
        assert_eq!(
            issue_link.query.get("tab").map(String::as_str),
            Some("comments")
        );

        let oauth_link = super::parse_and_validate_leaf_deep_link(
            "leaf:///oauth/callback?code=abc_123&state=s1",
        )
        .unwrap();
        assert_eq!(oauth_link.action, "oauth");
        assert_eq!(oauth_link.target_path, "callback");
        assert_eq!(
            oauth_link.query.get("code").map(String::as_str),
            Some("abc_123")
        );

        let dotted_query_link = super::parse_and_validate_leaf_deep_link(
            "leaf://issue/I102?ui.tab=v0.1.4&filter=a%2Fb",
        )
        .unwrap();
        assert_eq!(dotted_query_link.action, "issue");
        assert_eq!(dotted_query_link.target_path, "I102");
        assert_eq!(
            dotted_query_link.query.get("ui.tab").map(String::as_str),
            Some("v0.1.4")
        );
        assert_eq!(
            dotted_query_link.query.get("filter").map(String::as_str),
            Some("a/b")
        );

        for traversal in [
            "leaf://issue/../etc/passwd",
            "leaf://issue/%2e%2e/etc/passwd",
            "leaf://issue/.%2e/etc/passwd",
            "leaf://issue/%2E./etc/passwd",
            "leaf://issue/./I1",
            "leaf://issue/%2e/I1",
            "leaf://issue/%2E/I1",
            "leaf://issue%2f..%2fetc/passwd",
            "leaf://issue%2F..%2Fetc/passwd",
            r"leaf://issue\..\etc",
            "leaf://issue%5c..%5cetc",
            "leaf://issue%5C..%5Cetc",
            "leaf:///evil/../issue/I1",
            "leaf://issue/..",
            "leaf://issue/.",
        ] {
            assert_eq!(
                super::parse_and_validate_leaf_deep_link(traversal),
                Err("deep_link_path_traversal_forbidden"),
                "expected path traversal deep link to be rejected pre-parse: {traversal}"
            );
        }

        for invalid in [
            "https://leafagent.app/open",
            "javascript:alert(1)",
            "leaf:issue/I102",
            "leaf://user:pass@open",
            "leaf://open:8080/workbench",
            "leaf://evil-action/run",
            "leaf://issue/../etc/passwd",
            "leaf://issue/.\n./etc/passwd",
            "leaf://issue/.\t./etc/passwd",
            "leaf://open?redirect=https://evil.example",
            "leaf://open?state=https://evil.example",
            "leaf://open?state=javascript:alert(1)",
            "leaf://open?state=//evil.example/pwn",
        ] {
            assert!(
                super::parse_and_validate_leaf_deep_link(invalid).is_err(),
                "expected invalid deep link to be rejected: {invalid}"
            );
        }

        let extracted = super::extract_validated_deep_links_from_args([
            "/usr/bin/leaf-desktop",
            "--disable-gpu",
            "leaf://evil/skip",
            "leaf://workbench/active?panel=issues",
        ]);
        assert_eq!(extracted.len(), 1);
        assert_eq!(extracted[0].action, "workbench");
        assert_eq!(extracted[0].target_path, "active");
    }

    #[test]
    fn deep_link_queue_buffers_cold_start_and_early_single_instance_with_bounded_fifo() {
        let initial =
            super::extract_validated_deep_links_from_args(["leaf://issue/I103?tab=comments"]);
        let mut queue = super::DeepLinkQueueState::new(initial);

        // Before frontend mounts, single_instance links are buffered instead of dropped
        let early = super::extract_validated_deep_links_from_args(["leaf://settings/nodes"]);
        let live_before_ready = queue.enqueue_or_take_for_emit(early, "single_instance");
        assert!(live_before_ready.is_empty());

        // Main WebView navigation preserves buffered links until the consumer pulls them
        queue.mark_consumer_not_ready();
        let drained = queue.take_pending_and_mark_ready();
        assert_eq!(drained.len(), 2);
        assert_eq!(drained[0].action, "issue");
        assert_eq!(drained[0].target_path, "I103");
        assert_eq!(drained[0].source, "startup_args");
        assert_eq!(drained[0].sequence, Some(0));
        assert_eq!(drained[1].action, "settings");
        assert_eq!(drained[1].target_path, "nodes");
        assert_eq!(drained[1].source, "single_instance");
        assert_eq!(drained[1].sequence, Some(1));

        // Second pull is empty while consumer remains ready
        assert!(queue.take_pending_and_mark_ready().is_empty());

        // Once consumer is ready, new single_instance links emit immediately without queueing
        let live = queue.enqueue_or_take_for_emit(
            super::extract_validated_deep_links_from_args(["leaf://workbench/board"]),
            "single_instance",
        );
        assert_eq!(live.len(), 1);
        assert_eq!(live[0].action, "workbench");
        assert_eq!(live[0].target_path, "board");
        assert_eq!(live[0].sequence, Some(2));
        assert!(queue.take_pending_and_mark_ready().is_empty());

        // Emit failure requeues and marks consumer not ready until next pull
        queue.requeue_after_emit_failure(live);
        let recovered = queue.take_pending_and_mark_ready();
        assert_eq!(recovered.len(), 1);
        assert_eq!(recovered[0].action, "workbench");

        // Bounded FIFO cap drops oldest entries past MAX_PENDING_DEEP_LINKS
        queue.mark_consumer_not_ready();
        for idx in 1..=(super::MAX_PENDING_DEEP_LINKS + 5) {
            let link =
                super::parse_and_validate_leaf_deep_link(&format!("leaf://issue/I{idx}")).unwrap();
            assert!(queue
                .enqueue_or_take_for_emit(vec![link], "single_instance")
                .is_empty());
        }
        let capped = queue.take_pending_and_mark_ready();
        assert_eq!(capped.len(), super::MAX_PENDING_DEEP_LINKS);
        assert_eq!(capped[0].target_path, "I6");
        assert_eq!(
            capped[super::MAX_PENDING_DEEP_LINKS - 1].target_path,
            format!("I{}", super::MAX_PENDING_DEEP_LINKS + 5)
        );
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
            super::decide_linux_webkit_dmabuf_fallback(
                false,
                Some("1"),
                Some("0"),
                None,
                false,
                false
            ),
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
        let dialog_msg = super::format_fatal_boot_dialog_message(
            "tauri_host_build",
            "WebView2 missing",
            &log_path,
        );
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

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn login_shell_probe_captures_completed_output() {
        let mut command = std::process::Command::new("/bin/sh");
        command.env_clear().args([
            "-c",
            "printf '__LEAF_HOST_ENV_START__\\0PATH=/usr/bin:/bin\\0__LEAF_HOST_ENV_END__\\0'; printf 'shell noise' >&2",
        ]);
        let parsed = super::read_login_shell_env_output(&mut command, Duration::from_millis(250))
            .expect("a completed shell must preserve its environment output");
        assert_eq!(
            parsed.get("PATH").map(String::as_str),
            Some("/usr/bin:/bin")
        );
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn login_shell_probe_exits_immediately_after_early_shell_exit() {
        let timeout = Duration::from_millis(250);
        let mut fastest = timeout;
        // Take the best of three to tolerate a scheduling stall on a busy CI host.
        for _ in 0..3 {
            let mut command = std::process::Command::new("/bin/sh");
            command
                .env_clear()
                .args(["-c", "printf 'PATH=/usr/bin\\n'; exit 0"]);
            let started = std::time::Instant::now();
            assert!(super::read_login_shell_env_output(&mut command, timeout).is_none());
            fastest = fastest.min(started.elapsed());
        }
        assert!(
            fastest < Duration::from_millis(30),
            "early exit took {fastest:?}"
        );
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn login_shell_probe_rejects_partial_frames_even_with_inherited_stdout() {
        for script in [
            "/bin/sleep 1 & printf '__LEAF_HOST_ENV_START__\\0PATH=/usr/bin\\0'",
            "printf '\\0__LEAF_HOST_ENV_END__\\0'",
        ] {
            let mut command = std::process::Command::new("/bin/sh");
            command.env_clear().args(["-c", script]);
            let started = std::time::Instant::now();
            let timeout = Duration::from_millis(250);
            assert!(super::read_login_shell_env_output(&mut command, timeout).is_none());
            assert!(started.elapsed() < Duration::from_millis(200));
        }
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn login_shell_probe_still_bounds_running_profiles() {
        let mut command = std::process::Command::new("/bin/sh");
        command.env_clear().args(["-c", "exec /bin/sleep 5"]);
        let started = std::time::Instant::now();
        let timeout = Duration::from_millis(250);
        assert!(super::read_login_shell_env_output(&mut command, timeout).is_none());
        let elapsed = started.elapsed();
        assert!(
            elapsed >= timeout,
            "probe timeout was shortened: {elapsed:?}"
        );
        assert!(
            elapsed < Duration::from_secs(1),
            "probe exceeded its bound: {elapsed:?}"
        );
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn login_shell_probe_allows_cleanup_before_forced_exit() {
        let dir = tempfile::tempdir().unwrap();
        let mut command = std::process::Command::new("/bin/sh");
        command.env_clear().current_dir(dir.path()).args([
            "-c",
            "trap ': > cleaned; exit 0' TERM; while :; do /bin/sleep 1; done",
        ]);
        let timeout = Duration::from_millis(250);
        assert!(super::read_login_shell_env_output(&mut command, timeout).is_none());
        assert!(dir.path().join("cleaned").exists());
    }

    #[test]
    fn parses_framed_gui_login_shell_env_allowlist_and_merges_posix_path() {
        let raw = b"banner noise\n__LEAF_HOST_ENV_START__\0PATH=/opt/homebrew/bin:/usr/bin\0SSH_AUTH_SOCK=/tmp/agent.sock\0LEAF_KERNEL_SOCK=/tmp/other.sock\0OTHER_SOCK=/tmp/other.sock\0XDG_DATA_HOME=/Users/dev/.local/share\0XDG_CACHE_HOME=/Users/dev/.cache\0LEAF_WORKTREE_BASE_DIR=/Users/dev/wt\0OPENAI_API_KEY=fixture-value\0GITHUB_TOKEN=fixture-token\0__LEAF_HOST_ENV_END__\0";
        let parsed = super::parse_framed_login_shell_env(raw).expect("valid shell frame");
        assert_eq!(
            parsed.get("SSH_AUTH_SOCK").map(String::as_str),
            Some("/tmp/agent.sock")
        );
        assert!(!parsed.contains_key("LEAF_KERNEL_SOCK"));
        assert!(!parsed.contains_key("OTHER_SOCK"));
        assert_eq!(
            parsed.get("PATH").map(String::as_str),
            Some("/opt/homebrew/bin:/usr/bin")
        );
        assert_eq!(
            parsed.get("XDG_DATA_HOME").map(String::as_str),
            Some("/Users/dev/.local/share")
        );
        assert_eq!(
            parsed.get("XDG_CACHE_HOME").map(String::as_str),
            Some("/Users/dev/.cache")
        );
        assert_eq!(
            parsed.get("LEAF_WORKTREE_BASE_DIR").map(String::as_str),
            Some("/Users/dev/wt")
        );
        assert_eq!(
            parsed.get("OPENAI_API_KEY").map(String::as_str),
            Some("fixture-value")
        );
        assert_eq!(
            parsed.get("GITHUB_TOKEN").map(String::as_str),
            Some("fixture-token")
        );

        assert_eq!(
            super::merge_posix_path_values("/opt/homebrew/bin:/usr/bin/", Some("/usr/bin:/bin")),
            "/opt/homebrew/bin:/usr/bin/:/bin"
        );
    }

    #[test]
    fn nul_framed_gui_login_shell_env_preserves_multiline_values_and_filters_session_keys() {
        let raw = b"__LEAF_HOST_ENV_START__\0CERT=first line\nsecond=line\0PWD=/tmp/profile\0CLAUDE_CODE_ENTRYPOINT=1\0BASH_FUNC_foo%%=() { echo nope; }\0VSCODE_PID=42\0KEEP=value\0__LEAF_HOST_ENV_END__\0";
        let parsed = super::parse_framed_login_shell_env(raw).expect("valid shell frame");
        assert_eq!(
            parsed.get("CERT").map(String::as_str),
            Some("first line\nsecond=line")
        );
        assert_eq!(parsed.get("KEEP").map(String::as_str), Some("value"));
        assert!(!parsed.contains_key("PWD"));
        assert!(!parsed.contains_key("CLAUDE_CODE_ENTRYPOINT"));
        assert!(!parsed.contains_key("BASH_FUNC_foo%%"));
        assert!(!parsed.contains_key("VSCODE_PID"));
    }
}
