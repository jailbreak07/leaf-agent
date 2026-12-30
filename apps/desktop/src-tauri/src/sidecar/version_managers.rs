use super::*;

pub(super) fn normalize_posix_abs_path(path: Option<&Path>) -> Option<PathBuf> {
    let raw = path?.to_string_lossy();
    let trimmed = raw.trim();
    if trimmed.is_empty() || !trimmed.starts_with('/') {
        return None;
    }
    let normalized = trimmed.trim_end_matches('/');
    if normalized.is_empty() {
        Some(PathBuf::from("/"))
    } else {
        Some(PathBuf::from(normalized))
    }
}

fn collect_versioned_bin_dirs(
    roots: &[PathBuf],
    relative_bin_parts: &[&str],
    limit: usize,
) -> Vec<PathBuf> {
    let mut results: Vec<PathBuf> = Vec::new();
    let mut seen_bins: HashSet<PathBuf> = HashSet::new();
    for root in roots {
        if results.len() >= limit {
            break;
        }
        let Ok(entries) = std::fs::read_dir(root) else {
            continue;
        };
        let mut candidates: Vec<((u64, u64, u64), String, PathBuf)> = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let mut bin_dir = entry.path();
            for part in relative_bin_parts {
                bin_dir.push(part);
            }
            if bin_dir.is_dir() {
                let ver = parse_nvm_version_tuple(&name).unwrap_or((0, 0, 0));
                candidates.push((ver, name, bin_dir));
            }
        }
        candidates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
        for (_, _, dir) in candidates {
            if results.len() >= limit {
                break;
            }
            if seen_bins.insert(dir.clone()) {
                results.push(dir);
            }
        }
    }
    results
}

pub(super) fn find_nvm_bin_dirs_with(
    home: Option<&Path>,
    nvm_dir: Option<&Path>,
    xdg_config_home: Option<&Path>,
) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    let mut seen_roots: HashSet<PathBuf> = HashSet::new();
    let mut push_root = |root: PathBuf| {
        if seen_roots.insert(root.clone()) {
            roots.push(root.join("versions").join("node"));
        }
    };
    if let Some(dir) = normalize_posix_abs_path(nvm_dir) {
        push_root(dir);
    }
    if let Some(xdg) = normalize_posix_abs_path(xdg_config_home) {
        push_root(xdg.join("nvm"));
    }
    if let Some(h) = home {
        push_root(h.join(".nvm"));
        push_root(h.join(".config").join("nvm"));
    }
    collect_versioned_bin_dirs(&roots, &["bin"], MAX_NVM_BIN_DIRS)
}

pub(super) fn find_fnm_versioned_bin_dirs_with(
    home: Option<&Path>,
    fnm_dir: Option<&Path>,
    xdg_data_home: Option<&Path>,
    is_macos: bool,
) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    let mut seen_roots: HashSet<PathBuf> = HashSet::new();
    let mut push_root = |root: PathBuf| {
        if seen_roots.insert(root.clone()) {
            roots.push(root.join("node-versions"));
        }
    };
    if let Some(dir) = normalize_posix_abs_path(fnm_dir) {
        push_root(dir);
    }
    if let Some(xdg) = normalize_posix_abs_path(xdg_data_home) {
        push_root(xdg.join("fnm"));
    }
    if let Some(h) = home {
        push_root(h.join(".local").join("share").join("fnm"));
        if is_macos {
            push_root(h.join("Library").join("Application Support").join("fnm"));
        }
        push_root(h.join(".fnm"));
    }
    collect_versioned_bin_dirs(
        &roots,
        &["installation", "bin"],
        MAX_VERSIONED_NODES_PER_MANAGER,
    )
}

pub(super) fn find_mise_node_bin_dirs_with(
    home: Option<&Path>,
    mise_data_dir: Option<&Path>,
    xdg_data_home: Option<&Path>,
) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    let mut seen_roots: HashSet<PathBuf> = HashSet::new();
    let mut push_root = |root: PathBuf| {
        if seen_roots.insert(root.clone()) {
            roots.push(root.join("installs").join("node"));
        }
    };
    if let Some(dir) = normalize_posix_abs_path(mise_data_dir) {
        push_root(dir);
    }
    if let Some(xdg) = normalize_posix_abs_path(xdg_data_home) {
        push_root(xdg.join("mise"));
    }
    if let Some(h) = home {
        push_root(h.join(".local").join("share").join("mise"));
    }
    collect_versioned_bin_dirs(&roots, &["bin"], MAX_VERSIONED_NODES_PER_MANAGER)
}

