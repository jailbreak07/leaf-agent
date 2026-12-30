use super::*;

/// Decision returned by `LocalRuntimeRestartTracker` when the managed local runtime exits
/// unexpectedly (non-user-initiated shutdown).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RestartDecision {
    /// Schedule an automatic restart after `delay`, recording 1-indexed `attempt` of `max_attempts`.
    ScheduleRestart {
        attempt: u32,
        max_attempts: u32,
        delay: Duration,
    },
    /// Consecutive restart attempts exceeded `max_attempts` (or a non-retryable fatal error
    /// occurred); the circuit breaker is open and manual intervention is required.
    CircuitOpen { attempts: u32, max_attempts: u32 },
}

/// Bounded exponential-backoff auto-restart & circuit-breaker state machine for
/// `LocalRuntimeManager`, modeled after `SidecarSupervisor::start_supervisor_loop`
/// with a finite retry budget so persistent crash loops never spin forever.
#[derive(Debug, Clone)]
pub struct LocalRuntimeRestartTracker {
    initial_backoff_ms: u64,
    max_backoff_ms: u64,
    max_attempts: u32,
    stable_reset_window: Duration,
    consecutive_failures: u32,
    last_ready_at: Option<std::time::Instant>,
}

impl Default for LocalRuntimeRestartTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl LocalRuntimeRestartTracker {
    pub fn new() -> Self {
        Self::with_config(
            LOCAL_RUNTIME_RESTART_INITIAL_BACKOFF_MS,
            LOCAL_RUNTIME_RESTART_MAX_BACKOFF_MS,
            LOCAL_RUNTIME_RESTART_MAX_ATTEMPTS,
            Duration::from_secs(LOCAL_RUNTIME_STABLE_UPTIME_RESET_SECS),
        )
    }

    pub fn with_config(
        initial_backoff_ms: u64,
        max_backoff_ms: u64,
        max_attempts: u32,
        stable_reset_window: Duration,
    ) -> Self {
        let safe_initial = initial_backoff_ms.max(1);
        let safe_max = max_backoff_ms.max(safe_initial);
        Self {
            initial_backoff_ms: safe_initial,
            max_backoff_ms: safe_max,
            max_attempts,
            stable_reset_window,
            consecutive_failures: 0,
            last_ready_at: None,
        }
    }

    /// Records the timestamp when the runtime reached `ready`. Does NOT immediately zero
    /// `consecutive_failures` so a rapid post-ready crash loop still trips the circuit breaker;
    /// the counter only resets once uptime exceeds `stable_reset_window`.
    pub fn record_ready_at(&mut self, now: std::time::Instant) {
        self.last_ready_at = Some(now);
    }

    /// Records an unexpected crash or failed auto-restart attempt and returns whether to schedule
    /// the next exponential-backoff restart or trip the circuit breaker.
    pub fn record_failure_at(&mut self, now: std::time::Instant) -> RestartDecision {
        if let Some(ready_at) = self.last_ready_at {
            if now.saturating_duration_since(ready_at) >= self.stable_reset_window {
                self.consecutive_failures = 0;
            }
        }
        self.last_ready_at = None;
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        if self.consecutive_failures > self.max_attempts {
            return RestartDecision::CircuitOpen {
                attempts: self.max_attempts,
                max_attempts: self.max_attempts,
            };
        }
        let attempt = self.consecutive_failures;
        let shift = attempt.saturating_sub(1).min(16);
        let delay_ms = self
            .initial_backoff_ms
            .saturating_mul(1u64 << shift)
            .min(self.max_backoff_ms);
        RestartDecision::ScheduleRestart {
            attempt,
            max_attempts: self.max_attempts,
            delay: Duration::from_millis(delay_ms),
        }
    }

    /// Immediately trips the circuit breaker (used when an auto-restart hits a non-retryable
    /// environmental error such as `node_missing` or `runtime_missing`).
    pub fn trip_circuit(&mut self) -> RestartDecision {
        self.last_ready_at = None;
        RestartDecision::CircuitOpen {
            attempts: self.consecutive_failures.min(self.max_attempts),
            max_attempts: self.max_attempts,
        }
    }

    /// Resets failure counters and closes the circuit breaker (invoked on explicit user retry).
    pub fn reset(&mut self) {
        self.consecutive_failures = 0;
        self.last_ready_at = None;
    }

    pub fn consecutive_failures(&self) -> u32 {
        self.consecutive_failures
    }

    pub fn max_attempts(&self) -> u32 {
        self.max_attempts
    }
}

/// Returns `true` for fatal environment errors where retrying automatically cannot succeed.
pub fn is_non_retryable_boot_error(error_code: Option<&str>) -> bool {
    matches!(
        error_code,
        Some("node_missing" | "node_too_old" | "runtime_missing")
    )
}

