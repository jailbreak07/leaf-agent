//! Cross-platform system tray and global emergency-stop / quick-dispatch shortcuts.

use crate::sidecar::SidecarSupervisor;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

pub const TRAY_ID: &str = "leaf-desktop-tray";
pub const HOTKEY_WARNING_EVENT_CHANNEL: &str = "leaf-desktop://shortcut-warning";
pub const PANIC_ERROR_EVENT_CHANNEL: &str = "leaf-desktop://panic-error";
pub const QUIT_CONFIRMATION_EVENT_CHANNEL: &str = "leaf-desktop://quit-confirmation-needed";
const QUIT_CONFIRMATION_WINDOW: Duration = Duration::from_secs(10);
pub const QUIT_STATUS_POLL_TIMEOUT_MS: u64 = 1_000;

#[cfg(target_os = "macos")]
pub const EMERGENCY_STOP_SHORTCUT_LABEL: &str = "Cmd+Shift+Escape";
#[cfg(target_os = "windows")]
pub const EMERGENCY_STOP_SHORTCUT_LABEL: &str = "Ctrl+Alt+Shift+Escape";
#[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
pub const EMERGENCY_STOP_SHORTCUT_LABEL: &str = "Ctrl+Shift+Escape";

#[cfg(target_os = "macos")]
pub const EMERGENCY_STOP_FALLBACK_SHORTCUT_LABEL: &str = "Cmd+Alt+Shift+Escape";
#[cfg(target_os = "windows")]
pub const EMERGENCY_STOP_FALLBACK_SHORTCUT_LABEL: &str = "Ctrl+Shift+Backspace";
#[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
pub const EMERGENCY_STOP_FALLBACK_SHORTCUT_LABEL: &str = "Ctrl+Alt+Shift+Escape";

#[cfg(target_os = "macos")]
pub const QUICK_DISPATCH_SHORTCUT_LABEL: &str = "Cmd+Alt+Space";
#[cfg(not(target_os = "macos"))]
pub const QUICK_DISPATCH_SHORTCUT_LABEL: &str = "Ctrl+Alt+Space";

const MENU_ID_STATUS: &str = "tray_status";
const MENU_ID_SHOW_WINDOW: &str = "tray_show_window";
const SHOW_WINDOW_LABEL: &str = "显示 Leaf Agent 主窗口";
const MENU_ID_QUICK_DISPATCH: &str = "tray_quick_dispatch";
const MENU_ID_TOGGLE_PAUSE: &str = "tray_toggle_pause";
const MENU_ID_PANIC_STOP: &str = "tray_panic_stop";
const MENU_ID_QUIT: &str = "tray_quit";
pub const DEFAULT_PAUSE_MENU_LABEL: &str = "暂停快速派发与远端节点";
pub const RESUME_PAUSE_MENU_LABEL: &str = "恢复快速派发与远端节点";
pub const RESUME_PANIC_MENU_LABEL: &str = "解除急停并恢复运行";
pub const DEFAULT_QUIT_MENU_LABEL: &str = "退出 Leaf Agent";

/// Live active-task probe result distinguishing a verified count from an unreachable/unknown state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActiveTaskState {
    Known(usize),
    Unknown,
}

/// Decision returned by `QuitGuardState` when the user attempts to quit Leaf Agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuitDecision {
    Proceed,
    NeedsConfirmation { active_task_count: usize },
    NeedsConfirmationUnknown,
}

impl QuitDecision {
    // Package signals and restart clicks are never a second user quit.
    pub(crate) fn for_tasks(state: ActiveTaskState) -> Self {
        match state {
            ActiveTaskState::Known(0) => Self::Proceed,
            ActiveTaskState::Known(active_task_count) => {
                Self::NeedsConfirmation { active_task_count }
            }
            ActiveTaskState::Unknown => Self::NeedsConfirmationUnknown,
        }
    }
}

/// Effective host behavior when the user closes the main window.
/// Shared by `WindowEvent::CloseRequested` and
/// sidecar `lifecycle.ts` so UI copy and native close behavior always agree without UA guessing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowCloseEffect {
    Hide,
    Quit,
    Unknown,
}

impl WindowCloseEffect {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Hide => "hide",
            Self::Quit => "quit",
            Self::Unknown => "unknown",
        }
    }
}

/// A hidden main window must have a tray entry to reopen it.
pub const fn resolve_window_close_effect(
    tray_available: bool,
    hide_on_close: Option<bool>,
) -> WindowCloseEffect {
    if !tray_available {
        return WindowCloseEffect::Quit;
    }
    match hide_on_close {
        Some(true) => WindowCloseEffect::Hide,
        Some(false) => WindowCloseEffect::Quit,
        None => WindowCloseEffect::Unknown,
    }
}

