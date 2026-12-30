use super::*;

pub(super) fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub(crate) fn parse_nvm_version_tuple(dir_name: &str) -> Option<(u64, u64, u64)> {
    let trimmed = dir_name.strip_prefix('v').unwrap_or(dir_name);
    let mut parts = trimmed.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts
        .next()
        .unwrap_or("0")
        .split(|c: char| !c.is_ascii_digit())
        .next()
        .unwrap_or("0")
        .parse::<u64>()
        .ok()?;
    Some((major, minor, patch))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum NodeCandidateProbe {
    Version {
        raw: String,
        major: u64,
        minor: u64,
        patch: u64,
    },
    Failed {
        reason: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProbedNodeCandidate {
    pub binary: String,
    pub probe: NodeCandidateProbe,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum NodeRuntimeSource {
    Bundled,
    System,
}

impl NodeRuntimeSource {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Bundled => "bundled",
            Self::System => "system",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum NodeRuntimeResolution {
    Ready {
        binary: String,
        version: String,
        source: NodeRuntimeSource,
        probed: Vec<ProbedNodeCandidate>,
    },
    TooOld {
        binary: String,
        version: String,
        probed: Vec<ProbedNodeCandidate>,
    },
    Missing {
        binary: String,
        detail: String,
        probed: Vec<ProbedNodeCandidate>,
    },
}

fn bundled_node_relative_path(is_windows: bool) -> PathBuf {
    if is_windows {
        PathBuf::from("node").join("node.exe")
    } else {
        PathBuf::from("node").join("bin").join("node")
    }
}

pub(crate) fn collect_bundled_node_candidates_for(
    resource_dir: Option<&Path>,
    exe_dir: Option<&Path>,
    explicit_runtime_root: Option<&Path>,
    manifest_dir: Option<&Path>,
    is_windows: bool,
) -> Vec<String> {
    let rel = bundled_node_relative_path(is_windows);
    let mut raw_candidates: Vec<PathBuf> = Vec::new();

    if let Some(explicit_root) = explicit_runtime_root {
        raw_candidates.push(explicit_root.join(&rel));
    }

    if let Some(res_dir) = resource_dir {
        let clean_res = crate::strip_windows_verbatim_prefix(res_dir.to_path_buf());
        raw_candidates.push(clean_res.join("resources").join("runtime").join(&rel));
        raw_candidates.push(clean_res.join("runtime").join(&rel));
    }

    if let Some(dir) = exe_dir {
        let clean_dir = crate::strip_windows_verbatim_prefix(dir.to_path_buf());
        raw_candidates.push(clean_dir.join("resources").join("runtime").join(&rel));
        raw_candidates.push(clean_dir.join("runtime").join(&rel));
        raw_candidates.push(
            clean_dir
                .join("..")
                .join("Resources")
                .join("resources")
                .join("runtime")
                .join(&rel),
        );
        raw_candidates.push(
            clean_dir
                .join("..")
                .join("Resources")
                .join("runtime")
                .join(&rel),
        );
        raw_candidates.push(
            clean_dir
                .join("..")
                .join("lib")
                .join("Leaf Agent")
                .join("resources")
                .join("runtime")
                .join(&rel),
        );
        raw_candidates.push(
            clean_dir
                .join("..")
                .join("lib")
                .join("Leaf Agent")
                .join("runtime")
                .join(&rel),
        );
        raw_candidates.push(
            clean_dir
                .join("..")
                .join("lib")
                .join("leaf-desktop")
                .join("resources")
                .join("runtime")
                .join(&rel),
        );
        raw_candidates.push(
            clean_dir
                .join("..")
                .join("lib")
                .join("leaf-desktop")
                .join("runtime")
                .join(&rel),
        );
    }

    if let Some(mdir) = manifest_dir {
        raw_candidates.push(mdir.join("resources").join("runtime").join(&rel));
    }

    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for cand in raw_candidates {
        if !is_executable_file(&cand) {
            continue;
        }
        let s = cand.to_string_lossy().into_owned();
        #[cfg(not(target_os = "windows"))]
        let dedup_key = if is_windows {
            normalize_windows_seed_path(&s).to_ascii_lowercase()
        } else {
            normalize_posix_path_lexically(&cand)
                .to_string_lossy()
                .into_owned()
        };
        #[cfg(target_os = "windows")]
        let dedup_key = if is_windows {
            normalize_windows_seed_path(&s).to_ascii_lowercase()
        } else {
            s.clone()
        };
        if seen.insert(dedup_key) {
            out.push(s);
        }
    }
    out
}

pub(crate) fn collect_bundled_node_candidates(resource_dir: Option<&Path>) -> Vec<String> {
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
        .and_then(|p| p.parent().map(Path::to_path_buf));
    #[cfg(any(debug_assertions, test))]
    let manifest_dir: Option<PathBuf> = Some(PathBuf::from(env!("CARGO_MANIFEST_DIR")));
    #[cfg(not(any(debug_assertions, test)))]
    let manifest_dir: Option<PathBuf> = None;

    collect_bundled_node_candidates_for(
        resource_dir,
        exe_dir.as_deref(),
        explicit_runtime_root.as_deref(),
        manifest_dir.as_deref(),
        cfg!(target_os = "windows"),
    )
}

fn collect_versioned_node_bins(
    root_dir: &Path,
    relative_bin_parts: &[&str],
    bin_name: &str,
) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(root_dir) else {
        return Vec::new();
    };
    let mut found: Vec<((u64, u64, u64), String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let mut cand = entry.path();
        for part in relative_bin_parts {
            cand.push(part);
        }
        cand.push(bin_name);
        if is_executable_file(&cand) {
            let ver = parse_nvm_version_tuple(&name).unwrap_or((0, 0, 0));
            found.push((ver, name, cand));
        }
    }
    found.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    found.truncate(MAX_VERSIONED_NODES_PER_MANAGER);
    found.into_iter().map(|(_, _, p)| p).collect()
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn collect_node_binary_candidates_for(
    explicit_env: Option<&str>,
    path_env: Option<&str>,
    home_dir: Option<&Path>,
    well_known_system_paths: &[&Path],
    local_app_data: Option<&Path>,
    app_data: Option<&Path>,
    nvm_symlink: Option<&Path>,
    is_windows: bool,
) -> Vec<String> {
    // 1. Explicit override (LEAF_NODE_BIN, or LEAF_DESKTOP_NODE_BIN in debug/test):
    //    Honor strictly as the sole candidate so a misconfigured override fails clearly
    //    with `node_too_old` / `node_missing` instead of silently bypassing user intent.
    if let Some(explicit) = explicit_env.map(str::trim).filter(|s| !s.is_empty()) {
        return vec![explicit.to_string()];
    }

    let mut candidates: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut push_unique = |cand: String| {
        let trimmed = cand.trim();
        if trimmed.is_empty() {
            return;
        }
        #[cfg(not(target_os = "windows"))]
        let dedup_key = if is_windows {
            normalize_windows_seed_path(trimmed).to_ascii_lowercase()
        } else {
            normalize_posix_path_lexically(Path::new(trimmed))
                .to_string_lossy()
                .into_owned()
        };
        #[cfg(target_os = "windows")]
        let dedup_key = if is_windows {
            normalize_windows_seed_path(trimmed).to_ascii_lowercase()
        } else {
            trimmed.to_string()
        };
        if seen.insert(dedup_key) {
            candidates.push(trimmed.to_string());
        }
    };

    let bin_name = if is_windows { "node.exe" } else { "node" };

    // 2. All PATH entries in order
    if let Some(path_val) = path_env {
        let dirs: Vec<PathBuf> = if is_windows == cfg!(target_os = "windows") {
            std::env::split_paths(path_val).collect()
        } else {
            let sep = if is_windows { ';' } else { ':' };
            path_val
                .split(sep)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .collect()
        };
        for dir in dirs {
            if dir.as_os_str().is_empty() {
                continue;
            }
            let cand = dir.join(bin_name);
            if is_executable_file(&cand) {
                push_unique(cand.to_string_lossy().into_owned());
            }
        }
    }

    // 3. Well-known system paths (Homebrew node@24, /opt/homebrew/bin/node, /usr/local/bin/node, /snap/bin/node, Windows Program Files)
    for sys_cand in well_known_system_paths {
        if is_executable_file(sys_cand) {
            push_unique(sys_cand.to_string_lossy().into_owned());
        }
    }

    // 4. User version managers (Volta, fnm, nvm, mise, asdf)
    if let Some(home) = home_dir {
        let primary_user_candidates = [
            home.join(".volta").join("bin").join(bin_name),
            home.join(".local")
                .join("share")
                .join("fnm")
                .join("aliases")
                .join("default")
                .join("bin")
                .join(bin_name),
            home.join("Library")
                .join("Application Support")
                .join("fnm")
                .join("aliases")
                .join("default")
                .join("bin")
                .join(bin_name),
            home.join(".fnm").join("current").join("bin").join(bin_name),
        ];
        for cand in primary_user_candidates {
            if is_executable_file(&cand) {
                push_unique(cand.to_string_lossy().into_owned());
            }
        }

        // Volta installed images (fallback if Volta shim pins an older default)
        let volta_images = home.join(".volta").join("tools").join("image").join("node");
        let volta_rel: &[&str] = if is_windows { &[] } else { &["bin"] };
        for cand in collect_versioned_node_bins(&volta_images, volta_rel, bin_name) {
            push_unique(cand.to_string_lossy().into_owned());
        }

        // fnm installed versions across XDG, macOS Application Support, and legacy ~/.fnm
        let fnm_roots = [
            home.join(".local").join("share").join("fnm"),
            home.join("Library").join("Application Support").join("fnm"),
            home.join(".fnm"),
        ];
        let fnm_rel: &[&str] = if is_windows {
            &["installation"]
        } else {
            &["installation", "bin"]
        };
        for fnm_root in fnm_roots {
            for cand in
                collect_versioned_node_bins(&fnm_root.join("node-versions"), fnm_rel, bin_name)
            {
                push_unique(cand.to_string_lossy().into_owned());
            }
        }

        // nvm installed versions (descending semver across ~/.nvm and ~/.config/nvm)
        for nvm_versions_dir in [
            home.join(".nvm").join("versions").join("node"),
            home.join(".config")
                .join("nvm")
                .join("versions")
                .join("node"),
        ] {
            for cand in collect_versioned_node_bins(&nvm_versions_dir, &["bin"], bin_name) {
                push_unique(cand.to_string_lossy().into_owned());
            }
        }

        // mise (shims + versioned installs)
        let mise_shim = home
            .join(".local")
            .join("share")
            .join("mise")
            .join("shims")
            .join(bin_name);
        if is_executable_file(&mise_shim) {
            push_unique(mise_shim.to_string_lossy().into_owned());
        }
        let mise_installs = home
            .join(".local")
            .join("share")
            .join("mise")
            .join("installs")
            .join("node");
        for cand in collect_versioned_node_bins(&mise_installs, &["bin"], bin_name) {
            push_unique(cand.to_string_lossy().into_owned());
        }

        // asdf (shims + versioned installs)
        let asdf_shim = home.join(".asdf").join("shims").join(bin_name);
        if is_executable_file(&asdf_shim) {
            push_unique(asdf_shim.to_string_lossy().into_owned());
        }
        let asdf_installs = home.join(".asdf").join("installs").join("nodejs");
        for cand in collect_versioned_node_bins(&asdf_installs, &["bin"], bin_name) {
            push_unique(cand.to_string_lossy().into_owned());
        }
    }

    // 5. Standard Windows user-scope install locations
    if is_windows {
        if let Some(lad) = local_app_data {
            for cand in [
                lad.join("Programs").join("nodejs").join(bin_name),
                lad.join("Volta").join("bin").join(bin_name),
                lad.join("fnm")
                    .join("aliases")
                    .join("default")
                    .join(bin_name),
                lad.join("mise").join("shims").join(bin_name),
            ] {
                if is_executable_file(&cand) {
                    push_unique(cand.to_string_lossy().into_owned());
                }
            }
            for cand in collect_versioned_node_bins(
                &lad.join("Volta").join("tools").join("image").join("node"),
                &[],
                bin_name,
            ) {
                push_unique(cand.to_string_lossy().into_owned());
            }
            for cand in collect_versioned_node_bins(
                &lad.join("fnm").join("node-versions"),
                &["installation"],
                bin_name,
            ) {
                push_unique(cand.to_string_lossy().into_owned());
            }
            for cand in collect_versioned_node_bins(
                &lad.join("mise").join("installs").join("node"),
                &[],
                bin_name,
            ) {
                push_unique(cand.to_string_lossy().into_owned());
            }
        }
        if let Some(ad) = app_data {
            let fnm_default = ad
                .join("fnm")
                .join("aliases")
                .join("default")
                .join(bin_name);
            if is_executable_file(&fnm_default) {
                push_unique(fnm_default.to_string_lossy().into_owned());
            }
            for cand in collect_versioned_node_bins(
                &ad.join("fnm").join("node-versions"),
                &["installation"],
                bin_name,
            ) {
                push_unique(cand.to_string_lossy().into_owned());
            }
            for cand in collect_versioned_node_bins(&ad.join("nvm"), &[], bin_name) {
                push_unique(cand.to_string_lossy().into_owned());
            }
        }
        if let Some(nvm_sym) = nvm_symlink {
            let cand = nvm_sym.join(bin_name);
            if is_executable_file(&cand) {
                push_unique(cand.to_string_lossy().into_owned());
            }
        }
        let default_nvm4w = Path::new(r"C:\nvm4w\nodejs").join(bin_name);
        if is_executable_file(&default_nvm4w) {
            push_unique(default_nvm4w.to_string_lossy().into_owned());
        }
    }

    candidates.truncate(MAX_NODE_CANDIDATES_TO_PROBE);
    candidates
}

pub(crate) fn format_probed_node_candidates(probed: &[ProbedNodeCandidate]) -> String {
    if probed.is_empty() {
        return "none".to_string();
    }
    probed
        .iter()
        .map(|item| match &item.probe {
            NodeCandidateProbe::Version { raw, .. } => format!("{} ({raw})", item.binary),
            NodeCandidateProbe::Failed { reason } => format!("{} ({reason})", item.binary),
        })
        .collect::<Vec<_>>()
        .join(", ")
}

pub(crate) async fn probe_node_binary_version(node_bin: &str) -> NodeCandidateProbe {
    let mut cmd = Command::new(node_bin);
    cmd.arg("-v")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let output = match timeout(Duration::from_millis(NODE_PROBE_TIMEOUT_MS), cmd.output()).await {
        Ok(Ok(out)) => out,
        Ok(Err(err)) => {
            return NodeCandidateProbe::Failed {
                reason: format!("exec error: {err}"),
            };
        }
        Err(_) => {
            return NodeCandidateProbe::Failed {
                reason: format!("timed out after {NODE_PROBE_TIMEOUT_MS}ms"),
            };
        }
    };

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let reason = if stderr.is_empty() {
            format!("exit {}", output.status)
        } else {
            format!("exit {}: {stderr}", output.status)
        };
        return NodeCandidateProbe::Failed { reason };
    }

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let Some((major, minor, patch)) = parse_node_version_output(&stdout) else {
        return NodeCandidateProbe::Failed {
            reason: format!("unparseable version output: {stdout}"),
        };
    };

    NodeCandidateProbe::Version {
        raw: stdout,
        major,
        minor,
        patch,
    }
}

pub(crate) async fn select_node_runtime_with_bundled<F, Fut>(
    bundled_candidates: &[String],
    system_candidates: impl FnOnce() -> Vec<String>,
    mut probe_fn: F,
) -> NodeRuntimeResolution
where
    F: FnMut(&str) -> Fut,
    Fut: std::future::Future<Output = NodeCandidateProbe>,
{
    // Avoid scanning PATH and user version managers when packaged Node works.
    let ordered = bundled_candidates
        .iter()
        .cloned()
        .map(|bin| (bin, NodeRuntimeSource::Bundled))
        .chain(
            std::iter::once_with(system_candidates)
                .flatten()
                .map(|bin| (bin, NodeRuntimeSource::System)),
        );

    let mut probed = Vec::new();
    let mut best_old: Option<((u64, u64, u64), String, String)> = None;
    let mut seen: HashSet<String> = HashSet::new();

    for (cand, source) in ordered {
        if !seen.insert(cand.clone()) {
            continue;
        }
        let probe = probe_fn(&cand).await;
        match probe {
            NodeCandidateProbe::Version {
                raw,
                major,
                minor,
                patch,
            } => {
                let tuple = (major, minor, patch);
                if tuple >= MIN_NODE_VERSION {
                    let version = raw.clone();
                    probed.push(ProbedNodeCandidate {
                        binary: cand.clone(),
                        probe: NodeCandidateProbe::Version {
                            raw,
                            major,
                            minor,
                            patch,
                        },
                    });
                    return NodeRuntimeResolution::Ready {
                        binary: cand,
                        version,
                        source,
                        probed,
                    };
                }
                let replace = match &best_old {
                    None => true,
                    Some((prev_tuple, _, _)) => tuple > *prev_tuple,
                };
                if replace {
                    best_old = Some((tuple, cand.clone(), raw.clone()));
                }
                probed.push(ProbedNodeCandidate {
                    binary: cand,
                    probe: NodeCandidateProbe::Version {
                        raw,
                        major,
                        minor,
                        patch,
                    },
                });
            }
            NodeCandidateProbe::Failed { reason } => {
                probed.push(ProbedNodeCandidate {
                    binary: cand,
                    probe: NodeCandidateProbe::Failed { reason },
                });
            }
        }
    }

    if probed.is_empty() {
        return NodeRuntimeResolution::Missing {
            binary: "node".to_string(),
            detail: "未找到任何可执行 Node.js".to_string(),
            probed: Vec::new(),
        };
    }

    if let Some((_, binary, version)) = best_old {
        return NodeRuntimeResolution::TooOld {
            binary,
            version,
            probed,
        };
    }

    let detail = format!("已探测：{}", format_probed_node_candidates(&probed));
    NodeRuntimeResolution::Missing {
        binary: probed[0].binary.clone(),
        detail,
        probed,
    }
}
