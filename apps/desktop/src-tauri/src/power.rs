//! One monitor per sidecar session. Dropping the poll task closes the channel,
//! releasing the assertion even on reconnect or shutdown. Windows requires
//! acquisition and release on the same OS thread, unlike a Tokio future.

use crate::tray_and_hotkeys::ActiveTaskState;
use std::time::Duration;

const UNKNOWN_GRACE: Duration = Duration::from_secs(60);
#[cfg(any(target_os = "macos", windows, target_os = "linux"))]
const INHIBIT_RETRY_BACKOFF: Duration = Duration::from_secs(60);

fn wants_awake(tasks: ActiveTaskState, since_busy: Option<Duration>) -> bool {
    match tasks {
        ActiveTaskState::Known(n) => n > 0,
        ActiveTaskState::Unknown => since_busy.is_some_and(|age| age < UNKNOWN_GRACE),
    }
}

fn detect_wake_delta(
    previous: Option<u64>,
    current: Option<u64>,
    explicit_resume: bool,
) -> Option<u64> {
    let delta = previous
        .zip(current)
        .map(|(old, new)| new.saturating_sub(old));
    if let Some(ms) = delta {
        if ms >= 1000 {
            return Some(ms);
        }
    }
    if explicit_resume {
        return Some(delta.unwrap_or(0).max(1));
    }
    None
}

#[cfg(any(target_os = "linux", test))]
fn parse_prepare_for_sleep_resume(line: &str, saw_dbus_header: &mut bool) -> bool {
    let trimmed = line.trim();
    if trimmed.contains("PrepareForSleep") {
        if trimmed.contains("(false") {
            *saw_dbus_header = false;
            return true;
        }
        if trimmed.contains("(true") {
            *saw_dbus_header = false;
            return false;
        }
        if trimmed.contains("member=PrepareForSleep") {
            *saw_dbus_header = true;
            return false;
        }
    }
    if *saw_dbus_header {
        if trimmed == "boolean false" {
            *saw_dbus_header = false;
            return true;
        }
        if trimmed == "boolean true" || trimmed.starts_with("signal ") {
            *saw_dbus_header = false;
        }
    }
    false
}

#[cfg(any(target_os = "macos", windows, target_os = "linux"))]
enum PowerMsg {
    Tasks(ActiveTaskState),
    #[cfg(target_os = "linux")]
    SystemResume,
    Stop,
}

#[cfg(any(target_os = "macos", windows, target_os = "linux"))]
pub(crate) struct PowerHandle {
    tx: std::sync::mpsc::Sender<PowerMsg>,
}

#[cfg(any(target_os = "macos", windows, target_os = "linux"))]
impl PowerHandle {
    pub(crate) fn send(&self, tasks: ActiveTaskState) {
        let _ = self.tx.send(PowerMsg::Tasks(tasks));
    }
}

#[cfg(any(target_os = "macos", windows, target_os = "linux"))]
impl Drop for PowerHandle {
    fn drop(&mut self) {
        let _ = self.tx.send(PowerMsg::Stop);
    }
}

