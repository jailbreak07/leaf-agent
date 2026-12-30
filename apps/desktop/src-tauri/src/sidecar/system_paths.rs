use super::*;

pub(crate) fn well_known_node_system_paths_for(
    is_windows: bool,
    program_files: Option<&str>,
) -> Vec<PathBuf> {
    if is_windows {
        let mut paths = Vec::new();
        if let Some(pf) = program_files.map(str::trim).filter(|s| !s.is_empty()) {
            let custom = PathBuf::from(pf).join("nodejs").join("node.exe");
            if custom != Path::new(r"C:\Program Files\nodejs\node.exe") {
                paths.push(custom);
            }
        }
        paths.push(PathBuf::from(r"C:\Program Files\nodejs\node.exe"));
        paths.push(PathBuf::from(r"C:\Program Files (x86)\nodejs\node.exe"));
        paths
    } else {
        vec![
            PathBuf::from("/opt/homebrew/opt/node@24/bin/node"),
            PathBuf::from("/usr/local/opt/node@24/bin/node"),
            PathBuf::from("/home/linuxbrew/.linuxbrew/opt/node@24/bin/node"),
            PathBuf::from("/opt/homebrew/bin/node"),
            PathBuf::from("/usr/local/bin/node"),
            PathBuf::from("/home/linuxbrew/.linuxbrew/bin/node"),
            PathBuf::from("/snap/bin/node"),
            PathBuf::from("/usr/bin/node"),
        ]
    }
}

pub(super) const MAX_NVM_BIN_DIRS: usize = 16;
const MAX_WINDOWS_CODEX_MSIX_PACKAGES: usize = 8;
const MAX_WINDOWS_CODEX_BUILD_DIRS: usize = 8;
const MAX_MACOS_CLAUDE_DESKTOP_DIRS: usize = 8;

fn parse_numeric_version_segments(raw: &str) -> Vec<u64> {
    let trimmed = raw.trim();
    let without_v = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let mut out = Vec::new();
    let mut cur = String::new();
    for ch in without_v.chars() {
        if ch.is_ascii_digit() {
            cur.push(ch);
        } else if !cur.is_empty() {
            out.push(cur.parse::<u64>().unwrap_or(0));
            cur.clear();
            if out.len() >= 6 {
                break;
            }
        }
    }
    if !cur.is_empty() && out.len() < 6 {
        out.push(cur.parse::<u64>().unwrap_or(0));
    }
    if out.is_empty() {
        out.push(0);
    }
    out
}

fn cmp_version_segments_desc(a: &[u64], b: &[u64]) -> std::cmp::Ordering {
    let max_len = a.len().max(b.len());
    for i in 0..max_len {
        let av = a.get(i).copied().unwrap_or(0);
        let bv = b.get(i).copied().unwrap_or(0);
        match bv.cmp(&av) {
            std::cmp::Ordering::Equal => continue,
            ord => return ord,
        }
    }
    std::cmp::Ordering::Equal
}

pub(super) fn find_windows_codex_desktop_bin_dirs(local_app_data: &Path) -> Vec<PathBuf> {
    let roots = [
        local_app_data
            .join("Programs")
            .join("OpenAI")
            .join("Codex")
            .join("bin"),
        local_app_data.join("OpenAI").join("Codex").join("bin"),
    ];
    let mut discovered: Vec<(u128, String, PathBuf)> = Vec::new();
    let mut seen = std::collections::HashSet::new();

    for root in &roots {
        let Ok(entries) = std::fs::read_dir(root) else {
            continue;
        };
        for entry in entries.flatten() {
            let sub_dir = entry.path();
            let Ok(meta) = std::fs::metadata(&sub_dir) else {
                continue;
            };
            if !meta.is_dir() {
                continue;
            }
            let key = sub_dir.to_string_lossy().to_ascii_lowercase();
            if !seen.insert(key) {
                continue;
            }
            let mtime_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis())
                .unwrap_or(0);
            let name = entry.file_name().to_string_lossy().into_owned();
            discovered.push((mtime_ms, name, sub_dir));
        }
    }

    discovered.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    discovered
        .into_iter()
        .take(MAX_WINDOWS_CODEX_BUILD_DIRS)
        .map(|(_, _, dir)| dir)
        .collect()
}

fn is_windows_codex_family_dir(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let rest = if let Some(r) = lower.strip_prefix("openai.codex_") {
        r
    } else if let Some(r) = lower.strip_prefix("openai.chatgpt-desktop_") {
        r
    } else {
        return false;
    };
    !rest.is_empty() && rest.chars().all(|c| c.is_ascii_alphanumeric())
}

