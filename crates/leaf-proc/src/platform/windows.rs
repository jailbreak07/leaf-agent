//! Windows kernel Process Envelope backend backed by Job Objects.
//!
//! Guarantees:
//! - Creates an anonymous Win32 Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
//!   (and `JOB_OBJECT_LIMIT_BREAKAWAY_OK` strictly when `allow_breakaway` is requested).
//! - Spawns the root child with `CREATE_SUSPENDED`, calls `AssignProcessToJobObject`,
//!   and only then calls `ResumeThread` — eliminating the early-child escape race.
//! - Monitors `--owner-pid` via `OpenProcess(PROCESS_SYNCHRONIZE, FALSE, owner_pid)` +
//!   `WaitForSingleObject` so hard-killing the Node host immediately triggers Job Object teardown.
//! - Monitors optional `--owner-pipe` with `PeekNamedPipe` + line-buffered framing and scoped
//!   thread join on drop for graceful `STOP` commands and EOF crash detection.
//! - On STOP, requests Ctrl-Break in the child group and gives the job its configured grace.
//! - On natural root exit, crash or timeout, terminates remaining job processes and
//!   polls `QueryInformationJobObject(JobObjectBasicAccountingInformation)` until
//!   `ActiveProcesses == 0` (or `drain_timeout_ms` elapses) before returning cleanup confirmation.

