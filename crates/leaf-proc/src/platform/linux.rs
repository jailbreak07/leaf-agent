//! Linux kernel Process Envelope backend.
//!
//! Strategy:
//! 1. Preferred: cgroup v2 dedicated leaf scope (`<cgroup>/leaf-env-<id>`) with pre-exec
//!    `cgroup.procs` enrollment (checked for write errors, with automatic subreaper fallback)
//!    and atomic `cgroup.kill` teardown.
//! 2. Automatic fallback: `PR_SET_CHILD_SUBREAPER` + `/proc/<pid>/stat` `(pid, starttime)`
//!    identity-verified tree + `LEAF_ENVELOPE_ID` environ sweep with root PID-reuse protection.
//! 3. Host-crash auto-teardown via `PR_SET_PDEATHSIG(SIGTERM)` + scoped `--owner-fd` /
//!    `--owner-pipe` watchdog guard.

use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::os::unix::io::AsRawFd;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::Path;
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use crate::platform::linux_cgroup::{discover_writable_cgroup_v2_dir, CgroupV2Scope};
use crate::platform::unix_watchdog::{spawn_fd_watchdog, spawn_pipe_watchdog};
use crate::protocol::{EnvelopeConfig, EnvelopeOutcome, StatusWriter, LEAF_ENVELOPE_ID_ENV};

const BACKEND_CGROUP_V2: &str = "linux-cgroup-v2";
const BACKEND_SUBREAPER: &str = "linux-subreaper";

static STOP_REQUESTED: AtomicBool = AtomicBool::new(false);

extern "C" fn handle_term_signal(_sig: libc::c_int) {
    STOP_REQUESTED.store(true, Ordering::SeqCst);
}

#[derive(Debug, Clone)]
pub struct LinuxProcIdentity {
    pub pid: i32,
    pub ppid: i32,
    pub pgid: i32,
    pub start_time: String,
    pub state: char,
}

pub fn probe_json() -> String {
    let cg = discover_writable_cgroup_v2_dir().is_some();
    format!(
        "{{\"version\":\"0.1.0\",\"os\":\"linux\",\"cgroupV2Writable\":{},\"subreaperSupported\":true,\"supported\":true}}",
        cg
    )
}

fn spawn_linux_child(
    cfg: &EnvelopeConfig,
    cgroup_procs_fd: Option<libc::c_int>,
) -> std::io::Result<Child> {
    let mut cmd = Command::new(&cfg.program);
    cmd.args(&cfg.args);
    cmd.env(LEAF_ENVELOPE_ID_ENV, &cfg.envelope_id);
    if let Some(ref cwd) = cfg.cwd {
        cmd.current_dir(cwd);
    }

    unsafe {
        cmd.pre_exec(move || {
            libc::prctl(
                libc::PR_SET_PDEATHSIG,
                libc::SIGTERM as libc::c_ulong,
                0 as libc::c_ulong,
                0 as libc::c_ulong,
                0 as libc::c_ulong,
            );
            libc::setpgid(0, 0);
            if let Some(fd) = cgroup_procs_fd {
                let pid = libc::getpid();
                let mut buf = [0u8; 32];
                let len = format_pid_line(pid, &mut buf);
                write_all_fd(fd, &buf[..len])?;
            }
            Ok(())
        });
    }

    cmd.spawn()
}

fn write_all_fd(fd: libc::c_int, buf: &[u8]) -> std::io::Result<()> {
    let mut offset = 0usize;
    while offset < buf.len() {
        let n = unsafe {
            libc::write(
                fd,
                buf[offset..].as_ptr() as *const libc::c_void,
                buf.len() - offset,
            )
        };
        if n < 0 {
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            return Err(err);
        }
        if n == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::WriteZero,
                "zero-byte write to cgroup.procs",
            ));
        }
        offset += n as usize;
    }
    Ok(())
}

