//! Windows native platform adapter boundary for the Tauri v2 desktop host.
//!
//! Provides first-class Windows capabilities concurrent with macOS:
//!   - Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) binding the Node 24 sidecar
//!     lifecycle to the Tauri host process so crashes/exits leave zero orphaned processes.
//!   - Named Pipe server PID + owner SID verification for local sidecar IPC.
//!   - Session-local installer shutdown notification, independent of tray visibility.

#[cfg(any(windows, test))]
pub(crate) fn upgrade_event_name(identifier: &str) -> String {
    format!(r"Local\{identifier}.UpgradeShutdown")
}

#[cfg(any(windows, test))]
pub(crate) fn upgrade_deferred_event_name(identifier: &str) -> String {
    format!(r"Local\{identifier}.UpgradeDeferred")
}

#[cfg(any(windows, test))]
pub(crate) fn upgrade_cancelled_event_name(identifier: &str) -> String {
    format!(r"Local\{identifier}.UpgradeCancelled")
}

#[cfg(any(windows, test))]
pub(crate) fn upgrade_installer_active_event_name(identifier: &str) -> String {
    format!(r"Local\{identifier}.UpgradeInstallerActive")
}

/// Only the default (non-isolated) resident instance listens to the NSIS
/// installer shutdown event so isolated profiles are never terminated by upgrades.
pub(crate) const fn should_listen_for_upgrade(isolated: bool) -> bool {
    !isolated
}

#[cfg(windows)]
fn create_reset_manual_event(name: &str) -> std::io::Result<std::os::windows::io::OwnedHandle> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::Threading::{CreateEventW, ResetEvent};

    let wide: Vec<u16> = name.encode_utf16().chain([0]).collect();
    // SAFETY: NUL-terminated name, default security descriptor, no inheritance.
    let raw = unsafe { CreateEventW(std::ptr::null(), 1, 0, wide.as_ptr()) };
    if raw.is_null() {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: CreateEventW returned a valid owned handle.
    let event = unsafe { OwnedHandle::from_raw_handle(raw) };
    // Clear any stale signaled state if CreateEventW opened an existing event
    // (Win32 ignores bInitialState when ERROR_ALREADY_EXISTS).
    if unsafe { ResetEvent(event.as_raw_handle()) } == 0 {
        eprintln!(
            "[leaf-desktop] warning: ResetEvent({name}) on startup failed: {}",
            std::io::Error::last_os_error()
        );
    }
    Ok(event)
}

#[cfg(windows)]
fn signal_event_handle(handle: Option<&std::os::windows::io::OwnedHandle>, set: bool) {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::Threading::{ResetEvent, SetEvent};

    let Some(event) = handle else {
        return;
    };
    let ok = if set {
        // SAFETY: `event` is a valid owned Win32 event handle.
        unsafe { SetEvent(event.as_raw_handle()) }
    } else {
        // SAFETY: `event` is a valid owned Win32 event handle.
        unsafe { ResetEvent(event.as_raw_handle()) }
    };
    if ok == 0 {
        eprintln!(
            "[leaf-desktop] warning: {} failed: {}",
            if set { "SetEvent" } else { "ResetEvent" },
            std::io::Error::last_os_error()
        );
    }
}

/// Checks whether the NSIS upgrade installer is still waiting by probing its
/// session-local liveness event (`Local\<identifier>.UpgradeInstallerActive`).
/// Treats `PermissionDenied` (elevated installer vs medium-integrity host) as active.
#[cfg(windows)]
pub(crate) fn is_upgrade_installer_active(name: &str) -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::OpenEventW;

    const WIN32_SYNCHRONIZE: u32 = 0x0010_0000;
    let wide: Vec<u16> = name.encode_utf16().chain([0]).collect();
    // SAFETY: NUL-terminated name, non-inheritable handle.
    let raw = unsafe { OpenEventW(WIN32_SYNCHRONIZE, 0, wide.as_ptr()) };
    if !raw.is_null() {
        // SAFETY: `raw` is a valid handle returned by OpenEventW.
        unsafe {
            CloseHandle(raw);
        }
        return true;
    }
    std::io::Error::last_os_error().kind() == std::io::ErrorKind::PermissionDenied
}

#[derive(Debug, Default)]
struct WindowsUpgradeState {
    #[cfg(any(windows, test))]
    generation: u64,
    active: bool,
    #[cfg(windows)]
    deferred_event: Option<std::os::windows::io::OwnedHandle>,
    #[cfg(windows)]
    cancelled_event: Option<std::os::windows::io::OwnedHandle>,
}

/// Coordinates the Windows NSIS overwrite-upgrade handshake (`UpgradeDeferred` /
/// `UpgradeCancelled`) with `QuitGuard` and sidecar update drain so active tasks
/// wait gracefully instead of colliding with Tauri's 6-second fallback kill prompt.
#[derive(Debug, Default)]
pub struct WindowsUpgradeCoordinator {
    state: std::sync::Mutex<WindowsUpgradeState>,
}

impl WindowsUpgradeCoordinator {
    #[cfg(windows)]
    pub fn new(identifier: &str, enabled: bool) -> Self {
        if !enabled {
            return Self::default();
        }
        let deferred_name = upgrade_deferred_event_name(identifier);
        let deferred_event = match create_reset_manual_event(&deferred_name) {
            Ok(h) => Some(h),
            Err(err) => {
                eprintln!("[leaf-desktop] warning: cannot create {deferred_name}: {err}");
                None
            }
        };
        let cancelled_name = upgrade_cancelled_event_name(identifier);
        let cancelled_event = match create_reset_manual_event(&cancelled_name) {
            Ok(h) => Some(h),
            Err(err) => {
                eprintln!("[leaf-desktop] warning: cannot create {cancelled_name}: {err}");
                None
            }
        };
        Self {
            state: std::sync::Mutex::new(WindowsUpgradeState {
                deferred_event,
                cancelled_event,
                ..WindowsUpgradeState::default()
            }),
        }
    }

    #[cfg(not(windows))]
    pub fn new(_identifier: &str, _enabled: bool) -> Self {
        Self::default()
    }

    /// Starts a new upgrade handshake generation and clears prior deferred/cancelled signals.
    #[cfg(any(windows, test))]
    pub fn prepare_for_signal(&self) -> u64 {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.generation = guard.generation.wrapping_add(1);
        guard.active = true;
        #[cfg(windows)]
        {
            signal_event_handle(guard.deferred_event.as_ref(), false);
            signal_event_handle(guard.cancelled_event.as_ref(), false);
        }
        guard.generation
    }

    /// Signals `UpgradeDeferred` so NSIS extends its wait window while QuitGuard / drain runs.
    #[cfg(any(windows, test))]
    pub fn mark_deferred(&self, generation: u64) -> bool {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if !guard.active || guard.generation != generation {
            return false;
        }
        #[cfg(windows)]
        signal_event_handle(guard.deferred_event.as_ref(), true);
        true
    }