/// Formats unified plain-language Chinese quit-protection copy shared across tray Quit,
/// Cmd+Q / OS quit, and window-close quit protection, keeping entry-specific second-quit
/// instructions and never treating unknown runtime status as zero tasks.
pub fn format_quit_confirmation_message(decision: QuitDecision, source: &str) -> Option<String> {
    let second_quit_hint = match source {
        "tray" => "点击「强制退出」或再次点击「退出」将停止服务并退出 Leaf Agent。",
        "package_upgrade" => "新版已安装。点击「强制退出并重启」可立即切换新版，也可以取消，等任务结束后再重启。",
        "installer_upgrade" => "安装程序正在请求退出 Leaf Agent 以继续更新，已暂缓接收新任务。可等待当前任务完成后自动退出继续安装，点击「强制退出」立即停止服务，或取消以继续运行。",
        _ => "点击「强制退出」或再次退出将停止服务并退出 Leaf Agent。",
    };
    match decision {
        QuitDecision::Proceed => None,
        QuitDecision::NeedsConfirmation { active_task_count } => Some(format!(
            "仍有 {active_task_count} 个任务在运行，强制退出会中断，重开后请查看工单进度。{second_quit_hint}"
        )),
        QuitDecision::NeedsConfirmationUnknown => Some(format!(
            "暂时无法确认是否仍有任务在运行（本地服务未响应），强制退出会中断运行中的任务，重开后请查看工单进度。{second_quit_hint}"
        )),
    }
}

/// Prevents accidental termination of running background tasks on tray Quit or window close:
/// the first quit request while tasks are active (or status cannot be confirmed) warns the user
/// and requires an explicit confirmation or second quit request within 10 seconds to force-quit.
#[derive(Debug, Default)]
pub struct QuitGuardState {
    pending_confirmation: Mutex<Option<(Instant, ActiveTaskState)>>,
    // Cancelling a quit resets the confirmation window only. A later exit
    // must still switch to the installed package.
    #[cfg(target_os = "linux")]
    pending_linux_relaunch: AtomicBool,
}

impl QuitGuardState {
    pub fn new() -> Self {
        Self::default()
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn set_linux_relaunch(&self, pending: bool) {
        self.pending_linux_relaunch
            .store(pending, Ordering::Release);
    }

    pub(crate) fn upgrade_pending(&self) -> bool {
        #[cfg(target_os = "linux")]
        return self.pending_linux_relaunch.load(Ordering::Acquire);
        #[cfg(not(target_os = "linux"))]
        false
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn take_linux_relaunch(&self, graphical: bool, installed: bool) -> bool {
        self.pending_linux_relaunch.swap(false, Ordering::AcqRel) && graphical && installed
    }

    pub fn evaluate_quit_request(&self, active_task_count: usize) -> QuitDecision {
        self.evaluate_quit_request_at(active_task_count, Instant::now())
    }

    pub fn evaluate_quit_request_at(&self, active_task_count: usize, now: Instant) -> QuitDecision {
        self.evaluate_quit_state_at(ActiveTaskState::Known(active_task_count), now)
    }

    pub fn evaluate_quit_state(&self, app: &AppHandle, state: ActiveTaskState) -> QuitDecision {
        let now = Instant::now();
        let decision = self.evaluate_quit_state_at(state, now);
        refresh_quit_menu(app);
        if decision != QuitDecision::Proceed {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep_until((now + QUIT_CONFIRMATION_WINDOW).into()).await;
                refresh_quit_menu(&app);
            });
        }
        decision
    }

    pub fn evaluate_quit_state_at(&self, state: ActiveTaskState, now: Instant) -> QuitDecision {
        let mut pending = self
            .pending_confirmation
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if state == ActiveTaskState::Known(0) || pending.is_some_and(|(deadline, _)| now < deadline)
        {
            *pending = None;
            return QuitDecision::Proceed;
        }
        *pending = Some((now + QUIT_CONFIRMATION_WINDOW, state));
        QuitDecision::for_tasks(state)
    }

    fn quit_menu_label_at(&self, now: Instant) -> String {
        let mut pending = self
            .pending_confirmation
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        match *pending {
            Some((deadline, state)) if now < deadline => match state {
                ActiveTaskState::Known(count) => format!("确认强制退出（{count} 个任务运行中）"),
                ActiveTaskState::Unknown => "确认强制退出（状态未知）".into(),
            },
            _ => {
                *pending = None;
                DEFAULT_QUIT_MENU_LABEL.into()
            }
        }
    }

    pub fn reset(&self) {
        *self
            .pending_confirmation
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
    }
}