fn parse_windows_codex_msix_package(name: &str) -> Option<(bool, Vec<u64>, String)> {
    let lower = name.to_ascii_lowercase();
    let (is_codex_app, rest) = if let Some(r) = lower.strip_prefix("openai.codex_") {
        (true, r)
    } else {
        let r = lower.strip_prefix("openai.chatgpt-desktop_")?;
        (false, r)
    };
    let (before_pub, pub_id) = rest.split_once("__")?;
    if pub_id.is_empty() || !pub_id.chars().all(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    let (ver_str, arch_str) = before_pub.split_once('_')?;
    let ver_parts: Vec<u64> = ver_str
        .split('.')
        .map(|p| p.parse::<u64>().ok())
        .collect::<Option<Vec<_>>>()?;
    if ver_parts.len() < 2 || ver_parts.len() > 4 {
        return None;
    }
    if arch_str.is_empty()
        || !arch_str
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return None;
    }
    Some((is_codex_app, ver_parts, arch_str.to_string()))
}

fn resolve_windows_host_arch_str() -> &'static str {
    let raw = std::env::var("PROCESSOR_ARCHITEW6432")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| std::env::var("PROCESSOR_ARCHITECTURE").ok())
        .unwrap_or_default();
    match raw.trim().to_ascii_lowercase().as_str() {
        "amd64" | "x86_64" => "x64",
        "arm64" | "aarch64" => "arm64",
        "x86" | "ia32" => "x86",
        _ => match std::env::consts::ARCH {
            "x86_64" => "x64",
            "aarch64" => "arm64",
            "x86" => "x86",
            other => other,
        },
    }
}

pub(super) fn find_windows_codex_msix_bin_dirs(
    local_app_data: Option<&Path>,
    program_files_roots: &[&Path],
) -> Vec<PathBuf> {
    let mut discovered_roots: std::collections::HashMap<String, (String, PathBuf)> =
        std::collections::HashMap::new();

    let mut record_pkg = |pkg_name: String, pkg_root: PathBuf| {
        if parse_windows_codex_msix_package(&pkg_name).is_none() {
            return;
        }
        let key = pkg_root.to_string_lossy().to_ascii_lowercase();
        discovered_roots.entry(key).or_insert((pkg_name, pkg_root));
    };

    // 1. Resolve alias symlinks under %LOCALAPPDATA%\Microsoft\WindowsApps\OpenAI.*
    if let Some(lad) = local_app_data {
        let local_winapps = lad.join("Microsoft").join("WindowsApps");
        if let Ok(families) = std::fs::read_dir(&local_winapps) {
            for family in families.flatten() {
                let family_name = family.file_name().to_string_lossy().into_owned();
                if !family.path().is_dir() || !is_windows_codex_family_dir(&family_name) {
                    continue;
                }
                let Ok(aliases) = std::fs::read_dir(family.path()) else {
                    continue;
                };
                for alias in aliases.flatten() {
                    let alias_name = alias.file_name().to_string_lossy().to_ascii_lowercase();
                    if !alias_name.ends_with(".exe") {
                        continue;
                    }
                    let Ok(target) = std::fs::read_link(alias.path()) else {
                        continue;
                    };
                    let resolved = if target.is_absolute() {
                        target
                    } else {
                        family.path().join(target)
                    };
                    let resolved_str = resolved.to_string_lossy();
                    let lower_str = resolved_str.to_ascii_lowercase();
                    if let Some(idx) = lower_str
                        .find("\\windowsapps\\")
                        .or_else(|| lower_str.find("/windowsapps/"))
                    {
                        let after = &resolved_str[idx + "\\windowsapps\\".len()..];
                        let pkg_name = after.split(['\\', '/']).next().unwrap_or("").to_string();
                        if !pkg_name.is_empty() {
                            let prefix = &resolved_str[..idx + "\\windowsapps\\".len()];
                            let pkg_root = PathBuf::from(format!("{}{}", prefix, pkg_name));
                            record_pkg(pkg_name, pkg_root);
                        }
                    }
                }
            }
        }
    }

    // 2. Scan readable WindowsApps package roots directly
    let mut apps_roots: Vec<PathBuf> = Vec::new();
    let mut seen_apps_roots = std::collections::HashSet::new();
    let mut add_apps_root = |p: PathBuf| {
        let key = p.to_string_lossy().to_ascii_lowercase();
        if seen_apps_roots.insert(key) {
            apps_roots.push(p);
        }
    };
    for pf in program_files_roots {
        add_apps_root(pf.join("WindowsApps"));
    }
    if let Some(lad) = local_app_data {
        add_apps_root(lad.join("Microsoft").join("WindowsApps"));
    }

    for apps_root in apps_roots {
        let Ok(entries) = std::fs::read_dir(&apps_root) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            record_pkg(name, path);
        }
    }

    if discovered_roots.is_empty() {
        return Vec::new();
    }

    let host_arch = resolve_windows_host_arch_str();
    let rank_arch = |arch: &str| -> u8 {
        if arch.eq_ignore_ascii_case(host_arch) {
            2
        } else if arch.eq_ignore_ascii_case("neutral") {
            1
        } else {
            0
        }
    };

    let mut parsed: Vec<(bool, Vec<u64>, u8, String, PathBuf)> = discovered_roots
        .into_values()
        .filter_map(|(name, root)| {
            let (is_codex_app, version, arch) = parse_windows_codex_msix_package(&name)?;
            Some((is_codex_app, version, rank_arch(&arch), name, root))
        })
        .collect();

    parsed.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| cmp_version_segments_desc(&a.1, &b.1))
            .then_with(|| b.2.cmp(&a.2))
            .then_with(|| b.3.cmp(&a.3))
    });

    let mut bin_dirs = Vec::new();
    let mut seen_bins = std::collections::HashSet::new();
    for (_, _, _, _, root) in parsed.into_iter().take(MAX_WINDOWS_CODEX_MSIX_PACKAGES) {
        let candidates = [
            root.join("app")
                .join("resources")
                .join("codex-cli")
                .join("bin"),
            root.join("app").join("resources"),
        ];
        for dir in candidates {
            let key = dir.to_string_lossy().to_ascii_lowercase();
            if seen_bins.contains(&key) {
                continue;
            }
            if dir.is_dir() {
                seen_bins.insert(key);
                bin_dirs.push(dir);
            }
        }
    }
    bin_dirs
}

