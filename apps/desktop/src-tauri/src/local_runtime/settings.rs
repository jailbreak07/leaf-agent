use super::*;

pub fn resolve_local_data_dir_with(
    explicit_data_dir: Option<&str>,
    local_app_data: Option<&str>,
    xdg_data_home: Option<&str>,
    home_dir: Option<&str>,
    platform: &str,
) -> PathBuf {
    if let Some(raw) = explicit_data_dir.map(str::trim).filter(|s| !s.is_empty()) {
        return PathBuf::from(raw);
    }
    if platform == "windows" {
        if let Some(lad) = local_app_data.map(str::trim).filter(|s| !s.is_empty()) {
            return PathBuf::from(lad).join("leaf");
        }
        if let Some(home) = home_dir.map(str::trim).filter(|s| !s.is_empty()) {
            return PathBuf::from(home)
                .join("AppData")
                .join("Local")
                .join("leaf");
        }
        return PathBuf::from(".leaf");
    }
    if platform == "linux" {
        if let Some(xdg) = xdg_data_home
            .map(str::trim)
            .filter(|s| !s.is_empty() && (s.starts_with('/') || Path::new(s).is_absolute()))
        {
            return PathBuf::from(xdg).join("leaf");
        }
    }
    if platform == "macos" {
        if let Some(xdg) = xdg_data_home
            .map(str::trim)
            .filter(|s| !s.is_empty() && (s.starts_with('/') || Path::new(s).is_absolute()))
        {
            let xdg_leaf = PathBuf::from(xdg).join("leaf");
            let legacy_leaf = home_dir
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|home| PathBuf::from(home).join(".leaf"));
            let legacy_exists = legacy_leaf.as_ref().is_some_and(|p| p.exists());
            if xdg_leaf.exists() || !legacy_exists {
                return xdg_leaf;
            }
            if let Some(legacy) = legacy_leaf {
                return legacy;
            }
        }
    }
    if let Some(home) = home_dir.map(str::trim).filter(|s| !s.is_empty()) {
        return PathBuf::from(home).join(".leaf");
    }
    PathBuf::from(".leaf")
}

pub(crate) fn resolve_local_data_dir() -> PathBuf {
    std::env::var("LEAF_DATA_DIR")
        .ok()
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(default_data_dir)
}

pub(crate) fn default_data_dir() -> PathBuf {
    let local_app_data = std::env::var("LOCALAPPDATA").ok();
    let xdg_data_home = std::env::var("XDG_DATA_HOME").ok();
    let home = if cfg!(target_os = "windows") {
        std::env::var("USERPROFILE")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| std::env::var("HOME").ok().filter(|s| !s.trim().is_empty()))
    } else {
        std::env::var("HOME")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                std::env::var("USERPROFILE")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
            })
    };
    resolve_local_data_dir_with(
        None,
        local_app_data.as_deref(),
        xdg_data_home.as_deref(),
        home.as_deref(),
        current_platform_name(),
    )
}

pub fn resolve_local_runtime_log_path(data_dir: &Path) -> PathBuf {
    data_dir.join("logs").join("desktop-local-runtime.log")
}

pub fn resolve_local_runtime_pid_path(data_dir: &Path) -> PathBuf {
    data_dir.join("run").join("desktop-local-runtime.pid")
}

pub fn resolve_desktop_port_path(data_dir: &Path) -> PathBuf {
    data_dir.join("desktop-port")
}

pub fn resolve_desktop_lan_bind_path(data_dir: &Path) -> PathBuf {
    data_dir.join("desktop-lan-bind.json")
}

pub fn resolve_desktop_lan_auth_passphrase_path(data_dir: &Path) -> PathBuf {
    data_dir.join("desktop-lan-auth-passphrase")
}

pub fn normalize_boot_theme(raw: Option<&str>) -> Option<String> {
    match raw.map(str::trim) {
        Some(t @ ("system" | "light" | "dark")) => Some(t.to_string()),
        _ => None,
    }
}

