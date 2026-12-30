use super::*;

#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct PosixStandardPathEnv<'a> {
    pub(crate) codex_install_dir: Option<&'a Path>,
    pub(crate) kimi_install_dir: Option<&'a Path>,
    pub(crate) pi_agent_dir: Option<&'a Path>,
    pub(crate) nvm_dir: Option<&'a Path>,
    pub(crate) xdg_config_home: Option<&'a Path>,
    pub(crate) fnm_dir: Option<&'a Path>,
    pub(crate) xdg_data_home: Option<&'a Path>,
    pub(crate) mise_data_dir: Option<&'a Path>,
    pub(crate) asdf_data_dir: Option<&'a Path>,
    pub(crate) asdf_dir: Option<&'a Path>,
    pub(crate) volta_home: Option<&'a Path>,
    pub(crate) pnpm_home: Option<&'a Path>,
    pub(crate) bun_install: Option<&'a Path>,
    pub(crate) homebrew_prefix: Option<&'a Path>,
}

#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct WindowsStandardPathEnv<'a> {
    pub(crate) app_data: Option<&'a Path>,
    pub(crate) local_app_data: Option<&'a Path>,
    pub(crate) program_files: Option<&'a Path>,
    pub(crate) program_files_w6432: Option<&'a Path>,
    pub(crate) program_files_x86: Option<&'a Path>,
    pub(crate) program_data: Option<&'a Path>,
    pub(crate) codex_install_dir: Option<&'a Path>,
    pub(crate) kimi_install_dir: Option<&'a Path>,
    pub(crate) pi_agent_dir: Option<&'a Path>,
    pub(crate) nvm_symlink: Option<&'a Path>,
    pub(crate) fnm_dir: Option<&'a Path>,
    pub(crate) volta_home: Option<&'a Path>,
    pub(crate) pnpm_home: Option<&'a Path>,
    pub(crate) bun_install: Option<&'a Path>,
    pub(crate) mise_data_dir: Option<&'a Path>,
    pub(crate) scoop: Option<&'a Path>,
    pub(crate) scoop_global: Option<&'a Path>,
}

