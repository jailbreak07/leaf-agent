use super::*;

pub fn parse_local_runtime_pid_file(contents: &str) -> Option<LocalRuntimePidRecord> {
    let trimmed = contents.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed: LocalRuntimePidRecord = serde_json::from_str(trimmed).ok()?;
    if parsed.desktop_pid <= 1 || parsed.runtime_pid <= 1 {
        return None;
    }
    Some(parsed)
}

pub fn write_local_runtime_pid_file(
    pid_path: &Path,
    record: &LocalRuntimePidRecord,
) -> std::io::Result<()> {
    let payload = serde_json::to_string_pretty(record)
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
    write_private_state_file(pid_path, &format!("{payload}\n"))
}

pub fn remove_local_runtime_pid_file_if_matches(
    pid_path: &Path,
    expected_runtime_pid: Option<u32>,
) {
    let Ok(contents) = std::fs::read_to_string(pid_path) else {
        return;
    };
    let should_remove = match expected_runtime_pid {
        None => true,
        Some(target) => match parse_local_runtime_pid_file(&contents) {
            Some(rec) => rec.runtime_pid == target,
            None => true,
        },
    };
    if should_remove {
        let _ = std::fs::remove_file(pid_path);
    }
}

fn is_leaf_entry_token(token: &str) -> bool {
    let cleaned = token.trim().trim_matches('"').trim_matches('\'');
    let normalized = cleaned.replace('\\', "/");
    normalized == "desktop-runtime.mjs"
        || normalized.ends_with("/desktop-runtime.mjs")
        || normalized == "leaf.mjs"
        || normalized.ends_with("/leaf.mjs")
        || normalized == "packages/cli/dist/leaf.js"
        || normalized.ends_with("/packages/cli/dist/leaf.js")
}

pub(crate) fn is_node_executable_token(token: &str) -> bool {
    let cleaned = token.trim().trim_matches('"').trim_matches('\'');
    let normalized = cleaned.replace('\\', "/");
    let basename = normalized.rsplit('/').next().unwrap_or("");
    matches!(
        basename.to_ascii_lowercase().as_str(),
        "node" | "nodejs" | "node.exe"
    )
}

pub(crate) fn has_flag_value(tokens: &[&str], flag: &str, expected: &str) -> bool {
    let inline_form = format!("{flag}={expected}");
    for (idx, tok) in tokens.iter().enumerate() {
        if *tok == inline_form {
            return true;
        }
        if *tok == flag && tokens.get(idx + 1).copied() == Some(expected) {
            return true;
        }
    }
    false
}

pub(crate) fn normalize_path_for_compare(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"').trim_matches('\'');
    let replaced = trimmed.replace('\\', "/");
    if replaced.len() > 1 {
        replaced.trim_end_matches('/').to_string()
    } else {
        replaced
    }
}

