//! Finder can send Reopen without launching another process. A second process, if
//! started, only notifies the resident host before exiting. In either case only
//! the resident host can drain its children and relinquish the single-instance lock.

use crate::sidecar::SidecarSupervisor;
use crate::tray_and_hotkeys::{ActiveTaskState, QUIT_STATUS_POLL_TIMEOUT_MS};
use crate::{show_and_focus_main_window, AppState};
use semver::Version;
use serde::Deserialize;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};
use tauri::{AppHandle, Manager};

/// Minimum interval between `WindowEvent::Focused(true)` bundle replacement probes
/// so routine Cmd+Tab / space switching does zero filesystem I/O.
const FOCUS_CHECK_MIN_INTERVAL: Duration = Duration::from_secs(2);
/// Suppresses automatic focus-triggered re-prompts for the exact same replacement
/// bundle after the user clicks "稍后" (explicit Dock Reopen or a newer bundle still prompts).
const FOCUS_DISMISS_COOLDOWN: Duration = Duration::from_secs(300);
/// Bounded graceful drain window after the user explicitly confirms restart on macOS
/// so in-flight multi-step worker -> root handoffs can finish cleanly to 0 before restart.
const MACOS_CONFIRMED_DRAIN_POLL_INTERVAL_MS: u64 = 500;
const MACOS_CONFIRMED_DRAIN_MAX_WAIT_SECS: u64 = 10;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileId {
    dev: u64,
    ino: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileStamp {
    file_id: Option<FileId>,
    len: u64,
    modified: Option<SystemTime>,
}

fn file_id(path: &Path) -> Option<FileId> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = std::fs::metadata(path).ok()?;
        Some(FileId {
            dev: meta.dev(),
            ino: meta.ino(),
        })
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        None
    }
}

fn file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = std::fs::metadata(path).ok()?;
    #[cfg(unix)]
    let file_id = {
        use std::os::unix::fs::MetadataExt;
        Some(FileId {
            dev: meta.dev(),
            ino: meta.ino(),
        })
    };
    #[cfg(not(unix))]
    let file_id = None;
    Some(FileStamp {
        file_id,
        len: meta.len(),
        modified: meta.modified().ok(),
    })
}

fn info_plist_path(binary: &Path) -> Option<PathBuf> {
    Some(binary.parent()?.parent()?.join("Info.plist"))
}

fn is_trashed_path(path: &Path) -> bool {
    path.components().any(|component| {
        matches!(
            component,
            Component::Normal(name) if name == ".Trash" || name == ".Trashes"
        )
    })
}

fn bundle_root(binary: &Path) -> Option<PathBuf> {
    let macos = binary.parent()?;
    let contents = macos.parent()?;
    let app = contents.parent()?;
    (macos.ends_with("MacOS")
        && contents.ends_with("Contents")
        && app.extension().and_then(|s| s.to_str()) == Some("app"))
    .then(|| app.to_path_buf())
}

#[cfg(target_os = "macos")]
fn live_executable_path() -> Option<PathBuf> {
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStringExt;
    extern "C" {
        fn proc_pidpath(pid: i32, buffer: *mut u8, buffersize: u32) -> i32;
    }
    const PROC_PIDPATHINFO_MAXSIZE: usize = 4096;
    let pid = i32::try_from(std::process::id()).ok()?;
    let mut buf = vec![0u8; PROC_PIDPATHINFO_MAXSIZE];
    // SAFETY: `buf` is valid writable memory of `buf.len()` bytes; `proc_pidpath`
    // writes at most `buffersize` bytes and returns the byte length (excluding NUL) or <= 0.
    let len = unsafe { proc_pidpath(pid, buf.as_mut_ptr(), buf.len() as u32) };
    if len <= 0 || (len as usize) > buf.len() {
        return None;
    }
    buf.truncate(len as usize);
    Some(PathBuf::from(OsString::from_vec(buf)))
}

#[cfg(not(target_os = "macos"))]
fn live_executable_path() -> Option<PathBuf> {
    None
}

fn default_fallback_binaries(running_binary: &Path, executable: &str) -> Vec<PathBuf> {
    let mut app_names = Vec::new();
    if let Some(name) =
        bundle_root(running_binary).and_then(|root| root.file_name().map(|n| n.to_os_string()))
    {
        app_names.push(name);
    }
    let default_name = std::ffi::OsString::from("Leaf Agent.app");
    if !app_names.iter().any(|n| n == &default_name) {
        app_names.push(default_name);
    }

    let mut dirs = vec![PathBuf::from("/Applications")];
    if let Some(home) = std::env::var_os("HOME").filter(|h| !h.is_empty()) {
        dirs.push(PathBuf::from(home).join("Applications"));
    }

    let mut candidates = Vec::new();
    for dir in dirs {
        for app_name in &app_names {
            let candidate = dir.join(app_name).join("Contents/MacOS").join(executable);
            if candidate != running_binary && !candidates.contains(&candidate) {
                candidates.push(candidate);
            }
        }
    }
    candidates
}

#[derive(Debug, Deserialize, PartialEq)]
struct Bundle {
    #[serde(rename = "CFBundleIdentifier")]
    identifier: String,
    #[serde(rename = "CFBundleExecutable")]
    executable: String,
    #[serde(rename = "CFBundleShortVersionString")]
    version: Version,
    #[serde(rename = "CFBundleVersion")]
    build: String,
}