pub fn run_linux_envelope(
    cfg: &EnvelopeConfig,
    status: &StatusWriter,
) -> Result<EnvelopeOutcome, String> {
    STOP_REQUESTED.store(false, Ordering::SeqCst);
    let local_stop = Arc::new(AtomicBool::new(false));

    unsafe {
        libc::prctl(
            libc::PR_SET_CHILD_SUBREAPER,
            1 as libc::c_ulong,
            0 as libc::c_ulong,
            0 as libc::c_ulong,
            0 as libc::c_ulong,
        );
        libc::prctl(
            libc::PR_SET_PDEATHSIG,
            libc::SIGTERM as libc::c_ulong,
            0 as libc::c_ulong,
            0 as libc::c_ulong,
            0 as libc::c_ulong,
        );
        libc::signal(
            libc::SIGTERM,
            handle_term_signal as *const () as libc::sighandler_t,
        );
        libc::signal(
            libc::SIGINT,
            handle_term_signal as *const () as libc::sighandler_t,
        );
    }

    let _watchdog_guard = if let Some(fd) = cfg.owner_fd {
        if fd < 0 {
            return Err(format!("invalid --owner-fd value (must be >= 0): {}", fd));
        }
        unsafe {
            libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
        }
        Some(spawn_fd_watchdog(fd, Arc::clone(&local_stop))?)
    } else if let Some(ref pipe_path) = cfg.owner_pipe {
        Some(spawn_pipe_watchdog(
            pipe_path.clone(),
            Arc::clone(&local_stop),
        )?)
    } else {
        None
    };

    let mut cgroup_scope = CgroupV2Scope::try_create(&cfg.envelope_id);
    let cgroup_procs_file = cgroup_scope
        .as_ref()
        .and_then(|s| OpenOptions::new().write(true).open(s.procs_path()).ok());
    let cgroup_procs_fd = cgroup_procs_file.as_ref().map(|f| f.as_raw_fd());

    let (mut child, backend) = match cgroup_procs_fd {
        Some(fd) => match spawn_linux_child(cfg, Some(fd)) {
            Ok(ch) => (ch, BACKEND_CGROUP_V2),
            Err(_) => {
                // Cgroup enrollment failed (e.g. internal-process EBUSY): clean up scope and
                // fall back cleanly to subreaper mode.
                drop(cgroup_procs_file);
                cgroup_scope = None;
                let ch = spawn_linux_child(cfg, None)
                    .map_err(|e| format!("failed to spawn '{}': {}", cfg.program, e))?;
                (ch, BACKEND_SUBREAPER)
            }
        },
        None => {
            drop(cgroup_procs_file);
            cgroup_scope = None;
            let ch = spawn_linux_child(cfg, None)
                .map_err(|e| format!("failed to spawn '{}': {}", cfg.program, e))?;
            (ch, BACKEND_SUBREAPER)
        }
    };

    let root_pid = child.id();
    let root_pid_i32 = root_pid as i32;
    let self_pid = unsafe { libc::getpid() };
    // Capture root (pid, start_time) immediately on spawn to prevent PID-reuse kills on teardown.
    let root_identity = read_proc_identity(root_pid_i32);

    status.emit_spawned(&cfg.envelope_id, root_pid, backend);

    let mut root_reaped = false;
    let exit_code: i32;
    loop {
        match child.try_wait() {
            Ok(Some(st)) => {
                root_reaped = true;
                exit_code = st
                    .code()
                    .unwrap_or_else(|| st.signal().map(|s| 128 + s).unwrap_or(1));
                break;
            }
            Ok(None) => {
                if STOP_REQUESTED.load(Ordering::SeqCst) || local_stop.load(Ordering::SeqCst) {
                    exit_code = 143;
                    break;
                }
                thread::sleep(Duration::from_millis(20));
            }
            Err(_) => {
                exit_code = 1;
                break;
            }
        }
    }

    status.emit_exited(&cfg.envelope_id, exit_code);

    let (killed, remaining) = if let Some(ref scope) = cgroup_scope {
        let (cg_killed, cg_rem) = scope.teardown(
            &mut child,
            &mut root_reaped,
            cfg.grace_ms,
            cfg.drain_timeout_ms,
        );
        let (sub_killed, sub_rem) = sweep_subreaper_tree(
            &mut child,
            &mut root_reaped,
            self_pid,
            root_pid_i32,
            root_identity.as_ref(),
            &cfg.envelope_id,
            cfg.grace_ms.min(250),
            cfg.drain_timeout_ms.min(1_000),
        );
        (cg_killed + sub_killed, cg_rem.max(sub_rem))
    } else {
        sweep_subreaper_tree(
            &mut child,
            &mut root_reaped,
            self_pid,
            root_pid_i32,
            root_identity.as_ref(),
            &cfg.envelope_id,
            cfg.grace_ms,
            cfg.drain_timeout_ms,
        )
    };

    reap_subreaper_zombies(&mut child, &mut root_reaped);
    status.emit_drained(&cfg.envelope_id, backend, killed, 0, remaining);

    Ok(EnvelopeOutcome {
        exit_code,
        backend,
        root_pid,
        killed_count: killed,
        exempt_count: 0,
        remaining_count: remaining,
    })
}