use std::ffi::{c_void, OsStr, OsString};
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::mem::{size_of, zeroed};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::AsRawHandle;
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_INVALID_PARAMETER, FALSE, HANDLE, INVALID_HANDLE_VALUE, TRUE,
    WAIT_FAILED, WAIT_OBJECT_0,
};
use windows_sys::Win32::System::Console::{
    AttachConsole, FreeConsole, GenerateConsoleCtrlEvent, GetConsoleProcessList, CTRL_BREAK_EVENT,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
    TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_BREAKAWAY_OK,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Pipes::PeekNamedPipe;
use windows_sys::Win32::System::Threading::{
    CreateProcessW, GetExitCodeProcess, GetStartupInfoW, OpenProcess, ResumeThread,
    TerminateProcess, WaitForSingleObject, CREATE_NEW_PROCESS_GROUP, CREATE_NO_WINDOW,
    CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, PROCESS_INFORMATION, PROCESS_SYNCHRONIZE,
    STARTUPINFOW,
};

use super::windows_control::{stop_action, StopAction};
use crate::protocol::{
    EnvelopeConfig, EnvelopeOutcome, OwnerControlBuffer, StatusWriter, LEAF_ENVELOPE_ID_ENV,
};

const BACKEND_NAME: &str = "windows-job";

fn copy_inherited_fd_table(startup: &STARTUPINFOW) -> Vec<u8> {
    if startup.cbReserved2 == 0 || startup.lpReserved2.is_null() {
        return Vec::new();
    }
    unsafe {
        std::slice::from_raw_parts(startup.lpReserved2, startup.cbReserved2 as usize).to_vec()
    }
}

struct OwnedHandle(HANDLE);

impl OwnedHandle {
    fn new(raw: HANDLE) -> Option<Self> {
        if raw.is_null() || raw == INVALID_HANDLE_VALUE {
            None
        } else {
            Some(Self(raw))
        }
    }

    fn raw(&self) -> HANDLE {
        self.0
    }
}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

struct WindowsWatchdogGuard {
    done: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl Drop for WindowsWatchdogGuard {
    fn drop(&mut self) {
        self.done.store(true, Ordering::SeqCst);
        if let Some(handle) = self.handle.take() {
            handle.thread().unpark();
            let _ = handle.join();
        }
    }
}

pub fn probe_json() -> String {
    "{\"version\":\"0.1.0\",\"os\":\"windows\",\"backend\":\"windows-job\",\"supported\":true}"
        .to_string()
}

pub fn run_windows_envelope(
    cfg: &EnvelopeConfig,
    status: &StatusWriter,
) -> Result<EnvelopeOutcome, String> {
    let job_raw = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
    let job = OwnedHandle::new(job_raw)
        .ok_or_else(|| format!("CreateJobObjectW failed with Win32 error {}", last_error()))?;

    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if cfg.allow_breakaway {
        limits.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_BREAKAWAY_OK;
    }

    let set_ok = unsafe {
        SetInformationJobObject(
            job.raw(),
            JobObjectExtendedLimitInformation,
            &limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION as *const c_void,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    };
    if set_ok == 0 {
        return Err(format!(
            "SetInformationJobObject failed with Win32 error {}",
            last_error()
        ));
    }

    let stop_requested = Arc::new(AtomicBool::new(false));
    let owner_crashed = Arc::new(AtomicBool::new(false));

    // Open parent/owner process handle BEFORE spawning child so host death is caught immediately.
    let owner_proc_handle = if let Some(owner_pid) = cfg.owner_pid {
        let raw = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, FALSE, owner_pid) };
        match OwnedHandle::new(raw) {
            Some(h) => Some(h),
            None => {
                if last_error() == ERROR_INVALID_PARAMETER {
                    owner_crashed.store(true, Ordering::SeqCst);
                    stop_requested.store(true, Ordering::SeqCst);
                }
                None
            }
        }
    } else {
        None
    };

    if stop_requested.load(Ordering::SeqCst) {
        return Err("owner process already exited before child spawn".to_string());
    }

    let _pipe_watchdog = if let Some(ref pipe_path) = cfg.owner_pipe {
        // Only start without a pipe when we actually have a live PID watchdog.
        let async_retry_connect = owner_proc_handle.is_some();
        Some(spawn_owner_pipe_watchdog(
            pipe_path.clone(),
            async_retry_connect,
            Arc::clone(&stop_requested),
            Arc::clone(&owner_crashed),
        )?)
    } else {
        None
    };

    let cmd_str = build_windows_command_line(&cfg.program, &cfg.args);
    let mut cmd_wide = to_wide_null_str(&cmd_str);
    let env_block = build_unicode_env_block(&cfg.envelope_id);
    let cwd_wide: Option<Vec<u16>> = cfg.cwd.as_ref().map(|dir| to_wide_null_os(dir.as_os_str()));
    let cwd_ptr = cwd_wide.as_ref().map_or(ptr::null(), |v| v.as_ptr());

    // Node/libuv places all inherited stdio entries beyond fd 2 in the CRT
    // descriptor table carried by STARTUPINFO.cbReserved2/lpReserved2. The
    // supervisor itself receives that table from its Node parent, so preserve
    // the exact byte buffer when creating the wrapped process. Merely passing
    // bInheritHandles=TRUE is insufficient because the child CRT otherwise
    // has no fd-to-handle mapping for entries such as Pi's fd 3 RPC pipe.
    let mut parent_si: STARTUPINFOW = unsafe { zeroed() };
    unsafe { GetStartupInfoW(&mut parent_si) };
    let mut inherited_fd_table = copy_inherited_fd_table(&parent_si);
    let mut si: STARTUPINFOW = unsafe { zeroed() };
    si.cb = size_of::<STARTUPINFOW>() as u32;
    if !inherited_fd_table.is_empty() {
        si.cbReserved2 = inherited_fd_table.len() as u16;
        si.lpReserved2 = inherited_fd_table.as_mut_ptr();
    }
    let mut pi: PROCESS_INFORMATION = unsafe { zeroed() };

    let mut creation_flags =
        CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NEW_PROCESS_GROUP;
    // Ctrl-Break requires a shared console. Inherit even a windowless supervisor
    // console instead of giving the child a separate one via CREATE_NO_WINDOW.
    if cfg.windows_hide && !has_console() {
        creation_flags |= CREATE_NO_WINDOW;
    }

    let created = unsafe {
        CreateProcessW(
            ptr::null(),
            cmd_wide.as_mut_ptr(),
            ptr::null(),
            ptr::null(),
            TRUE,
            creation_flags,
            env_block.as_ptr() as *const c_void,
            cwd_ptr,
            &si,
            &mut pi,
        )
    };
    if created == 0 {
        return Err(format!(
            "CreateProcessW failed for '{}' with Win32 error {}",
            cfg.program,
            last_error()
        ));
    }

    let root_pid = pi.dwProcessId;
    let proc_handle = OwnedHandle::new(pi.hProcess)
        .ok_or_else(|| "CreateProcessW returned null hProcess".to_string())?;
    let thread_handle = OwnedHandle::new(pi.hThread)
        .ok_or_else(|| "CreateProcessW returned null hThread".to_string())?;

    // Assign to Job Object BEFORE resuming the primary thread so zero early children can escape.
    let assigned = unsafe { AssignProcessToJobObject(job.raw(), proc_handle.raw()) };
    if assigned == 0 {
        let err = last_error();
        unsafe {
            TerminateProcess(proc_handle.raw(), 1);
        }
        return Err(format!(
            "AssignProcessToJobObject failed with Win32 error {}",
            err
        ));
    }

    let prev_suspend_count = unsafe { ResumeThread(thread_handle.raw()) };
    if prev_suspend_count == u32::MAX {
        let err = last_error();
        unsafe {
            TerminateJobObject(job.raw(), 1);
        }
        return Err(format!("ResumeThread failed with Win32 error {}", err));
    }
    drop(thread_handle);

    status.emit_spawned(&cfg.envelope_id, root_pid, BACKEND_NAME);

    let mut root_exit = None;
    let mut break_sent: Option<Instant> = None;
    loop {
        // Keep checking the owner even during a long graceful shutdown.
        if let Some(ref owner_h) = owner_proc_handle {
            let owner_wait = unsafe { WaitForSingleObject(owner_h.raw(), 0) };
            if matches!(owner_wait, WAIT_OBJECT_0 | WAIT_FAILED) {
                break;
            }
        }
        let wait_ms = if stop_requested.load(Ordering::SeqCst) {
            match stop_action(
                owner_crashed.load(Ordering::SeqCst),
                cfg.grace_ms,
                break_sent.map(|t| t.elapsed()),
            ) {
                StopAction::SendBreak => {
                    send_ctrl_break(root_pid);
                    break_sent = Some(Instant::now());
                    continue;
                }
                StopAction::Wait(ms) => ms,
                StopAction::Terminate => break,
            }
        } else {
            25
        };

        if root_exit.is_none() {
            match unsafe { WaitForSingleObject(proc_handle.raw(), wait_ms) } {
                WAIT_OBJECT_0 => {
                    let mut code = 1;
                    unsafe {
                        GetExitCodeProcess(proc_handle.raw(), &mut code);
                    }
                    root_exit = Some(code);
                }
                WAIT_FAILED => break,
                _ => continue,
            }
        } else {
            thread::sleep(Duration::from_millis(wait_ms.into()));
        }
        // A shell can exit before its children finish handling the same Ctrl-Break.
        // Only explicit STOP grants them the rest of the grace period.
        if break_sent.is_none() || query_active_processes(job.raw()) == Some(0) {
            break;
        }
    }

    let exit_code_u32 = root_exit.unwrap_or(1);
    status.emit_exited(&cfg.envelope_id, exit_code_u32 as i32);

    // Always terminate the entire Job Object when forced, active > 0, or query failed (`None`).
    let active_before_opt = query_active_processes(job.raw());
    if root_exit.is_none() || active_before_opt != Some(0) {
        unsafe {
            TerminateJobObject(job.raw(), exit_code_u32);
        }
    }

    let remaining = drain_job_to_zero(job.raw(), cfg.drain_timeout_ms);
    let killed = active_before_opt.unwrap_or(0).saturating_sub(remaining) as usize;
    status.emit_drained(
        &cfg.envelope_id,
        BACKEND_NAME,
        killed,
        0,
        remaining as usize,
    );

    Ok(EnvelopeOutcome {
        exit_code: exit_code_u32 as i32,
        backend: BACKEND_NAME,
        root_pid,
        killed_count: killed,
        exempt_count: 0,
        remaining_count: remaining as usize,
    })
}

fn has_console() -> bool {
    let mut pid = 0;
    unsafe { GetConsoleProcessList(&mut pid, 1) != 0 }
}

fn send_ctrl_break(root_pid: u32) {
    // A detached supervisor may need to join the child's console. Never
    // disconnect an existing host console or broadcast to group zero.
    let attached = !has_console() && unsafe { AttachConsole(root_pid) != 0 };
    if unsafe { GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, root_pid) } == 0 {
        let err = last_error();
        let _ = writeln!(
            std::io::stderr(),
            "leaf-proc: Ctrl-Break for group {root_pid} failed (Win32 error {err}), honoring grace"
        );
    }
    if attached {
        unsafe { FreeConsole() };
    }
}