    /// Signals `UpgradeCancelled` when the owner cancels in `NativeQuitConfirmationDialog`.
    pub fn mark_cancelled(&self) -> bool {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if !guard.active {
            return false;
        }
        guard.active = false;
        #[cfg(windows)]
        {
            signal_event_handle(guard.deferred_event.as_ref(), false);
            signal_event_handle(guard.cancelled_event.as_ref(), true);
        }
        true
    }

    /// Clears handshake state once the app is exiting for the upgrade (idle or confirmed quit).
    pub fn mark_completed(&self) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.active = false;
        #[cfg(windows)]
        {
            signal_event_handle(guard.deferred_event.as_ref(), false);
            signal_event_handle(guard.cancelled_event.as_ref(), false);
        }
    }

    /// Clears an in-flight generation (e.g. when the installer exited before tasks finished).
    #[cfg(any(windows, test))]
    pub fn clear_if_generation(&self, generation: u64) -> bool {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if !guard.active || guard.generation != generation {
            return false;
        }
        guard.active = false;
        #[cfg(windows)]
        signal_event_handle(guard.deferred_event.as_ref(), false);
        true
    }

    #[cfg(any(windows, test))]
    pub fn is_active_for(&self, generation: u64) -> bool {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.active && guard.generation == generation
    }
}

/// Publish the event before starting either child. The event is explicitly reset
/// both on creation (clearing any stale signaled state if a previous instance still
/// held the kernel handle) and immediately upon wakeup (so deferred QuitGuard
/// checks never spin and newly launched instances never observe a leftover signal).
/// The dedicated thread never blocks the UI or the async runtime.
#[cfg(windows)]
pub(crate) fn listen_for_upgrade(
    name: &str,
    mut should_shutdown: impl FnMut() -> bool + Send + 'static,
    shutdown: impl FnOnce() + Send + 'static,
) -> std::io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
    use windows_sys::Win32::System::Threading::{ResetEvent, WaitForSingleObject, INFINITE};

    let event = create_reset_manual_event(name)?;
    std::thread::Builder::new()
        .name("leaf-nsis-shutdown".into())
        .spawn(move || {
            let proceed = loop {
                // SAFETY: The thread owns the event for the entire wait.
                if unsafe { WaitForSingleObject(event.as_raw_handle(), INFINITE) } == WAIT_OBJECT_0
                {
                    // Consume the manual-reset signal immediately before running QuitGuard
                    // checks so deferred upgrades do not spin and replacements do not self-exit.
                    if unsafe { ResetEvent(event.as_raw_handle()) } == 0 {
                        eprintln!(
                            "[leaf-desktop] warning: ResetEvent after signal failed: {}",
                            std::io::Error::last_os_error()
                        );
                    }
                    if should_shutdown() {
                        break true;
                    }
                } else {
                    eprintln!(
                        "[leaf-desktop] warning: NSIS event wait failed: {}",
                        std::io::Error::last_os_error()
                    );
                    break false;
                }
            };
            drop(event);
            if proceed {
                shutdown();
            }
        })?;
    Ok(())
}

/// Win32 Job Object handle configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
/// On non-Windows platforms this is a zero-cost no-op stub so cross-platform code compiles uniformly.
#[derive(Debug)]
pub struct WindowsJobObject {
    #[cfg(target_os = "windows")]
    handle: isize,
}

// SAFETY: A Win32 Job Object kernel HANDLE can be safely transferred and closed across threads.
unsafe impl Send for WindowsJobObject {}
unsafe impl Sync for WindowsJobObject {}

impl WindowsJobObject {
    #[cfg(target_os = "windows")]
    pub fn new() -> Result<Self, String> {
        use std::mem::{size_of, zeroed};
        use std::ptr::null;
        use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };

        // SAFETY: Win32 CreateJobObjectW with null security attributes & unnamed job.
        let handle = unsafe { CreateJobObjectW(null(), null()) };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return Err(format!(
                "CreateJobObjectW failed: {}",
                std::io::Error::last_os_error()
            ));
        }

        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

        // SAFETY: `info` is valid for `size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>()`.
        let ok = unsafe {
            SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if ok == 0 {
            let err = std::io::Error::last_os_error();
            unsafe {
                CloseHandle(handle);
            }
            return Err(format!(
                "SetInformationJobObject(KILL_ON_JOB_CLOSE) failed: {err}"
            ));
        }

        Ok(Self {
            handle: handle as isize,
        })
    }

    #[cfg(not(target_os = "windows"))]
    pub fn new() -> Result<Self, String> {
        Ok(Self {})
    }

    /// Assigns a spawned child process (by PID) to this Win32 Job Object.
    #[cfg(target_os = "windows")]
    pub fn assign_pid(&self, pid: u32) -> Result<(), String> {
        use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        use windows_sys::Win32::System::Threading::{
            OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
        };

        // SAFETY: OpenProcess with minimal rights needed by AssignProcessToJobObject.
        let proc_handle = unsafe { OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid) };
        if proc_handle.is_null() {
            return Err(format!(
                "OpenProcess failed for pid {pid}: {}",
                std::io::Error::last_os_error()
            ));
        }

        let job_handle = self.handle as HANDLE;
        // SAFETY: Both handles are valid Win32 kernel handles.
        let ok = unsafe { AssignProcessToJobObject(job_handle, proc_handle) };
        let error = (ok == 0).then(std::io::Error::last_os_error);
        unsafe {
            CloseHandle(proc_handle);
        }
        if let Some(err) = error {
            return Err(format!(
                "AssignProcessToJobObject failed for pid {pid}: {err}"
            ));
        }
        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    pub fn assign_pid(&self, _pid: u32) -> Result<(), String> {
        Ok(())
    }
}

#[cfg(target_os = "windows")]
impl Drop for WindowsJobObject {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
        if self.handle != 0 {
            unsafe {
                CloseHandle(self.handle as HANDLE);
            }
            self.handle = 0;
        }
    }
}

/// Maximum process-tree hops allowed from a connected Windows Named Pipe server PID up to the
/// spawned sidecar child PID. Covers Windows shim launchers (Volta, mise, Scoop, Chocolatey,
/// wrapper scripts) while keeping ancestry walks strictly bounded and cycle-safe.
#[cfg(any(windows, test))]
pub(crate) const MAX_NAMED_PIPE_ANCESTOR_DEPTH: usize = 8;