pub fn normalize_boot_skin(raw: Option<&str>) -> Option<String> {
    match raw.map(str::trim) {
        Some(s @ ("estuary" | "linen" | "slate" | "iris")) => Some(s.to_string()),
        _ => None,
    }
}

pub fn resolve_local_settings_path_with(
    data_dir: &Path,
    explicit_data_dir: Option<&str>,
    explicit_settings_path: Option<&str>,
) -> PathBuf {
    let has_explicit_data_dir = explicit_data_dir
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());
    if !has_explicit_data_dir {
        if let Some(raw) = explicit_settings_path
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return PathBuf::from(raw);
        }
    }
    data_dir.join("settings.json")
}

pub fn resolve_local_settings_path(data_dir: &Path) -> PathBuf {
    let explicit_data_dir = std::env::var("LEAF_DATA_DIR").ok();
    let explicit_settings_path = std::env::var("LEAF_SETTINGS_PATH").ok();
    resolve_local_settings_path_with(
        data_dir,
        explicit_data_dir.as_deref(),
        explicit_settings_path.as_deref(),
    )
}

pub fn parse_boot_appearance_from_settings_json(raw: &str) -> BootAppearance {
    let Ok(val) = serde_json::from_str::<Value>(raw.trim()) else {
        return BootAppearance::default();
    };
    let Some(prefs) = val.get("uiPrefs").and_then(Value::as_object) else {
        return BootAppearance::default();
    };
    BootAppearance {
        theme: normalize_boot_theme(prefs.get("theme").and_then(Value::as_str)),
        skin: normalize_boot_skin(prefs.get("skin").and_then(Value::as_str)),
    }
}

pub fn read_persisted_boot_appearance_from_path(settings_path: &Path) -> BootAppearance {
    let Ok(raw) = std::fs::read_to_string(settings_path) else {
        return BootAppearance::default();
    };
    parse_boot_appearance_from_settings_json(&raw)
}

pub fn read_persisted_boot_appearance_for_data_dir(data_dir: &Path) -> BootAppearance {
    read_persisted_boot_appearance_from_path(&resolve_local_settings_path(data_dir))
}

pub fn read_persisted_boot_appearance() -> BootAppearance {
    let data_dir = resolve_local_data_dir();
    read_persisted_boot_appearance_for_data_dir(&data_dir)
}

/// Resolve the Console canvas color without running external tools. Explicit preferences
/// take precedence over the window theme. Use the light palette if no theme is available.
pub fn boot_window_background_rgb(
    appearance: &BootAppearance,
    native_theme: Option<tauri::Theme>,
) -> (u8, u8, u8) {
    let is_dark = match appearance.theme.as_deref() {
        Some("dark") => true,
        Some("light") => false,
        _ => matches!(native_theme, Some(tauri::Theme::Dark)),
    };
    match (appearance.skin.as_deref(), is_dark) {
        (Some("linen"), false) => (242, 239, 233),
        (Some("linen"), true) => (21, 20, 19),
        (Some("slate"), false) => (243, 244, 246),
        (Some("slate"), true) => (19, 20, 22),
        (Some("iris"), false) => (239, 241, 246),
        (Some("iris"), true) => (23, 26, 33),
        (_, false) => (242, 245, 243),
        (_, true) => (20, 23, 23),
    }
}

/// Builds a synchronous pre-DOM script injected via `WebviewWindowBuilder::initialization_script`
/// so `tauri://localhost` (and fallback Console origins with empty `localStorage`) paint the
/// persisted theme/skin on Frame 0 before any CSS/JS executes.
pub fn build_boot_appearance_init_script(appearance: &BootAppearance) -> Option<String> {
    let theme = normalize_boot_theme(appearance.theme.as_deref());
    let skin = normalize_boot_skin(appearance.skin.as_deref());
    if theme.is_none() && skin.is_none() {
        return None;
    }
    let sanitized = BootAppearance { theme, skin };
    let json = serde_json::to_string(&sanitized).ok()?;
    Some(format!("window.__LEAF_BOOT_APPEARANCE__={json};"))
}
