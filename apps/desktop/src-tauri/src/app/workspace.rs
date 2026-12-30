use super::*;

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

pub fn has_linux_graphical_session_env(
    display: Option<&str>,
    wayland_display: Option<&str>,
) -> bool {
    display.is_some_and(|s| !s.trim().is_empty())
        || wayland_display.is_some_and(|s| !s.trim().is_empty())
}

pub(super) fn normalize_picked_workspace_path_str(raw: &str) -> Result<String, HostBridgeRpcError> {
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
pub(super) async fn leaf_desktop_pick_workspace_directory(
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
