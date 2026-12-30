use super::*;

pub(super) type RpcSender = oneshot::Sender<Result<Value, HostBridgeRpcError>>;
// Only synchronous map operations run under this lock, including cancellation in Drop.
pub(super) type PendingMap = std::sync::Mutex<HashMap<String, RpcSender>>;

pub(super) struct PendingRpc<'a> {
    pending: &'a PendingMap,
    id: String,
}

impl<'a> PendingRpc<'a> {
    pub(super) fn register(pending: &'a PendingMap, id: String, tx: RpcSender) -> Self {
        pending.lock().unwrap().insert(id.clone(), tx);
        Self { pending, id }
    }
}

impl Drop for PendingRpc<'_> {
    fn drop(&mut self) {
        self.pending.lock().unwrap().remove(&self.id);
    }
}

pub(super) struct ActiveConnection {
    pub(super) writer_tx: mpsc::UnboundedSender<String>,
}

// Keep credentials out of Debug, the sidecar environment and WebView-visible boot status.
#[derive(Clone)]
pub(super) struct LocalGatewayBinding {
    pub(super) url: String,
    pub(super) generation: u64,
    pub(super) passphrase: Option<String>,
}

impl LocalGatewayBinding {
    pub(super) fn ipc_params(&self) -> Value {
        json!({
            "url": self.url,
            "generation": self.generation,
            "localPassphrase": self.passphrase,
        })
    }
}

pub(super) fn update_local_gateway_state(
    slot: &std::sync::RwLock<Option<LocalGatewayBinding>>,
    url: &str,
    generation: u64,
    passphrase: Option<String>,
) -> Option<LocalGatewayBinding> {
    let url = url.trim().trim_end_matches('/').to_string();
    if url.is_empty() {
        return None;
    }
    let mut guard = slot.write().unwrap_or_else(|p| p.into_inner());
    if guard
        .as_ref()
        .is_some_and(|current| generation < current.generation)
    {
        return None;
    }
    *guard = Some(LocalGatewayBinding {
        url,
        generation,
        passphrase,
    });
    guard.clone()
}

/// Bounded exponential-backoff state machine for `SidecarSupervisor` crash recovery.
/// Starts at `initial_ms` (250ms), doubles across consecutive rapid exits (`< stable_uptime_reset`)
/// up to `max_ms` (5,000ms), and resets back to `initial_ms` once a session stays up for at least
/// `stable_uptime_reset` (15s).
#[derive(Debug, Clone)]
pub(crate) struct SidecarBackoffState {
    initial_ms: u64,
    max_ms: u64,
    stable_uptime_reset: Duration,
    next_backoff_ms: u64,
    consecutive_rapid_exits: u32,
}

impl SidecarBackoffState {
    pub(crate) fn new() -> Self {
        Self::with_config(
            INITIAL_BACKOFF_MS,
            MAX_BACKOFF_MS,
            Duration::from_secs(SIDECAR_STABLE_UPTIME_RESET_SECS),
        )
    }

    pub(crate) fn with_config(initial_ms: u64, max_ms: u64, stable_uptime_reset: Duration) -> Self {
        let safe_initial = initial_ms.max(1);
        let safe_max = max_ms.max(safe_initial);
        Self {
            initial_ms: safe_initial,
            max_ms: safe_max,
            stable_uptime_reset,
            next_backoff_ms: safe_initial,
            consecutive_rapid_exits: 0,
        }
    }

    pub(crate) fn record_cycle_exit(&mut self, cycle_uptime: Duration) -> Duration {
        if cycle_uptime >= self.stable_uptime_reset {
            self.consecutive_rapid_exits = 0;
            self.next_backoff_ms = self.initial_ms.saturating_mul(2).min(self.max_ms);
            Duration::from_millis(self.initial_ms)
        } else {
            self.consecutive_rapid_exits = self.consecutive_rapid_exits.saturating_add(1);
            let delay_ms = self.next_backoff_ms;
            self.next_backoff_ms = self.next_backoff_ms.saturating_mul(2).min(self.max_ms);
            Duration::from_millis(delay_ms)
        }
    }
}

pub(crate) async fn run_sidecar_supervisor_loop<F, Fut>(
    lifecycle: &SidecarLifecycleCoordinator,
    backoff: &mut SidecarBackoffState,
    run_cycle: F,
) where
    F: FnMut(bool) -> Fut,
    Fut: std::future::Future<Output = Result<(), String>>,
{
    run_sidecar_supervisor_loop_with_timer(
        lifecycle,
        backoff,
        run_cycle,
        || {
            let started_at = tokio::time::Instant::now();
            move || started_at.elapsed()
        },
        sleep,
    )
    .await;
}

pub(crate) async fn run_sidecar_supervisor_loop_with_timer<F, Fut, C, E, S, SFut>(
    lifecycle: &SidecarLifecycleCoordinator,
    backoff: &mut SidecarBackoffState,
    mut run_cycle: F,
    mut start_cycle_stopwatch: C,
    mut sleep_fn: S,
) where
    F: FnMut(bool) -> Fut,
    Fut: std::future::Future<Output = Result<(), String>>,
    C: FnMut() -> E,
    E: FnOnce() -> Duration,
    S: FnMut(Duration) -> SFut,
    SFut: std::future::Future<Output = ()>,
{
    let mut retry = false;
    let mut shutdown_rx = lifecycle.subscribe_shutdown();
    while !lifecycle.is_shutting_down() {
        let elapsed_fn = start_cycle_stopwatch();
        let run_result = run_cycle(retry).await;
        retry = true;

        if lifecycle.is_shutting_down() {
            break;
        }

        let delay = backoff.record_cycle_exit(elapsed_fn());
        if let Err(err) = run_result {
            eprintln!(
                "[leaf-desktop] sidecar cycle ended ({err}); restarting in {}ms",
                delay.as_millis()
            );
        }
        tokio::select! {
            _ = sleep_fn(delay) => {}
            _ = shutdown_rx.wait_for(|&s| s) => break,
        }
    }
}