/// Formats native tray status line and tooltip text for local runtime lifecycle transitions so
/// the system tray never silently reports healthy when `desktop-runtime.mjs up` is crashing, restarting, or
/// circuit-broken.
pub fn format_local_runtime_tray_status(
    phase: &str,
    auto_restarting: bool,
    attempt: u32,
    max_attempts: u32,
    circuit_open: bool,
) -> Option<(String, String)> {
    if circuit_open {
        return Some((
            format!(
                "Leaf Agent · 本地服务已停止（自动重启失败 {attempt}/{max_attempts}，请手动重启）"
            ),
            format!(
                "Leaf Agent — 本地运行环境连续崩溃并已熔断（已重试 {attempt}/{max_attempts} 次），请打开主窗口查看日志并手动重启"
            ),
        ));
    }
    if auto_restarting {
        return Some((
            format!("Leaf Agent · 本地服务异常退出，自动重启中（{attempt}/{max_attempts}）…"),
            format!(
                "Leaf Agent — 本地运行环境意外退出，正在执行第 {attempt}/{max_attempts} 次自动重启…"
            ),
        ));
    }
    match phase {
        "crashed" | "error" => Some((
            "Leaf Agent · 本地服务异常（请打开窗口查看并重启）".to_string(),
            "Leaf Agent — 本地运行环境异常退出或启动受阻，请打开主窗口查看日志并重启".to_string(),
        )),
        "ready" => Some((
            "Leaf Agent · 本地服务运行中".to_string(),
            "Leaf Agent — 本地运行环境已恢复运行".to_string(),
        )),
        _ => None,
    }
}

/// Builds the structured `leaf-desktop://runtime-exited` event payload carrying auto-restart and
/// circuit-breaker metadata for the frontend recovery banner and tray/diagnostics consumers.
pub fn build_runtime_exited_event_payload(
    status: &LocalRuntimeBootStatus,
    exit_code: Option<i32>,
    auto_restarting: bool,
) -> Value {
    let error_code = status.error_code.as_deref().unwrap_or("runtime_crashed");
    let circuit_open = status.circuit_open.unwrap_or(false);
    serde_json::json!({
        "phase": status.phase,
        "errorCode": error_code,
        "generation": status.launch_generation,
        "launchGeneration": status.launch_generation,
        "exitCode": exit_code,
        "detail": status.detail.clone().unwrap_or_default(),
        "logPath": status.log_path,
        "canRestart": !auto_restarting,
        "autoRestarting": auto_restarting,
        "circuitOpen": circuit_open,
        "restartAttempt": status.restart_attempt,
        "maxRestartAttempts": status.max_restart_attempts,
        "nextRetryDelayMs": status.next_retry_delay_ms,
    })
}

fn format_restart_delay_zh(delay: Duration) -> String {
    let ms = delay.as_millis() as u64;
    if ms < 1_000 {
        format!("{ms} 毫秒")
    } else if ms % 1_000 == 0 {
        format!("{} 秒", ms / 1_000)
    } else {
        format!("{:.1} 秒", (ms as f64) / 1_000.0)
    }
}

fn append_status_detail(base_detail: &str, notice: &str) -> String {
    let trimmed = base_detail.trim();
    if trimmed.is_empty() {
        notice.to_string()
    } else if trimmed.ends_with(['。', '！', '？']) {
        format!("{trimmed}{notice}")
    } else {
        format!("{trimmed}\n{notice}")
    }
}

pub(super) fn annotate_status_for_restart(
    mut status: LocalRuntimeBootStatus,
    decision: &RestartDecision,
) -> LocalRuntimeBootStatus {
    let base_detail = status.detail.clone().unwrap_or_default();
    match decision {
        RestartDecision::ScheduleRestart {
            attempt,
            max_attempts,
            delay,
        } => {
            let delay_ms = delay.as_millis() as u64;
            let delay_label = format_restart_delay_zh(*delay);
            status.phase = "crashed".to_string();
            status.gateway_url = None;
            status.auto_restarting = Some(true);
            status.restart_attempt = Some(*attempt);
            status.max_restart_attempts = Some(*max_attempts);
            status.next_retry_delay_ms = Some(delay_ms);
            status.circuit_open = Some(false);
            let notice = format!(
                "正在自动重启本地服务（第 {attempt}/{max_attempts} 次，{delay_label}后重试）…"
            );
            status.detail = Some(append_status_detail(&base_detail, &notice));
        }
        RestartDecision::CircuitOpen {
            attempts,
            max_attempts,
        } => {
            status.phase = "crashed".to_string();
            if !is_non_retryable_boot_error(status.error_code.as_deref()) {
                status.error_code = Some("runtime_restart_exhausted".to_string());
            }
            status.gateway_url = None;
            status.auto_restarting = Some(false);
            status.restart_attempt = Some(*attempts);
            status.max_restart_attempts = Some(*max_attempts);
            status.next_retry_delay_ms = None;
            status.circuit_open = Some(true);
            let notice = format!(
                "本地服务连续异常，自动重启已停止（已重试 {attempts}/{max_attempts} 次），请查看日志后手动点击重启。"
            );
            status.detail = Some(append_status_detail(&base_detail, &notice));
        }
    }
    status
}