/// Extracts a specific environment variable value from Linux `/proc/<pid>/environ` bytes
/// (NUL-separated `KEY=VALUE` entries).
pub fn extract_proc_environ_var(environ_bytes: &[u8], key: &str) -> Option<String> {
    let prefix = format!("{key}=");
    for entry in environ_bytes.split(|b| *b == 0) {
        if entry.is_empty() {
            continue;
        }
        let text = String::from_utf8_lossy(entry);
        if let Some(value) = text.strip_prefix(&prefix) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

/// Extracts the entry script token from a strictly verified Leaf Agent local inline
/// runtime command line (`node .../desktop-runtime.mjs up --mode local --process-model inline ...`).
pub fn extract_verified_leaf_runtime_entry_script(cmdline: &str) -> Option<String> {
    let trimmed = cmdline.trim();
    if trimmed.is_empty() {
        return None;
    }

    // Linux `/proc/<pid>/cmdline` format: NUL-separated exact argv tokens.
    if cmdline.contains('\0') {
        let tokens: Vec<&str> = cmdline.split('\0').filter(|s| !s.is_empty()).collect();
        if tokens.len() < 3 {
            return None;
        }
        if !is_node_executable_token(tokens[0]) {
            return None;
        }
        if !is_leaf_entry_token(tokens[1]) {
            return None;
        }
        if tokens[2] != "up" {
            return None;
        }
        let flags = &tokens[3..];
        if has_flag_value(flags, "--mode", "local")
            && has_flag_value(flags, "--process-model", "inline")
        {
            return Some(tokens[1].to_string());
        }
        return None;
    }

    // macOS / BSD `ps -ww -p <pid> -o command=` format: space-joined argv (paths may contain spaces).
    let (prefix, tail) = trimmed.split_once(" up ")?;
    let prefix_trimmed = prefix.trim();
    let script_part = if let Some(rest) = prefix_trimmed.strip_prefix("node ") {
        rest.trim()
    } else if let Some(rest) = prefix_trimmed.strip_prefix("nodejs ") {
        rest.trim()
    } else if let Some(idx) = prefix_trimmed.find("/node ") {
        let before_node = &prefix_trimmed[..idx];
        if !before_node.starts_with('/') || before_node.contains(" -") {
            return None;
        }
        prefix_trimmed[idx + "/node ".len()..].trim()
    } else {
        let idx = prefix_trimmed.find("/nodejs ")?;
        let before_node = &prefix_trimmed[..idx];
        if !before_node.starts_with('/') || before_node.contains(" -") {
            return None;
        }
        prefix_trimmed[idx + "/nodejs ".len()..].trim()
    };

    if !is_leaf_entry_token(script_part) {
        return None;
    }

    let tail_tokens: Vec<&str> = tail.split_whitespace().collect();
    if has_flag_value(&tail_tokens, "--mode", "local")
        && has_flag_value(&tail_tokens, "--process-model", "inline")
    {
        Some(script_part.to_string())
    } else {
        None
    }
}

/// Keep the complete mount parent and bundled entry. Only the mount UUID
/// may vary, and only for the two packaged Leaf entry points.
#[cfg(any(target_os = "macos", test))]
pub(super) fn translocated_entry(path: &str) -> Option<(&str, &str)> {
    let path = path.strip_prefix("/private").unwrap_or(path);
    let (parent, mounted) = path
        .strip_prefix("/var/folders/")?
        .split_once("/AppTranslocation/")?;
    let parts: Vec<_> = parent.split('/').collect();
    if !matches!(parts.as_slice(), [_, _, "T"])
        || parts
            .iter()
            .any(|p| p.is_empty() || !p.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'))
    {
        return None;
    }
    let (uuid, suffix) = mounted.split_once('/')?;
    if uuid.len() != 36
        || !uuid.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
    {
        return None;
    }
    let entry = suffix.strip_prefix("d/Leaf Agent.app/Contents/Resources/resources/runtime/")?;
    matches!(
        entry,
        "bin/desktop-runtime.mjs" | "bin/leaf.mjs" | "packages/cli/dist/leaf.js"
    )
    .then_some((parent, entry))
}

/// ps flattens argv and cannot prove the data directory. For a changed
/// mount require independent kernel argv and environment from one snapshot.
#[cfg(any(target_os = "macos", test))]
pub(super) fn translocated_snapshot_matches(bytes: &[u8], live: &str, data_dir: &str) -> bool {
    let Some(count) = bytes.get(..4) else {
        return false;
    };
    let argc = i32::from_ne_bytes(count.try_into().unwrap());
    if !(3..=128).contains(&argc) {
        return false;
    }
    // KERN_PROCARGS2: argc, executable path, NUL padding, argv, environment.
    let rest = &bytes[4..];
    let Some(end) = rest.iter().position(|&b| b == 0) else {
        return false;
    };
    let rest = &rest[end..];
    let Some(start) = rest.iter().position(|&b| b != 0) else {
        return false;
    };
    let args = &rest[start..];
    let Some((end, _)) = args
        .iter()
        .enumerate()
        .filter(|(_, b)| **b == 0)
        .nth(argc as usize - 1)
    else {
        return false;
    };
    let Ok(cmd) = std::str::from_utf8(&args[..=end]) else {
        return false;
    };
    extract_verified_leaf_runtime_entry_script(cmd).as_deref() == Some(live)
        && extract_proc_environ_var(&args[end + 1..], "LEAF_DATA_DIR").as_deref() == Some(data_dir)
}

#[cfg(target_os = "macos")]
fn verified_translocation(record: &LocalRuntimePidRecord, live: &str) -> bool {
    extern "C" {
        fn getpgid(pid: i32) -> i32;
        fn sysctl(
            name: *mut i32,
            len: u32,
            out: *mut u8,
            size: *mut usize,
            new: *mut u8,
            new_len: usize,
        ) -> i32;
    }
    let Some(identity) = translocated_entry(live) else {
        return false;
    };
    let Ok(pid) = i32::try_from(record.runtime_pid) else {
        return false;
    };
    if pid <= 1
        || record.pgid != record.runtime_pid
        || translocated_entry(&record.entry_script) != Some(identity)
        || unsafe { getpgid(pid) } != pid
    {
        return false;
    }
    const CTL_KERN: i32 = 1;
    const KERN_PROCARGS2: i32 = 49;
    let mut mib = [CTL_KERN, KERN_PROCARGS2, pid];
    let mut bytes = vec![0u8; 1024 * 1024];
    let mut size = bytes.len();
    // SAFETY: three MIB components, writable bounded buffer, read-only query.
    let rc = unsafe {
        sysctl(
            mib.as_mut_ptr(),
            3,
            bytes.as_mut_ptr(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    rc == 0
        && size <= bytes.len()
        && translocated_snapshot_matches(&bytes[..size], live, &record.data_dir)
}

/// Strictly verifies that a live process matches the persisted PID record's `entry_script`,
/// the current `expected_data_dir`, and (when available via `/proc/<pid>/environ`) the
/// live process's `LEAF_DATA_DIR` environment variable.
pub fn is_verified_stale_leaf_runtime_match(
    record: &LocalRuntimePidRecord,
    expected_data_dir: &Path,
    live_cmdline: &str,
    live_leaf_data_dir_env: Option<&str>,
) -> bool {
    let Some(live_entry) = extract_verified_leaf_runtime_entry_script(live_cmdline) else {
        return false;
    };
    if record.entry_script.trim().is_empty() || record.data_dir.trim().is_empty() {
        return false;
    }
    if normalize_path_for_compare(&live_entry) != normalize_path_for_compare(&record.entry_script) {
        #[cfg(target_os = "macos")]
        if !verified_translocation(record, &live_entry) {
            return false;
        }
        #[cfg(not(target_os = "macos"))]
        return false;
    }
    let expected_dir = normalize_path_for_compare(&expected_data_dir.to_string_lossy());
    if expected_dir.is_empty() || normalize_path_for_compare(&record.data_dir) != expected_dir {
        return false;
    }
    if let Some(env_dir) = live_leaf_data_dir_env {
        if normalize_path_for_compare(env_dir) != expected_dir {
            return false;
        }
    }
    true
}