#[cfg(any(target_os = "macos", windows, target_os = "linux"))]
pub(crate) fn monitor<F>(app: tauri::AppHandle, on_wake: F) -> PowerHandle
where
    F: Fn(u64) + Send + 'static,
{
    use std::sync::mpsc::{channel, RecvTimeoutError};
    use std::time::Instant;
    use tauri::Emitter;

    let (tx, rx) = channel();
    let wake_tx = tx.clone();
    let result = std::thread::Builder::new()
        .name("leaf-power".into())
        .spawn(move || {
            let _wake_watcher = platform::WakeWatcher::start(wake_tx);
            let mut assertion: Option<platform::Assertion> = None;
            let mut last_busy: Option<Instant> = None;
            let mut previous = platform::sleep_ms();
            let mut inhibit_warned = false;
            let mut inhibit_backoff_until: Option<Instant> = None;
            loop {
                let (tasks, explicit_resume) = match rx.recv_timeout(Duration::from_secs(1)) {
                    Ok(PowerMsg::Tasks(tasks)) => (tasks, false),
                    #[cfg(target_os = "linux")]
                    Ok(PowerMsg::SystemResume) => (ActiveTaskState::Unknown, true),
                    Ok(PowerMsg::Stop) | Err(RecvTimeoutError::Disconnected) => break,
                    Err(RecvTimeoutError::Timeout) => (ActiveTaskState::Unknown, false),
                };
                // Both clocks advance during CPU contention. Only one advances in
                // sleep. Ignore sampling jitter, and avoid wall-clock/NTP jumps.
                let current = platform::sleep_ms();
                if let Some(sleep_ms) = detect_wake_delta(previous, current, explicit_resume) {
                    let _ = app.emit("leaf-desktop-wake", sleep_ms);
                    on_wake(sleep_ms);
                }
                previous = current;
                if let Some(guard) = assertion.as_mut() {
                    if !guard.is_alive() {
                        assertion = None;
                    }
                }
                let needed = wants_awake(tasks, last_busy.map(|t| t.elapsed()));
                if let ActiveTaskState::Known(n) = tasks {
                    last_busy = (n > 0).then(Instant::now);
                }
                if !needed {
                    assertion = None;
                    inhibit_backoff_until = None;
                } else if assertion.is_none()
                    && inhibit_backoff_until.map_or(true, |until| Instant::now() >= until)
                {
                    match platform::Assertion::acquire() {
                        Ok(guard) => {
                            assertion = Some(guard);
                            inhibit_warned = false;
                            inhibit_backoff_until = None;
                        }
                        Err(err) => {
                            if !inhibit_warned {
                                eprintln!("[leaf-desktop] cannot prevent idle sleep: {err}");
                                inhibit_warned = true;
                            }
                            inhibit_backoff_until = Some(Instant::now() + INHIBIT_RETRY_BACKOFF);
                        }
                    }
                }
            }
        });
    if let Err(err) = result {
        eprintln!("[leaf-desktop] cannot start power monitor: {err}");
    }
    PowerHandle { tx }
}

#[cfg(windows)]
mod platform {
    use super::PowerMsg;
    use std::sync::mpsc::Sender;

    const ES_CONTINUOUS: u32 = 0x80000000;
    const ES_SYSTEM_REQUIRED: u32 = 1;

    #[link(name = "kernel32")]
    extern "system" {
        fn SetThreadExecutionState(flags: u32) -> u32;
        fn GetTickCount64() -> u64;
        fn QueryUnbiasedInterruptTime(time: *mut u64) -> i32;
    }

    pub(super) fn sleep_ms() -> Option<u64> {
        let mut awake = 0;
        // SAFETY: awake is writable for one ULONGLONG (100 ns units).
        unsafe {
            (QueryUnbiasedInterruptTime(&mut awake) != 0)
                .then(|| GetTickCount64().saturating_sub(awake / 10_000))
        }
    }

    pub(super) struct WakeWatcher;
    impl WakeWatcher {
        pub(super) fn start(_tx: Sender<PowerMsg>) -> Self {
            Self
        }
    }