/// Verifies that `server_pid` is either equal to `expected_pid` or a genuine live descendant of
/// `expected_pid` in the supplied `parent_of` (`pid -> parent_pid`) snapshot, using process
/// creation times (`creation_time_of`) to reject PID-reuse spoofing along every ancestry hop.
#[cfg(any(windows, test))]
pub(crate) fn verify_pid_matches_or_descends_from<FParent, FTime>(
    server_pid: u32,
    expected_pid: u32,
    mut parent_of: FParent,
    mut creation_time_of: FTime,
) -> Result<(), String>
where
    FParent: FnMut(u32) -> Option<u32>,
    FTime: FnMut(u32) -> Option<u64>,
{
    if expected_pid == 0 || server_pid == 0 {
        return Err(format!(
            "sidecar named pipe server PID {server_pid} does not match spawned child PID {expected_pid}"
        ));
    }
    if server_pid == expected_pid {
        return Ok(());
    }

    let mut current_pid = server_pid;
    let mut current_created = creation_time_of(current_pid).ok_or_else(|| {
        format!(
            "sidecar named pipe server PID {server_pid} does not match spawned child PID {expected_pid} (unable to query server process creation time)"
        )
    })?;
    let mut visited = std::collections::HashSet::with_capacity(MAX_NAMED_PIPE_ANCESTOR_DEPTH + 1);
    visited.insert(current_pid);

    for _ in 0..MAX_NAMED_PIPE_ANCESTOR_DEPTH {
        let Some(parent_pid) = parent_of(current_pid) else {
            break;
        };
        if parent_pid == 0 || !visited.insert(parent_pid) {
            break;
        }
        let Some(parent_created) = creation_time_of(parent_pid) else {
            break;
        };
        // Reject PID-reuse spoofing: a genuine parent process cannot have been created strictly
        // after its child process.
        if parent_created > current_created {
            return Err(format!(
                "sidecar named pipe server PID {server_pid} does not match spawned child PID {expected_pid} (ancestor PID {parent_pid} creation time is newer than child PID {current_pid})"
            ));
        }
        if parent_pid == expected_pid {
            return Ok(());
        }
        current_pid = parent_pid;
        current_created = parent_created;
    }

    Err(format!(
        "sidecar named pipe server PID {server_pid} does not match spawned child PID {expected_pid} (and is not a verified descendant)"
    ))
}

#[cfg(target_os = "windows")]
fn snapshot_process_parents() -> Result<std::collections::HashMap<u32, u32>, String> {
    use std::mem::{size_of, zeroed};
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    struct SnapshotGuard(HANDLE);
    impl Drop for SnapshotGuard {
        fn drop(&mut self) {
            if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    // SAFETY: TH32CS_SNAPPROCESS snapshots all processes; pid parameter is ignored (0).
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot.is_null() || snapshot == INVALID_HANDLE_VALUE {
        return Err("CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS) failed".to_string());
    }
    let _guard = SnapshotGuard(snapshot);

    let mut entry: PROCESSENTRY32W = unsafe { zeroed() };
    entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;

    let mut parents = std::collections::HashMap::new();
    // SAFETY: `snapshot` is a valid toolhelp snapshot handle and `entry.dwSize` is initialized.
    if unsafe { Process32FirstW(snapshot, &mut entry) } != 0 {
        loop {
            if entry.th32ProcessID != 0 {
                parents.insert(entry.th32ProcessID, entry.th32ParentProcessID);
            }
            // SAFETY: `snapshot` and `entry` remain valid across iterations.
            if unsafe { Process32NextW(snapshot, &mut entry) } == 0 {
                break;
            }
        }
    }
    Ok(parents)
}

#[cfg(target_os = "windows")]
fn query_process_creation_time(pid: u32) -> Option<u64> {
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    if pid == 0 {
        return None;
    }

    struct ProcGuard(HANDLE);
    impl Drop for ProcGuard {
        fn drop(&mut self) {
            if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    // SAFETY: Least-privilege open to query process creation time for same-user ancestry check.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        return None;
    }
    let _guard = ProcGuard(handle);

    let mut creation = FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    };
    let mut exit = FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    };
    let mut kernel = FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    };
    let mut user = FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    };
    // SAFETY: `handle` is valid and all four FILETIME pointers are valid stack locals.
    let ok = unsafe { GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user) };
    if ok == 0 {
        return None;
    }
    let ticks = ((creation.dwHighDateTime as u64) << 32) | (creation.dwLowDateTime as u64);
    if ticks == 0 {
        return None;
    }
    Some(ticks)
}

