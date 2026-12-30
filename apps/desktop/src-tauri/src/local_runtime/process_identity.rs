use super::*;

#[cfg(unix)]
fn unix_proc_is_zombie(pid: u32) -> bool {
    let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
        return false;
    };
    let Some(rparen) = stat.rfind(')') else {
        return false;
    };
    matches!(
        stat[rparen + 1..].trim_start().chars().next(),
        Some('Z' | 'X' | 'x')
    )
}

#[cfg(any(unix, test))]
pub(crate) fn parse_linux_proc_stat_start_ticks(stat: &str) -> Option<u64> {
    let rparen = stat.rfind(')')?;
    let rest = stat.get(rparen + 1..)?.trim_start();
    let mut fields = rest.split_ascii_whitespace();
    let state = fields.next()?;
    if matches!(state, "Z" | "X" | "x") {
        return None;
    }
    // Field 3 (`state`) was consumed above; field 22 (`starttime`) is 19 fields later (index 18).
    fields.nth(18)?.parse::<u64>().ok()
}

#[cfg(any(unix, test))]
pub(crate) fn format_linux_start_fingerprint(boot_id: Option<&str>, start_ticks: u64) -> String {
    match boot_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(boot) => format!("linux:{boot}:{start_ticks}"),
        None => format!("linux:{start_ticks}"),
    }
}

#[cfg(any(all(unix, not(target_os = "linux")), test))]
pub(crate) fn parse_unix_ps_lstart_output(output: &str) -> Option<String> {
    let line = output
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())?;
    let tokens: Vec<&str> = line.split_whitespace().collect();
    if tokens.len() < 4 {
        return None;
    }
    Some(format!("ps-lstart:{}", tokens.join(" ")))
}

#[cfg(unix)]
fn linux_boot_id() -> Option<&'static str> {
    static BOOT_ID: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    BOOT_ID
        .get_or_init(|| {
            let raw = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        })
        .as_deref()
}

/// Captures a stable Unix process start-time fingerprint to guard against PID reuse:
/// - Linux: `/proc/<pid>/stat` field 22 (`starttime` ticks since boot), qualified with kernel `boot_id`.
/// - macOS / BSD: `LC_ALL=C TZ=UTC ps -p <pid> -o lstart=` (whitespace-normalized UTC start time).
#[cfg(unix)]
pub(crate) fn read_unix_process_start_time(pid: u32) -> Option<String> {
    if pid <= 1 {
        return None;
    }
    #[cfg(target_os = "linux")]
    {
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        let ticks = parse_linux_proc_stat_start_ticks(&stat)?;
        Some(format_linux_start_fingerprint(linux_boot_id(), ticks))
    }
    #[cfg(not(target_os = "linux"))]
    {
        if let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) {
            let ticks = parse_linux_proc_stat_start_ticks(&stat)?;
            return Some(format_linux_start_fingerprint(linux_boot_id(), ticks));
        }
        let output = std::process::Command::new("ps")
            .args(["-p", &pid.to_string(), "-o", "lstart="])
            .env("LC_ALL", "C")
            .env("TZ", "UTC")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        parse_unix_ps_lstart_output(&String::from_utf8_lossy(&output.stdout))
    }
}

pub(crate) fn process_start_time_for_pid(pid: u32) -> Option<String> {
    #[cfg(unix)]
    {
        read_unix_process_start_time(pid)
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        None
    }
}

pub(crate) fn current_process_start_time() -> Option<String> {
    process_start_time_for_pid(std::process::id())
}

#[cfg(any(unix, test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum UnixOwnerStatus {
    Dead,
    Alive,
    PidReused,
}

#[cfg(any(unix, test))]
pub(crate) fn classify_unix_owner_status(
    pid_alive: bool,
    recorded_started_at: Option<&str>,
    live_started_at: Option<&str>,
) -> UnixOwnerStatus {
    if !pid_alive {
        return UnixOwnerStatus::Dead;
    }
    let Some(recorded) = recorded_started_at.map(str::trim).filter(|s| !s.is_empty()) else {
        // Legacy PID file without `desktopStartedAt`: remain conservative when PID is alive.
        return UnixOwnerStatus::Alive;
    };
    let Some(live) = live_started_at.map(str::trim).filter(|s| !s.is_empty()) else {
        // Process is alive but start time could not be inspected; fail safe to avoid signaling
        // a live desktop instance's children.
        return UnixOwnerStatus::Alive;
    };
    if recorded == live {
        UnixOwnerStatus::Alive
    } else {
        UnixOwnerStatus::PidReused
    }
}

#[cfg(unix)]
pub(crate) fn inspect_unix_owner_status(
    desktop_pid: u32,
    recorded_started_at: Option<&str>,
) -> UnixOwnerStatus {
    if !unix_pid_is_alive(desktop_pid) {
        return UnixOwnerStatus::Dead;
    }
    let has_recorded = recorded_started_at
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());
    if !has_recorded {
        return UnixOwnerStatus::Alive;
    }
    let live_started_at = read_unix_process_start_time(desktop_pid);
    if live_started_at.is_none() && !unix_pid_is_alive(desktop_pid) {
        return UnixOwnerStatus::Dead;
    }
    classify_unix_owner_status(true, recorded_started_at, live_started_at.as_deref())
}

#[cfg(any(unix, test))]
pub(crate) fn unix_child_start_time_matches(
    recorded_started_at: Option<&str>,
    live_started_at: Option<&str>,
) -> bool {
    let Some(recorded) = recorded_started_at.map(str::trim).filter(|s| !s.is_empty()) else {
        // Legacy PID file without child start time: fall back to cmdline/env verification.
        return true;
    };
    let Some(live) = live_started_at.map(str::trim).filter(|s| !s.is_empty()) else {
        // A start-time fingerprint was recorded for this child; refuse to signal if live
        // identity cannot be confirmed.
        return false;
    };
    recorded == live
}

#[cfg(unix)]
pub(crate) fn unix_pid_is_alive(pid: u32) -> bool {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    if let Ok(raw) = i32::try_from(pid) {
        if raw > 1 {
            // SAFETY: `kill(pid, 0)` probes process existence without sending a signal.
            let rc = unsafe { kill(raw, 0) };
            if rc == 0 {
                return !unix_proc_is_zombie(pid);
            }
            return std::io::Error::last_os_error().kind() == std::io::ErrorKind::PermissionDenied;
        }
    }
    false
}

#[cfg(unix)]
pub(crate) fn kill_single_pid(pid: u32, sig: i32) {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    if let Ok(raw) = i32::try_from(pid) {
        if raw > 1 {
            // SAFETY: `raw > 1` guarantees we never signal init (1), process group 0, or all processes (-1).
            unsafe {
                let _ = kill(raw, sig);
            }
        }
    }
}

#[cfg(unix)]
pub(crate) fn read_unix_process_cmdline(pid: u32) -> Option<String> {
    if let Ok(bytes) = std::fs::read(format!("/proc/{pid}/cmdline")) {
        if !bytes.is_empty() {
            return Some(String::from_utf8_lossy(&bytes).into_owned());
        }
    }
    let output = std::process::Command::new("ps")
        .args(["-ww", "-p", &pid.to_string(), "-o", "command="])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}
