use super::*;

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

pub(super) trait MainWindowGeometry {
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

pub(super) fn save_main_window_bounds(window: &impl MainWindowGeometry) {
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

pub(super) fn cancel_pending_main_window_bounds_save() {
    PENDING_BOUNDS_SAVE_GENERATION.fetch_add(1, Ordering::SeqCst);
}

pub(super) fn schedule_main_window_bounds_save<R: tauri::Runtime>(window: tauri::Window<R>) {
    let generation = PENDING_BOUNDS_SAVE_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    tauri::async_runtime::spawn_blocking(move || {
        std::thread::sleep(Duration::from_millis(400));
        if PENDING_BOUNDS_SAVE_GENERATION.load(Ordering::SeqCst) == generation {
            save_main_window_bounds(&window);
        }
    });
}

pub(super) fn restore_main_window_bounds(window: &impl MainWindowGeometry) {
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

#[cfg(any(target_os = "macos", test))]
pub(super) fn dock_reopen_needs_focus(
    has_visible_windows: bool,
    main_visible: bool,
    main_minimized: bool,
) -> bool {
    !has_visible_windows || !main_visible || main_minimized
}

pub(super) fn reopen_main_window(app: &tauri::AppHandle, needs_focus: bool) {
    #[cfg(any(target_os = "macos", test))]
    if macos_upgrade::restart_if_updated(app) {
        return;
    }
    if needs_focus {
        show_and_focus_main_window(app);
    }
}

#[tauri::command]
pub(super) fn leaf_desktop_focus_main_window(app: tauri::AppHandle) {
    reopen_main_window(&app, true);
}

#[tauri::command]
pub(super) async fn leaf_desktop_send_notification(
    app: tauri::AppHandle,
    title: String,
    body: String,
    target: Option<String>,
) -> Result<(), String> {
    notification::send(app, title, body, target.unwrap_or_else(|| "test".into())).await
}

#[tauri::command]
pub(super) fn leaf_desktop_set_unread_count(app: tauri::AppHandle, count: u32) {
    notification::set_unread_count(&app, count);
}

pub(super) fn show_and_focus_main_window(app: &tauri::AppHandle) {
    tray_and_hotkeys::reveal_main_window(app);
    if let Some(state) = app.try_state::<AppState>() {
        let sup = Arc::clone(&state.sidecar);
        tauri::async_runtime::spawn(async move {
            let _ = sup.invoke("sidecar.window_show", None).await;
        });
    }
}