// Read the current deadline on the UI thread so even a delayed timer renders
// the latest confirmation. Never hold the guard lock across a native menu call.
pub(crate) fn refresh_quit_menu(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let (Some(state), Some(menu)) = (
            handle.try_state::<crate::AppState>(),
            handle.try_state::<TrayMenuState>(),
        ) {
            let label = state.quit_guard.quit_menu_label_at(Instant::now());
            let _ = menu.quit_item.set_text(label);
        }
    });
}

/// Stores live tray menu item handles so status, quick-dispatch, pause & quit confirmation text reflect real runtime state.
pub struct TrayMenuState {
    status_item: MenuItem<tauri::Wry>,
    show_item: MenuItem<tauri::Wry>,
    badge: Mutex<TrayBadge>,
    dispatch_item: MenuItem<tauri::Wry>,
    pause_item: MenuItem<tauri::Wry>,
    quit_item: MenuItem<tauri::Wry>,
    panic_engaged: AtomicBool,
}

impl TrayMenuState {
    pub fn set_status_text(&self, text: &str) {
        // The runtime supplies its own crash/recovery tooltip until the next config refresh.
        self.badge.lock().unwrap_or_else(|e| e.into_inner()).tooltip = None;
        let _ = self.status_item.set_text(text);
    }

    pub fn set_quick_dispatch_text(&self, text: &str) {
        let _ = self.dispatch_item.set_text(text);
    }

    pub fn set_pause_text(&self, text: &str) {
        let _ = self.pause_item.set_text(text);
    }

    pub fn set_panic_engaged(&self, engaged: bool) {
        self.panic_engaged.store(engaged, Ordering::SeqCst);
    }

    pub fn is_panic_engaged(&self) -> bool {
        self.panic_engaged.load(Ordering::SeqCst)
    }
}

#[derive(Clone, Copy)]
struct TrayBadge {
    count: u32,
    tooltip: Option<&'static str>,
}

impl TrayBadge {
    fn label(self, base: &str) -> String {
        match self.count {
            0 => base.to_owned(),
            n => format!("({n}) {base}"),
        }
    }
}

fn refresh_tray_badge(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(menu) = handle.try_state::<TrayMenuState>() else {
            return;
        };
        let badge = *menu.badge.lock().unwrap_or_else(|e| e.into_inner());
        // Linux tray implementations may ignore tooltips. Keep the count in the menu too.
        let _ = menu.show_item.set_text(badge.label(SHOW_WINDOW_LABEL));
        if let (Some(base), Some(tray)) = (badge.tooltip, handle.tray_by_id(TRAY_ID)) {
            let _ = tray.set_tooltip(Some(badge.label(base)));
        }
    });
}

pub(crate) fn set_tray_unread_count(app: &AppHandle, count: u32) {
    if let Some(menu) = app.try_state::<TrayMenuState>() {
        menu.badge.lock().unwrap_or_else(|e| e.into_inner()).count = count;
        refresh_tray_badge(app);
    }
}

/// Builds the platform-native emergency stop shortcut:
///   - macOS: `Cmd+Shift+Escape` (`Modifiers::SUPER | Modifiers::SHIFT` + `Code::Escape`)
///   - Windows: `Ctrl+Alt+Shift+Escape` (avoids Windows Task Manager `Ctrl+Shift+Escape` conflict)
///   - Linux: `Ctrl+Shift+Escape` (`Modifiers::CONTROL | Modifiers::SHIFT` + `Code::Escape`)
pub fn emergency_stop_shortcut() -> Shortcut {
    #[cfg(target_os = "macos")]
    let mods = Modifiers::SUPER | Modifiers::SHIFT;
    #[cfg(target_os = "windows")]
    let mods = Modifiers::CONTROL | Modifiers::ALT | Modifiers::SHIFT;
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    let mods = Modifiers::CONTROL | Modifiers::SHIFT;
    Shortcut::new(Some(mods), Code::Escape)
}

/// Secondary emergency stop shortcut attempted automatically if the primary OS global shortcut
/// is already claimed by another application or desktop environment.
pub fn emergency_stop_fallback_shortcut() -> Shortcut {
    #[cfg(target_os = "macos")]
    {
        Shortcut::new(
            Some(Modifiers::SUPER | Modifiers::ALT | Modifiers::SHIFT),
            Code::Escape,
        )
    }
    #[cfg(target_os = "windows")]
    {
        Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::Backspace)
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        Shortcut::new(
            Some(Modifiers::CONTROL | Modifiers::ALT | Modifiers::SHIFT),
            Code::Escape,
        )
    }
}