impl Bundle {
    fn read(binary: &Path) -> Option<Self> {
        let macos = binary.parent()?;
        let contents = macos.parent()?;
        if !macos.ends_with("MacOS")
            || !contents.ends_with("Contents")
            || contents.parent()?.extension()? != "app"
            || binary.canonicalize().ok()? != binary
            || !binary.is_file()
        {
            return None;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if binary.metadata().ok()?.permissions().mode() & 0o111 == 0 {
                return None;
            }
        }
        let info: Self = plist::from_file(contents.join("Info.plist")).ok()?;
        (info.executable == binary.file_name()?.to_str()?).then_some(info)
    }

    fn same_app(&self, running: &Self) -> bool {
        self.identifier == running.identifier && self.executable == running.executable
    }

    fn newer_than(&self, running: &Self) -> bool {
        if !self.same_app(running) {
            return false;
        }
        // Our macOS packager emits YYYYMMDD.HHMM, including for same-release rebuilds.
        fn stamped(s: &str) -> bool {
            let Some((date, time)) = s.split_once('.') else {
                return false;
            };
            date.len() == 8
                && time.len() == 4
                && date.bytes().chain(time.bytes()).all(|b| b.is_ascii_digit())
        }
        match self.version.cmp_precedence(&running.version) {
            std::cmp::Ordering::Greater => true,
            std::cmp::Ordering::Equal => {
                stamped(&self.build) && stamped(&running.build) && self.build > running.build
            }
            std::cmp::Ordering::Less => false,
        }
    }
}

fn is_complete_bundle(binary: &Path, disk: &Bundle) -> bool {
    // Don't quit mid-copy when Finder hasn't installed the runtime or UI yet.
    let Some(contents) = binary.parent().and_then(Path::parent) else {
        return false;
    };
    let resources = contents.join("Resources/resources");
    let runtime = resources.join("runtime");
    let Ok(package) = std::fs::read(runtime.join("package.json")) else {
        return false;
    };
    let Ok(manifest) = serde_json::from_slice::<serde_json::Value>(&package) else {
        return false;
    };
    manifest["version"] == disk.version.to_string()
        && resources.join("sidecar/ipc-transport.mjs").is_file()
        && runtime.join("bin/desktop-runtime.mjs").is_file()
        && runtime.join("bin/leaf.mjs").is_file()
        && runtime.join("apps/console/dist/index.html").is_file()
}

#[derive(Debug, PartialEq)]
struct PendingTarget {
    bundle: Bundle,
    binary: PathBuf,
    file_id: Option<FileId>,
    is_upgrade: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DismissedTargetKey {
    binary: PathBuf,
    file_id: Option<FileId>,
    version: Version,
    build: String,
}

impl PendingTarget {
    fn dismiss_key(&self) -> DismissedTargetKey {
        DismissedTargetKey {
            binary: self.binary.clone(),
            file_id: self.file_id,
            version: self.bundle.version.clone(),
            build: self.bundle.build.clone(),
        }
    }
}

#[derive(Debug, Default)]
struct FocusCheckState {
    last_probe: Option<Instant>,
    probe_in_flight: bool,
    dismissed: Option<(DismissedTargetKey, Instant)>,
}

struct Installation {
    binary: PathBuf,
    info_plist: Option<PathBuf>,
    running: Bundle,
    running_id: Option<FileId>,
    running_binary_stamp: Option<FileStamp>,
    running_plist_stamp: Option<FileStamp>,
    fallback_binaries: Vec<PathBuf>,
    relaunch_bundle: Mutex<Option<PathBuf>>,
    pending: AtomicBool,
    focus_state: Mutex<FocusCheckState>,
    #[cfg(test)]
    simulated_live_path: Mutex<Option<PathBuf>>,
}

enum Reopen {
    Focus,
    Pending,
    CheckTasks(PendingTarget),
}

impl Installation {
    fn new(binary: PathBuf, running: Bundle, fallback_binaries: Vec<PathBuf>) -> Self {
        let info_plist = info_plist_path(&binary);
        let running_id = file_id(&binary);
        let running_binary_stamp = file_stamp(&binary);
        let running_plist_stamp = info_plist.as_deref().and_then(file_stamp);
        Self {
            binary,
            info_plist,
            running,
            running_id,
            running_binary_stamp,
            running_plist_stamp,
            fallback_binaries,
            relaunch_bundle: Mutex::new(None),
            pending: AtomicBool::new(false),
            focus_state: Mutex::new(FocusCheckState::default()),
            #[cfg(test)]
            simulated_live_path: Mutex::new(None),
        }
    }

    fn running_is_trashed(&self) -> bool {
        if is_trashed_path(&self.binary) {
            return true;
        }
        #[cfg(test)]
        if let Ok(guard) = self.simulated_live_path.lock() {
            if let Some(ref simulated) = *guard {
                return is_trashed_path(simulated);
            }
        }
        live_executable_path().is_some_and(|live| is_trashed_path(&live))
    }