pub(super) fn find_asdf_nodejs_bin_dirs_with(
    home: Option<&Path>,
    asdf_data_dir: Option<&Path>,
    asdf_dir: Option<&Path>,
) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    let mut seen_roots: HashSet<PathBuf> = HashSet::new();
    let mut push_root = |root: PathBuf| {
        if seen_roots.insert(root.clone()) {
            roots.push(root.join("installs").join("nodejs"));
        }
    };
    if let Some(dir) = normalize_posix_abs_path(asdf_data_dir) {
        push_root(dir);
    }
    if let Some(dir) = normalize_posix_abs_path(asdf_dir) {
        push_root(dir);
    }
    if let Some(h) = home {
        push_root(h.join(".asdf"));
    }
    collect_versioned_bin_dirs(&roots, &["bin"], MAX_VERSIONED_NODES_PER_MANAGER)
}

fn is_windows_or_posix_abs_path(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    raw.starts_with('/')
        || raw.starts_with(r"\\")
        || (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/'))
}

fn collect_windows_versioned_dirs(
    candidate_roots: &[PathBuf],
    container_parts: &[&str],
    tail_variants: &[&[&str]],
    limit: usize,
) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    let mut seen_roots: HashSet<String> = HashSet::new();
    for cand in candidate_roots {
        let raw = cand.to_string_lossy();
        let trimmed = raw.trim();
        if trimmed.is_empty() || !is_windows_or_posix_abs_path(trimmed) {
            continue;
        }
        let key = trimmed
            .trim_end_matches(['\\', '/'])
            .replace('/', "\\")
            .to_ascii_lowercase();
        if seen_roots.insert(key) {
            roots.push(PathBuf::from(trimmed));
        }
    }

    let mut results: Vec<PathBuf> = Vec::new();
    let mut seen_bins: HashSet<String> = HashSet::new();
    for root in roots {
        if results.len() >= limit {
            break;
        }
        let mut container = root;
        for part in container_parts {
            container.push(part);
        }
        let Ok(entries) = std::fs::read_dir(&container) else {
            continue;
        };
        #[allow(clippy::type_complexity)]
        let mut candidates: Vec<((u64, u64, u64), String, Vec<PathBuf>)> = Vec::new();
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if !ft.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let mut matched: Vec<PathBuf> = Vec::new();
            for tail in tail_variants {
                let mut dir = entry.path();
                for seg in *tail {
                    dir.push(seg);
                }
                if dir.is_dir() {
                    matched.push(dir);
                }
            }
            if !matched.is_empty() {
                let ver = parse_nvm_version_tuple(&name).unwrap_or((0, 0, 0));
                candidates.push((ver, name, matched));
            }
        }
        candidates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
        for (_, _, dirs) in candidates {
            for dir in dirs {
                if results.len() >= limit {
                    break;
                }
                let key = dir
                    .to_string_lossy()
                    .trim_end_matches(['\\', '/'])
                    .replace('/', "\\")
                    .to_ascii_lowercase();
                if seen_bins.insert(key) {
                    results.push(dir);
                }
            }
            if results.len() >= limit {
                break;
            }
        }
    }
    results
}

pub(super) fn find_windows_fnm_versioned_bin_dirs(
    fnm_dir: Option<&Path>,
    app_data: Option<&Path>,
    local_app_data: Option<&Path>,
    user_profile: Option<&Path>,
) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Some(d) = fnm_dir {
        roots.push(d.to_path_buf());
    }
    if let Some(ad) = app_data {
        roots.push(ad.join("fnm"));
    }
    if let Some(lad) = local_app_data {
        roots.push(lad.join("fnm"));
    }
    if let Some(home) = user_profile {
        roots.push(home.join(".fnm"));
    }
    collect_windows_versioned_dirs(
        &roots,
        &["node-versions"],
        &[&["installation"]],
        MAX_VERSIONED_NODES_PER_MANAGER,
    )
}

pub(super) fn find_windows_mise_node_bin_dirs(
    mise_data_dir: Option<&Path>,
    local_app_data: Option<&Path>,
) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Some(d) = mise_data_dir {
        roots.push(d.to_path_buf());
    }
    if let Some(lad) = local_app_data {
        roots.push(lad.join("mise"));
    }
    collect_windows_versioned_dirs(
        &roots,
        &["installs", "node"],
        &[&["bin"], &[]],
        MAX_VERSIONED_NODES_PER_MANAGER,
    )
}