/// Builds the opt-in global quick-dispatch shortcut (`Cmd+Alt+Space` on macOS, `Ctrl+Alt+Space`
/// on Windows & Linux). Disabled by default; never binds `Cmd/Ctrl+Shift+L` so IDE shortcuts stay intact.
pub fn quick_dispatch_shortcut() -> Shortcut {
    #[cfg(target_os = "macos")]
    let mods = Modifiers::SUPER | Modifiers::ALT;
    #[cfg(not(target_os = "macos"))]
    let mods = Modifiers::CONTROL | Modifiers::ALT;
    Shortcut::new(Some(mods), Code::Space)
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct QuickDispatchHotkeyTracker {
    desired_enabled: bool,
    registered: bool,
    warned_failure: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum QuickDispatchHotkeyOp {
    Noop,
    Register,
    Unregister,
}

impl QuickDispatchHotkeyTracker {
    fn plan(&self, config: &Value) -> QuickDispatchHotkeyOp {
        let Some(control) = config.get("desktopControl") else {
            return QuickDispatchHotkeyOp::Noop;
        };
        let enabled = control
            .get("quickDispatchHotkeyEnabled")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if enabled {
            if self.registered || (self.desired_enabled && self.warned_failure) {
                QuickDispatchHotkeyOp::Noop
            } else {
                QuickDispatchHotkeyOp::Register
            }
        } else if self.registered || self.desired_enabled || self.warned_failure {
            QuickDispatchHotkeyOp::Unregister
        } else {
            QuickDispatchHotkeyOp::Noop
        }
    }

    fn record_registered(&mut self, ok: bool) {
        self.desired_enabled = true;
        self.registered = ok;
        self.warned_failure = !ok;
    }

    fn record_unregistered(&mut self) {
        self.desired_enabled = false;
        self.registered = false;
        self.warned_failure = false;
    }
}

pub struct QuickDispatchHotkeyState {
    sidecar: Arc<SidecarSupervisor>,
    tracker: Mutex<QuickDispatchHotkeyTracker>,
}

impl QuickDispatchHotkeyState {
    pub fn new(sidecar: Arc<SidecarSupervisor>) -> Self {
        Self {
            sidecar,
            tracker: Mutex::new(QuickDispatchHotkeyTracker::default()),
        }
    }
}

/// Truthful snapshot of global shortcut registration outcomes recorded during host setup.
/// Note: `Cmd/Ctrl+Shift+L` is intentionally NOT registered globally so Leaf Agent never
/// hijacks editor shortcuts (e.g. VS Code / Cursor "Select All Occurrences").
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GlobalHotkeyRegistration {
    pub emergency_stop_label: Option<String>,
    pub quick_dispatch_label: Option<String>,
    pub warnings: Vec<Value>,
}

pub fn format_quick_dispatch_tray_label(active_label: Option<&str>) -> String {
    match active_label.map(str::trim).filter(|s| !s.is_empty()) {
        Some(label) => format!("快速派发 ({label})"),
        None => "快速派发".to_string(),
    }
}

pub fn format_panic_tray_label(active_panic_label: Option<&str>) -> String {
    match active_panic_label.map(str::trim).filter(|s| !s.is_empty()) {
        Some(label) => format!("紧急停止 ({label})"),
        None => "紧急停止（全局快捷键未注册）".to_string(),
    }
}

pub fn format_pause_tray_label(paused: bool) -> &'static str {
    if paused {
        RESUME_PAUSE_MENU_LABEL
    } else {
        DEFAULT_PAUSE_MENU_LABEL
    }
}

pub fn format_pause_or_panic_tray_label(paused: bool, panic_engaged: bool) -> &'static str {
    if panic_engaged {
        RESUME_PANIC_MENU_LABEL
    } else {
        format_pause_tray_label(paused)
    }
}

/// Computes `(next_paused, action)` for a tray pause/resume click.
/// When `panic_engaged == true`, clicking always targets resume (`paused = false`)
/// even if `currently_paused == false`.
pub fn resolve_tray_pause_action(
    currently_paused: bool,
    panic_engaged: bool,
) -> (bool, &'static str) {
    if panic_engaged {
        (false, "resume_panic")
    } else if currently_paused {
        (false, "resume")
    } else {
        (true, "pause")
    }
}

/// Resolves `(next_paused, action)` from live sidecar capability/status RPC snapshots,
/// falling back symmetrically to cached native `panic_engaged` and `node_paused` states
/// whenever sidecar IPC times out, disconnects, or returns malformed payloads.
pub(crate) fn resolve_tray_toggle_from_rpc_snapshots(
    capability_config: Option<&Value>,
    node_status: Option<&Value>,
    cached_panic: bool,
    cached_paused: bool,
) -> (bool, &'static str) {
    let panic_engaged = capability_config
        .and_then(|v| v.pointer("/panic/engaged"))
        .and_then(Value::as_bool)
        .unwrap_or(cached_panic);
    let currently_paused = node_status
        .and_then(|v| v.get("paused"))
        .and_then(Value::as_bool)
        .unwrap_or(cached_paused);
    resolve_tray_pause_action(currently_paused, panic_engaged)
}