    /// Fast-path `stat()` pre-filter for `WindowEvent::Focused(true)`: performs at most
    /// two `stat()` syscalls (`binary` + `Info.plist`) and skips XML/JSON/fallback I/O
    /// whenever the running bundle on disk is untouched.
    fn needs_full_update_scan(&self) -> bool {
        if is_trashed_path(&self.binary) {
            return true;
        }
        #[cfg(test)]
        if self.running_is_trashed() {
            return true;
        }
        match self.running_binary_stamp {
            Some(expected) => {
                if file_stamp(&self.binary) != Some(expected) {
                    return true;
                }
            }
            None => return true,
        }
        if let Some(ref plist_path) = self.info_plist {
            match self.running_plist_stamp {
                Some(expected) => {
                    if file_stamp(plist_path) != Some(expected) {
                        return true;
                    }
                }
                None => return true,
            }
        }
        false
    }

    fn try_claim_focus_probe_at(&self, now: Instant) -> bool {
        if self.pending.load(Ordering::SeqCst) {
            return false;
        }
        let mut guard = self.focus_state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.probe_in_flight {
            return false;
        }
        if guard
            .last_probe
            .is_some_and(|prev| now.saturating_duration_since(prev) < FOCUS_CHECK_MIN_INTERVAL)
        {
            return false;
        }
        guard.last_probe = Some(now);
        guard.probe_in_flight = true;
        true
    }

    fn finish_focus_probe(&self) {
        let mut guard = self.focus_state.lock().unwrap_or_else(|e| e.into_inner());
        guard.probe_in_flight = false;
    }

    fn is_focus_dismissed_at(&self, target: &PendingTarget, now: Instant) -> bool {
        let guard = self.focus_state.lock().unwrap_or_else(|e| e.into_inner());
        guard.dismissed.as_ref().is_some_and(|(key, at)| {
            key == &target.dismiss_key()
                && now.saturating_duration_since(*at) < FOCUS_DISMISS_COOLDOWN
        })
    }

    fn record_focus_dismiss_at(&self, target: &PendingTarget, now: Instant) {
        let mut guard = self.focus_state.lock().unwrap_or_else(|e| e.into_inner());
        guard.dismissed = Some((target.dismiss_key(), now));
    }

    fn focus_check_at(&self, now: Instant) -> Reopen {
        if !self.needs_full_update_scan() {
            return Reopen::Focus;
        }
        let Some(target) = self.update() else {
            return Reopen::Focus;
        };
        if self.is_focus_dismissed_at(&target, now) {
            return Reopen::Focus;
        }
        if self.pending.swap(true, Ordering::SeqCst) {
            Reopen::Pending
        } else {
            Reopen::CheckTasks(target)
        }
    }

    fn reopen(&self) -> Reopen {
        let Some(target) = self.update() else {
            return Reopen::Focus;
        };
        if self.pending.swap(true, Ordering::SeqCst) {
            Reopen::Pending
        } else {
            Reopen::CheckTasks(target)
        }
    }

    fn invocation_binary(&self, raw: &str) -> Option<PathBuf> {
        let raw = PathBuf::from(raw.trim());
        if raw.as_os_str().is_empty() {
            return None;
        }
        let mut candidates = vec![raw.clone()];
        if raw.extension().and_then(|ext| ext.to_str()) == Some("app") {
            candidates.push(raw.join("Contents/MacOS").join(&self.running.executable));
        }
        for candidate in candidates {
            let Ok(canonical) = candidate.canonicalize() else {
                continue;
            };
            if self.fallback_binaries.iter().any(|fallback| {
                fallback
                    .canonicalize()
                    .ok()
                    .is_some_and(|path| path == canonical)
            }) {
                return Some(canonical);
            }
        }
        None
    }

    fn reopen_from_invocation(&self, raw: Option<&str>) -> Reopen {
        if let Some(candidate) = raw.and_then(|value| self.invocation_binary(value)) {
            if let Some(disk) = Bundle::read(&candidate) {
                if disk.same_app(&self.running) && is_complete_bundle(&candidate, &disk) {
                    let is_upgrade = disk.newer_than(&self.running);
                    if is_upgrade || candidate != self.binary {
                        return if self.pending.swap(true, Ordering::SeqCst) {
                            Reopen::Pending
                        } else {
                            Reopen::CheckTasks(PendingTarget {
                                bundle: disk,
                                binary: candidate.clone(),
                                file_id: file_id(&candidate),
                                is_upgrade,
                            })
                        };
                    }
                }
            }
        }
        self.reopen()
    }

    fn should_restart(&self, target: &PendingTarget, approved: bool) -> bool {
        if approved
            && (self.update().as_ref() == Some(target)
                || (target.binary != self.binary && self.matches_target(target)))
        {
            return true;
        }
        self.pending.store(false, Ordering::SeqCst);
        false
    }

    fn matches_target(&self, target: &PendingTarget) -> bool {
        let Some(disk) = Bundle::read(&target.binary) else {
            return false;
        };
        disk == target.bundle
            && is_complete_bundle(&target.binary, &disk)
            && file_id(&target.binary) == target.file_id
    }