/// Verifies a connected Windows Named Pipe client handle belongs to our spawned sidecar child PID
/// (or a verified live descendant such as `node.exe` launched by a Volta / mise / Scoop /
/// Chocolatey shim, checked via `GetNamedPipeServerProcessId` + Toolhelp32 ancestry + monotonic
/// `GetProcessTimes` creation-time validation against PID reuse) AND that the pipe kernel object
/// owner SID matches the current process token's default owner SID (`TokenOwner` —
/// `BUILTIN\Administrators` under elevated UAC tokens, or the user SID under standard tokens) or
/// `TokenUser` SID (`GetSecurityInfo` + `OpenProcessToken` + `EqualSid`).
#[cfg(target_os = "windows")]
pub(crate) fn verify_named_pipe_server_identity(
    raw_handle: std::os::windows::io::RawHandle,
    expected_pid: Option<u32>,
) -> Result<(), String> {
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::{
        CloseHandle, LocalFree, ERROR_SUCCESS, HANDLE, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Security::Authorization::{GetSecurityInfo, SE_KERNEL_OBJECT};
    use windows_sys::Win32::Security::{
        EqualSid, GetTokenInformation, TokenOwner, TokenUser, OWNER_SECURITY_INFORMATION,
        PSECURITY_DESCRIPTOR, PSID, TOKEN_INFORMATION_CLASS, TOKEN_OWNER, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::System::Pipes::GetNamedPipeServerProcessId;
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    struct LocalFreeGuard(PSECURITY_DESCRIPTOR);
    impl Drop for LocalFreeGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    LocalFree(self.0);
                }
            }
        }
    }

    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    fn query_token_info(
        token_handle: HANDLE,
        class: TOKEN_INFORMATION_CLASS,
        min_bytes: usize,
        label: &str,
    ) -> Result<Vec<u64>, String> {
        let mut needed: u32 = 0;
        // SAFETY: First call queries required buffer size in `needed`.
        let _ = unsafe { GetTokenInformation(token_handle, class, null_mut(), 0, &mut needed) };
        if (needed as usize) < min_bytes {
            return Err(format!(
                "GetTokenInformation({label}) returned invalid buffer length"
            ));
        }
        // Align buffer to u64 boundary for safe `*const TOKEN_OWNER` / `*const TOKEN_USER` projection.
        let word_len = (needed as usize).div_ceil(std::mem::size_of::<u64>());
        let mut token_buf = vec![0u64; word_len];
        let buf_bytes =
            u32::try_from(token_buf.len().saturating_mul(std::mem::size_of::<u64>()))
                .map_err(|_| format!("GetTokenInformation({label}) buffer size overflow"))?;
        let mut returned: u32 = 0;
        // SAFETY: `token_buf` has `buf_bytes >= needed` bytes and 8-byte alignment.
        let info_ok = unsafe {
            GetTokenInformation(
                token_handle,
                class,
                token_buf.as_mut_ptr() as *mut core::ffi::c_void,
                buf_bytes,
                &mut returned,
            )
        };
        if info_ok == 0 || (returned as usize) < min_bytes {
            return Err(format!("GetTokenInformation({label}) failed"));
        }
        Ok(token_buf)
    }

    let expected_pid = expected_pid.ok_or_else(|| {
        "refusing sidecar named pipe connection without expected child PID".to_string()
    })?;
    let pipe_handle = raw_handle as HANDLE;
    if pipe_handle.is_null() || pipe_handle == INVALID_HANDLE_VALUE {
        return Err("invalid named pipe handle".to_string());
    }

    // 1. Verify connected pipe server PID matches the spawned sidecar child PID OR is a verified
    //    live descendant of it (Windows shim launchers such as Volta, mise, Scoop, and Chocolatey
    //    spawn the real `node.exe` as a child process without `execve`). Creation-time checks along
    //    every hop reject PID-reuse spoofing, and owner SID verification below remains mandatory.
    let mut server_pid: u32 = 0;
    // SAFETY: `pipe_handle` is a valid connected named pipe handle and `server_pid` is writable.
    let pid_ok = unsafe { GetNamedPipeServerProcessId(pipe_handle, &mut server_pid) };
    if pid_ok == 0 {
        return Err("GetNamedPipeServerProcessId failed for sidecar named pipe".to_string());
    }
    if expected_pid == 0 || server_pid == 0 {
        return Err(format!(
            "sidecar named pipe server PID {server_pid} does not match spawned child PID {expected_pid}"
        ));
    }
    if server_pid != expected_pid {
        let parents = snapshot_process_parents()?;
        verify_pid_matches_or_descends_from(
            server_pid,
            expected_pid,
            |pid| parents.get(&pid).copied(),
            query_process_creation_time,
        )?;
    }

    // 2. Verify pipe kernel object owner SID matches the current process token's `TokenOwner`
    //    (which equals `BUILTIN\Administrators` under elevated tokens and `TokenUser` under
    //    standard tokens) or `TokenUser`.
    let mut pipe_owner_sid: PSID = null_mut();
    let mut sec_desc: PSECURITY_DESCRIPTOR = null_mut();
    // SAFETY: `pipe_handle` is valid; `sec_desc` is freed by `LocalFreeGuard` on drop.
    let sec_status = unsafe {
        GetSecurityInfo(
            pipe_handle,
            SE_KERNEL_OBJECT,
            OWNER_SECURITY_INFORMATION,
            &mut pipe_owner_sid,
            null_mut(),
            null_mut(),
            null_mut(),
            &mut sec_desc,
        )
    };
    let _sec_desc_guard = LocalFreeGuard(sec_desc);
    if sec_status != ERROR_SUCCESS || pipe_owner_sid.is_null() {
        return Err(format!(
            "GetSecurityInfo failed for sidecar named pipe (win32 error {sec_status})"
        ));
    }

    let mut token_handle: HANDLE = null_mut();
    // SAFETY: `GetCurrentProcess()` returns a pseudo-handle; `token_handle` is closed by guard.
    let open_ok = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token_handle) };
    if open_ok == 0 || token_handle.is_null() || token_handle == INVALID_HANDLE_VALUE {
        return Err("OpenProcessToken(TOKEN_QUERY) failed for current process".to_string());
    }
    let _token_guard = HandleGuard(token_handle);

    let owner_buf = query_token_info(
        token_handle,
        TokenOwner,
        std::mem::size_of::<TOKEN_OWNER>(),
        "TokenOwner",
    )?;
    // SAFETY: `owner_buf` contains a valid initialized `TOKEN_OWNER` populated by Win32.
    let current_owner_sid = unsafe { (*(owner_buf.as_ptr() as *const TOKEN_OWNER)).Owner };

    let user_buf = query_token_info(
        token_handle,
        TokenUser,
        std::mem::size_of::<TOKEN_USER>(),
        "TokenUser",
    )?;
    // SAFETY: `user_buf` contains a valid initialized `TOKEN_USER` populated by Win32.
    let current_user_sid = unsafe { (*(user_buf.as_ptr() as *const TOKEN_USER)).User.Sid };

    if current_owner_sid.is_null() && current_user_sid.is_null() {
        return Err("current process token owner and user SIDs are null".to_string());
    }

    // SAFETY: All SIDs remain valid while `_sec_desc_guard`, `owner_buf`, and `user_buf` are live.
    let matches_owner =
        !current_owner_sid.is_null() && unsafe { EqualSid(pipe_owner_sid, current_owner_sid) != 0 };
    let matches_user =
        !current_user_sid.is_null() && unsafe { EqualSid(pipe_owner_sid, current_user_sid) != 0 };
    if !matches_owner && !matches_user {
        return Err(
            "sidecar named pipe owner SID does not match current process TokenOwner or TokenUser SID"
                .to_string(),
        );
    }

    Ok(())
}

/// Converts a `SystemTime` to Windows 100-nanosecond `FILETIME` ticks since `1601-01-01T00:00:00Z`
/// for monotonic process creation-time comparison against PID reuse.
#[cfg(target_os = "windows")]
pub(crate) fn system_time_to_windows_filetime_ticks(time: std::time::SystemTime) -> Option<u64> {
    const WINDOWS_TO_UNIX_EPOCH_SECS: u64 = 11_644_473_600;
    const TICKS_PER_SEC: u64 = 10_000_000;
    let unix_dur = time.duration_since(std::time::UNIX_EPOCH).ok()?;
    let win_secs = unix_dur.as_secs().checked_add(WINDOWS_TO_UNIX_EPOCH_SECS)?;
    let sec_ticks = win_secs.checked_mul(TICKS_PER_SEC)?;
    let subsec_ticks = u64::from(unix_dur.subsec_nanos() / 100);
    sec_ticks.checked_add(subsec_ticks)
}