pub(crate) fn build_panic_error_payload(
    source: &str,
    action: &str,
    code: &str,
    message: &str,
) -> Value {
    json!({
        "source": source,
        "action": action,
        "code": code,
        "message": message,
    })
}

trait WindowRevealOps {
    fn show_window(&self);
    fn unminimize_window(&self);
    fn focus_window(&self);
}

impl WindowRevealOps for tauri::WebviewWindow {
    fn show_window(&self) {
        let _ = self.show();
    }

    fn unminimize_window(&self) {
        let _ = self.unminimize();
    }

    fn focus_window(&self) {
        let _ = self.set_focus();
    }
}

fn restore_and_focus_window<W: WindowRevealOps>(win: &W) {
    win.show_window();
    win.unminimize_window();
    win.focus_window();
}

pub(super) fn reveal_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        restore_and_focus_window(&win);
    }
}

fn emit_panic_error(
    app: &AppHandle,
    source: &str,
    action: &str,
    code: &str,
    message: &str,
    reveal_window: bool,
) {
    eprintln!("[leaf-desktop] error: {action}({source}) failed ({code}): {message}");
    if reveal_window {
        reveal_main_window(app);
    }
    let payload = build_panic_error_payload(source, action, code, message);
    if let Err(err) = app.emit(PANIC_ERROR_EVENT_CHANNEL, payload) {
        eprintln!("[leaf-desktop] warning: could not emit panic error event: {err}");
    }
}

pub(crate) fn build_hotkey_registration_warning(
    action: &str,
    requested_label: &str,
    active_label: Option<&str>,
    error: &str,
) -> Value {
    json!({
        "type": "shortcut_warning",
        "action": action,
        "registered": active_label.is_some(),
        "requestedShortcut": requested_label,
        "activeShortcut": active_label,
        "error": error,
    })
}

fn emit_hotkey_registration_warning(
    app: &AppHandle,
    action: &str,
    requested_label: &str,
    active_label: Option<&str>,
    error: &str,
) -> Value {
    let payload = build_hotkey_registration_warning(action, requested_label, active_label, error);
    if let Err(err) = app.emit(HOTKEY_WARNING_EVENT_CHANNEL, payload.clone()) {
        eprintln!("[leaf-desktop] warning: could not emit shortcut warning event: {err}");
    }
    payload
}

/// Registers global shortcuts wired immediately to sidecar emergency halt and quick dispatch.
/// Returns truthful `GlobalHotkeyRegistration` (with `emergency_stop_label: None` if both primary
/// and fallback registration failed) and emits `leaf-desktop://shortcut-warning` on degradation.
pub fn register_global_hotkeys(
    app: &AppHandle,
    sidecar: Arc<SidecarSupervisor>,
) -> tauri::Result<GlobalHotkeyRegistration> {
    let mut warnings = Vec::new();
    let panic_shortcut = emergency_stop_shortcut();
    let panic_sidecar = Arc::clone(&sidecar);
    let active_panic_label: Option<String> = match app.global_shortcut().on_shortcut(
        panic_shortcut,
        move |app_handle, _shortcut, event| {
            if event.state() == ShortcutState::Pressed {
                let sup = Arc::clone(&panic_sidecar);
                let app_for_err = app_handle.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(err) = sup.emergency_panic_stop("hotkey").await {
                        eprintln!(
                            "[leaf-desktop] error: emergency_panic_stop(hotkey) failed ({}): {}",
                            err.code, err.message
                        );
                        let _ = app_for_err.emit(
                            PANIC_ERROR_EVENT_CHANNEL,
                            json!({
                                "source": "hotkey",
                                "code": err.code,
                                "message": err.message,
                            }),
                        );
                    }
                });
            }
        },
    ) {
        Ok(()) => Some(EMERGENCY_STOP_SHORTCUT_LABEL.to_string()),
        Err(primary_err) => {
            let fallback_shortcut = emergency_stop_fallback_shortcut();
            let fallback_sidecar = Arc::clone(&sidecar);
            match app.global_shortcut().on_shortcut(
                fallback_shortcut,
                move |app_handle, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        let sup = Arc::clone(&fallback_sidecar);
                        let app_for_err = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Err(err) = sup.emergency_panic_stop("hotkey").await {
                                eprintln!(
                                    "[leaf-desktop] error: emergency_panic_stop(hotkey) failed ({}): {}",
                                    err.code, err.message
                                );
                                let _ = app_for_err.emit(
                                    PANIC_ERROR_EVENT_CHANNEL,
                                    json!({
                                        "source": "hotkey",
                                        "code": err.code,
                                        "message": err.message,
                                    }),
                                );
                            }
                        });
                    }
                },
            ) {
                Ok(()) => {
                    let detail = format!(
                        "primary {EMERGENCY_STOP_SHORTCUT_LABEL} unavailable ({primary_err}); bound fallback {EMERGENCY_STOP_FALLBACK_SHORTCUT_LABEL}"
                    );
                    eprintln!("[leaf-desktop] warning: {detail}");
                    warnings.push(emit_hotkey_registration_warning(
                        app,
                        "emergency_stop",
                        EMERGENCY_STOP_SHORTCUT_LABEL,
                        Some(EMERGENCY_STOP_FALLBACK_SHORTCUT_LABEL),
                        &detail,
                    ));
                    Some(EMERGENCY_STOP_FALLBACK_SHORTCUT_LABEL.to_string())
                }
                Err(fallback_err) => {
                    let detail = format!(
                        "primary {EMERGENCY_STOP_SHORTCUT_LABEL} failed ({primary_err}); fallback {EMERGENCY_STOP_FALLBACK_SHORTCUT_LABEL} failed ({fallback_err})"
                    );
                    eprintln!(
                        "[leaf-desktop] warning: could not register global emergency-stop shortcut: {detail}"
                    );
                    warnings.push(emit_hotkey_registration_warning(
                        app,
                        "emergency_stop",
                        EMERGENCY_STOP_SHORTCUT_LABEL,
                        None,
                        &detail,
                    ));
                    None
                }
            }
        }
    };

    // Intentionally do NOT register a global Cmd/Ctrl+Shift+L shortcut so we never hijack
    // VS Code / Cursor ("Select All Occurrences") or Excel shortcuts. Optional Cmd/Ctrl+Alt+Space
    // is registered dynamically only when opted in via `desktopControl.quickDispatchHotkeyEnabled`.
    app.manage(QuickDispatchHotkeyState::new(Arc::clone(&sidecar)));
    Ok(GlobalHotkeyRegistration {
        emergency_stop_label: active_panic_label,
        quick_dispatch_label: None,
        warnings,
    })
}

