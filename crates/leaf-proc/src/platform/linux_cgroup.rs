//! Linux cgroup v2 leaf scope management (`cgroup.procs` enrollment & atomic `cgroup.kill`).

use std::fs::{self, OpenOptions};
use std::path::PathBuf;
use std::process::Child;
use std::thread;
use std::time::{Duration, Instant};

use super::linux::reap_subreaper_zombies;

pub(crate) struct CgroupV2Scope {
    dir: PathBuf,
}

impl Drop for CgroupV2Scope {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.dir);
    }
}

impl CgroupV2Scope {
    pub(crate) fn try_create(envelope_id: &str) -> Option<Self> {
        let base = discover_writable_cgroup_v2_dir()?;
        let sanitized: String = envelope_id
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let scope_dir = base.join(format!("leaf-env-{}", sanitized));
        if fs::create_dir(&scope_dir).is_err() {
            return None;
        }
        let procs_path = scope_dir.join("cgroup.procs");
        if OpenOptions::new().write(true).open(&procs_path).is_err() {
            let _ = fs::remove_dir(&scope_dir);
            return None;
        }
        Some(Self { dir: scope_dir })
    }

    pub(crate) fn procs_path(&self) -> PathBuf {
        self.dir.join("cgroup.procs")
    }

    fn kill_path(&self) -> PathBuf {
        self.dir.join("cgroup.kill")
    }

    fn read_pids(&self) -> Vec<i32> {
        let Ok(raw) = fs::read_to_string(self.procs_path()) else {
            return Vec::new();
        };
        raw.lines()
            .filter_map(|line| line.trim().parse::<i32>().ok())
            .filter(|&pid| pid > 0)
            .collect()
    }

    pub(crate) fn teardown(
        &self,
        child: &mut Child,
        root_reaped: &mut bool,
        grace_ms: u64,
        drain_timeout_ms: u64,
    ) -> (usize, usize) {
        let initial = self.read_pids();

        for &pid in &initial {
            unsafe {
                libc::kill(pid, libc::SIGTERM);
            }
        }

        if !initial.is_empty() && grace_ms > 0 {
            let grace_deadline = Instant::now() + Duration::from_millis(grace_ms);
            while Instant::now() < grace_deadline {
                reap_subreaper_zombies(child, root_reaped);
                if self.read_pids().is_empty() {
                    break;
                }
                thread::sleep(Duration::from_millis(20));
            }
        }

        let before_kill = self.read_pids();
        let killed = if !before_kill.is_empty() {
            if fs::write(self.kill_path(), b"1").is_err() {
                for &pid in &before_kill {
                    unsafe {
                        libc::kill(pid, libc::SIGKILL);
                    }
                }
            }
            initial.len().max(before_kill.len())
        } else {
            initial.len()
        };

        let drain_deadline = Instant::now() + Duration::from_millis(drain_timeout_ms);
        let mut remaining = self.read_pids().len();
        while remaining > 0 && Instant::now() < drain_deadline {
            reap_subreaper_zombies(child, root_reaped);
            if fs::write(self.kill_path(), b"1").is_err() {
                for pid in self.read_pids() {
                    unsafe {
                        libc::kill(pid, libc::SIGKILL);
                    }
                }
            }
            thread::sleep(Duration::from_millis(20));
            remaining = self.read_pids().len();
        }

        reap_subreaper_zombies(child, root_reaped);
        let _ = fs::remove_dir(&self.dir);
        (killed, remaining)
    }
}

pub(crate) fn discover_writable_cgroup_v2_dir() -> Option<PathBuf> {
    let cgroup_root = std::env::var_os("LEAF_CGROUP_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/sys/fs/cgroup"));
    if !cgroup_root.join("cgroup.controllers").exists() {
        return None;
    }
    let self_cg = fs::read_to_string("/proc/self/cgroup").ok()?;
    let rel = self_cg
        .lines()
        .find_map(|line| line.strip_prefix("0::"))?
        .trim()
        .trim_start_matches('/');
    let current_dir = if rel.is_empty() {
        cgroup_root
    } else {
        cgroup_root.join(rel)
    };
    let probe_path = current_dir.join(format!(".leaf-cg-probe-{}", std::process::id()));
    if fs::create_dir(&probe_path).is_ok() {
        let _ = fs::remove_dir(&probe_path);
        return Some(current_dir);
    }
    None
}
