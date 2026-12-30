use super::*;

#[cfg(any(target_os = "macos", target_os = "linux", test))]
/// Environment variables that must never cross the GUI shell boundary.  All other valid
/// developer variables are inherited so tools such as Cargo, Codex, proxies and custom CA files
/// behave exactly as they do in the user's login shell.  Runtime-owned `LEAF_*` socket/database
/// paths are excluded below to prevent a shell profile from redirecting the desktop IPC stack.
const GUI_LOGIN_SHELL_ENV_DENYLIST: &[&str] = &[
    "NODE_OPTIONS",
    "LD_PRELOAD",
    "LD_AUDIT",
    "LD_LIBRARY_PATH",
    "LEAF_SHELL_PATH_PROBE",
    "LEAF_ENV_HYDRATED",
    "LEAF_LOGIN_SHELL_HYDRATED",
];

#[cfg(any(target_os = "macos", target_os = "linux", test))]
// Keep this in lockstep with packages/node/src/scan/shell-env.ts. These values
// describe the shell session that performed the probe, rather than stable user
// configuration that should be copied into the desktop process.
const GUI_LOGIN_SHELL_ENV_VOLATILE_EXACT: &[&str] = &[
    "PWD",
    "OLDPWD",
    "SHLVL",
    "PS1",
    "PS2",
    "PS3",
    "PS4",
    "PROMPT",
    "PROMPT2",
    "RPROMPT",
    "RPS1",
    "_",
    "IFS",
    "RANDOM",
    "LINENO",
    "SECONDS",
    "EPOCHSECONDS",
    "EPOCHREALTIME",
    "HISTCMD",
    "HISTFILE",
    "HISTSIZE",
    "SAVEHIST",
    "TERM_SESSION_ID",
    "TERM_PROGRAM",
    "TERM_PROGRAM_VERSION",
    "SHELL_SESSION_ID",
    "APPLE_PUBSUB_SOCKET_RENDER",
    "SECURITYSESSIONID",
    "COMMAND_MODE",
    "XPC_FLAGS",
    "XPC_SERVICE_NAME",
    "__CF_USER_TEXT_ENCODING",
    "__CFBUNDLEIDENTIFIER",
    "LS_COLORS",
    "LSCOLORS",
    "GREP_OPTIONS",
    "LEAF_SHELL_PATH_PROBE",
    "LEAF_ENV_HYDRATED",
    "ELECTRON_RUN_AS_NODE",
    "NODE_CHANNEL_FD",
    "NODE_CHANNEL_SERIALIZATION_MODE",
    "TMUX",
    "STY",
    "WINDOW",
    "STARSHIP_SHELL",
    "CLAUDECODE",
];

#[cfg(any(target_os = "macos", target_os = "linux", test))]
const GUI_LOGIN_SHELL_ENV_VOLATILE_PREFIXES: &[&str] = &[
    "ITERM_",
    "LEAF_ROOT_TOKEN",
    "TMUX_",
    "BASH_FUNC_",
    "ZSH_",
    "OMZ_",
    "POWERLEVEL9K_",
    "P9K_",
    "VSCODE_",
    "WT_",
    "KONSOLE_",
    "GHOSTTY_",
    "KITTY_",
    "WEZTERM_",
    "CLAUDE_CODE_",
];