/// Sets up the cross-platform system tray displaying `panic_shortcut_label` (or unbound notice)
/// on the Panic Stop item.
pub fn setup_tray_with_panic_label(
    app: &AppHandle,
    sidecar: Arc<SidecarSupervisor>,
    panic_shortcut_label: Option<&str>,
) -> tauri::Result<()> {
    let (status, tooltip) = format_tray_status_and_tooltip(&Value::Null);
    let status_item = MenuItem::with_id(app, MENU_ID_STATUS, status, false, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let show_item = MenuItem::with_id(
        app,
        MENU_ID_SHOW_WINDOW,
        SHOW_WINDOW_LABEL,
        true,
        None::<&str>,
    )?;
    let dispatch_item =
        MenuItem::with_id(app, MENU_ID_QUICK_DISPATCH, "快速派发", true, None::<&str>)?;
    let pause_item = MenuItem::with_id(
        app,
        MENU_ID_TOGGLE_PAUSE,
        DEFAULT_PAUSE_MENU_LABEL,
        true,
        None::<&str>,
    )?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let panic_label = format_panic_tray_label(panic_shortcut_label);
    let panic_item = MenuItem::with_id(app, MENU_ID_PANIC_STOP, &panic_label, true, None::<&str>)?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(
        app,
        MENU_ID_QUIT,
        DEFAULT_QUIT_MENU_LABEL,
        true,
        None::<&str>,
    )?;

    let menu = Menu::with_items(
        app,
        &[
            &status_item,
            &sep1,
            &show_item,
            &dispatch_item,
            &pause_item,
            &sep2,
            &panic_item,
            &sep3,
            &quit_item,
        ],
    )?;

    app.manage(TrayMenuState {
        status_item: status_item.clone(),
        show_item,
        badge: Mutex::new(TrayBadge {
            count: 0,
            tooltip: Some(tooltip),
        }),
        dispatch_item: dispatch_item.clone(),
        pause_item: pause_item.clone(),
        quit_item: quit_item.clone(),
        panic_engaged: AtomicBool::new(false),
    });

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(tooltip)
        .menu(&menu)
        // On Windows and Linux a left click is the natural "show Leaf" action. macOS keeps the
        // conventional status-item menu behavior because the Dock/window affordance is separate.
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_menu_event(move |app_handle, event| {
            let sup = Arc::clone(&sidecar);
            match event.id().as_ref() {
                MENU_ID_SHOW_WINDOW => {
                    crate::reopen_main_window(app_handle, true);
                }
                MENU_ID_QUICK_DISPATCH => {
                    let app_clone = app_handle.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = sup
                            .invoke(
                                "leaf_desktop_open_quick_dispatch",
                                Some(json!({ "request": { "origin": "menubar" } })),
                            )
                            .await;
                        if let Some(win) = app_clone.get_webview_window("main") {
                            restore_and_focus_window(&win);
                        }
                    });
                }
                MENU_ID_TOGGLE_PAUSE => {
                    let app_for_err = app_handle.clone();
                    let cached_panic = app_handle
                        .try_state::<TrayMenuState>()
                        .map(|state| state.is_panic_engaged())
                        .unwrap_or(false);
                    let cached_paused = sup.is_node_paused();
                    tauri::async_runtime::spawn(async move {
                        let cap_cfg = sup
                            .invoke("leaf_desktop_get_capability_config", None)
                            .await
                            .ok();
                        let node_status =
                            sup.invoke("leaf_desktop_get_node_status", None).await.ok();
                        let (next_paused, action) = resolve_tray_toggle_from_rpc_snapshots(
                            cap_cfg.as_ref(),
                            node_status.as_ref(),
                            cached_panic,
                            cached_paused,
                        );
                        match sup
                            .invoke(
                                "leaf_desktop_pause_node",
                                Some(json!({ "request": { "paused": next_paused } })),
                            )
                            .await
                        {
                            Ok(_) => {}
                            Err(err) => {
                                emit_panic_error(
                                    &app_for_err,
                                    "menubar",
                                    action,
                                    &err.code,
                                    &err.message,
                                    true,
                                );
                            }
                        }
                    });
                }
                MENU_ID_PANIC_STOP => {
                    let app_for_err = app_handle.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Err(err) = sup.emergency_panic_stop("menubar").await {
                            emit_panic_error(
                                &app_for_err,
                                "menubar",
                                "panic_stop",
                                &err.code,
                                &err.message,
                                true,
                            );
                        }
                    });
                }
                MENU_ID_QUIT => {
                    let app_clone = app_handle.clone();
                    let local_rt = app_handle
                        .try_state::<crate::AppState>()
                        .map(|s| Arc::clone(&s.local_runtime));
                    tauri::async_runtime::spawn(async move {
                        if crate::emit_quit_confirmation_if_needed(&app_clone, "tray").await {
                            return;
                        }
                        if let Some(rt) = local_rt {
                            crate::shutdown_services_bounded(&sup, &rt).await;
                        } else {
                            let budget = Duration::from_millis(crate::EXIT_SHUTDOWN_MAX_BLOCK_MS);
                            sup.shutdown_bounded(budget).await;
                        }
                        app_clone.exit(0);
                    });
                }
                _ => {}
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app)?;
    Ok(())
}