fn spawn_owner_pipe_watchdog(
    pipe_path: String,
    async_retry_connect: bool,
    stop_requested: Arc<AtomicBool>,
    owner_crashed: Arc<AtomicBool>,
) -> Result<WindowsWatchdogGuard, String> {
    let initial_pipe = if async_retry_connect {
        None
    } else {
        let pipe = OpenOptions::new()
            .read(true)
            .open(&pipe_path)
            .map_err(|e| format!("failed to open Windows owner pipe '{}': {}", pipe_path, e))?;
        Some(pipe)
    };

    let done = Arc::new(AtomicBool::new(false));
    let done_clone = Arc::clone(&done);
    let handle = thread::spawn(move || {
        let pipe = match initial_pipe {
            Some(p) => p,
            None => {
                let started = Instant::now();
                let mut warned = false;
                loop {
                    if done_clone.load(Ordering::SeqCst) {
                        return;
                    }
                    match OpenOptions::new().read(true).open(&pipe_path) {
                        Ok(p) => break p,
                        Err(err) => {
                            if !warned && started.elapsed() >= Duration::from_secs(2) {
                                warned = true;
                                let _ = writeln!(
                                    std::io::stderr(),
                                    "leaf-proc: owner pipe still unavailable ({err}), retrying with PID watchdog active"
                                );
                            }
                            // Drop unparks us even during the slower retry interval.
                            thread::park_timeout(Duration::from_millis(if warned {
                                200
                            } else {
                                20
                            }));
                        }
                    }
                }
            }
        };
        poll_windows_pipe(pipe, stop_requested, owner_crashed, done_clone);
    });

    Ok(WindowsWatchdogGuard {
        done,
        handle: Some(handle),
    })
}

