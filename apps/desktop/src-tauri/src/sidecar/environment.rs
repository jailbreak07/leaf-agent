use super::*;

pub(crate) fn build_enriched_runtime_path_with_win_env(
    node_bin: &str,
    node_source: NodeRuntimeSource,
    extra_prepend: Option<&Path>,
    existing_path: Option<&std::ffi::OsStr>,
    home_dir: Option<&Path>,
    win_env: WindowsStandardPathEnv<'_>,
    is_windows: bool,
) -> std::ffi::OsString {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut push_unique = |cand: PathBuf| {
        if cand.as_os_str().is_empty() {
            return;
        }
        let key = {
            let raw = cand.to_string_lossy();
            let trimmed_ws = raw.trim();
            if trimmed_ws.is_empty() {
                return;
            }
            if is_windows {
                let trimmed = trimmed_ws.trim_end_matches(['\\', '/']);
                if trimmed.is_empty() {
                    return;
                }
                trimmed.to_ascii_lowercase()
            } else {
                let trimmed = trimmed_ws.trim_end_matches('/');
                if trimmed.is_empty() {
                    "/".to_string()
                } else {
                    trimmed.to_string()
                }
            }
        };
        if seen.insert(key) {
            dirs.push(cand);
        }
    };

    if let Some(extra) = extra_prepend {
        push_unique(extra.to_path_buf());
    }
    let node_parent = Path::new(node_bin.trim())
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map(Path::to_path_buf);
    // Only prepend system-selected Node ahead of existing PATH. When using Leaf's bundled Node 24
    // runtime, append it at the end as a fallback so user nvm/fnm/Homebrew/volta/mise CLIs keep
    // their own `#!/usr/bin/env node` ABI pairing.
    if node_source != NodeRuntimeSource::Bundled {
        if let Some(parent) = node_parent.as_ref() {
            push_unique(parent.clone());
        }
    }
    if let Some(raw_path) = existing_path {
        if is_windows == cfg!(target_os = "windows") {
            for entry in std::env::split_paths(raw_path) {
                push_unique(entry);
            }
        } else {
            let sep = if is_windows { ';' } else { ':' };
            for part in raw_path.to_string_lossy().split(sep) {
                let trimmed = part.trim();
                if !trimmed.is_empty() {
                    push_unique(PathBuf::from(trimmed));
                }
            }
        }
    }

    let mut standard_candidates: Vec<PathBuf> = Vec::new();
    if is_windows {
        standard_candidates.extend(windows_standard_cli_dirs(home_dir, win_env));
    } else {
        let nvm_dir = std::env::var_os("NVM_DIR").map(PathBuf::from);
        let xdg_config_home = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from);
        let xdg_data_home = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from);
        let mise_data_dir = std::env::var_os("MISE_DATA_DIR").map(PathBuf::from);
        let asdf_data_dir = std::env::var_os("ASDF_DATA_DIR").map(PathBuf::from);
        let asdf_dir = std::env::var_os("ASDF_DIR").map(PathBuf::from);
        let homebrew_prefix = std::env::var_os("HOMEBREW_PREFIX").map(PathBuf::from);
        standard_candidates.extend(posix_standard_cli_dirs(
            home_dir,
            PosixStandardPathEnv {
                codex_install_dir: win_env.codex_install_dir,
                kimi_install_dir: win_env.kimi_install_dir,
                pi_agent_dir: win_env.pi_agent_dir,
                nvm_dir: nvm_dir.as_deref(),
                xdg_config_home: xdg_config_home.as_deref(),
                fnm_dir: win_env.fnm_dir,
                xdg_data_home: xdg_data_home.as_deref(),
                mise_data_dir: win_env.mise_data_dir.or(mise_data_dir.as_deref()),
                asdf_data_dir: asdf_data_dir.as_deref(),
                asdf_dir: asdf_dir.as_deref(),
                volta_home: win_env.volta_home,
                pnpm_home: win_env.pnpm_home,
                bun_install: win_env.bun_install,
                homebrew_prefix: homebrew_prefix.as_deref(),
            },
            cfg!(target_os = "macos"),
        ));
    }
    for cand in standard_candidates {
        if cand.is_dir() {
            push_unique(cand);
        }
    }
    if node_source == NodeRuntimeSource::Bundled {
        if let Some(parent) = node_parent {
            push_unique(parent);
        }
    }

    if is_windows == cfg!(target_os = "windows") {
        std::env::join_paths(&dirs).unwrap_or_else(|_| {
            existing_path
                .map(std::ffi::OsStr::to_os_string)
                .unwrap_or_default()
        })
    } else {
        let sep = if is_windows { ";" } else { ":" };
        let joined = dirs
            .iter()
            .map(|d| d.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join(sep);
        std::ffi::OsString::from(joined)
    }
}

