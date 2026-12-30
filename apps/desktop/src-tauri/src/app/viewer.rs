use super::*;

static VIEWER_WINDOW_SEQ: AtomicU64 = AtomicU64::new(1);

pub(super) fn percent_decode_lossy(input: &str) -> String {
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

#[cfg(not(target_os = "linux"))]
pub(super) fn native_window_theme(window: &tauri::WebviewWindow) -> Option<tauri::Theme> {
    window.theme().ok()
}

// Tao has already applied the portal preference to GTK when it created the window.
// Calling window.theme() here would make a second synchronous D-Bus request (up to 5s).
#[cfg(target_os = "linux")]
pub(super) fn native_window_theme(_window: &tauri::WebviewWindow) -> Option<tauri::Theme> {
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

pub(super) fn open_authenticated_viewer_window(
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

pub(super) fn handle_webview_new_window_request(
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
