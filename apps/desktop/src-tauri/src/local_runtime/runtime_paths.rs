use super::*;

/// Resolves a writable working directory for the spawned `leaf up` child process.
/// Prefers the user's home directory and falls back to `data_dir` — NEVER uses the
/// read-only application bundle (`paths.runtime_root`).
pub fn resolve_local_runtime_work_dir_with(home_dir: Option<&str>, data_dir: &Path) -> PathBuf {
    if let Some(home) = home_dir.map(str::trim).filter(|s| !s.is_empty()) {
        return PathBuf::from(home);
    }
    data_dir.to_path_buf()
}

pub(super) fn resolve_local_runtime_work_dir(data_dir: &Path) -> PathBuf {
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
    resolve_local_runtime_work_dir_with(home.as_deref(), data_dir)
}

pub(crate) fn resolve_local_runtime_paths_from_candidates(
    candidates: &[PathBuf],
) -> Option<LocalRuntimePaths> {
    for root in candidates {
        let bundled = root.join("bin").join("desktop-runtime.mjs");
        let source = root
            .join("apps")
            .join("desktop")
            .join("src")
            .join("desktop-runtime.mjs");
        let entry_script = if bundled.is_file() {
            bundled
        } else if cfg!(debug_assertions) && source.is_file() {
            source
        } else {
            continue;
        };
        let console_dist_dir = root.join("apps").join("console").join("dist");
        if !console_dist_dir.join("index.html").is_file() {
            continue;
        }
        let skills_dir = root.join("skills");
        return Some(LocalRuntimePaths {
            runtime_root: root.clone(),
            entry_script,
            console_dist_dir,
            skills_dir,
        });
    }
    None
}

pub(crate) fn collect_local_runtime_candidate_roots(
    resource_dir: Option<&Path>,
    exe_dir: Option<&Path>,
    explicit_runtime_root: Option<&Path>,
    manifest_dir: Option<&Path>,
) -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Some(explicit) = explicit_runtime_root {
        candidates.push(explicit.to_path_buf());
    }

    if let Some(res_dir) = resource_dir {
        let clean_res = crate::strip_windows_verbatim_prefix(res_dir.to_path_buf());
        candidates.push(clean_res.join("resources").join("runtime"));
        candidates.push(clean_res.join("runtime"));
    }

    if let Some(dir) = exe_dir {
        let clean_dir = crate::strip_windows_verbatim_prefix(dir.to_path_buf());
        candidates.push(clean_dir.join("resources").join("runtime"));
        candidates.push(clean_dir.join("runtime"));
        candidates.push(
            clean_dir
                .join("..")
                .join("Resources")
                .join("resources")
                .join("runtime"),
        );
        candidates.push(clean_dir.join("..").join("Resources").join("runtime"));
        candidates.push(
            clean_dir
                .join("..")
                .join("lib")
                .join("Leaf Agent")
                .join("resources")
                .join("runtime"),
        );
        candidates.push(
            clean_dir
                .join("..")
                .join("lib")
                .join("Leaf Agent")
                .join("runtime"),
        );
        candidates.push(
            clean_dir
                .join("..")
                .join("lib")
                .join("leaf-desktop")
                .join("resources")
                .join("runtime"),
        );
        candidates.push(
            clean_dir
                .join("..")
                .join("lib")
                .join("leaf-desktop")
                .join("runtime"),
        );
    }

    if let Some(mdir) = manifest_dir {
        candidates.push(mdir.join("resources").join("runtime"));
        candidates.push(mdir.join("..").join("..").join(".."));
    }

    candidates
}

pub fn resolve_local_runtime_paths(resource_dir: Option<&Path>) -> Option<LocalRuntimePaths> {
    #[cfg(any(debug_assertions, test))]
    let explicit_runtime_root = std::env::var("LEAF_DESKTOP_RUNTIME_ROOT")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    #[cfg(not(any(debug_assertions, test)))]
    let explicit_runtime_root: Option<PathBuf> = None;

    let exe_dir = std::env::current_exe()
        .ok()
        .map(crate::strip_windows_verbatim_prefix)
        .and_then(|p| p.parent().map(Path::to_path_buf));

    #[cfg(any(debug_assertions, test))]
    let manifest_dir: Option<PathBuf> = Some(PathBuf::from(env!("CARGO_MANIFEST_DIR")));
    #[cfg(not(any(debug_assertions, test)))]
    let manifest_dir: Option<PathBuf> = None;

    let candidates = collect_local_runtime_candidate_roots(
        resource_dir,
        exe_dir.as_deref(),
        explicit_runtime_root.as_deref(),
        manifest_dir.as_deref(),
    );
    resolve_local_runtime_paths_from_candidates(&candidates)
}