/// Displays a native Win32 error `MessageBoxW` when `windows_subsystem = "windows"` fails to
/// initialize the WebView2 runtime or main desktop window. Suppressed under `CI=true` or
/// `LEAF_DESKTOP_SUPPRESS_FATAL_DIALOG=1` so headless automation never blocks on a modal prompt.
#[cfg(target_os = "windows")]
pub(crate) fn show_fatal_boot_dialog(title: &str, message: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};

    let ci_suppressed = std::env::var("CI")
        .ok()
        .map(|v| {
            let t = v.trim();
            t.eq_ignore_ascii_case("true") || t == "1"
        })
        .unwrap_or(false);
    let env_suppressed = std::env::var("LEAF_DESKTOP_SUPPRESS_FATAL_DIALOG")
        .ok()
        .map(|v| v.trim() == "1")
        .unwrap_or(false);
    if ci_suppressed || env_suppressed {
        return;
    }

    let wide_title: Vec<u16> = title.encode_utf16().chain([0]).collect();
    let wide_msg: Vec<u16> = message.encode_utf16().chain([0]).collect();
    // SAFETY: Null parent HWND, valid NUL-terminated UTF-16 buffers outliving the modal call.
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            wide_msg.as_ptr(),
            wide_title.as_ptr(),
            MB_ICONERROR | MB_OK,
        );
    }
}

