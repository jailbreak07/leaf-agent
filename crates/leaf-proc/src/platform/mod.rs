//! Platform-specific kernel process envelope backends and shared POSIX watchdog guard.

use crate::protocol::{EnvelopeConfig, EnvelopeOutcome, StatusWriter};

#[cfg(target_os = "windows")]
pub mod windows;
#[cfg(any(windows, test))]
mod windows_control;

#[cfg(target_os = "linux")]
pub mod linux;
#[cfg(target_os = "linux")]
mod linux_cgroup;

#[cfg(target_os = "macos")]
pub mod macos;
pub mod macos_table;

#[cfg(unix)]
pub(crate) mod unix_watchdog {
    use std::fs::{File, OpenOptions};
    use std::io::Read;
    use std::os::unix::io::{AsRawFd, FromRawFd};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::thread::{self, JoinHandle};

    use crate::protocol::OwnerControlBuffer;

    /// Scoped watchdog thread handle that cleanly terminates and joins on `Drop` so
    /// library-mode callers never leak detached watchdog threads.
    pub struct UnixWatchdogGuard {
        done: Arc<AtomicBool>,
        handle: Option<JoinHandle<()>>,
    }

    impl Drop for UnixWatchdogGuard {
        fn drop(&mut self) {
            self.done.store(true, Ordering::SeqCst);
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }

    pub fn spawn_fd_watchdog(
        fd: i32,
        stop_flag: Arc<AtomicBool>,
    ) -> Result<UnixWatchdogGuard, String> {
        if fd < 0 {
            return Err(format!("invalid owner fd (must be >= 0): {}", fd));
        }
        let done = Arc::new(AtomicBool::new(false));
        let done_clone = Arc::clone(&done);
        let handle = thread::spawn(move || {
            // SAFETY: `fd >= 0` was validated above so Rust's `OwnedFd` `-1` niche invariant holds.
            let file = unsafe { File::from_raw_fd(fd) };
            poll_watchdog_file(file, stop_flag, done_clone);
        });
        Ok(UnixWatchdogGuard {
            done,
            handle: Some(handle),
        })
    }

    pub fn spawn_pipe_watchdog(
        pipe_path: String,
        stop_flag: Arc<AtomicBool>,
    ) -> Result<UnixWatchdogGuard, String> {
        let file = OpenOptions::new()
            .read(true)
            .open(&pipe_path)
            .map_err(|e| format!("failed to open owner pipe '{}': {}", pipe_path, e))?;
        let done = Arc::new(AtomicBool::new(false));
        let done_clone = Arc::clone(&done);
        let handle = thread::spawn(move || {
            poll_watchdog_file(file, stop_flag, done_clone);
        });
        Ok(UnixWatchdogGuard {
            done,
            handle: Some(handle),
        })
    }

    fn poll_watchdog_file(mut file: File, stop_flag: Arc<AtomicBool>, done: Arc<AtomicBool>) {
        let raw_fd = file.as_raw_fd();
        let mut ctrl = OwnerControlBuffer::new();
        let mut buf = [0u8; 256];
        while !done.load(Ordering::SeqCst) {
            let mut pfd = libc::pollfd {
                fd: raw_fd,
                events: libc::POLLIN,
                revents: 0,
            };
            let ready = unsafe { libc::poll(&mut pfd, 1, 50) };
            if ready == 0 {
                continue;
            }
            if ready < 0 {
                let err = std::io::Error::last_os_error();
                if err.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                if !done.load(Ordering::SeqCst) {
                    stop_flag.store(true, Ordering::SeqCst);
                }
                break;
            }
            if (pfd.revents & libc::POLLIN) != 0 {
                match file.read(&mut buf) {
                    Ok(0) => {
                        if !done.load(Ordering::SeqCst) {
                            stop_flag.store(true, Ordering::SeqCst);
                        }
                        break;
                    }
                    Ok(n) => {
                        if ctrl.feed(&buf[..n]) {
                            stop_flag.store(true, Ordering::SeqCst);
                            break;
                        }
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => {
                        if !done.load(Ordering::SeqCst) {
                            stop_flag.store(true, Ordering::SeqCst);
                        }
                        break;
                    }
                }
            } else if (pfd.revents & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL)) != 0 {
                let _ = ctrl.finish();
                if !done.load(Ordering::SeqCst) {
                    stop_flag.store(true, Ordering::SeqCst);
                }
                break;
            }
        }
    }
}

pub fn run_envelope(
    cfg: &EnvelopeConfig,
    status: &StatusWriter,
) -> Result<EnvelopeOutcome, String> {
    #[cfg(target_os = "windows")]
    {
        windows::run_windows_envelope(cfg, status)
    }
    #[cfg(target_os = "linux")]
    {
        linux::run_linux_envelope(cfg, status)
    }
    #[cfg(target_os = "macos")]
    {
        macos::run_macos_envelope(cfg, status)
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        let _ = (cfg, status);
        Err("unsupported operating system for leaf-proc".to_string())
    }
}

pub fn probe_capabilities_json() -> String {
    #[cfg(target_os = "windows")]
    {
        windows::probe_json()
    }
    #[cfg(target_os = "linux")]
    {
        linux::probe_json()
    }
    #[cfg(target_os = "macos")]
    {
        macos::probe_json()
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        "{\"version\":\"0.1.0\",\"os\":\"unknown\",\"supported\":false}".to_string()
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::unix_watchdog::spawn_fd_watchdog;
    use std::sync::atomic::AtomicBool;
    use std::sync::Arc;

    #[test]
    fn spawn_fd_watchdog_rejects_negative_fd() {
        let stop = Arc::new(AtomicBool::new(false));
        assert!(spawn_fd_watchdog(-1, Arc::clone(&stop)).is_err());
        assert!(spawn_fd_watchdog(-99, stop).is_err());
    }
}