/// Canonical Windows standard CLI & runtime install directories.
/// MUST stay 1:1 aligned with `resolveWindowsStandardCliDirs` in
/// `packages/node/src/scan/platform-paths.ts`.
pub(crate) fn windows_standard_cli_dirs(
    home_dir: Option<&Path>,
    win_env: WindowsStandardPathEnv<'_>,
) -> Vec<PathBuf> {
    let trim_non_empty = |p: Option<&Path>| -> Option<PathBuf> {
        let p = p?;
        let s = p.to_string_lossy();
        let trimmed = s.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(PathBuf::from(trimmed))
        }
    };

    let user_profile = trim_non_empty(home_dir);
    let app_data = trim_non_empty(win_env.app_data).or_else(|| {
        user_profile
            .as_ref()
            .map(|h| h.join("AppData").join("Roaming"))
    });
    let local_app_data = trim_non_empty(win_env.local_app_data).or_else(|| {
        user_profile
            .as_ref()
            .map(|h| h.join("AppData").join("Local"))
    });
    let program_files = trim_non_empty(win_env.program_files);
    let program_files_w6432 = trim_non_empty(win_env.program_files_w6432);
    let program_files_x86 = trim_non_empty(win_env.program_files_x86);
    let program_data =
        trim_non_empty(win_env.program_data).unwrap_or_else(|| PathBuf::from(r"C:\ProgramData"));
    let codex_install_dir = trim_non_empty(win_env.codex_install_dir);
    let kimi_install_dir = trim_non_empty(win_env.kimi_install_dir);
    let pi_agent_dir = trim_non_empty(win_env.pi_agent_dir)
        .or_else(|| user_profile.as_ref().map(|h| h.join(".pi").join("agent")));
    let nvm_symlink = trim_non_empty(win_env.nvm_symlink);
    let fnm_dir = trim_non_empty(win_env.fnm_dir);
    let volta_home = trim_non_empty(win_env.volta_home);
    let pnpm_home = trim_non_empty(win_env.pnpm_home);
    let bun_install = trim_non_empty(win_env.bun_install);
    let mise_data_dir = trim_non_empty(win_env.mise_data_dir);
    let scoop = trim_non_empty(win_env.scoop);
    let scoop_global = trim_non_empty(win_env.scoop_global);

    let mut dirs = Vec::new();
    if let Some(ref ad) = app_data {
        dirs.push(ad.join("npm"));
        dirs.push(ad.join("pnpm"));
        dirs.push(ad.join("fnm").join("aliases").join("default"));
    }
    if let Some(ref lad) = local_app_data {
        dirs.push(lad.join("agy").join("bin"));
        dirs.push(lad.join("devin").join("cli").join("bin"));
        dirs.push(lad.join("Programs").join("claude"));
        dirs.push(lad.join("Programs").join("codex"));
        dirs.push(
            lad.join("Programs")
                .join("OpenAI")
                .join("Codex")
                .join("bin"),
        );
        dirs.push(lad.join("OpenAI").join("Codex").join("bin"));
        dirs.push(lad.join("Programs").join("agy"));
        dirs.push(lad.join("Programs").join("Antigravity"));
        dirs.push(lad.join("Programs").join("Antigravity").join("bin"));
        dirs.push(
            lad.join("Programs")
                .join("Antigravity")
                .join("resources")
                .join("app")
                .join("bin"),
        );
        dirs.push(lad.join("Programs").join("nodejs"));
        dirs.push(lad.join("Programs").join("Git").join("cmd"));
        dirs.push(lad.join("Programs").join("Ollama"));
        dirs.push(lad.join("Microsoft").join("WinGet").join("Links"));
        dirs.push(lad.join("Microsoft").join("WindowsApps"));
        dirs.push(lad.join("pnpm"));
        dirs.push(lad.join("Yarn").join("bin"));
        dirs.push(lad.join("Volta").join("bin"));
        dirs.push(lad.join("fnm").join("aliases").join("default"));
        dirs.push(lad.join("mise").join("shims"));
    }
    if let Some(ref pf) = program_files {
        dirs.push(pf.join("Ollama"));
        dirs.push(pf.join("nodejs"));
        dirs.push(pf.join("Git").join("cmd"));
        dirs.push(pf.join("Antigravity").join("bin"));
        dirs.push(
            pf.join("Antigravity")
                .join("resources")
                .join("app")
                .join("bin"),
        );
    }
    if let Some(ref pfw6432) = program_files_w6432 {
        let same_as_pf = program_files
            .as_ref()
            .map(|pf| {
                pf.to_string_lossy()
                    .eq_ignore_ascii_case(&pfw6432.to_string_lossy())
            })
            .unwrap_or(false);
        if !same_as_pf {
            dirs.push(pfw6432.join("Git").join("cmd"));
        }
    }
    if let Some(ref pfx86) = program_files_x86 {
        dirs.push(pfx86.join("Ollama"));
        dirs.push(pfx86.join("Git").join("cmd"));
        dirs.push(pfx86.join("Antigravity").join("bin"));
        dirs.push(
            pfx86
                .join("Antigravity")
                .join("resources")
                .join("app")
                .join("bin"),
        );
    }
    if let Some(ref home) = user_profile {
        dirs.push(home.join(".local").join("bin"));
        dirs.push(home.join(".gemini").join("bin"));
        dirs.push(home.join(".claude").join("bin"));
        dirs.push(home.join(".claude").join("local"));
        dirs.push(home.join(".opencode").join("bin"));
        dirs.push(home.join(".kimi-code").join("bin"));
        dirs.push(home.join(".antigravity").join("bin"));
        dirs.push(home.join(".antigravity").join("antigravity").join("bin"));
    }
    if let Some(ref pi_dir) = pi_agent_dir {
        dirs.push(pi_dir.join("install"));
        dirs.push(pi_dir.join("install").join("bin"));
    }
    if let Some(kimi_dir) = kimi_install_dir {
        dirs.push(kimi_dir.join("bin"));
        dirs.push(kimi_dir);
    }
    if let Some(ref home) = user_profile {
        dirs.push(home.join(".volta").join("bin"));
        dirs.push(home.join(".fnm").join("aliases").join("default"));
        dirs.push(home.join(".bun").join("bin"));
        dirs.push(home.join(".cargo").join("bin"));
    }
    if let Some(ref scoop_dir) = scoop {
        dirs.push(scoop_dir.join("shims"));
    }
    if let Some(ref home) = user_profile {
        dirs.push(home.join("scoop").join("shims"));
    }
    if let Some(codex_dir) = codex_install_dir {
        dirs.push(codex_dir);
    }
    if let Some(nvm_dir) = nvm_symlink {
        dirs.push(nvm_dir);
    }
    dirs.push(PathBuf::from(r"C:\nvm4w\nodejs"));
    dirs.push(program_data.join("chocolatey").join("bin"));
    if let Some(ref scoop_global_dir) = scoop_global {
        dirs.push(scoop_global_dir.join("shims"));
    }
    dirs.push(program_data.join("scoop").join("shims"));
    if let Some(ref volta_dir) = volta_home {
        dirs.push(volta_dir.join("bin"));
    }
    if let Some(pnpm_dir) = pnpm_home {
        dirs.push(pnpm_dir);
    }
    if let Some(ref bun_dir) = bun_install {
        dirs.push(bun_dir.join("bin"));
    }
    if let Some(ref mise_dir) = mise_data_dir {
        dirs.push(mise_dir.join("shims"));
    }
    if let Some(ref fnm) = fnm_dir {
        dirs.push(fnm.join("aliases").join("default"));
    }
    dirs.extend(find_windows_fnm_versioned_bin_dirs(
        fnm_dir.as_deref(),
        app_data.as_deref(),
        local_app_data.as_deref(),
        user_profile.as_deref(),
    ));
    dirs.extend(find_windows_mise_node_bin_dirs(
        mise_data_dir.as_deref(),
        local_app_data.as_deref(),
    ));
    if let Some(ref lad) = local_app_data {
        dirs.extend(find_windows_codex_desktop_bin_dirs(lad));
    }
    let mut pf_roots: Vec<&Path> = Vec::new();
    if let Some(ref pfw) = program_files_w6432 {
        pf_roots.push(pfw.as_path());
    }
    if let Some(ref pf) = program_files {
        pf_roots.push(pf.as_path());
    }
    dirs.extend(find_windows_codex_msix_bin_dirs(
        local_app_data.as_deref(),
        &pf_roots,
    ));
    dirs
}