#[cfg(target_os = "windows")]
fn snapshot_process_table_with_names(
) -> Result<std::collections::HashMap<u32, (u32, String)>, String> {
    use std::mem::{size_of, zeroed};
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    struct SnapshotGuard(HANDLE);
    impl Drop for SnapshotGuard {
        fn drop(&mut self) {
            if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    // SAFETY: TH32CS_SNAPPROCESS snapshots all processes; pid parameter is ignored (0).
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot.is_null() || snapshot == INVALID_HANDLE_VALUE {
        return Err("CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS) failed".to_string());
    }
    let _guard = SnapshotGuard(snapshot);

    let mut entry: PROCESSENTRY32W = unsafe { zeroed() };
    entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;

    let mut table = std::collections::HashMap::new();
    // SAFETY: `snapshot` is a valid toolhelp snapshot handle and `entry.dwSize` is initialized.
    if unsafe { Process32FirstW(snapshot, &mut entry) } != 0 {
        loop {
            if entry.th32ProcessID != 0 {
                let nul_pos = entry
                    .szExeFile
                    .iter()
                    .position(|&ch| ch == 0)
                    .unwrap_or(entry.szExeFile.len());
                let exe =
                    String::from_utf16_lossy(&entry.szExeFile[..nul_pos]).to_ascii_lowercase();
                table.insert(entry.th32ProcessID, (entry.th32ParentProcessID, exe));
            }
            // SAFETY: `snapshot` and `entry` remain valid across iterations.
            if unsafe { Process32NextW(snapshot, &mut entry) } == 0 {
                break;
            }
        }
    }
    Ok(table)
}

#[cfg(target_os = "windows")]
pub(crate) enum WindowsOrphanReapOutcome {
    OwnerStillAlive,
    NotRunningOrUnmatched,
    Reaped,
}

/// Reaps a stale Windows `node.exe` orphan (`desktop-sidecar.pid` or `desktop-local-runtime.pid`)
/// ONLY when the owning `desktop_pid` is confirmed dead and `child_pid` is a live `node.exe`
/// created prior to `pid_file_mtime_ticks` (+5s slack) so recycled PIDs are never terminated.
#[cfg(target_os = "windows")]
pub(crate) fn reap_verified_windows_node_orphan(
    desktop_pid: u32,
    child_pid: u32,
    pid_file_mtime_ticks: Option<u64>,
) -> WindowsOrphanReapOutcome {
    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_ACCESS_DENIED, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
    };

    const PID_FILE_CLOCK_SLACK_TICKS: u64 = 50_000_000; // 5 seconds in 100ns FILETIME units

    struct ProcGuard(HANDLE);
    impl Drop for ProcGuard {
        fn drop(&mut self) {
            if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    if child_pid <= 1 || child_pid == std::process::id() {
        return WindowsOrphanReapOutcome::NotRunningOrUnmatched;
    }

    let Ok(proc_table) = snapshot_process_table_with_names() else {
        return WindowsOrphanReapOutcome::NotRunningOrUnmatched;
    };
    let max_created_ticks =
        pid_file_mtime_ticks.map(|t| t.saturating_add(PID_FILE_CLOCK_SLACK_TICKS));

    // 1. Check whether owning `desktop_pid` is still alive (and not a newer recycled PID).
    if desktop_pid > 1 {
        if desktop_pid == std::process::id() {
            return WindowsOrphanReapOutcome::OwnerStillAlive;
        }
        if let Some((_, owner_exe)) = proc_table.get(&desktop_pid) {
            if owner_exe == "leaf-desktop.exe" {
                // SAFETY: Least-privilege open to check owner liveness.
                let owner_h = unsafe {
                    OpenProcess(
                        PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                        0,
                        desktop_pid,
                    )
                };
                if !owner_h.is_null() && owner_h != INVALID_HANDLE_VALUE {
                    let _guard = ProcGuard(owner_h);
                    // SAFETY: `owner_h` has SYNCHRONIZE right.
                    let signaled = unsafe { WaitForSingleObject(owner_h, 0) } == WAIT_OBJECT_0;
                    if !signaled {
                        let owner_not_reused =
                            match (query_process_creation_time(desktop_pid), max_created_ticks) {
                                (Some(created), Some(limit)) => created <= limit,
                                _ => true,
                            };
                        if owner_not_reused {
                            return WindowsOrphanReapOutcome::OwnerStillAlive;
                        }
                    }
                } else if std::io::Error::last_os_error().raw_os_error()
                    == Some(ERROR_ACCESS_DENIED as i32)
                {
                    return WindowsOrphanReapOutcome::OwnerStillAlive;
                }
            }
        }
    }

    // 2. Verify `child_pid` is a live `node.exe` whose creation time predates the PID file write.
    let Some((_, child_exe)) = proc_table.get(&child_pid) else {
        return WindowsOrphanReapOutcome::NotRunningOrUnmatched;
    };
    if child_exe != "node.exe" {
        return WindowsOrphanReapOutcome::NotRunningOrUnmatched;
    }
    let Some(child_created) = query_process_creation_time(child_pid) else {
        return WindowsOrphanReapOutcome::NotRunningOrUnmatched;
    };
    if let Some(limit) = max_created_ticks {
        if child_created > limit {
            return WindowsOrphanReapOutcome::NotRunningOrUnmatched;
        }
    }

    // SAFETY: Open verified orphan `node.exe` for termination and exit wait.
    let child_h = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE | PROCESS_TERMINATE,
            0,
            child_pid,
        )
    };
    if child_h.is_null() || child_h == INVALID_HANDLE_VALUE {
        return WindowsOrphanReapOutcome::NotRunningOrUnmatched;
    }
    let _child_guard = ProcGuard(child_h);
    // SAFETY: `child_h` has SYNCHRONIZE right.
    if unsafe { WaitForSingleObject(child_h, 0) } == WAIT_OBJECT_0 {
        return WindowsOrphanReapOutcome::NotRunningOrUnmatched;
    }

    // Best-effort reap of verified live descendants spawned by the orphan `node.exe`.
    let descendant_pids: Vec<u32> = proc_table
        .keys()
        .copied()
        .filter(|&pid| {
            pid != child_pid
                && pid != std::process::id()
                && verify_pid_matches_or_descends_from(
                    pid,
                    child_pid,
                    |p| proc_table.get(&p).map(|(ppid, _)| *ppid),
                    query_process_creation_time,
                )
                .is_ok()
        })
        .collect();
    for desc_pid in descendant_pids {
        // SAFETY: `desc_pid` is a verified monotonic-creation-time descendant of `child_pid`.
        let desc_h = unsafe { OpenProcess(PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, 0, desc_pid) };
        if !desc_h.is_null() && desc_h != INVALID_HANDLE_VALUE {
            let _desc_guard = ProcGuard(desc_h);
            unsafe {
                TerminateProcess(desc_h, 1);
                WaitForSingleObject(desc_h, 150);
            }
        }
    }

    // SAFETY: `child_h` is a valid handle with PROCESS_TERMINATE | PROCESS_SYNCHRONIZE.
    let terminated = unsafe { TerminateProcess(child_h, 1) } != 0;
    if terminated {
        unsafe {
            WaitForSingleObject(child_h, 500);
        }
        WindowsOrphanReapOutcome::Reaped
    } else {
        WindowsOrphanReapOutcome::NotRunningOrUnmatched
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nsis_hooks_match_the_host_event_and_allow_time_for_bounded_shutdown() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let hooks = include_str!("../windows/installer-hooks.nsh");
        assert_eq!(
            config["bundle"]["windows"]["nsis"]["installerHooks"],
            "windows/installer-hooks.nsh"
        );
        let identifier = config["identifier"].as_str().unwrap();
        let expanded = hooks.replace("${BUNDLEID}", identifier);
        assert!(expanded.contains(&upgrade_event_name(identifier)));
        assert!(expanded.contains(&upgrade_deferred_event_name(identifier)));
        assert!(expanded.contains(&upgrade_cancelled_event_name(identifier)));
        assert!(expanded.contains(&upgrade_installer_active_event_name(identifier)));
        assert!(
            hooks.contains("kernel32::ResetEvent"),
            "NSIS upgrade hook must reset manual-reset event to prevent stale signaled state"
        );
        assert!(
            hooks.contains("kernel32::WaitForSingleObject"),
            "NSIS upgrade hook must poll UpgradeDeferred / UpgradeCancelled events"
        );
        assert!(
            hooks.contains("DetailPrint"),
            "NSIS upgrade hook must surface user-visible wait status when deferred"
        );
        assert!(
            hooks.contains("Abort "),
            "NSIS upgrade hook must abort cleanly when cancelled or still busy instead of hard-killing"
        );
        for hook in ["NSIS_HOOK_PREINSTALL", "NSIS_HOOK_PREUNINSTALL"] {
            let (_, body) = hooks.split_once(&format!("!macro {hook}")).unwrap();
            let (body, _) = body.split_once("!macroend").unwrap();
            assert!(body.contains("!insertmacro LeafShutdownBeforeReplace"));
        }
        let define = |name: &str| -> u64 {
            let prefix = format!("!define {name} ");
            hooks
                .lines()
                .find_map(|line| line.strip_prefix(&prefix))
                .unwrap()
                .parse()
                .unwrap()
        };
        let poll_ms = define("LEAF_SHUTDOWN_POLL_MS");
        let idle_wait_ms = define("LEAF_SHUTDOWN_IDLE_POLLS") * poll_ms;
        assert_eq!(idle_wait_ms, crate::EXIT_SHUTDOWN_MAX_BLOCK_MS + 2_000);
        let busy_wait_ms = define("LEAF_SHUTDOWN_BUSY_POLLS") * poll_ms;
        assert!(
            busy_wait_ms >= 180_000,
            "busy/drain wait window must be >= 180s to avoid colliding with QuitGuard (got {busy_wait_ms}ms)"
        );
    }

    #[test]
    fn upgrade_coordinator_tracks_generations_defer_cancel_and_clear() {
        let test_id = format!("leaf.test.coord.{}", std::process::id());
        let coord = WindowsUpgradeCoordinator::new(&test_id, true);
        assert!(!coord.mark_cancelled());

        let g1 = coord.prepare_for_signal();
        assert!(coord.is_active_for(g1));
        assert!(coord.mark_deferred(g1));
        assert!(!coord.mark_deferred(g1.wrapping_add(1)));

        // Cancel clears active state and prevents stale generation from re-deferring.
        assert!(coord.mark_cancelled());
        assert!(!coord.is_active_for(g1));
        assert!(!coord.mark_deferred(g1));
        assert!(!coord.mark_cancelled());

        // New signal starts a fresh generation and fences the previous one.
        let g2 = coord.prepare_for_signal();
        assert_ne!(g1, g2);
        assert!(coord.is_active_for(g2));
        assert!(!coord.clear_if_generation(g1));
        assert!(coord.clear_if_generation(g2));
        assert!(!coord.is_active_for(g2));

        let g3 = coord.prepare_for_signal();
        coord.mark_completed();
        assert!(!coord.is_active_for(g3));
        assert!(!coord.mark_cancelled());
    }

    #[test]
    fn upgrade_coordinator_fences_concurrent_installer_exit_user_cancel_and_resignal() {
        let coord = WindowsUpgradeCoordinator::new("leaf.test.coord.disabled", false);
        let g1 = coord.prepare_for_signal();
        assert!(coord.mark_deferred(g1));

        // Rapid re-signal from a restarted NSIS installer advances generation immediately;
        // the old drain-watcher task for g1 must fail closed on both defer and clear.
        let g2 = coord.prepare_for_signal();
        assert!(!coord.is_active_for(g1));
        assert!(coord.is_active_for(g2));
        assert!(!coord.mark_deferred(g1));
        assert!(!coord.clear_if_generation(g1));
        assert!(
            coord.is_active_for(g2),
            "stale watcher clear must not abort active generation"
        );

        // User cancel wins first; subsequent watcher clear or late defer on g2 is a no-op.
        assert!(coord.mark_cancelled());
        assert!(!coord.clear_if_generation(g2));
        assert!(!coord.mark_deferred(g2));
        assert!(!coord.is_active_for(g2));
    }

    #[test]
    fn upgrade_listener_skips_isolated_instances() {
        assert!(should_listen_for_upgrade(false));
        assert!(!should_listen_for_upgrade(true));
    }

    #[cfg(windows)]
    #[test]
    fn installer_signal_resets_stale_state_defers_while_busy_and_exits_when_idle() {
        use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::{mpsc, Arc};
        use std::time::Duration;
        use windows_sys::Win32::System::Threading::{
            CreateEventW, OpenEventW, SetEvent, EVENT_MODIFY_STATE,
        };

        let name = upgrade_event_name(&format!("leaf.test.{}", std::process::id()));
        let wide: Vec<_> = name.encode_utf16().chain([0]).collect();
        // Simulate a stale signaled manual-reset event still held open by a prior process.
        // SAFETY: Private test event name, NUL-terminated.
        let stale_raw = unsafe { CreateEventW(std::ptr::null(), 1, 1, wide.as_ptr()) };
        assert!(!stale_raw.is_null());
        // SAFETY: CreateEventW returned a valid owned handle.
        let _stale_holder = unsafe { OwnedHandle::from_raw_handle(stale_raw) };

        let (tx, rx) = mpsc::channel();
        let checks = Arc::new(AtomicUsize::new(0));
        let checks_in_cb = Arc::clone(&checks);
        let tx_check = tx.clone();
        listen_for_upgrade(
            &name,
            move || {
                let n = checks_in_cb.fetch_add(1, Ordering::SeqCst);
                tx_check.send(("check", n)).unwrap();
                // Defer first signal (busy tasks), proceed on second (idle).
                n >= 1
            },
            move || tx.send(("shutdown", 0)).unwrap(),
        )
        .unwrap();

        // Startup ResetEvent must have cleared the pre-signaled event (no immediate self-exit).
        assert_eq!(
            rx.recv_timeout(Duration::from_millis(200)),
            Err(mpsc::RecvTimeoutError::Timeout)
        );

        // SAFETY: Mirror the NSIS hook using only this test's private event name.
        let raw = unsafe { OpenEventW(EVENT_MODIFY_STATE, 0, wide.as_ptr()) };
        assert!(!raw.is_null());
        // SAFETY: OpenEventW returned a valid, owned handle with modify rights.
        let event = unsafe { OwnedHandle::from_raw_handle(raw) };

        // First signal: checked once, deferred, and ResetEvent prevents spin.
        assert_ne!(unsafe { SetEvent(event.as_raw_handle()) }, 0);
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(3)).unwrap(),
            ("check", 0)
        );
        assert_eq!(
            rx.recv_timeout(Duration::from_millis(200)),
            Err(mpsc::RecvTimeoutError::Timeout)
        );

        // Second signal: checked again, proceeds to shutdown and closes listener thread.
        assert_ne!(unsafe { SetEvent(event.as_raw_handle()) }, 0);
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(3)).unwrap(),
            ("check", 1)
        );
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(3)).unwrap(),
            ("shutdown", 0)
        );
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(3)),
            Err(mpsc::RecvTimeoutError::Disconnected)
        );
    }

    #[test]
    fn job_object_initializes_cleanly() {
        let _job = WindowsJobObject::new().expect("WindowsJobObject::new must succeed");
    }

    #[cfg(windows)]
    #[test]
    fn job_assignment_error_contains_pid_and_windows_error() {
        let job = WindowsJobObject::new().expect("create job");
        let err = job.assign_pid(0).expect_err("PID 0 cannot be opened");
        assert!(err.contains("OpenProcess failed for pid 0"));
        assert!(err.contains("os error"));
    }

    #[test]
    fn verify_pid_matches_or_descends_from_accepts_direct_and_shim_descendant_chains() {
        use std::collections::HashMap;

        // 1. Direct match fast path (does not require parent map or creation time lookups)
        verify_pid_matches_or_descends_from(4242, 4242, |_| None, |_| None)
            .expect("direct PID match must pass");

        // 2. Single-hop Windows shim (Volta/mise/Scoop/Chocolatey): shim (1000) -> node.exe (2000)
        let parents: HashMap<u32, u32> = HashMap::from([(2000, 1000), (1000, 500)]);
        let times: HashMap<u32, u64> = HashMap::from([(500, 10), (1000, 100), (2000, 150)]);
        verify_pid_matches_or_descends_from(
            2000,
            1000,
            |pid| parents.get(&pid).copied(),
            |pid| times.get(&pid).copied(),
        )
        .expect("single-hop shim child node.exe must pass");

        // Equal 100ns FILETIME tick between shim and child is valid (non-decreasing)
        let same_tick_times: HashMap<u32, u64> = HashMap::from([(1000, 100), (2000, 100)]);
        verify_pid_matches_or_descends_from(
            2000,
            1000,
            |pid| parents.get(&pid).copied(),
            |pid| same_tick_times.get(&pid).copied(),
        )
        .expect("equal FILETIME creation tick between shim and child must pass");

        // 3. Multi-hop wrapper chain (shim -> cmd -> node.exe)
        let multi_parents: HashMap<u32, u32> = HashMap::from([(3000, 2000), (2000, 1000)]);
        let multi_times: HashMap<u32, u64> = HashMap::from([(1000, 100), (2000, 120), (3000, 150)]);
        verify_pid_matches_or_descends_from(
            3000,
            1000,
            |pid| multi_parents.get(&pid).copied(),
            |pid| multi_times.get(&pid).copied(),
        )
        .expect("multi-hop shim wrapper chain must pass");

        // 4. Exact MAX_NAMED_PIPE_ANCESTOR_DEPTH succeeds; depth + 1 fails closed
        let mut deep_parents = HashMap::new();
        let mut deep_times = HashMap::new();
        let root_pid = 10_000u32;
        deep_times.insert(root_pid, 1_000u64);
        for hop in 1..=(MAX_NAMED_PIPE_ANCESTOR_DEPTH as u32 + 1) {
            let pid = root_pid + hop;
            deep_parents.insert(pid, pid - 1);
            deep_times.insert(pid, 1_000u64 + hop as u64);
        }
        let exact_depth_pid = root_pid + MAX_NAMED_PIPE_ANCESTOR_DEPTH as u32;
        verify_pid_matches_or_descends_from(
            exact_depth_pid,
            root_pid,
            |pid| deep_parents.get(&pid).copied(),
            |pid| deep_times.get(&pid).copied(),
        )
        .expect("exact MAX_NAMED_PIPE_ANCESTOR_DEPTH must pass");

        let too_deep_pid = exact_depth_pid + 1;
        let err = verify_pid_matches_or_descends_from(
            too_deep_pid,
            root_pid,
            |pid| deep_parents.get(&pid).copied(),
            |pid| deep_times.get(&pid).copied(),
        )
        .unwrap_err();
        assert!(
            err.contains("does not match spawned child PID"),
            "err={err}"
        );
    }

    #[test]
    fn verify_pid_matches_or_descends_from_rejects_unrelated_siblings_ancestors_cycles_and_pid_reuse(
    ) {
        use std::collections::HashMap;

        // Tree:
        //   host (500, t=10)
        //     ├── expected_shim (1000, t=100)
        //     └── sibling_proc  (1001, t=110)
        //   unrelated_root (9000, t=5) -> unrelated_proc (9001, t=200)
        let parents: HashMap<u32, u32> =
            HashMap::from([(1000, 500), (1001, 500), (9001, 9000), (9000, 0)]);
        let times: HashMap<u32, u64> =
            HashMap::from([(500, 10), (1000, 100), (1001, 110), (9000, 5), (9001, 200)]);

        // Unrelated process fails closed
        let err = verify_pid_matches_or_descends_from(
            9001,
            1000,
            |pid| parents.get(&pid).copied(),
            |pid| times.get(&pid).copied(),
        )
        .unwrap_err();
        assert!(
            err.contains("does not match spawned child PID"),
            "err={err}"
        );

        // Sibling sharing the same parent (500) must NOT be accepted as a descendant of 1000
        assert!(verify_pid_matches_or_descends_from(
            1001,
            1000,
            |pid| parents.get(&pid).copied(),
            |pid| times.get(&pid).copied(),
        )
        .is_err());

        // Parent/ancestor (500) of expected_pid (1000) must NOT be accepted
        assert!(verify_pid_matches_or_descends_from(
            500,
            1000,
            |pid| parents.get(&pid).copied(),
            |pid| times.get(&pid).copied(),
        )
        .is_err());

        // PID-reuse spoofing: attacker (2000, created at t=50) had dead parent PID 1000,
        // and our newly spawned shim reused PID 1000 at t=100 (> 50) -> MUST reject!
        let reused_parents: HashMap<u32, u32> = HashMap::from([(2000, 1000)]);
        let reused_times: HashMap<u32, u64> = HashMap::from([(2000, 50), (1000, 100)]);
        let reuse_err = verify_pid_matches_or_descends_from(
            2000,
            1000,
            |pid| reused_parents.get(&pid).copied(),
            |pid| reused_times.get(&pid).copied(),
        )
        .unwrap_err();
        assert!(
            reuse_err.contains("creation time is newer than child PID"),
            "reuse_err={reuse_err}"
        );

        // Intermediate PID-reuse spoofing: 3000 (t=80) -> 2000 (t=90, newer!) -> 1000 (t=10) -> MUST reject!
        let mid_reused_parents: HashMap<u32, u32> = HashMap::from([(3000, 2000), (2000, 1000)]);
        let mid_reused_times: HashMap<u32, u64> =
            HashMap::from([(3000, 80), (2000, 90), (1000, 10)]);
        assert!(verify_pid_matches_or_descends_from(
            3000,
            1000,
            |pid| mid_reused_parents.get(&pid).copied(),
            |pid| mid_reused_times.get(&pid).copied(),
        )
        .is_err());

        // Missing/inaccessible process creation time (e.g. cross-user/elevated OpenProcess failure) -> fail closed
        assert!(verify_pid_matches_or_descends_from(
            2000,
            1000,
            |pid| reused_parents.get(&pid).copied(),
            |pid| if pid == 2000 { Some(200) } else { None },
        )
        .is_err());
        assert!(verify_pid_matches_or_descends_from(
            2000,
            1000,
            |pid| reused_parents.get(&pid).copied(),
            |_| None,
        )
        .is_err());

        // Self-parent, 2-cycle, and zero PIDs fail closed without looping
        let cyclic_parents: HashMap<u32, u32> =
            HashMap::from([(2000, 2001), (2001, 2000), (3000, 3000)]);
        let cyclic_times: HashMap<u32, u64> =
            HashMap::from([(2000, 100), (2001, 100), (3000, 100)]);
        assert!(verify_pid_matches_or_descends_from(
            2000,
            1000,
            |pid| cyclic_parents.get(&pid).copied(),
            |pid| cyclic_times.get(&pid).copied(),
        )
        .is_err());
        assert!(verify_pid_matches_or_descends_from(
            3000,
            1000,
            |pid| cyclic_parents.get(&pid).copied(),
            |pid| cyclic_times.get(&pid).copied(),
        )
        .is_err());
        assert!(verify_pid_matches_or_descends_from(0, 1000, |_| None, |_| None).is_err());
        assert!(verify_pid_matches_or_descends_from(1000, 0, |_| None, |_| None).is_err());
        assert!(verify_pid_matches_or_descends_from(0, 0, |_| None, |_| None).is_err());
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn verify_named_pipe_server_identity_accepts_own_token_owner_and_rejects_mismatch() {
        use std::os::windows::io::AsRawHandle;
        use tokio::net::windows::named_pipe::{ClientOptions, ServerOptions};
        use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
        use windows_sys::Win32::Storage::FileSystem::{SECURITY_ANONYMOUS, SECURITY_SQOS_PRESENT};

        let pipe_name = format!(
            r"\\.\pipe\leaf-desktop-verify-identity-test-{}",
            std::process::id()
        );
        let server = ServerOptions::new()
            .first_pipe_instance(true)
            .create(&pipe_name)
            .expect("create test named pipe server");
        let client = ClientOptions::new()
            .security_qos_flags(SECURITY_SQOS_PRESENT | SECURITY_ANONYMOUS)
            .open(&pipe_name)
            .expect("connect test named pipe client");
        server.connect().await.expect("accept test client");

        // Own PID + current process TokenOwner/TokenUser must pass (standard & elevated tokens).
        verify_named_pipe_server_identity(client.as_raw_handle(), Some(std::process::id()))
            .expect("own pipe server identity must verify");

        // Verified parent PID (simulating a Windows shim parent spawning this process) must pass
        // when the parent process is live and accessible under the same user token.
        if let Ok(parents) = snapshot_process_parents() {
            if let Some(&parent_pid) = parents.get(&std::process::id()) {
                if parent_pid != 0 && query_process_creation_time(parent_pid).is_some() {
                    verify_named_pipe_server_identity(client.as_raw_handle(), Some(parent_pid))
                        .expect("pipe server descending from verified live parent PID must pass");
                }
            }
        }

        // Mismatched PID must fail closed.
        let mismatch = verify_named_pipe_server_identity(
            client.as_raw_handle(),
            Some(std::process::id().wrapping_add(1)),
        )
        .unwrap_err();
        assert!(mismatch.contains("does not match spawned child PID"));

        // Missing expected PID and INVALID_HANDLE_VALUE must fail closed.
        assert!(verify_named_pipe_server_identity(client.as_raw_handle(), None).is_err());
        assert!(verify_named_pipe_server_identity(
            INVALID_HANDLE_VALUE as std::os::windows::io::RawHandle,
            Some(std::process::id()),
        )
        .is_err());
    }
}