pub(crate) fn build_enriched_runtime_path_with(
    node_bin: &str,
    node_source: NodeRuntimeSource,
    extra_prepend: Option<&Path>,
    existing_path: Option<&std::ffi::OsStr>,
    home_dir: Option<&Path>,
    is_windows: bool,
) -> std::ffi::OsString {
    let app_data = std::env::var_os("APPDATA").map(PathBuf::from);
    let local_app_data = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let program_files = std::env::var_os("ProgramFiles").map(PathBuf::from);
    let program_files_w6432 = std::env::var_os("ProgramW6432").map(PathBuf::from);
    let program_files_x86 = std::env::var_os("ProgramFiles(x86)").map(PathBuf::from);
    let program_data = std::env::var_os("ProgramData").map(PathBuf::from);
    let codex_install_dir = std::env::var_os("CODEX_INSTALL_DIR").map(PathBuf::from);
    let kimi_install_dir = std::env::var_os("KIMI_INSTALL_DIR").map(PathBuf::from);
    let pi_agent_dir = std::env::var_os("OAR_PI_AGENT_DIR")
        .filter(|v| !v.to_string_lossy().trim().is_empty())
        .or_else(|| std::env::var_os("PI_CODING_AGENT_DIR"))
        .map(PathBuf::from);
    let nvm_symlink = std::env::var_os("NVM_SYMLINK").map(PathBuf::from);
    let fnm_dir = std::env::var_os("FNM_DIR").map(PathBuf::from);
    let volta_home = std::env::var_os("VOLTA_HOME").map(PathBuf::from);
    let pnpm_home = std::env::var_os("PNPM_HOME").map(PathBuf::from);
    let bun_install = std::env::var_os("BUN_INSTALL").map(PathBuf::from);
    let mise_data_dir = std::env::var_os("MISE_DATA_DIR").map(PathBuf::from);
    let scoop = std::env::var_os("SCOOP").map(PathBuf::from);
    let scoop_global = std::env::var_os("SCOOP_GLOBAL").map(PathBuf::from);
    build_enriched_runtime_path_with_win_env(
        node_bin,
        node_source,
        extra_prepend,
        existing_path,
        home_dir,
        WindowsStandardPathEnv {
            app_data: app_data.as_deref(),
            local_app_data: local_app_data.as_deref(),
            program_files: program_files.as_deref(),
            program_files_w6432: program_files_w6432.as_deref(),
            program_files_x86: program_files_x86.as_deref(),
            program_data: program_data.as_deref(),
            codex_install_dir: codex_install_dir.as_deref(),
            kimi_install_dir: kimi_install_dir.as_deref(),
            pi_agent_dir: pi_agent_dir.as_deref(),
            nvm_symlink: nvm_symlink.as_deref(),
            fnm_dir: fnm_dir.as_deref(),
            volta_home: volta_home.as_deref(),
            pnpm_home: pnpm_home.as_deref(),
            bun_install: bun_install.as_deref(),
            mise_data_dir: mise_data_dir.as_deref(),
            scoop: scoop.as_deref(),
            scoop_global: scoop_global.as_deref(),
        },
        is_windows,
    )
}