/// Canonical POSIX (macOS / Linux) standard CLI & runtime install directories.
/// MUST stay 1:1 aligned with `resolvePosixStandardCliDirs` in
/// `packages/node/src/scan/platform-paths.ts`.
pub(crate) fn posix_standard_cli_dirs(
    home_dir: Option<&Path>,
    posix_env: PosixStandardPathEnv<'_>,
    is_macos: bool,
) -> Vec<PathBuf> {
    let trim_non_empty = |p: Option<&Path>| -> Option<PathBuf> {
        let p = p?;
        let s = p.to_string_lossy();
        let trimmed = s.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(PathBuf::from(trimmed))
        }
    };
    let pi_agent_dir = trim_non_empty(posix_env.pi_agent_dir)
        .or_else(|| home_dir.map(|h| h.join(".pi").join("agent")));

    let mut dirs = Vec::new();
    if let Some(home) = home_dir {
        dirs.push(home.join(".local").join("bin"));
        dirs.push(home.join(".gemini").join("bin"));
        dirs.push(home.join(".gemini").join("antigravity-cli").join("bin"));
        dirs.push(home.join(".npm-global").join("bin"));
        dirs.push(home.join(".claude").join("bin"));
        dirs.push(home.join(".claude").join("local"));
        dirs.push(home.join(".opencode").join("bin"));
        dirs.push(home.join(".kimi-code").join("bin"));
        dirs.push(home.join(".antigravity").join("bin"));
        dirs.push(home.join(".antigravity").join("antigravity").join("bin"));
        if let Some(ref pi_dir) = pi_agent_dir {
            dirs.push(pi_dir.join("install"));
            dirs.push(pi_dir.join("install").join("bin"));
        }
        if is_macos {
            dirs.push(
                home.join("Applications")
                    .join("Antigravity.app")
                    .join("Contents")
                    .join("Resources")
                    .join("app")
                    .join("bin"),
            );
            dirs.push(home.join("Library").join("pnpm"));
        }
        dirs.push(home.join(".local").join("share").join("pnpm"));
        dirs.push(home.join(".volta").join("bin"));
        dirs.push(home.join(".asdf").join("shims"));
        dirs.push(home.join(".local").join("share").join("mise").join("shims"));
        dirs.push(home.join(".fnm").join("current").join("bin"));
        dirs.push(
            home.join(".fnm")
                .join("aliases")
                .join("default")
                .join("bin"),
        );
        dirs.push(
            home.join(".local")
                .join("share")
                .join("fnm")
                .join("aliases")
                .join("default")
                .join("bin"),
        );
        if is_macos {
            dirs.push(
                home.join("Library")
                    .join("Application Support")
                    .join("fnm")
                    .join("aliases")
                    .join("default")
                    .join("bin"),
            );
        }
        dirs.push(home.join(".bun").join("bin"));
        dirs.push(home.join(".cargo").join("bin"));
        dirs.push(home.join("go").join("bin"));
        dirs.push(home.join(".yarn").join("bin"));
        dirs.push(
            home.join(".config")
                .join("yarn")
                .join("global")
                .join("node_modules")
                .join(".bin"),
        );
        dirs.push(home.join(".nix-profile").join("bin"));
        dirs.push(home.join("bin"));
    }
    dirs.extend(find_nvm_bin_dirs_with(
        home_dir,
        posix_env.nvm_dir,
        posix_env.xdg_config_home,
    ));
    dirs.extend(find_fnm_versioned_bin_dirs_with(
        home_dir,
        posix_env.fnm_dir,
        posix_env.xdg_data_home,
        is_macos,
    ));
    dirs.extend(find_mise_node_bin_dirs_with(
        home_dir,
        posix_env.mise_data_dir,
        posix_env.xdg_data_home,
    ));
    dirs.extend(find_asdf_nodejs_bin_dirs_with(
        home_dir,
        posix_env.asdf_data_dir,
        posix_env.asdf_dir,
    ));
    if let Some(mise_root) = normalize_posix_abs_path(posix_env.mise_data_dir) {
        dirs.push(mise_root.join("shims"));
    }
    if let Some(asdf_data_root) = normalize_posix_abs_path(posix_env.asdf_data_dir) {
        dirs.push(asdf_data_root.join("shims"));
    }
    if let Some(asdf_root) = normalize_posix_abs_path(posix_env.asdf_dir) {
        dirs.push(asdf_root.join("shims"));
    }
    if let Some(volta_root) = normalize_posix_abs_path(posix_env.volta_home) {
        dirs.push(volta_root.join("bin"));
    }
    if let Some(pnpm_root) = normalize_posix_abs_path(posix_env.pnpm_home) {
        dirs.push(pnpm_root);
    }
    if let Some(bun_root) = normalize_posix_abs_path(posix_env.bun_install) {
        dirs.push(bun_root.join("bin"));
    }
    if let Some(hb_root) = normalize_posix_abs_path(posix_env.homebrew_prefix) {
        dirs.push(hb_root.join("bin"));
        dirs.push(hb_root.join("sbin"));
    }
    if let Some(fnm_root) = normalize_posix_abs_path(posix_env.fnm_dir) {
        dirs.push(fnm_root.join("aliases").join("default").join("bin"));
    }
    if let Some(xdg_data) = normalize_posix_abs_path(posix_env.xdg_data_home) {
        let xdg_fnm_default = xdg_data
            .join("fnm")
            .join("aliases")
            .join("default")
            .join("bin");
        if !dirs.contains(&xdg_fnm_default) {
            dirs.push(xdg_fnm_default);
        }
    }
    if let Some(codex_dir) = trim_non_empty(posix_env.codex_install_dir) {
        dirs.push(codex_dir);
    }
    if let Some(kimi_dir) = trim_non_empty(posix_env.kimi_install_dir) {
        dirs.push(kimi_dir.join("bin"));
        dirs.push(kimi_dir);
    }
    if home_dir.is_none() {
        if let Some(ref pi_dir) = pi_agent_dir {
            dirs.push(pi_dir.join("install"));
            dirs.push(pi_dir.join("install").join("bin"));
        }
    }
    if is_macos {
        dirs.push(PathBuf::from("/opt/homebrew/opt/node@24/bin"));
        dirs.push(PathBuf::from("/opt/homebrew/opt/node@22/bin"));
        dirs.push(PathBuf::from("/opt/homebrew/opt/node@20/bin"));
        dirs.push(PathBuf::from("/usr/local/opt/node@24/bin"));
        dirs.push(PathBuf::from("/usr/local/opt/node@22/bin"));
        dirs.push(PathBuf::from("/usr/local/opt/node@20/bin"));
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/opt/homebrew/sbin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
        dirs.push(PathBuf::from("/opt/local/bin"));
        dirs.push(PathBuf::from("/nix/var/nix/profiles/default/bin"));
        dirs.push(PathBuf::from(
            "/Applications/Antigravity.app/Contents/Resources/app/bin",
        ));
        if let Some(home) = home_dir {
            dirs.push(
                home.join("Applications")
                    .join("Codex.app")
                    .join("Contents")
                    .join("Resources")
                    .join("codex-cli")
                    .join("bin"),
            );
            dirs.push(
                home.join("Applications")
                    .join("Codex.app")
                    .join("Contents")
                    .join("Resources"),
            );
            dirs.push(
                home.join("Applications")
                    .join("ChatGPT.app")
                    .join("Contents")
                    .join("Resources")
                    .join("codex-cli")
                    .join("bin"),
            );
            dirs.push(
                home.join("Applications")
                    .join("ChatGPT.app")
                    .join("Contents")
                    .join("Resources"),
            );
            dirs.extend(find_macos_claude_desktop_cli_dirs(home));
        }
        dirs.push(PathBuf::from(
            "/Applications/Codex.app/Contents/Resources/codex-cli/bin",
        ));
        dirs.push(PathBuf::from("/Applications/Codex.app/Contents/Resources"));
        dirs.push(PathBuf::from(
            "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin",
        ));
        dirs.push(PathBuf::from(
            "/Applications/ChatGPT.app/Contents/Resources",
        ));
    } else {
        dirs.push(PathBuf::from("/usr/local/bin"));
        dirs.push(PathBuf::from("/snap/bin"));
        dirs.push(PathBuf::from("/home/linuxbrew/.linuxbrew/bin"));
        dirs.push(PathBuf::from("/nix/var/nix/profiles/default/bin"));
    }
    dirs
}