/// Computes the live tray menu status line and tooltip from the sidecar capability config.
pub fn format_tray_status_and_tooltip(config: &Value) -> (&'static str, &'static str) {
    let panic_engaged = config
        .pointer("/panic/engaged")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let panic_local_abort = config.pointer("/panic/localAbort").and_then(Value::as_str);
    let paused = config
        .get("paused")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    if panic_engaged {
        match panic_local_abort {
            Some("unconfirmed") => (
                "Leaf Agent · 已急停（未确认中止本机任务）",
                "Leaf Agent — 已急停（已关闭桌面扩展，但未能确认本机任务已停止）",
            ),
            Some("pending") => (
                "Leaf Agent · 已急停（正在中止本机任务）",
                "Leaf Agent — 已急停（已关闭桌面扩展，正在中止运行中的本机任务）",
            ),
            _ => (
                "Leaf Agent · 已急停（已中止运行中的本机任务）",
                "Leaf Agent — 已急停（已中止运行中的本机任务并关闭桌面扩展）",
            ),
        }
    } else if paused {
        (
            "Leaf Agent · 已暂停派发（快速派发 / 远端节点）",
            "Leaf Agent — 已暂停接收快速派发与远端节点任务（急停可中止本机运行中任务）",
        )
    } else {
        (
            "Leaf Agent · 默认可读写本机文件、执行命令",
            "Leaf Agent — 默认可读写本机文件、执行命令",
        )
    }
}

/// Applies pause and panic changes even when the shortcut preference is unchanged.
pub fn refresh_tray_tooltip(app: &AppHandle, config: &Value) {
    let (status_text, tooltip) = format_tray_status_and_tooltip(config);
    let panic_engaged = config
        .pointer("/panic/engaged")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let paused = config
        .get("paused")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if let Some(tray_menu) = app.try_state::<TrayMenuState>() {
        tray_menu.set_panic_engaged(panic_engaged);
        let _ = tray_menu.status_item.set_text(status_text);
        tray_menu.set_pause_text(format_pause_or_panic_tray_label(paused, panic_engaged));
        tray_menu
            .badge
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .tooltip = Some(tooltip);
        refresh_tray_badge(app);
    }
    sync_quick_dispatch_hotkey(app, config);
}

