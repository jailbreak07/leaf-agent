#[cfg(any(target_os = "linux", test))]
use super::*;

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

pub(super) fn write_webview_boot_inflight_marker() {
    #[cfg(target_os = "linux")]
    {
        let _ = write_webview_boot_inflight_marker_at(&local_runtime::resolve_local_data_dir());
    }
}

pub(super) fn clear_webview_boot_inflight_marker() {
    #[cfg(target_os = "linux")]
    {
        clear_webview_boot_inflight_marker_at(&local_runtime::resolve_local_data_dir());
    }
}

#[cfg(target_os = "linux")]
pub(super) fn apply_linux_webkit_dmabuf_fallback() {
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