    fn update(&self) -> Option<PendingTarget> {
        let running_trashed = self.running_is_trashed();
        if !is_trashed_path(&self.binary) {
            if let Some(disk) = Bundle::read(&self.binary) {
                if is_complete_bundle(&self.binary, &disk) {
                    let disk_id = file_id(&self.binary);
                    let is_upgrade = disk.newer_than(&self.running);
                    let replaced_on_disk = running_trashed
                        || (self.running_id.is_some() && disk_id != self.running_id);
                    if is_upgrade || (replaced_on_disk && disk.same_app(&self.running)) {
                        return Some(PendingTarget {
                            bundle: disk,
                            binary: self.binary.clone(),
                            file_id: disk_id,
                            is_upgrade,
                        });
                    }
                    // A resident copy launched from Downloads/DMG can remain intact while a
                    // newer bundle is installed in /Applications. Check that standard fallback
                    // before the intact-resident early return.
                    for candidate in &self.fallback_binaries {
                        if is_trashed_path(candidate) {
                            continue;
                        }
                        let Some(fallback) = Bundle::read(candidate) else {
                            continue;
                        };
                        if fallback.same_app(&self.running)
                            && fallback.newer_than(&self.running)
                            && is_complete_bundle(candidate, &fallback)
                        {
                            return Some(PendingTarget {
                                bundle: fallback,
                                binary: candidate.clone(),
                                file_id: file_id(candidate),
                                is_upgrade: true,
                            });
                        }
                    }
                    // The original non-trashed bundle is still intact and unchanged.
                    return None;
                }
            }
        }

        // Only look for a replacement in standard Applications folders when the
        // resident binary itself is in Trash or no longer exists at its original path.
        // If a non-trashed bundle exists at `self.binary` (e.g. mid-copy), wait for it.
        if !is_trashed_path(&self.binary) && self.binary.exists() {
            return None;
        }

        for candidate in &self.fallback_binaries {
            if is_trashed_path(candidate) {
                continue;
            }
            let Some(disk) = Bundle::read(candidate) else {
                continue;
            };
            if disk.same_app(&self.running) && is_complete_bundle(candidate, &disk) {
                let is_upgrade = disk.newer_than(&self.running);
                return Some(PendingTarget {
                    bundle: disk,
                    binary: candidate.clone(),
                    file_id: file_id(candidate),
                    is_upgrade,
                });
            }
        }
        None
    }

    fn schedule_relaunch_bundle(&self, bundle: PathBuf) {
        if let Ok(mut guard) = self.relaunch_bundle.lock() {
            *guard = Some(bundle);
        }
    }