pub fn resolve_local_runtime_skills_dir_with(
    explicit_skills_dir: Option<&str>,
    runtime_paths: &LocalRuntimePaths,
) -> PathBuf {
    if let Some(raw) = explicit_skills_dir.map(str::trim).filter(|s| !s.is_empty()) {
        return PathBuf::from(raw);
    }
    runtime_paths.skills_dir.clone()
}

pub(super) fn resolve_local_runtime_skills_dir(runtime_paths: &LocalRuntimePaths) -> PathBuf {
    let explicit = std::env::var("LEAF_SKILLS_DIR").ok();
    resolve_local_runtime_skills_dir_with(explicit.as_deref(), runtime_paths)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_local_runtime_command(
    node_bin: &str,
    paths: &LocalRuntimePaths,
    bind_host: &str,
    bind_port: &str,
    work_dir: &Path,
    enriched_path: &std::ffi::OsStr,
    data_dir: &Path,
    skills_dir: &Path,
    build_id: &str,
    has_explicit_port: bool,
) -> Command {
    let work_dir = work_dir.to_path_buf();
    let mut cmd = Command::new(node_bin);
    cmd.arg(&paths.entry_script)
        .arg("up")
        .arg("--mode")
        .arg("local")
        .arg("--process-model")
        .arg("inline")
        .arg("--host")
        .arg(bind_host)
        .arg("--port")
        .arg(bind_port)
        .arg("--json")
        .current_dir(&work_dir)
        .env("PATH", enriched_path)
        .env("LEAF_NODE_BIN", node_bin)
        .env("LEAF_MODE", "local")
        .env("LEAF_DATA_DIR", data_dir)
        .env("LEAF_RUNTIME_ROOT", &paths.runtime_root)
        .env("LEAF_CONSOLE_DIST_DIR", &paths.console_dist_dir)
        .env("LEAF_SKILLS_DIR", skills_dir)
        .env("LEAF_APP_VERSION", DESKTOP_APP_VERSION)
        .env("LEAF_DESKTOP_BUILD_SHA", DESKTOP_BUILD_SHA)
        .env("LEAF_BUILD_ID", build_id)
        // The registered Child keeps the only writer. Even a host crash closes
        // it, letting leaf up drain and checkpoint via its stdin EOF listener.
        .env("LEAF_SHUTDOWN_ON_STDIN_EOF", "1")
        // Match the host's bounded teardown contract.  The CLI flag is the explicit override,
        // while the env value keeps the setting visible to the inline stack and its descendants.
        .arg("--shutdown-timeout-ms")
        .arg(LOCAL_RUNTIME_SHUTDOWN_TIMEOUT_MS.to_string())
        .env(
            "LEAF_SHUTDOWN_TIMEOUT_MS",
            LOCAL_RUNTIME_SHUTDOWN_TIMEOUT_MS.to_string(),
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    if crate::instance::isolated() {
        // CLI's explicit --data-dir additionally pins DB, kernel IPC and settings.
        cmd.arg("--data-dir").arg(data_dir);
    }
    if !DESKTOP_BUILT_AT.trim().is_empty() {
        cmd.env("LEAF_DESKTOP_BUILT_AT", DESKTOP_BUILT_AT);
    }
    if !DESKTOP_BUILD_SEQ.trim().is_empty() {
        cmd.env("LEAF_DESKTOP_BUILD_SEQ", DESKTOP_BUILD_SEQ);
    }

    // P2-03: Preserve automatic vs explicit port intent across the final bind
    if !has_explicit_port {
        cmd.env("LEAF_GATEWAY_PORT_AUTO", "1");
    } else {
        cmd.env_remove("LEAF_GATEWAY_PORT_AUTO");
    }

    cmd
}

pub(crate) fn apply_lan_auth_env(
    cmd: &mut Command,
    bind_host: &str,
    lan_auth_passphrase: Option<&str>,
) {
    if !is_loopback_bind_host(bind_host) {
        if let Some(passphrase) = lan_auth_passphrase.map(str::trim).filter(|s| !s.is_empty()) {
            cmd.env("LEAF_AUTH_PASSPHRASE", passphrase);
            cmd.env("LEAF_REQUIRE_AUTH", "1");
        }
    }
}

// Release Windows GUI processes normally have no attached stderr.
pub(crate) fn log_desktop_process_event(message: &str) {
    let line = format!("[leaf-desktop] {message}");
    eprintln!("{line}");
    let path = resolve_local_runtime_log_path(&resolve_local_data_dir());
    ensure_log_dir_and_append(&path, &line);
}