pub(super) fn find_macos_claude_desktop_cli_dirs(home: &Path) -> Vec<PathBuf> {
    let claude_code_root = home
        .join("Library")
        .join("Application Support")
        .join("Claude")
        .join("claude-code");
    let Ok(version_entries) = std::fs::read_dir(&claude_code_root) else {
        return Vec::new();
    };
    #[allow(clippy::type_complexity)]
    let mut candidates: Vec<(Vec<u64>, String, Vec<u64>, String, PathBuf)> = Vec::new();
    let mut seen = std::collections::HashSet::new();

    for version_entry in version_entries.flatten() {
        let version_dir = version_entry.path();
        if !version_dir.is_dir() {
            continue;
        }
        let version_raw = version_entry.file_name().to_string_lossy().into_owned();
        let version_segs = parse_numeric_version_segments(&version_raw);

        let direct_macos = version_dir
            .join("claude.app")
            .join("Contents")
            .join("MacOS");
        if direct_macos.is_dir() && seen.insert(direct_macos.clone()) {
            candidates.push((
                version_segs.clone(),
                version_raw.clone(),
                vec![0],
                String::new(),
                direct_macos,
            ));
        }

        let Ok(build_entries) = std::fs::read_dir(&version_dir) else {
            continue;
        };
        for build_entry in build_entries.flatten() {
            let build_dir = build_entry.path();
            if !build_dir.is_dir() {
                continue;
            }
            let build_raw = build_entry.file_name().to_string_lossy().into_owned();
            if build_raw.eq_ignore_ascii_case("claude.app") {
                continue;
            }
            let macos_dir = build_dir.join("claude.app").join("Contents").join("MacOS");
            if macos_dir.is_dir() && seen.insert(macos_dir.clone()) {
                candidates.push((
                    version_segs.clone(),
                    version_raw.clone(),
                    parse_numeric_version_segments(&build_raw),
                    build_raw,
                    macos_dir,
                ));
            }
        }
    }

    candidates.sort_by(|a, b| {
        cmp_version_segments_desc(&a.0, &b.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| cmp_version_segments_desc(&a.2, &b.2))
            .then_with(|| b.3.cmp(&a.3))
    });

    candidates
        .into_iter()
        .take(MAX_MACOS_CLAUDE_DESKTOP_DIRS)
        .map(|(_, _, _, _, dir)| dir)
        .collect()
}