/// Async-signal-safe decimal PID + newline formatter into a fixed stack buffer.
fn format_pid_line(pid: i32, out: &mut [u8; 32]) -> usize {
    let mut val = if pid < 0 { 0u32 } else { pid as u32 };
    let mut tmp = [0u8; 20];
    let mut idx = 0usize;
    if val == 0 {
        tmp[0] = b'0';
        idx = 1;
    } else {
        while val > 0 && idx < tmp.len() {
            tmp[idx] = b'0' + (val % 10) as u8;
            val /= 10;
            idx += 1;
        }
    }
    let mut len = 0usize;
    while idx > 0 {
        idx -= 1;
        out[len] = tmp[idx];
        len += 1;
    }
    out[len] = b'\n';
    len + 1
}

/// Parses `/proc/<pid>/stat` safely AFTER the last `')'` so process names containing
/// spaces or parentheses never corrupt field offsets.
pub fn parse_proc_stat(pid: i32, content: &str) -> Option<LinuxProcIdentity> {
    let rparen = content.rfind(')')?;
    let after = content.get(rparen + 1..)?.trim();
    let fields: Vec<&str> = after.split_whitespace().collect();
    if fields.len() <= 19 {
        return None;
    }
    let state = fields[0].chars().next()?;
    let ppid = fields[1].parse::<i32>().ok()?;
    let pgid = fields[2].parse::<i32>().ok()?;
    let start_time = fields[19].to_string();
    Some(LinuxProcIdentity {
        pid,
        ppid,
        pgid,
        start_time,
        state,
    })
}

fn read_proc_identity(pid: i32) -> Option<LinuxProcIdentity> {
    let path = format!("/proc/{}/stat", pid);
    let content = fs::read_to_string(path).ok()?;
    parse_proc_stat(pid, &content)
}

fn proc_has_envelope_id(pid: i32, needle: &[u8]) -> bool {
    let path = format!("/proc/{}/environ", pid);
    let Ok(raw) = fs::read(path) else {
        return false;
    };
    raw.split(|&b| b == 0).any(|entry| entry == needle)
}