#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn is_gui_login_shell_env_blocked(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    GUI_LOGIN_SHELL_ENV_DENYLIST.contains(&key)
        || GUI_LOGIN_SHELL_ENV_VOLATILE_EXACT.contains(&upper.as_str())
        || GUI_LOGIN_SHELL_ENV_VOLATILE_PREFIXES
            .iter()
            .any(|prefix| upper.starts_with(prefix))
        || upper.starts_with("DYLD_")
        || upper.starts_with("ELECTRON_")
        || upper.starts_with("LEAF_CTX_")
        || upper.starts_with("LEAF_KERNEL_")
        || upper.starts_with("LEAF_EXECD_")
        || upper.starts_with("LEAF_DESKTOP_SIDECAR_")
        || upper.starts_with("LEAF_SKIP_")
        || (upper.ends_with("_SOCK") && upper != "SSH_AUTH_SOCK")
        || upper.ends_with("_SOCKET")
        || upper.ends_with("_STATE_DB")
        || upper.ends_with("_TRACES_DIR")
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
pub(super) fn parse_framed_login_shell_env(
    raw: impl AsRef<[u8]>,
) -> Option<HashMap<String, String>> {
    // `/usr/bin/env -0` keeps embedded newlines and `=` characters in values
    // opaque. The NUL-delimited frame also ignores profile banner noise.
    const START: &[u8] = b"__LEAF_HOST_ENV_START__\0";
    const END: &[u8] = b"\0__LEAF_HOST_ENV_END__\0";
    let raw = raw.as_ref();
    let start = raw
        .windows(START.len())
        .rposition(|window| window == START)?;
    let frame_start = start + START.len();
    let end_rel = raw[frame_start..]
        .windows(END.len())
        .position(|window| window == END)?;
    let frame = &raw[frame_start..frame_start + end_rel];
    let mut parsed = HashMap::new();
    for entry in frame.split(|byte| *byte == 0) {
        let Some(separator) = entry.iter().position(|byte| *byte == b'=') else {
            continue;
        };
        let Some(key) = std::str::from_utf8(&entry[..separator]).ok() else {
            continue;
        };
        if !key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
            || key.is_empty()
        {
            continue;
        }
        if is_gui_login_shell_env_blocked(key) {
            continue;
        }
        let Some(value) = std::str::from_utf8(&entry[separator + 1..]).ok() else {
            continue;
        };
        if value.trim().is_empty() {
            continue;
        }
        // Keep the value intact. Trimming here changes certificates, prompts and
        // other multiline user configuration. Node's merge layer trims only when
        // deciding whether a value is empty.
        parsed.insert(key.to_string(), value.to_string());
    }
    Some(parsed)
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
pub(super) fn merge_posix_path_values(hydrated_path: &str, existing_path: Option<&str>) -> String {
    let mut seen = HashSet::new();
    let mut merged = Vec::new();
    for raw in std::iter::once(hydrated_path).chain(existing_path) {
        for entry in raw.split(':') {
            let trimmed = entry.trim();
            if trimmed.is_empty() || trimmed.contains('\0') {
                continue;
            }
            let normalized = if trimmed.len() > 1 {
                trimmed.trim_end_matches('/')
            } else {
                trimmed
            };
            if seen.insert(normalized.to_string()) {
                merged.push(trimmed);
            }
        }
    }
    merged.join(":")
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(super) fn read_login_shell_env_output(
    command: &mut std::process::Command,
    timeout: Duration,
) -> Option<HashMap<String, String>> {
    use std::os::unix::fs::FileExt;
    use std::os::unix::process::CommandExt;
    use std::process::Stdio;
    use std::time::Instant;

    const MAX_OUTPUT_BYTES: u64 = 256 * 1024;
    let deadline = Instant::now() + timeout;
    // A profile can leave descendants holding stdout open. An anonymous file lets us read
    // the final bytes at shell exit without waiting on a pipe or exposing the environment.
    let capture = tempfile::tempfile().ok()?;
    let mut child = command
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(Stdio::from(capture.try_clone().ok()?))
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let mut poll_ms = 2;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => return None,
            Ok(None)
                if !remaining.is_zero()
                    && capture
                        .metadata()
                        .is_ok_and(|m| m.len() <= MAX_OUTPUT_BYTES) =>
            {
                std::thread::sleep(remaining.min(Duration::from_millis(poll_ms)));
                poll_ms = if poll_ms == 2 { 5 } else { 10 };
            }
            Ok(None) | Err(_) => {
                // Give profile helpers a real graceful window to release locks.
                // Escalate only if the leader is still alive after SIGTERM, and
                // reap it before returning so its PID cannot be reused.
                const SIGTERM: i32 = 15;
                const SIGKILL: i32 = 9;
                crate::sidecar::kill_process_group(child.id(), SIGTERM);
                let cleanup_deadline = Instant::now() + Duration::from_millis(250);
                let mut exited = false;
                while Instant::now() < cleanup_deadline {
                    match child.try_wait() {
                        Ok(Some(_)) => {
                            exited = true;
                            break;
                        }
                        Ok(None) => std::thread::sleep(Duration::from_millis(10)),
                        Err(_) => break,
                    }
                }
                if !exited {
                    crate::sidecar::kill_process_group(child.id(), SIGKILL);
                    let _ = child.kill();
                }
                let _ = child.wait();
                return None;
            }
        }
    }

    // Read once after exit. A missing or incomplete frame cannot improve by waiting.
    let len = capture.metadata().ok()?.len();
    if len > MAX_OUTPUT_BYTES {
        return None;
    }
    let mut buf = vec![0; len as usize];
    capture.read_exact_at(&mut buf, 0).ok()?;
    parse_framed_login_shell_env(&buf)
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn hydrate_gui_login_shell_env_once() {
    use std::process::Command;
    use std::sync::Once;

    static HYDRATED: Once = Once::new();
    HYDRATED.call_once(|| {
        let has_non_empty = |k: &str| {
            std::env::var(k)
                .ok()
                .is_some_and(|v| !v.trim().is_empty())
        };
        if has_non_empty("TERM_PROGRAM") {
            return;
        }
        if std::env::var("LEAF_ISOLATED_INSTANCE").as_deref() == Ok("1")
            || std::env::var("LEAF_SHELL_PATH_PROBE").as_deref() == Ok("1")
            || std::env::var("LEAF_SKIP_SHELL_ENV_HYDRATION")
                .ok()
                .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true"))
        {
            return;
        }
        let shell = std::env::var("SHELL")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                if cfg!(target_os = "macos") {
                    "/bin/zsh".to_string()
                } else {
                    "/bin/sh".to_string()
                }
            });
        let shell_base = std::path::Path::new(&shell)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if matches!(shell_base.as_str(), "nologin" | "false") {
            return;
        }

        // Keep native window creation responsive when a shell profile hangs. A later desktop
        // process can retry through its normal shell-environment recovery path.
        const PROBE_TIMEOUT: Duration = Duration::from_millis(250);

        // Keep shell output machine-framed. `/usr/bin/env -0` prevents a
        // multiline export or an exported function from becoming fake keys.
        let script = "printf '%s\\0' '__LEAF_HOST_ENV_START__'; /usr/bin/env -0; printf '%s\\0' '__LEAF_HOST_ENV_END__'";
        // tcsh/csh and Nushell do not accept the POSIX `-l -c` script above.
        // Node's shell-env probe has dedicated fallbacks for these shells, so
        // let it own hydration instead of failing here.
        if matches!(shell_base.as_str(), "csh" | "tcsh" | "nu") {
            return;
        }
        // Probe a non-interactive login shell (`-l -c`) before window creation
        // so `XDG_*` and `LEAF_DATA_DIR` from `~/.zshenv` / `~/.zprofile` /
        // `~/.profile` are visible before Rust resolves `data_dir`, without
        // sourcing heavy interactive `.zshrc` plugins or `compinit` locks.
        // Node's `hydrateUserEnvironment` still runs the full retryable probe,
        // macOS `~/.zshenv` PATH ordering restoration, and `LC_CTYPE` fallback.
        let args: &[&str] = &["-l", "-c"];
        let mut command = Command::new(&shell);
        command
            .args(args)
            .arg(script)
            .env("LEAF_SHELL_PATH_PROBE", "1");
        let Some(parsed) = read_login_shell_env_output(&mut command, PROBE_TIMEOUT) else {
            return;
        };
        for (key, hydrated_val) in parsed {
            if key == "PATH" {
                let existing = std::env::var("PATH").ok();
                let merged = merge_posix_path_values(&hydrated_val, existing.as_deref());
                if !merged.is_empty() {
                    std::env::set_var("PATH", merged);
                }
            } else {
                // Match shell-env.ts merge semantics. Keep explicit launchd or
                // caller values, and only apply a nonempty profile value when
                // the GUI process did not already provide one.
                let candidate = hydrated_val.trim();
                if candidate.is_empty() {
                    continue;
                }
                if std::env::var(&key)
                    .ok()
                    .is_some_and(|existing| !existing.trim().is_empty())
                {
                    continue;
                }
                std::env::set_var(&key, candidate);
            }
        }
        // Do not publish LEAF_ENV_HYDRATED here. Node's shell-env layer still
        // needs to run its macOS ~/.zshenv PATH restoration and LC_CTYPE
        // fallback before it can mark the environment complete.
        std::env::set_var("LEAF_LOGIN_SHELL_HYDRATED", "1");
    });
}

/// Applies pre-GTK / pre-Tauri host guards (bounded non-interactive login-shell
/// `XDG_*`/`LEAF_DATA_DIR`/`PATH` hydration on macOS/Linux before worker threads
/// start, plus Linux Wayland+NVIDIA / `--disable-gpu` / previous boot crash
/// `WEBKIT_DISABLE_DMABUF_RENDERER=1` fallback).
pub fn prepare_host_environment() {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    hydrate_gui_login_shell_env_once();
    #[cfg(target_os = "linux")]
    apply_linux_webkit_dmabuf_fallback();
}