/// Dynamically registers or unregisters the opt-in `Cmd/Ctrl+Alt+Space` global quick-dispatch
/// shortcut from live `CapabilityConfig.desktopControl.quickDispatchHotkeyEnabled`.
pub fn sync_quick_dispatch_hotkey(app: &AppHandle, config: &Value) {
    let Some(state) = app.try_state::<QuickDispatchHotkeyState>() else {
        return;
    };
    let mut warning_err: Option<String> = None;
    let active_label: Option<&'static str>;
    {
        let mut guard = state.tracker.lock().unwrap_or_else(|e| e.into_inner());
        match guard.plan(config) {
            QuickDispatchHotkeyOp::Noop => return,
            QuickDispatchHotkeyOp::Register => {
                let shortcut = quick_dispatch_shortcut();
                let sup = Arc::clone(&state.sidecar);
                match app.global_shortcut().on_shortcut(
                    shortcut,
                    move |app_handle, _shortcut, event| {
                        if event.state() == ShortcutState::Pressed {
                            let sup_clone = Arc::clone(&sup);
                            let app_clone = app_handle.clone();
                            tauri::async_runtime::spawn(async move {
                                let _ = sup_clone
                                    .invoke(
                                        "leaf_desktop_open_quick_dispatch",
                                        Some(json!({ "request": { "origin": "hotkey" } })),
                                    )
                                    .await;
                                if let Some(win) = app_clone.get_webview_window("main") {
                                    restore_and_focus_window(&win);
                                }
                            });
                        }
                    },
                ) {
                    Ok(()) => {
                        guard.record_registered(true);
                        active_label = Some(QUICK_DISPATCH_SHORTCUT_LABEL);
                    }
                    Err(err) => {
                        guard.record_registered(false);
                        active_label = None;
                        warning_err = Some(format!(
                            "global quick-dispatch shortcut {QUICK_DISPATCH_SHORTCUT_LABEL} unavailable ({err})"
                        ));
                    }
                }
            }
            QuickDispatchHotkeyOp::Unregister => {
                if guard.registered {
                    let _ = app.global_shortcut().unregister(quick_dispatch_shortcut());
                }
                guard.record_unregistered();
                active_label = None;
            }
        }
    }
    if let Some(tray_menu) = app.try_state::<TrayMenuState>() {
        tray_menu.set_quick_dispatch_text(&format_quick_dispatch_tray_label(active_label));
    }
    if let Some(detail) = warning_err {
        eprintln!("[leaf-desktop] warning: {detail}");
        emit_hotkey_registration_warning(
            app,
            "quick_dispatch",
            QUICK_DISPATCH_SHORTCUT_LABEL,
            None,
            &detail,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unread_count_preserves_tray_status_and_clears_without_a_prefix() {
        let (_, tooltip) = format_tray_status_and_tooltip(&json!({"panic": {"engaged": true}}));
        let mut badge = TrayBadge {
            count: 7,
            tooltip: Some(tooltip),
        };
        assert_eq!(badge.label(tooltip), format!("(7) {tooltip}"));
        assert_eq!(
            badge.label(SHOW_WINDOW_LABEL),
            format!("(7) {SHOW_WINDOW_LABEL}")
        );
        badge.count = 0;
        assert_eq!(badge.label(tooltip), tooltip);
        assert_eq!(badge.label(SHOW_WINDOW_LABEL), SHOW_WINDOW_LABEL);
    }

    #[test]
    fn live_config_updates_tray_status_independently_of_hotkey_registration() {
        let mut tracker = QuickDispatchHotkeyTracker::default();
        let mut config = json!({
            "paused": true,
            "panic": { "engaged": false },
            "desktopControl": { "quickDispatchHotkeyEnabled": true }
        });
        assert_eq!(tracker.plan(&config), QuickDispatchHotkeyOp::Register);
        tracker.record_registered(true);
        let (status, tooltip) = format_tray_status_and_tooltip(&config);
        assert!(status.contains("已暂停") && tooltip.contains("已暂停"));

        config["panic"] = json!({ "engaged": true, "localAbort": "pending" });
        assert_eq!(tracker.plan(&config), QuickDispatchHotkeyOp::Noop);
        let (status, tooltip) = format_tray_status_and_tooltip(&config);
        assert!(status.contains("正在中止") && tooltip.contains("正在中止"));

        config["paused"] = json!(false);
        config["panic"] = json!({ "engaged": false });
        config["desktopControl"]["quickDispatchHotkeyEnabled"] = json!(false);
        assert_eq!(tracker.plan(&config), QuickDispatchHotkeyOp::Unregister);
        tracker.record_unregistered();
        assert_eq!(tracker.plan(&config), QuickDispatchHotkeyOp::Noop);
        assert_eq!(
            format_tray_status_and_tooltip(&config),
            format_tray_status_and_tooltip(&Value::Null)
        );
    }
}