/// Pure selection helper for Linux process tables with root `(pid, start_time)` PID-reuse protection.
pub fn select_linux_targets_from_table(
    all: &HashMap<i32, LinuxProcIdentity>,
    self_pid: i32,
    root_pid: i32,
    root_identity: Option<&LinuxProcIdentity>,
    tagged_pids: &HashSet<i32>,
) -> Vec<LinuxProcIdentity> {
    let root_recycled = root_identity.is_some_and(|expected| {
        all.get(&root_pid)
            .is_some_and(|cur| cur.start_time != expected.start_time)
    });

    let mut matched: HashSet<i32> = HashSet::new();
    for (&pid, ident) in all {
        if pid <= 1 || pid == self_pid || ident.state == 'Z' {
            continue;
        }
        if root_recycled && pid == root_pid {
            continue;
        }
        let matches_root_tree =
            !root_recycled && (pid == root_pid || ident.pgid == root_pid || ident.ppid == root_pid);
        if matches_root_tree || ident.ppid == self_pid || tagged_pids.contains(&pid) {
            matched.insert(pid);
        }
    }

    loop {
        let mut added = false;
        for (&pid, ident) in all {
            if pid <= 1 || pid == self_pid || ident.state == 'Z' {
                continue;
            }
            if root_recycled && pid == root_pid {
                continue;
            }
            if !matched.contains(&pid) && matched.contains(&ident.ppid) {
                matched.insert(pid);
                added = true;
            }
        }
        if !added {
            break;
        }
    }

    matched
        .into_iter()
        .filter_map(|pid| all.get(&pid).cloned())
        .collect()
}

fn collect_envelope_targets(
    self_pid: i32,
    root_pid: i32,
    root_identity: Option<&LinuxProcIdentity>,
    envelope_id: &str,
) -> Vec<LinuxProcIdentity> {
    let needle = format!("{}={}", LEAF_ENVELOPE_ID_ENV, envelope_id);
    let needle_bytes = needle.as_bytes();

    let mut all: HashMap<i32, LinuxProcIdentity> = HashMap::new();
    let Ok(entries) = fs::read_dir(Path::new("/proc")) else {
        return Vec::new();
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        let Ok(pid) = name_str.parse::<i32>() else {
            continue;
        };
        if pid <= 2 || pid == self_pid {
            continue;
        }
        if let Some(ident) = read_proc_identity(pid) {
            if ident.state != 'Z' && ident.ppid != 2 {
                all.insert(pid, ident);
            }
        }
    }

    let mut tagged: HashSet<i32> = HashSet::new();
    for &pid in all.keys() {
        if proc_has_envelope_id(pid, needle_bytes) {
            tagged.insert(pid);
        }
    }

    select_linux_targets_from_table(&all, self_pid, root_pid, root_identity, &tagged)
}

fn signal_verified(expected: &LinuxProcIdentity, sig: libc::c_int) -> bool {
    let Some(current) = read_proc_identity(expected.pid) else {
        return false;
    };
    if current.state == 'Z' || current.start_time != expected.start_time {
        return false;
    }
    unsafe { libc::kill(expected.pid, sig) == 0 }
}