    pub(super) struct Assertion;
    impl Assertion {
        pub(super) fn acquire() -> std::io::Result<Self> {
            if unsafe { SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) } == 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(Self)
        }
        pub(super) fn is_alive(&mut self) -> bool {
            true
        }
    }
    impl Drop for Assertion {
        fn drop(&mut self) {
            unsafe {
                SetThreadExecutionState(ES_CONTINUOUS);
            }
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::PowerMsg;
    use std::process::{Child, Command, Stdio};
    use std::sync::mpsc::Sender;

    extern "C" {
        fn clock_gettime_nsec_np(clock: u32) -> u64;
    }

    pub(super) fn sleep_ms() -> Option<u64> {
        const CLOCK_MONOTONIC_RAW: u32 = 4;
        const CLOCK_UPTIME_RAW: u32 = 8;
        unsafe {
            let awake = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
            Some(clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW).saturating_sub(awake) / 1_000_000)
        }
    }

    pub(super) struct WakeWatcher;
    impl WakeWatcher {
        pub(super) fn start(_tx: Sender<PowerMsg>) -> Self {
            Self
        }
    }

    pub(super) struct Assertion(Child);
    impl Assertion {
        pub(super) fn acquire() -> std::io::Result<Self> {
            // -i leaves display sleep alone. -w covers abrupt host death.
            Command::new("/usr/bin/caffeinate")
                .args(["-i", "-w", &std::process::id().to_string()])
                .stdin(Stdio::null())
                .spawn()
                .map(Self)
        }
        pub(super) fn is_alive(&mut self) -> bool {
            matches!(self.0.try_wait(), Ok(None))
        }
    }
    impl Drop for Assertion {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::{parse_prepare_for_sleep_resume, PowerMsg};
    use std::ffi::{c_int, c_long};
    use std::io::{BufRead, BufReader};
    use std::process::{Child, ChildStdin, Command, Stdio};
    use std::sync::mpsc::Sender;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    const CLOCK_MONOTONIC: c_int = 1;
    const CLOCK_BOOTTIME: c_int = 7;

    #[repr(C)]
    struct Timespec {
        tv_sec: c_long,
        tv_nsec: c_long,
    }

    extern "C" {
        fn clock_gettime(clk_id: c_int, tp: *mut Timespec) -> c_int;
    }

    fn read_clock_ms(clk_id: c_int) -> Option<u64> {
        let mut ts = Timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        // SAFETY: `ts` is a valid writable `timespec` for `clock_gettime`.
        let rc = unsafe { clock_gettime(clk_id, &mut ts) };
        if rc != 0 || ts.tv_sec < 0 || ts.tv_nsec < 0 {
            return None;
        }
        Some(
            (ts.tv_sec as u64)
                .saturating_mul(1_000)
                .saturating_add((ts.tv_nsec as u64) / 1_000_000),
        )
    }

    pub(super) fn sleep_ms() -> Option<u64> {
        // CLOCK_MONOTONIC pauses during suspend; CLOCK_BOOTTIME advances through suspend.
        // Reading MONOTONIC first keeps scheduling jitter tiny and avoids wall-clock/NTP jumps.
        let awake = read_clock_ms(CLOCK_MONOTONIC)?;
        let boottime = read_clock_ms(CLOCK_BOOTTIME)?;
        Some(boottime.saturating_sub(awake))
    }

    pub(super) struct WakeWatcher {
        child: Arc<Mutex<Option<Child>>>,
    }

    impl WakeWatcher {
        pub(super) fn start(tx: Sender<PowerMsg>) -> Self {
            let spawned = Command::new("gdbus")
                .args([
                    "monitor",
                    "--system",
                    "--dest",
                    "org.freedesktop.login1",
                    "--object-path",
                    "/org/freedesktop/login1",
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .or_else(|_| {
                    Command::new("dbus-monitor")
                        .args([
                            "--system",
                            "type='signal',interface='org.freedesktop.login1.Manager',member='PrepareForSleep'",
                        ])
                        .stdin(Stdio::null())
                        .stdout(Stdio::piped())
                        .stderr(Stdio::null())
                        .spawn()
                });
            let Ok(mut child) = spawned else {
                return Self {
                    child: Arc::new(Mutex::new(None)),
                };
            };
            let Some(stdout) = child.stdout.take() else {
                let _ = child.kill();
                let _ = child.wait();
                return Self {
                    child: Arc::new(Mutex::new(None)),
                };
            };
            let slot = Arc::new(Mutex::new(Some(child)));
            let slot_for_thread = Arc::clone(&slot);
            let _ = std::thread::Builder::new()
                .name("leaf-power-dbus".into())
                .spawn(move || {
                    let reader = BufReader::new(stdout);
                    let mut saw_header = false;
                    for line in reader.lines() {
                        let Ok(line) = line else { break };
                        if parse_prepare_for_sleep_resume(&line, &mut saw_header)
                            && tx.send(PowerMsg::SystemResume).is_err()
                        {
                            break;
                        }
                        }
                    }
                    if let Ok(mut guard) = slot_for_thread.lock() {
                        if let Some(mut c) = guard.take() {
                            let _ = c.kill();
                            let _ = c.wait();
                        }
                    }
                });
            Self { child: slot }
        }
    }

    impl Drop for WakeWatcher {
        fn drop(&mut self) {
            if let Ok(mut guard) = self.child.lock() {
                if let Some(mut c) = guard.take() {
                    let _ = c.kill();
                    let _ = c.wait();
                }
            }
        }
    }

    pub(super) struct Assertion {
        child: Child,
        // Closing stdin (on Drop or abrupt host SIGKILL) delivers EOF to `cat`,
        // releasing the logind/session inhibitor cleanly without leaving orphans.
        stdin: Option<ChildStdin>,
    }

    impl Assertion {
        fn spawn_inhibit(program: &str, args: &[&str]) -> std::io::Result<Self> {
            let mut child = Command::new(program)
                .args(args)
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()?;
            let stdin = child.stdin.take();
            // Briefly confirm the inhibitor acquired the D-Bus lock rather than exiting
            // immediately (e.g. in containers or minimal sessions without logind).
            std::thread::sleep(Duration::from_millis(40));
            if let Some(status) = child.try_wait()? {
                drop(stdin);
                return Err(std::io::Error::other(format!(
                    "{program} exited immediately with {status}"
                )));
            }
            Ok(Self { child, stdin })
        }

        pub(super) fn acquire() -> std::io::Result<Self> {
            let first_err = match Self::spawn_inhibit(
                "systemd-inhibit",
                &[
                    "--what=idle",
                    "--who=Leaf Agent",
                    "--why=Active Leaf Agent tasks",
                    "--mode=block",
                    "cat",
                ],
            ) {
                Ok(guard) => return Ok(guard),
                Err(err) => err,
            };
            match Self::spawn_inhibit(
                "gnome-session-inhibit",
                &[
                    "--inhibit",
                    "idle",
                    "--app-id",
                    "ai.leaf.desktop",
                    "--reason",
                    "Active Leaf Agent tasks",
                    "cat",
                ],
            ) {
                Ok(guard) => Ok(guard),
                Err(_) => Err(first_err),
            }
        }

        pub(super) fn is_alive(&mut self) -> bool {
            matches!(self.child.try_wait(), Ok(None))
        }
    }

    impl Drop for Assertion {
        fn drop(&mut self) {
            drop(self.stdin.take());
            for _ in 0..5 {
                if matches!(self.child.try_wait(), Ok(Some(_))) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ActiveTaskState::{Known, Unknown};

    #[test]
    fn protect_busy_only_and_bound_unknown_status() {
        assert!(!wants_awake(Unknown, None));
        assert!(wants_awake(Known(2), None));
        assert!(wants_awake(Unknown, Some(Duration::from_secs(3))));
        assert!(!wants_awake(Unknown, Some(UNKNOWN_GRACE)));
        assert!(!wants_awake(Known(0), Some(Duration::ZERO)));
    }

    #[test]
    fn detect_wake_delta_ignores_jitter_and_handles_explicit_resume() {
        assert_eq!(detect_wake_delta(Some(100), Some(150), false), None);
        assert_eq!(detect_wake_delta(Some(100), Some(1099), false), None);
        assert_eq!(detect_wake_delta(Some(100), Some(1100), false), Some(1000));
        assert_eq!(detect_wake_delta(Some(500), Some(9500), false), Some(9000));
        // Explicit PrepareForSleep(false) wakes immediately even for sub-second suspend.
        assert_eq!(detect_wake_delta(Some(100), Some(100), true), Some(1));
        assert_eq!(detect_wake_delta(Some(100), Some(4100), true), Some(4000));
        assert_eq!(detect_wake_delta(None, None, true), Some(1));
    }

    #[test]
    fn parse_prepare_for_sleep_resume_handles_gdbus_and_dbus_monitor() {
        let mut saw_header = false;
        assert!(!parse_prepare_for_sleep_resume(
            "/org/freedesktop/login1: org.freedesktop.login1.Manager.PrepareForSleep (true,)",
            &mut saw_header
        ));
        assert!(parse_prepare_for_sleep_resume(
            "/org/freedesktop/login1: org.freedesktop.login1.Manager.PrepareForSleep (false,)",
            &mut saw_header
        ));

        // dbus-monitor two-line format
        assert!(!parse_prepare_for_sleep_resume(
            "signal time=1.0 sender=:1.1 -> destination=(null destination) serial=42 path=/org/freedesktop/login1; interface=org.freedesktop.login1.Manager; member=PrepareForSleep",
            &mut saw_header
        ));
        assert!(saw_header);
        assert!(!parse_prepare_for_sleep_resume(
            "   boolean true",
            &mut saw_header
        ));
        assert!(!saw_header);

        assert!(!parse_prepare_for_sleep_resume(
            "signal time=2.0 sender=:1.1 -> destination=(null destination) serial=43 path=/org/freedesktop/login1; interface=org.freedesktop.login1.Manager; member=PrepareForSleep",
            &mut saw_header
        ));
        assert!(parse_prepare_for_sleep_resume(
            "   boolean false",
            &mut saw_header
        ));
        assert!(!saw_header);
        assert!(!parse_prepare_for_sleep_resume(
            "   boolean false",
            &mut saw_header
        ));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_sleep_ms_reads_boottime_minus_monotonic() {
        let first = platform::sleep_ms();
        let second = platform::sleep_ms();
        assert!(
            first.is_some(),
            "Linux CLOCK_BOOTTIME/CLOCK_MONOTONIC should succeed"
        );
        assert!(second.is_some());
        assert!(
            second.unwrap().saturating_sub(first.unwrap()) < 1000,
            "consecutive reads without suspend should not jump >= 1000ms"
        );
    }
}