fn poll_windows_pipe(
    mut pipe: File,
    stop_requested: Arc<AtomicBool>,
    owner_crashed: Arc<AtomicBool>,
    done: Arc<AtomicBool>,
) {
    let raw_handle = pipe.as_raw_handle() as HANDLE;
    let mut ctrl = OwnerControlBuffer::new();
    let mut buf = [0u8; 256];
    while !done.load(Ordering::SeqCst) {
        let mut avail: u32 = 0;
        let ok = unsafe {
            PeekNamedPipe(
                raw_handle,
                ptr::null_mut(),
                0,
                ptr::null_mut(),
                &mut avail,
                ptr::null_mut(),
            )
        };
        if ok == 0 {
            // Broken pipe / EOF: owner closed pipe or crashed.
            let _ = ctrl.finish();
            if !done.load(Ordering::SeqCst) {
                owner_crashed.store(true, Ordering::SeqCst);
                stop_requested.store(true, Ordering::SeqCst);
            }
            break;
        }
        if avail == 0 {
            thread::sleep(Duration::from_millis(25));
            continue;
        }
        let to_read = (avail as usize).min(buf.len());
        match pipe.read(&mut buf[..to_read]) {
            Ok(0) => {
                if !done.load(Ordering::SeqCst) {
                    owner_crashed.store(true, Ordering::SeqCst);
                    stop_requested.store(true, Ordering::SeqCst);
                }
                break;
            }
            Ok(n) => {
                if ctrl.feed(&buf[..n]) {
                    stop_requested.store(true, Ordering::SeqCst);
                    break;
                }
            }
            Err(_) => {
                if !done.load(Ordering::SeqCst) {
                    owner_crashed.store(true, Ordering::SeqCst);
                    stop_requested.store(true, Ordering::SeqCst);
                }
                break;
            }
        }
    }
}

