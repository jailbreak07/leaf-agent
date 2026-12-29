//! macOS Process Envelope backend.
//!
//! Strategy:
//! - Strips inherited `XPC_SERVICE_NAME` on spawn so Tauri/LaunchServices-hosted workers are never
//!   falsely exempted as GUI desktop apps.
//! - Spawns root child in its own process group (`setpgid(0, 0)`) tagged with
//!   `LEAF_ENVELOPE_ID=<id>` and captures `(pid, lstart)` immediately on spawn.
//! - Monitors scoped `--owner-fd` / `--owner-pipe` AND parent reparenting (`getppid() != initial`)
//!   for host-crash auto-teardown.
//! - On natural root exit OR explicit/crash teardown, queries `ps -axo pid=,ppid=,pgid=,stat=,lstart=`
//!   (excluding `Z*` zombies and tracking `child.try_wait()` root reap state), reads real
//!   envp via `sysctl(CTL_KERN, KERN_PROCARGS2, pid)` (immune to CLI argv spoofing), fails closed
//!   whenever root `(pid, lstart, ppid)` identity cannot be verified or `root_pid` was reaped/reused,
//!   and transitively exempts LaunchServices GUI apps (`XPC_SERVICE_NAME=application.*`) and their
//!   entire descendant helper subtrees.

use std::collections::{HashMap, HashSet};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

pub use crate::platform::macos_table::{
    parse_ps_table, parse_single_root_identity, select_macos_targets_from_table,
    select_macos_targets_from_table_with_reap_state, MacosProcIdentity,
};
use crate::platform::unix_watchdog::{spawn_fd_watchdog, spawn_pipe_watchdog};
use crate::protocol::{
    is_exempt_macos_xpc_env_entry, parse_kern_procargs2_env, EnvelopeConfig, EnvelopeOutcome,
    StatusWriter, LEAF_ENVELOPE_ID_ENV,
};

const BACKEND_NAME: &str = "macos-pgid-env";

static STOP_REQUESTED: AtomicBool = AtomicBool::new(false);

extern "C" fn handle_term_signal(_sig: libc::c_int) {
    STOP_REQUESTED.store(true, Ordering::SeqCst);
}

pub fn probe_json() -> String {
    "{\"version\":\"0.1.0\",\"os\":\"macos\",\"backend\":\"macos-pgid-env\",\"supported\":true}"
        .to_string()
}