pub(crate) fn resolve_user_home_dir_for(
    userprofile: Option<&std::ffi::OsStr>,
    home: Option<&std::ffi::OsStr>,
    is_windows: bool,
) -> Option<PathBuf> {
    let non_empty = |val: Option<&std::ffi::OsStr>| -> Option<PathBuf> {
        val.and_then(|raw| {
            if raw.to_string_lossy().trim().is_empty() {
                None
            } else {
                Some(PathBuf::from(raw))
            }
        })
    };
    if is_windows {
        non_empty(userprofile).or_else(|| non_empty(home))
    } else {
        non_empty(home).or_else(|| non_empty(userprofile))
    }
}

fn resolve_current_user_home_dir() -> Option<PathBuf> {
    let userprofile = std::env::var_os("USERPROFILE");
    let home = std::env::var_os("HOME");
    resolve_user_home_dir_for(
        userprofile.as_deref(),
        home.as_deref(),
        cfg!(target_os = "windows"),
    )
}

pub(crate) fn build_enriched_runtime_path(
    node_bin: &str,
    node_source: NodeRuntimeSource,
    extra_prepend: Option<&Path>,
) -> std::ffi::OsString {
    let existing = std::env::var_os("PATH");
    let home_dir = resolve_current_user_home_dir();
    build_enriched_runtime_path_with(
        node_bin,
        node_source,
        extra_prepend,
        existing.as_deref(),
        home_dir.as_deref(),
        cfg!(target_os = "windows"),
    )
}

pub(crate) fn resolve_explicit_node_bin_override_for(
    allow_dev_overrides: bool,
    desktop_node_bin: Option<&str>,
    leaf_node_bin: Option<&str>,
) -> Option<String> {
    if !allow_dev_overrides {
        return None;
    }
    leaf_node_bin
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| desktop_node_bin.map(str::trim).filter(|s| !s.is_empty()))
        .map(str::to_string)
}

pub(super) fn explicit_node_bin_override() -> Option<String> {
    #[cfg(any(debug_assertions, test))]
    {
        let desktop_explicit = std::env::var("LEAF_DESKTOP_NODE_BIN").ok();
        let leaf_explicit = std::env::var("LEAF_NODE_BIN").ok();
        resolve_explicit_node_bin_override_for(
            true,
            desktop_explicit.as_deref(),
            leaf_explicit.as_deref(),
        )
    }
    #[cfg(not(any(debug_assertions, test)))]
    {
        resolve_explicit_node_bin_override_for(false, None, None)
    }
}

pub(crate) fn collect_node_binary_candidates() -> Vec<String> {
    let explicit = explicit_node_bin_override();
    let path_env = std::env::var("PATH").ok();
    let home_dir = resolve_current_user_home_dir();
    let program_files = std::env::var("ProgramFiles").ok();
    let local_app_data = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let app_data = std::env::var_os("APPDATA").map(PathBuf::from);
    let nvm_symlink = std::env::var_os("NVM_SYMLINK").map(PathBuf::from);
    let system_candidates =
        well_known_node_system_paths_for(cfg!(target_os = "windows"), program_files.as_deref());
    let system_refs: Vec<&Path> = system_candidates.iter().map(PathBuf::as_path).collect();
    let mut candidates = collect_node_binary_candidates_for(
        explicit.as_deref(),
        path_env.as_deref(),
        home_dir.as_deref(),
        &system_refs,
        local_app_data.as_deref(),
        app_data.as_deref(),
        nvm_symlink.as_deref(),
        cfg!(target_os = "windows"),
    );
    if explicit.is_none() {
        let bin_name = if cfg!(target_os = "windows") {
            "node.exe"
        } else {
            "node"
        };
        let enriched = build_enriched_runtime_path_with(
            "",
            NodeRuntimeSource::System,
            None,
            None,
            home_dir.as_deref(),
            cfg!(target_os = "windows"),
        );
        for dir in std::env::split_paths(&enriched) {
            let cand = dir.join(bin_name);
            if is_executable_file(&cand) {
                let cand_str = cand.to_string_lossy().into_owned();
                let already_present = candidates.iter().any(|existing| {
                    if cfg!(target_os = "windows") {
                        existing.eq_ignore_ascii_case(&cand_str)
                    } else {
                        existing == &cand_str
                    }
                });
                if !already_present {
                    candidates.push(cand_str);
                }
            }
        }
    }
    candidates
}