fn query_active_processes(job: HANDLE) -> Option<u32> {
    let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { zeroed() };
    let ok = unsafe {
        QueryInformationJobObject(
            job,
            JobObjectBasicAccountingInformation,
            &mut info as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION as *mut c_void,
            size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
            ptr::null_mut(),
        )
    };
    if ok == 0 {
        None
    } else {
        Some(info.ActiveProcesses)
    }
}

fn drain_job_to_zero(job: HANDLE, drain_timeout_ms: u64) -> u32 {
    let deadline = Instant::now() + Duration::from_millis(drain_timeout_ms);
    let mut last_active = query_active_processes(job);
    while last_active != Some(0) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(20));
        last_active = query_active_processes(job);
    }
    // Fail closed if QueryInformationJobObject keeps failing rather than reporting 0 active.
    last_active.unwrap_or(1)
}

fn last_error() -> u32 {
    unsafe { GetLastError() }
}

fn to_wide_null_str(s: &str) -> Vec<u16> {
    let mut v: Vec<u16> = s.encode_utf16().collect();
    v.push(0);
    v
}

fn to_wide_null_os(s: &OsStr) -> Vec<u16> {
    let mut v: Vec<u16> = s.encode_wide().collect();
    v.push(0);
    v
}

/// Quotes a single argument according to Microsoft `CommandLineToArgvW` rules.
pub fn quote_windows_arg(arg: &str) -> String {
    let needs_quotes = arg.is_empty()
        || arg
            .chars()
            .any(|c| c == ' ' || c == '\t' || c == '"' || c == '\n' || c == '\r');
    if !needs_quotes {
        return arg.to_string();
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes: usize = 0;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
            backslashes = 0;
            out.push(ch);
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

pub fn build_windows_command_line(program: &str, args: &[String]) -> String {
    let mut parts = Vec::with_capacity(args.len() + 1);
    parts.push(quote_windows_arg(program));
    for arg in args {
        parts.push(quote_windows_arg(arg));
    }
    parts.join(" ")
}

fn build_unicode_env_block(envelope_id: &str) -> Vec<u16> {
    let mut entries: Vec<(OsString, OsString)> = std::env::vars_os()
        .filter(|(k, _)| {
            !k.to_string_lossy()
                .eq_ignore_ascii_case(LEAF_ENVELOPE_ID_ENV)
        })
        .collect();
    entries.push((
        OsString::from(LEAF_ENVELOPE_ID_ENV),
        OsString::from(envelope_id),
    ));
    entries.sort_by(|(a, _), (b, _)| {
        a.to_string_lossy()
            .to_ascii_uppercase()
            .cmp(&b.to_string_lossy().to_ascii_uppercase())
    });

    let mut block: Vec<u16> = Vec::new();
    for (k, v) in entries {
        block.extend(k.encode_wide());
        block.push(b'=' as u16);
        block.extend(v.encode_wide());
        block.push(0);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    block
}

#[cfg(test)]
mod tests {
    use super::copy_inherited_fd_table;
    use std::mem::zeroed;
    use windows_sys::Win32::System::Threading::STARTUPINFOW;

    #[test]
    fn copies_reserved_crt_descriptor_table_without_mutating_it() {
        let source = vec![0x01, 0x00, 0x7f, 0x80, 0xff];
        let mut startup: STARTUPINFOW = unsafe { zeroed() };
        startup.cbReserved2 = source.len() as u16;
        startup.lpReserved2 = source.as_ptr() as *mut u8;
        assert_eq!(copy_inherited_fd_table(&startup), source);
    }

    #[test]
    fn empty_reserved_table_is_safe() {
        let startup: STARTUPINFOW = unsafe { zeroed() };
        assert!(copy_inherited_fd_table(&startup).is_empty());
    }
}