pub fn run_macos_envelope(
    cfg: &EnvelopeConfig,
    status: &StatusWriter,
) -> Result<EnvelopeOutcome, String> {
    STOP_REQUESTED.store(false, Ordering::SeqCst);
    let local_stop = Arc::new(AtomicBool::new(false));

    unsafe {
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

    let initial_ppid = unsafe { libc::getppid() };
    let self_pid = unsafe { libc::getpid() };

    let mut cmd = Command::new(&cfg.program);
    cmd.args(&cfg.args);
    // Strip inherited LaunchServices XPC_SERVICE_NAME (e.g. from Tauri .app host) so spawned
    // envelope workers do not inherit application.* exemption.
    cmd.env_remove("XPC_SERVICE_NAME");
    cmd.env(LEAF_ENVELOPE_ID_ENV, &cfg.envelope_id);
    if let Some(ref cwd) = cfg.cwd {
        cmd.current_dir(cwd);
    }

    unsafe {
        cmd.pre_exec(|| {
            libc::setpgid(0, 0);
            Ok(())
        });
    }

    let mut child: Child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn '{}': {}", cfg.program, e))?;
    let root_pid = child.id();
    let root_pid_i32 = root_pid as i32;
    // Capture root (pid, lstart) immediately on spawn to block PID-reuse kills on teardown.
    let root_identity = read_single_macos_identity(root_pid_i32);

    status.emit_spawned(&cfg.envelope_id, root_pid, BACKEND_NAME);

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
                let current_ppid = unsafe { libc::getppid() };
                if STOP_REQUESTED.load(Ordering::SeqCst)
                    || local_stop.load(Ordering::SeqCst)
                    || (initial_ppid > 1 && current_ppid != initial_ppid)
                {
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

    let (killed, exempt, remaining) = sweep_macos_envelope(
        &mut child,
        &mut root_reaped,
        self_pid,
        root_pid_i32,
        root_identity.as_ref(),
        &cfg.envelope_id,
        cfg.grace_ms,
        cfg.drain_timeout_ms,
    );

    try_reap_root(&mut child, &mut root_reaped);

    status.emit_drained(&cfg.envelope_id, BACKEND_NAME, killed, exempt, remaining);

    Ok(EnvelopeOutcome {
        exit_code,
        backend: BACKEND_NAME,
        root_pid,
        killed_count: killed,
        exempt_count: exempt,
        remaining_count: remaining,
    })
}

/// Reads a macOS process's environment entries via `sysctl(CTL_KERN, KERN_PROCARGS2, pid)`
/// so CLI argv strings can never spoof `XPC_SERVICE_NAME` or `LEAF_ENVELOPE_ID`.
fn read_macos_proc_env_sysctl(pid: i32) -> Option<Vec<String>> {
    let mut mib: [libc::c_int; 3] = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
    let mut size: libc::size_t = 0;
    let res = unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            3,
            std::ptr::null_mut(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    if res != 0 || size < 4 {
        return None;
    }

    // Retry once with doubled buffer if process env grew between size query and fetch.
    for attempt in 0..2 {
        let cap = if attempt == 0 {
            size
        } else {
            size.saturating_mul(2)
        };
        let mut buf = vec![0u8; cap];
        let mut out_size = cap;
        let rc = unsafe {
            libc::sysctl(
                mib.as_mut_ptr(),
                3,
                buf.as_mut_ptr() as *mut libc::c_void,
                &mut out_size,
                std::ptr::null_mut(),
                0,
            )
        };
        if rc == 0 {
            buf.truncate(out_size);
            return Some(parse_kern_procargs2_env(&buf));
        }
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() != Some(libc::ENOMEM) {
            return None;
        }
    }
    None
}

fn read_macos_env_flags(
    all: &HashMap<i32, MacosProcIdentity>,
    envelope_id: &str,
) -> (HashSet<i32>, HashSet<i32>) {
    let mut tagged = HashSet::new();
    let mut exempt = HashSet::new();
    let needle = format!("{}={}", LEAF_ENVELOPE_ID_ENV, envelope_id);

    for &pid in all.keys() {
        let Some(entries) = read_macos_proc_env_sysctl(pid) else {
            continue;
        };
        for entry in entries {
            if entry == needle {
                tagged.insert(pid);
            }
            if is_exempt_macos_xpc_env_entry(&entry) {
                exempt.insert(pid);
            }
        }
    }
    (tagged, exempt)
}

fn read_all_macos_procs() -> HashMap<i32, MacosProcIdentity> {
    let Ok(output) = Command::new("ps")
        .env("LC_ALL", "C")
        .args(["-axo", "pid=,ppid=,pgid=,stat=,lstart="])
        .output()
    else {
        return HashMap::new();
    };
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_ps_table(&stdout)
        .into_iter()
        .filter(|p| !p.is_zombie())
        .map(|p| (p.pid, p))
        .collect()
}

fn read_single_macos_identity(pid: i32) -> Option<MacosProcIdentity> {
    let output = Command::new("ps")
        .env("LC_ALL", "C")
        .args([
            "-p",
            &pid.to_string(),
            "-o",
            "pid=,ppid=,pgid=,stat=,lstart=",
        ])
        .output()
        .ok()?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_single_root_identity(&stdout, pid)
}

fn try_reap_root(child: &mut Child, root_reaped: &mut bool) {
    if !*root_reaped && matches!(child.try_wait(), Ok(Some(_))) {
        *root_reaped = true;
    }
}

fn collect_macos_targets(
    self_pid: i32,
    root_pid: i32,
    root_identity: Option<&MacosProcIdentity>,
    root_reaped: bool,
    envelope_id: &str,
) -> (Vec<MacosProcIdentity>, HashSet<i32>) {
    let all = read_all_macos_procs();
    let (tagged, direct_exempt) = read_macos_env_flags(&all, envelope_id);
    select_macos_targets_from_table_with_reap_state(
        &all,
        self_pid,
        root_pid,
        root_identity,
        root_reaped,
        &tagged,
        &direct_exempt,
    )
}

fn signal_verified_macos(expected: &MacosProcIdentity, sig: libc::c_int) -> bool {
    let Some(current) = read_single_macos_identity(expected.pid) else {
        return false;
    };
    if current.is_zombie() || current.lstart != expected.lstart {
        return false;
    }
    unsafe { libc::kill(expected.pid, sig) == 0 }
}

#[allow(clippy::too_many_arguments)]
fn sweep_macos_envelope(
    child: &mut Child,
    root_reaped: &mut bool,
    self_pid: i32,
    root_pid: i32,
    root_identity: Option<&MacosProcIdentity>,
    envelope_id: &str,
    grace_ms: u64,
    drain_timeout_ms: u64,
) -> (usize, usize, usize) {
    try_reap_root(child, root_reaped);
    let (initial_targets, mut exempt_all) =
        collect_macos_targets(self_pid, root_pid, root_identity, *root_reaped, envelope_id);
    let mut tracked: HashMap<i32, MacosProcIdentity> = HashMap::new();

    for ident in initial_targets {
        if *root_reaped && ident.pid == root_pid {
            continue;
        }
        signal_verified_macos(&ident, libc::SIGTERM);
        tracked.insert(ident.pid, ident);
    }

    if !tracked.is_empty() && grace_ms > 0 {
        let grace_deadline = Instant::now() + Duration::from_millis(grace_ms);
        while Instant::now() < grace_deadline {
            try_reap_root(child, root_reaped);
            let current_map = read_all_macos_procs();
            let alive = tracked.values().any(|ident| {
                if *root_reaped && ident.pid == root_pid {
                    return false;
                }
                current_map
                    .get(&ident.pid)
                    .map(|cur| !cur.is_zombie() && cur.lstart == ident.lstart)
                    .unwrap_or(false)
            });
            if !alive {
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }
    }

    try_reap_root(child, root_reaped);
    let (second_targets, second_exempt) =
        collect_macos_targets(self_pid, root_pid, root_identity, *root_reaped, envelope_id);
    exempt_all.extend(second_exempt);
    for ident in second_targets {
        tracked.entry(ident.pid).or_insert(ident);
    }

    for ident in tracked.values() {
        if *root_reaped && ident.pid == root_pid {
            continue;
        }
        signal_verified_macos(ident, libc::SIGKILL);
    }

    let drain_deadline = Instant::now() + Duration::from_millis(drain_timeout_ms);
    loop {
        try_reap_root(child, root_reaped);
        let (survivors, ex) =
            collect_macos_targets(self_pid, root_pid, root_identity, *root_reaped, envelope_id);
        exempt_all.extend(ex);
        let mut still_alive: HashMap<i32, MacosProcIdentity> = HashMap::new();
        for ident in survivors {
            still_alive.insert(ident.pid, ident.clone());
            tracked.entry(ident.pid).or_insert(ident);
        }
        let current_map = read_all_macos_procs();
        for ident in tracked.values() {
            if (*root_reaped && ident.pid == root_pid)
                || still_alive.contains_key(&ident.pid)
                || exempt_all.contains(&ident.pid)
            {
                continue;
            }
            if let Some(cur) = current_map.get(&ident.pid) {
                if !cur.is_zombie() && cur.lstart == ident.lstart {
                    still_alive.insert(ident.pid, ident.clone());
                }
            }
        }
        if still_alive.is_empty() || Instant::now() >= drain_deadline {
            let remaining = still_alive.len();
            let killed = tracked.len().saturating_sub(remaining);
            return (killed, exempt_all.len(), remaining);
        }
        for ident in still_alive.values() {
            if *root_reaped && ident.pid == root_pid {
                continue;
            }
            signal_verified_macos(ident, libc::SIGKILL);
        }
        thread::sleep(Duration::from_millis(25));
    }
}