    fn take_relaunch_bundle(&self) -> Option<PathBuf> {
        self.relaunch_bundle
            .lock()
            .ok()
            .and_then(|mut guard| guard.take())
    }
}

pub(super) fn remember_bundle(app: &AppHandle) {
    // Same cached, symlink-checked path Tauri will relaunch. Never trust a path
    // supplied over the single-instance socket, or NSBundle's cached plist on reopen.
    let Ok(binary) = tauri::process::current_binary(&app.env()) else {
        return;
    };
    let Some(running) = Bundle::read(&binary) else {
        return;
    };
    if running.identifier == app.config().identifier
        && running.version == app.package_info().version
    {
        let fallback_binaries = default_fallback_binaries(&binary, &running.executable);
        app.manage(Installation::new(binary, running, fallback_binaries));
    }
}

fn interruption_warning(tasks: ActiveTaskState) -> Option<String> {
    match tasks {
        ActiveTaskState::Known(0) => None,
        ActiveTaskState::Known(n) => Some(format!("重启会中断正在运行的 {n} 个任务。")),
        ActiveTaskState::Unknown => {
            Some("暂时无法确认任务状态。重启可能中断正在运行的任务。".into())
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MacosDrainWaitResult {
    DrainedIdle,
    GraceElapsed,
    Aborted,
}

async fn wait_for_macos_confirmed_drain<P, PFut, S, SFut, V>(
    max_polls: usize,
    mut still_valid: V,
    mut poll_tasks: P,
    mut sleep_tick: S,
) -> MacosDrainWaitResult
where
    V: FnMut() -> bool,
    P: FnMut() -> PFut,
    PFut: std::future::Future<Output = ActiveTaskState>,
    S: FnMut() -> SFut,
    SFut: std::future::Future<Output = ()>,
{
    for poll_idx in 0..=max_polls {
        if !still_valid() {
            return MacosDrainWaitResult::Aborted;
        }
        if poll_tasks().await == ActiveTaskState::Known(0) {
            return if still_valid() {
                MacosDrainWaitResult::DrainedIdle
            } else {
                MacosDrainWaitResult::Aborted
            };
        }
        if poll_idx < max_polls {
            sleep_tick().await;
        }
    }
    if still_valid() {
        MacosDrainWaitResult::GraceElapsed
    } else {
        MacosDrainWaitResult::Aborted
    }
}

fn spawn_upgrade_flow(app: AppHandle, sidecar: Arc<SidecarSupervisor>, target: PendingTarget) {
    tauri::async_runtime::spawn(async move {
        // 1. Query active tasks FIRST without engaging update_drain so in-flight tasks
        //    and multi-step worker -> root handoffs never freeze while a prompt is open.
        let mut tasks = sidecar
            .query_live_active_tasks(QUIT_STATUS_POLL_TIMEOUT_MS)
            .await;
        let mut drain_engaged = false;

        if tasks == ActiveTaskState::Known(0) {
            // Engage pre-exec quiescent cutover drain only once confirmed idle,
            // then re-check to make sure no new task snuck in before drain took effect.
            sidecar.begin_update_drain().await;
            drain_engaged = true;
            let recheck = sidecar
                .query_live_active_tasks(QUIT_STATUS_POLL_TIMEOUT_MS)
                .await;
            if recheck != ActiveTaskState::Known(0) {
                sidecar.cancel_update_drain().await;
                drain_engaged = false;
                tasks = recheck;
            }
        }

        // 2. The old WebView may already be missing its lazy chunks. Use a native
        //    confirmation without holding update_drain while awaiting user input.
        let approved = if let Some(warning) = interruption_warning(tasks) {
            let (title, description, restart) = if target.is_upgrade {
                (
                    "已安装新版 Leaf Agent",
                    format!("{warning}要现在重启并使用新版吗？"),
                    "重启并更新",
                )
            } else {
                (
                    "Leaf Agent 安装包已变更",
                    format!("{warning}当前运行中的旧安装包已被移走或替换，要现在重启并切换到新安装包吗？"),
                    "立即重启",
                )
            };
            let answer = rfd::AsyncMessageDialog::new()
                .set_title(title)
                .set_description(description)
                .set_buttons(rfd::MessageButtons::OkCancelCustom(
                    "稍后".into(),
                    restart.into(),
                ))
                .show()
                .await;
            answer == rfd::MessageDialogResult::Custom(restart.into())
        } else {
            true
        };

        // 3. When user explicitly confirms restart while tasks were running, engage
        //    update_drain and monitor drain completion cleanly before restarting.
        let mut proceed = approved && !sidecar.is_shutting_down();
        if proceed && !drain_engaged {
            sidecar.begin_update_drain().await;
            drain_engaged = true;
            let max_polls = ((MACOS_CONFIRMED_DRAIN_MAX_WAIT_SECS * 1_000)
                / MACOS_CONFIRMED_DRAIN_POLL_INTERVAL_MS)
                .max(1) as usize;
            let drain_result = wait_for_macos_confirmed_drain(
                max_polls,
                || {
                    !sidecar.is_shutting_down()
                        && app.state::<Installation>().matches_target(&target)
                },
                || sidecar.query_live_active_tasks(QUIT_STATUS_POLL_TIMEOUT_MS),
                || {
                    tokio::time::sleep(Duration::from_millis(
                        MACOS_CONFIRMED_DRAIN_POLL_INTERVAL_MS,
                    ))
                },
            )
            .await;
            if drain_result == MacosDrainWaitResult::Aborted {
                proceed = false;
            }
        }

        let installation = app.state::<Installation>();
        if installation.should_restart(&target, proceed && !sidecar.is_shutting_down()) {
            if target.binary == installation.binary {
                // RunEvent::Exit shuts down both children before Tauri releases the
                // plugin's socket and relaunches the original bundle via LaunchServices.
                app.request_restart();
            } else if let Some(replacement_bundle) = bundle_root(&target.binary) {
                // Resident was started from Trash or a deleted path; exit cleanly and
                // launch the verified replacement bundle in RunEvent::Exit after releasing
                // children and the single-instance lock.
                installation.schedule_relaunch_bundle(replacement_bundle);
                app.exit(0);
            } else {
                installation.pending.store(false, Ordering::SeqCst);
                if drain_engaged {
                    sidecar.cancel_update_drain().await;
                }
                show_and_focus_main_window(&app);
            }
        } else {
            if !approved {
                installation.record_focus_dismiss_at(&target, Instant::now());
            }
            if drain_engaged {
                sidecar.cancel_update_drain().await;
            }
            show_and_focus_main_window(&app);
        }
    });
}

pub(super) fn restart_if_updated(app: &AppHandle) -> bool {
    restart_if_updated_from_args(app, None)
}

pub(super) fn restart_if_updated_from_args(app: &AppHandle, raw_arg: Option<&str>) -> bool {
    let Some(installation) = app.try_state::<Installation>() else {
        return false;
    };
    let Some(state) = app.try_state::<AppState>() else {
        return false;
    };
    let target = match installation.reopen_from_invocation(raw_arg) {
        Reopen::Focus => return false,
        Reopen::Pending => return true,
        Reopen::CheckTasks(target) => target,
    };

    spawn_upgrade_flow(app.clone(), Arc::clone(&state.sidecar), target);
    true
}

/// Throttled, low-overhead bundle-replacement check triggered on `WindowEvent::Focused(true)`
/// so dragging a new `.app` into `/Applications` and `Cmd+Tab`-switching back detects the
/// upgrade before lazy console chunks tear frontend vs backend versions.
pub(super) fn check_on_window_focus(app: &AppHandle) -> bool {
    let Some(installation) = app.try_state::<Installation>() else {
        return false;
    };
    let Some(state) = app.try_state::<AppState>() else {
        return false;
    };
    if state.sidecar.is_shutting_down() {
        return false;
    }
    if !installation.try_claim_focus_probe_at(Instant::now()) {
        return false;
    }
    let app_handle = app.clone();
    let sidecar = Arc::clone(&state.sidecar);
    tauri::async_runtime::spawn(async move {
        let check_app = app_handle.clone();
        let found = tokio::task::spawn_blocking(move || {
            let installation = check_app.try_state::<Installation>()?;
            let result = match installation.focus_check_at(Instant::now()) {
                Reopen::CheckTasks(target) => Some(target),
                Reopen::Focus | Reopen::Pending => None,
            };
            installation.finish_focus_probe();
            result
        })
        .await;
        match found {
            Ok(Some(target)) => {
                spawn_upgrade_flow(app_handle, sidecar, target);
            }
            Ok(None) => {}
            Err(_) => {
                if let Some(installation) = app_handle.try_state::<Installation>() {
                    installation.finish_focus_probe();
                }
            }
        }
    });
    true
}

pub(super) fn launch_pending_replacement_on_exit(app: &AppHandle) {
    let Some(installation) = app.try_state::<Installation>() else {
        return;
    };
    let Some(bundle) = installation.take_relaunch_bundle() else {
        return;
    };
    tauri_plugin_single_instance::destroy(app);
    #[cfg(target_os = "macos")]
    {
        match std::process::Command::new("/usr/bin/open")
            .arg("-n")
            .arg(&bundle)
            .stdin(std::process::Stdio::null())
            .output()
        {
            Ok(output) if output.status.success() => {}
            Ok(output) => {
                eprintln!(
                    "[leaf-desktop] failed to launch replacement bundle {} ({}): {}",
                    bundle.display(),
                    output.status,
                    String::from_utf8_lossy(&output.stderr).trim()
                );
            }
            Err(err) => {
                eprintln!(
                    "[leaf-desktop] failed to launch replacement bundle {}: {err}",
                    bundle.display()
                );
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = bundle;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn install(app: &Path, version: &str, build: &str) -> PathBuf {
        let contents = app.join("Contents");
        let binary = contents.join("MacOS/leaf-desktop");
        fs::create_dir_all(binary.parent().unwrap()).unwrap();
        fs::write(&binary, version).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&binary, fs::Permissions::from_mode(0o755)).unwrap();
        }
        for file in [
            "sidecar/ipc-transport.mjs",
            "runtime/bin/desktop-runtime.mjs",
            "runtime/bin/leaf.mjs",
            "runtime/apps/console/dist/index.html",
        ] {
            let path = contents.join("Resources/resources").join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, version).unwrap();
        }
        fs::write(
            contents.join("Resources/resources/runtime/package.json"),
            serde_json::json!({ "version": version }).to_string(),
        )
        .unwrap();
        let mut info = plist::Dictionary::new();
        info.insert("CFBundleIdentifier".into(), "ai.leaf.desktop".into());
        info.insert("CFBundleExecutable".into(), "leaf-desktop".into());
        info.insert("CFBundleShortVersionString".into(), version.into());
        info.insert("CFBundleVersion".into(), build.into());
        plist::to_file_xml(contents.join("Info.plist"), &info).unwrap();
        binary.canonicalize().unwrap()
    }

    fn fixture_with_fallbacks(
        fallbacks: Vec<PathBuf>,
    ) -> (tempfile::TempDir, PathBuf, Installation) {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("Leaf Agent.app");
        let binary = install(&app, "0.1.9", "20261218.0500");
        let running = Bundle::read(&binary).unwrap();
        (dir, app, Installation::new(binary, running, fallbacks))
    }

    fn fixture() -> (tempfile::TempDir, PathBuf, Installation) {
        fixture_with_fallbacks(Vec::new())
    }

    #[test]
    fn finder_replacement_coalesces_reopens_and_allows_retry_after_cancel() {
        let (dir, app, resident) = fixture();
        assert!(matches!(resident.reopen(), Reopen::Focus));
        fs::rename(&app, dir.path().join("old.app")).unwrap();
        assert!(matches!(resident.reopen(), Reopen::Focus));
        install(&app, "0.1.10", "20261219.0100");
        let Reopen::CheckTasks(update) = resident.reopen() else {
            panic!("expected upgrade")
        };
        assert!(update.is_upgrade);
        assert!(matches!(resident.reopen(), Reopen::Pending));
        assert!(!resident.should_restart(&update, false));
        assert!(matches!(resident.reopen(), Reopen::CheckTasks(_)));
        assert!(resident.should_restart(&update, true));
        assert!(matches!(resident.reopen(), Reopen::Pending));
    }

    #[test]
    fn only_a_newer_build_of_the_same_app_can_replace_a_release() {
        let (_dir, app, resident) = fixture();
        for (version, build) in [
            ("0.1.8", "20261220.0800"),
            ("0.1.9", "20261218.0459"),
            ("0.1.9", "not-a-stamp"),
            ("garbage", "20261220.0800"),
        ] {
            install(&app, version, build);
            assert!(resident.update().is_none());
        }
        install(&app, "0.1.9", "20261218.0501");
        let mut update = resident.update().unwrap().bundle;
        update.identifier = "other.app".into();
        assert!(!update.newer_than(&resident.running));
        let plist = app.join("Contents/Info.plist");
        fs::write(&plist, "invalid").unwrap();
        assert!(resident.update().is_none());
    }

    #[test]
    fn partial_copy_or_another_replacement_during_confirmation_cancels_restart() {
        let (_dir, app, resident) = fixture();
        install(&app, "0.2.0", "20261220.0500");
        let Reopen::CheckTasks(first) = resident.reopen() else {
            panic!("expected upgrade")
        };
        install(&app, "0.2.1", "20261221.0600");
        assert!(!resident.should_restart(&first, true));
        let Reopen::CheckTasks(second) = resident.reopen() else {
            panic!("expected upgrade")
        };
        fs::remove_file(
            app.join("Contents/Resources/resources/runtime/apps/console/dist/index.html"),
        )
        .unwrap();
        assert!(!resident.should_restart(&second, true));
        assert!(matches!(resident.reopen(), Reopen::Focus));
        install(&app, "0.2.1", "20261221.0600");
        fs::write(
            app.join("Contents/Resources/resources/runtime/package.json"),
            r#"{"version":"0.1.9"}"#,
        )
        .unwrap();
        assert!(resident.update().is_none());
    }

    #[test]
    fn only_a_confirmed_idle_sidecar_allows_unattended_restart() {
        assert_eq!(interruption_warning(ActiveTaskState::Known(0)), None);
        assert!(interruption_warning(ActiveTaskState::Known(2))
            .unwrap()
            .contains("2 个任务"));
        assert!(interruption_warning(ActiveTaskState::Unknown).is_some());
    }

    #[test]
    fn trashing_and_reinstalling_same_version_triggers_restart() {
        let (dir, app, resident) = fixture();
        let trash_dir = dir.path().join(".Trash");
        fs::create_dir_all(&trash_dir).unwrap();
        let trashed_app = trash_dir.join("Leaf Agent.app");
        fs::rename(&app, &trashed_app).unwrap();
        *resident.simulated_live_path.lock().unwrap() =
            Some(trashed_app.join("Contents/MacOS/leaf-desktop"));
        assert!(matches!(resident.reopen(), Reopen::Focus));

        // Reinstall the exact same version and build at the original path.
        install(&app, "0.1.9", "20261218.0500");
        let Reopen::CheckTasks(target) = resident.reopen() else {
            panic!("expected same-version replacement restart")
        };
        assert!(!target.is_upgrade);
        assert_eq!(target.binary, resident.binary);
        assert_eq!(target.bundle.version, resident.running.version);
        assert_eq!(target.bundle.build, resident.running.build);
        assert!(resident.should_restart(&target, true));
    }

    #[test]
    fn resident_running_inside_trash_switches_to_applications_bundle_even_for_same_version() {
        let dir = tempfile::tempdir().unwrap();
        let trashed_app = dir.path().join(".Trash/Leaf Agent.app");
        let trashed_binary = install(&trashed_app, "0.1.9", "20261218.0500");
        let running = Bundle::read(&trashed_binary).unwrap();

        let apps_app = dir.path().join("Applications/Leaf Agent.app");
        let apps_binary = install(&apps_app, "0.1.9", "20261218.0500");

        let resident =
            Installation::new(trashed_binary.clone(), running, vec![apps_binary.clone()]);
        assert!(is_trashed_path(&resident.binary));
        assert!(!is_trashed_path(&apps_binary));

        let Reopen::CheckTasks(target) = resident.reopen() else {
            panic!("expected switch from trashed resident to Applications bundle")
        };
        assert!(!target.is_upgrade);
        assert_eq!(target.binary, apps_binary);
        assert!(resident.should_restart(&target, true));

        let replacement = bundle_root(&target.binary).unwrap();
        resident.schedule_relaunch_bundle(replacement.clone());
        assert_eq!(resident.take_relaunch_bundle(), Some(replacement));
        assert_eq!(resident.take_relaunch_bundle(), None);
    }

    #[test]
    fn deleted_resident_falls_back_to_applications_but_intact_non_trashed_resident_stays() {
        let dir = tempfile::tempdir().unwrap();
        let downloads_app = dir.path().join("Downloads/Leaf Agent.app");
        let downloads_binary = install(&downloads_app, "0.1.9", "20261218.0500");
        let running = Bundle::read(&downloads_binary).unwrap();

        let apps_app = dir.path().join("Applications/Leaf Agent.app");
        let apps_binary = install(&apps_app, "0.1.9", "20261218.0500");

        let resident = Installation::new(downloads_binary, running, vec![apps_binary.clone()]);

        // While Downloads/Leaf Agent.app is still intact and not trashed, do not hijack it.
        assert!(matches!(resident.reopen(), Reopen::Focus));

        // Once the user deletes/trashes Downloads/Leaf Agent.app, switch to Applications.
        fs::remove_dir_all(&downloads_app).unwrap();
        let Reopen::CheckTasks(target) = resident.reopen() else {
            panic!("expected fallback to Applications bundle after original was deleted")
        };
        assert_eq!(target.binary, apps_binary);
    }

    #[test]
    fn single_instance_applications_invocation_switches_intact_download_resident() {
        let dir = tempfile::tempdir().unwrap();
        let downloads_app = dir.path().join("Downloads/Leaf Agent.app");
        let downloads_binary = install(&downloads_app, "0.1.9", "20261218.0500");
        let running = Bundle::read(&downloads_binary).unwrap();
        let apps_app = dir.path().join("Applications/Leaf Agent.app");
        let apps_binary = install(&apps_app, "0.1.9", "20261218.0500");
        let resident = Installation::new(downloads_binary, running, vec![apps_binary.clone()]);

        let Reopen::CheckTasks(target) =
            resident.reopen_from_invocation(Some(apps_app.to_str().unwrap()))
        else {
            panic!("expected explicit Applications launch to switch resident");
        };
        assert_eq!(target.binary, apps_binary);
        assert!(!target.is_upgrade);
    }

    #[test]
    fn trashed_path_detection_matches_trash_components_only() {
        assert!(is_trashed_path(Path::new(
            "/Users/alice/.Trash/Leaf Agent.app/Contents/MacOS/leaf-desktop"
        )));
        assert!(is_trashed_path(Path::new(
            "/Volumes/Data/.Trashes/501/Leaf Agent.app/Contents/MacOS/leaf-desktop"
        )));
        assert!(!is_trashed_path(Path::new(
            "/Applications/Leaf Agent.app/Contents/MacOS/leaf-desktop"
        )));
        assert!(!is_trashed_path(Path::new(
            "/Users/alice/NotTrash/Leaf Agent.app/Contents/MacOS/leaf-desktop"
        )));
    }

    #[test]
    fn focus_probe_throttles_fast_switches_and_skips_heavy_scan_when_bundle_unchanged() {
        let (dir, app, resident) = fixture();
        let t0 = Instant::now();

        // Untouched bundle skips heavy plist/json scan on routine Cmd+Tab focus.
        assert!(!resident.needs_full_update_scan());
        assert!(resident.try_claim_focus_probe_at(t0));
        // Concurrent in-flight probe is deduplicated.
        assert!(!resident.try_claim_focus_probe_at(t0 + Duration::from_secs(5)));
        resident.finish_focus_probe();
        // Rapid focus switch within FOCUS_CHECK_MIN_INTERVAL does zero I/O.
        assert!(!resident.try_claim_focus_probe_at(t0 + Duration::from_millis(500)));
        assert!(resident.try_claim_focus_probe_at(t0 + FOCUS_CHECK_MIN_INTERVAL));
        assert!(matches!(
            resident.focus_check_at(t0 + FOCUS_CHECK_MIN_INTERVAL),
            Reopen::Focus
        ));
        resident.finish_focus_probe();

        // Finder drag-replace swaps the bundle on disk -> detected on next focus check.
        fs::rename(&app, dir.path().join("old.app")).unwrap();
        install(&app, "0.2.0", "20261225.1200");
        assert!(resident.needs_full_update_scan());
        let t1 = t0 + FOCUS_CHECK_MIN_INTERVAL * 2;
        let Reopen::CheckTasks(target) = resident.focus_check_at(t1) else {
            panic!("expected focus check to detect Finder bundle replacement")
        };
        assert!(target.is_upgrade);

        // User clicks "稍后" -> focus check suppresses same target during cooldown so
        // regaining focus does not loop, while explicit Dock reopen still prompts immediately.
        assert!(!resident.should_restart(&target, false));
        resident.record_focus_dismiss_at(&target, t1);
        assert!(matches!(
            resident.focus_check_at(t1 + Duration::from_secs(10)),
            Reopen::Focus
        ));
        let Reopen::CheckTasks(reopen_target) = resident.reopen() else {
            panic!("explicit Dock reopen must still prompt immediately after focus dismiss")
        };
        assert_eq!(reopen_target, target);
        assert!(!resident.should_restart(&reopen_target, false));

        // A newer replacement bundle bypasses the prior target's dismiss cooldown on focus.
        install(&app, "0.2.1", "20261225.1300");
        let Reopen::CheckTasks(newer) = resident.focus_check_at(t1 + Duration::from_secs(15))
        else {
            panic!("newer bundle must bypass prior target's focus dismiss cooldown")
        };
        assert_eq!(newer.bundle.version, Version::new(0, 2, 1));
        assert!(!resident.should_restart(&newer, false));

        // After FOCUS_DISMISS_COOLDOWN elapses, focus check can prompt again.
        resident.record_focus_dismiss_at(&newer, t1 + Duration::from_secs(15));
        assert!(matches!(
            resident.focus_check_at(t1 + Duration::from_secs(15) + FOCUS_DISMISS_COOLDOWN),
            Reopen::CheckTasks(_)
        ));
    }

    #[tokio::test]
    async fn macos_confirmed_drain_completes_on_idle_elapses_on_busy_and_aborts_on_invalidation() {
        let mut polls = std::collections::VecDeque::from([
            ActiveTaskState::Known(2),
            ActiveTaskState::Known(1),
            ActiveTaskState::Known(0),
        ]);
        let drained = wait_for_macos_confirmed_drain(
            5,
            || true,
            || {
                let next = polls.pop_front().unwrap_or(ActiveTaskState::Known(0));
                async move { next }
            },
            || async {},
        )
        .await;
        assert_eq!(drained, MacosDrainWaitResult::DrainedIdle);

        let elapsed = wait_for_macos_confirmed_drain(
            2,
            || true,
            || async { ActiveTaskState::Known(1) },
            || async {},
        )
        .await;
        assert_eq!(elapsed, MacosDrainWaitResult::GraceElapsed);

        let mut valid_checks = 0usize;
        let aborted = wait_for_macos_confirmed_drain(
            5,
            || {
                valid_checks += 1;
                valid_checks <= 1
            },
            || async { ActiveTaskState::Known(1) },
            || async {},
        )
        .await;
        assert_eq!(aborted, MacosDrainWaitResult::Aborted);
    }
}