/// Serializes external-installer update-drain transitions (`begin`, `cancel`, and reconnect
/// resync) so concurrent reconnect tasks and user/installer cancellations can never arrive
/// out of order on the IPC stream and leave a reconnected sidecar stuck in `draining` mode.
pub(crate) struct UpdateDrainCoordinator {
    draining: AtomicBool,
    op_gate: Mutex<()>,
}

impl UpdateDrainCoordinator {
    pub(crate) fn new() -> Self {
        Self {
            draining: AtomicBool::new(false),
            op_gate: Mutex::new(()),
        }
    }

    pub(crate) async fn begin_with<F, Fut>(&self, is_shutting_down: bool, invoke_begin: F) -> bool
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<Value, HostBridgeRpcError>>,
    {
        let _guard = self.op_gate.lock().await;
        self.draining.store(true, Ordering::SeqCst);
        if is_shutting_down {
            return false;
        }
        match invoke_begin().await {
            Ok(_) => true,
            Err(err) => {
                eprintln!(
                    "[leaf-desktop] warning: sidecar.update_begin_drain failed ({}): {}",
                    err.code, err.message
                );
                false
            }
        }
    }

    pub(crate) async fn cancel_with<F, Fut>(&self, is_shutting_down: bool, invoke_cancel: F) -> bool
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<Value, HostBridgeRpcError>>,
    {
        let _guard = self.op_gate.lock().await;
        if !self.draining.swap(false, Ordering::SeqCst) {
            return false;
        }
        if is_shutting_down {
            return false;
        }
        match invoke_cancel().await {
            Ok(_) => true,
            Err(err) => {
                eprintln!(
                    "[leaf-desktop] warning: sidecar.update_cancel_drain failed ({}): {}",
                    err.code, err.message
                );
                false
            }
        }
    }

    pub(crate) async fn sync_on_reconnect_with<S, F, Fut>(
        &self,
        is_shutting_down: S,
        invoke_begin: F,
    ) -> bool
    where
        S: Fn() -> bool,
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<Value, HostBridgeRpcError>>,
    {
        if is_shutting_down() || !self.draining.load(Ordering::SeqCst) {
            return false;
        }
        let _guard = self.op_gate.lock().await;
        if is_shutting_down() || !self.draining.load(Ordering::SeqCst) {
            return false;
        }
        invoke_begin().await.is_ok()
    }
}

pub(crate) fn stamp_window_event_close_effect(event: &mut Value, tray_available: Option<bool>) {
    if event.get("type").and_then(Value::as_str) != Some("window") {
        return;
    }
    let Some(tray_available) = tray_available else {
        return;
    };
    let Some(state_obj) = event.get_mut("state").and_then(Value::as_object_mut) else {
        return;
    };
    let hide_on_close = state_obj.get("hideOnClose").and_then(Value::as_bool);
    let effect = resolve_window_close_effect(tray_available, hide_on_close);
    state_obj.insert("closeEffect".to_string(), json!(effect.as_str()));
}

pub(super) fn sync_native_state_from_event(
    event: &Value,
    node_paused: &AtomicBool,
    active_task_count: &AtomicUsize,
    refresh_tray: impl FnOnce(&Value),
) {
    match event.get("type").and_then(Value::as_str) {
        Some("runtime") => {
            apply_runtime_event_to_native_state(event, node_paused, active_task_count);
        }
        Some("config") => {
            // A config snapshot can arrive without a runtime event. Never interpret a
            // malformed snapshot as a resume or let it clear the cached panic state.
            let Some(config) = event.get("config") else {
                return;
            };
            let Some(paused) = config.get("paused").and_then(Value::as_bool) else {
                return;
            };
            if config
                .pointer("/panic/engaged")
                .and_then(Value::as_bool)
                .is_none()
            {
                return;
            }
            node_paused.store(paused, Ordering::SeqCst);
            refresh_tray(config);
        }
        _ => {}
    }
}

fn apply_runtime_event_to_native_state(
    event: &Value,
    node_paused: &AtomicBool,
    active_task_count: &AtomicUsize,
) {
    if let Some(paused) = event.pointer("/status/paused").and_then(Value::as_bool) {
        node_paused.store(paused, Ordering::SeqCst);
    }
    let is_local_only = event
        .pointer("/status/localOnly")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let known = event
        .pointer("/status/activeTaskCountKnown")
        .and_then(Value::as_bool)
        .unwrap_or(!is_local_only);
    if let Some(count) = event
        .pointer("/status/activeTaskCount")
        .and_then(Value::as_u64)
    {
        let n = count as usize;
        if known && !is_local_only {
            active_task_count.store(n, Ordering::SeqCst);
        } else if n > 0 {
            // Never let a local-only event overwrite a Gateway-reconciled busy count down to 0.
            active_task_count.fetch_max(n, Ordering::SeqCst);
        }
    }
}