#[allow(clippy::too_many_arguments)]
fn sweep_subreaper_tree(
    child: &mut Child,
    root_reaped: &mut bool,
    self_pid: i32,
    root_pid: i32,
    root_identity: Option<&LinuxProcIdentity>,
    envelope_id: &str,
    grace_ms: u64,
    drain_timeout_ms: u64,
) -> (usize, usize) {
    let mut tracked: HashMap<i32, LinuxProcIdentity> = HashMap::new();
    for ident in collect_envelope_targets(self_pid, root_pid, root_identity, envelope_id) {
        signal_verified(&ident, libc::SIGTERM);
        tracked.insert(ident.pid, ident);
    }

    if !tracked.is_empty() && grace_ms > 0 {
        let grace_deadline = Instant::now() + Duration::from_millis(grace_ms);
        while Instant::now() < grace_deadline {
            reap_subreaper_zombies(child, root_reaped);
            let alive = tracked.values().any(|ident| {
                read_proc_identity(ident.pid)
                    .map(|cur| cur.state != 'Z' && cur.start_time == ident.start_time)
                    .unwrap_or(false)
            });
            if !alive {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
    }

    for ident in collect_envelope_targets(self_pid, root_pid, root_identity, envelope_id) {
        tracked.entry(ident.pid).or_insert(ident);
    }
    for ident in tracked.values() {
        signal_verified(ident, libc::SIGKILL);
    }

    let drain_deadline = Instant::now() + Duration::from_millis(drain_timeout_ms);
    loop {
        reap_subreaper_zombies(child, root_reaped);
        let mut still_alive: HashMap<i32, LinuxProcIdentity> = HashMap::new();
        for ident in collect_envelope_targets(self_pid, root_pid, root_identity, envelope_id) {
            still_alive.insert(ident.pid, ident.clone());
            tracked.entry(ident.pid).or_insert(ident);
        }
        for ident in tracked.values() {
            if still_alive.contains_key(&ident.pid) {
                continue;
            }
            if let Some(cur) = read_proc_identity(ident.pid) {
                if cur.state != 'Z' && cur.start_time == ident.start_time {
                    still_alive.insert(ident.pid, ident.clone());
                }
            }
        }
        if still_alive.is_empty() || Instant::now() >= drain_deadline {
            let remaining = still_alive.len();
            let killed = tracked.len().saturating_sub(remaining);
            return (killed, remaining);
        }
        for ident in still_alive.values() {
            signal_verified(ident, libc::SIGKILL);
        }
        thread::sleep(Duration::from_millis(20));
    }
}

/// Coordinates subreaper zombie reaping with `std::process::Child::try_wait()` so
/// `waitpid(-1)` can never steal `child`'s PID before `child` marks itself reaped.
pub(crate) fn reap_subreaper_zombies(child: &mut Child, root_reaped: &mut bool) {
    if !*root_reaped {
        if let Ok(Some(_)) = child.try_wait() {
            *root_reaped = true;
        }
    }
    if *root_reaped {
        let mut status: libc::c_int = 0;
        loop {
            let res = unsafe { libc::waitpid(-1, &mut status, libc::WNOHANG) };
            if res <= 0 {
                break;
            }
        }
        return;
    }

    let root_pid = child.id() as i32;
    loop {
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let res = unsafe {
            libc::waitid(
                libc::P_ALL,
                0,
                &mut info,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        };
        if res != 0 {
            break;
        }
        let pid = unsafe { info.si_pid() };
        if pid <= 0 {
            break;
        }
        if pid == root_pid {
            if let Ok(Some(_)) = child.try_wait() {
                *root_reaped = true;
            }
            // Now that root is reaped, reap any remaining subreaper zombies cleanly.
            if *root_reaped {
                let mut status: libc::c_int = 0;
                while unsafe { libc::waitpid(-1, &mut status, libc::WNOHANG) } > 0 {}
            }
            break;
        }
        let mut status: libc::c_int = 0;
        if unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) } <= 0 {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn select_linux_targets_blocks_recycled_root_and_tree() {
        let mut all = HashMap::new();
        // Recycled PID 500 with new start_time "999999" and an unrelated child 501
        all.insert(
            500,
            LinuxProcIdentity {
                pid: 500,
                ppid: 1,
                pgid: 500,
                start_time: "999999".to_string(),
                state: 'S',
            },
        );
        all.insert(
            501,
            LinuxProcIdentity {
                pid: 501,
                ppid: 500,
                pgid: 500,
                start_time: "999999".to_string(),
                state: 'S',
            },
        );
        // Real envelope orphan tagged via LEAF_ENVELOPE_ID
        all.insert(
            600,
            LinuxProcIdentity {
                pid: 600,
                ppid: 1,
                pgid: 600,
                start_time: "111111".to_string(),
                state: 'S',
            },
        );
        let root_ident = LinuxProcIdentity {
            pid: 500,
            ppid: 10,
            pgid: 500,
            start_time: "111100".to_string(),
            state: 'S',
        };
        let mut tagged = HashSet::new();
        tagged.insert(600);

        let targets = select_linux_targets_from_table(&all, 10, 500, Some(&root_ident), &tagged);
        let pids: Vec<i32> = targets.into_iter().map(|t| t.pid).collect();
        assert_eq!(pids, vec![600]);
    }
}
