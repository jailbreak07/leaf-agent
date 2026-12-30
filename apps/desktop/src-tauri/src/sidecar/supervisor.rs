use super::*;

impl SidecarSupervisor {
    pub fn new(app_handle: AppHandle, resource_dir: Option<PathBuf>) -> Arc<Self> {
        #[cfg(any(debug_assertions, test))]
        let explicit = std::env::var("LEAF_DESKTOP_SIDECAR_SOCK").ok();
        #[cfg(not(any(debug_assertions, test)))]
        let explicit: Option<String> = None;
        let has_explicit = explicit
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        let base_endpoint = resolve_sidecar_endpoint(None, explicit.as_deref());
        let endpoint =
            if base_endpoint.kind == SidecarEndpointKind::WindowsNamedPipe && !has_explicit {
                let suffix = generate_windows_pipe_boot_suffix()
                    .expect("OS CSPRNG failed while generating per-boot Windows named pipe suffix");
                resolve_per_boot_sidecar_endpoint(base_endpoint, false, Some(&suffix))
                    .expect("failed to construct per-boot Windows named pipe sidecar endpoint")
            } else {
                base_endpoint
            };
        let job_object = WindowsJobObject::new()
            .inspect_err(|err| {
                log_desktop_process_event(&format!("sidecar Job Object creation failed: {err}"))
            })
            .ok();
        let (connection_state_tx, _connection_state_rx) = watch::channel(0u64);

        Arc::new(Self {
            endpoint,
            resource_dir,
            node_runtime_cache: NodeRuntimeCache::new(),
            local_gateway_state: Arc::new(std::sync::RwLock::new(None)),
            registered_panic_hotkey: Arc::new(std::sync::RwLock::new(None)),
            tray_available: Arc::new(std::sync::RwLock::new(None)),
            app_handle,
            job_object,
            connection: Arc::new(Mutex::new(None)),
            connection_state_tx,
            embedded_boot: watch::channel(None).0,
            pending: PendingMap::default(),
            lifecycle: Arc::new(SidecarLifecycleCoordinator::new()),
            tracked_pid_file: std::sync::Mutex::new(None),
            seq: AtomicU64::new(0),
            active_task_count: AtomicUsize::new(0),
            update_drain: UpdateDrainCoordinator::new(),
            node_paused: AtomicBool::new(false),
        })
    }

    pub fn is_node_paused(&self) -> bool {
        self.node_paused.load(Ordering::SeqCst)
    }

    pub(crate) fn node_binary_hint(&self) -> String {
        self.node_runtime_cache.node_binary_hint()
    }

    pub(crate) async fn resolve_node_runtime(&self, retry: bool) -> NodeRuntimeResolution {
        self.node_runtime_cache
            .resolve(self.resource_dir.as_deref(), retry)
            .await
    }

    pub(crate) async fn is_connected(&self) -> bool {
        self.connection.lock().await.is_some()
    }

    pub fn active_task_count(&self) -> usize {
        self.active_task_count.load(Ordering::SeqCst)
    }

    pub fn update_active_task_count(&self, count: usize) {
        self.active_task_count.store(count, Ordering::SeqCst);
    }

    /// Queries the live sidecar + Gateway busy-actor count, explicitly distinguishing
    /// unreachable/unknown states from a verified `0`.
    pub async fn query_live_active_tasks(&self, timeout_ms: u64) -> ActiveTaskState {
        let res = tokio::time::timeout(
            Duration::from_millis(timeout_ms),
            self.invoke("leaf_desktop_get_node_status", None),
        )
        .await;
        match res {
            Ok(Ok(val)) => {
                let explicitly_unknown = val.get("activeTaskCountKnown").and_then(Value::as_bool)
                    == Some(false)
                    || val.get("gatewayBusyActorsUnknown").and_then(Value::as_bool) == Some(true);
                if explicitly_unknown {
                    return ActiveTaskState::Unknown;
                }
                if let Some(count) = val.get("activeTaskCount").and_then(Value::as_u64) {
                    let n = count as usize;
                    self.update_active_task_count(n);
                    ActiveTaskState::Known(n)
                } else {
                    ActiveTaskState::Unknown
                }
            }
            _ => ActiveTaskState::Unknown,
        }
    }

    /// Records the actual OS-registered global emergency-stop shortcut (or unbound state)
    /// so freshly started or reconnected sidecar sessions display accurate platform shortcuts.
    pub fn set_registered_panic_hotkey(&self, label: Option<String>, registered: bool) {
        let mut guard = match self.registered_panic_hotkey.write() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        *guard = Some((label, registered));
    }

    pub async fn notify_registered_panic_hotkey(&self, label: Option<String>, registered: bool) {
        self.set_registered_panic_hotkey(label.clone(), registered);
        let mut conn_rx = self.connection_state_tx.subscribe();
        let mut shutdown_rx = self.lifecycle.subscribe_shutdown();
        for _ in 0..10 {
            if self.lifecycle.is_shutting_down() {
                return;
            }
            let _ = conn_rx.borrow_and_update();
            if self
                .invoke(
                    "sidecar.set_panic_hotkey",
                    Some(json!({ "label": label, "registered": registered })),
                )
                .await
                .is_ok()
            {
                return;
            }
            tokio::select! {
                changed = conn_rx.changed() => {
                    if changed.is_err() {
                        return;
                    }
                }
                _ = shutdown_rx.wait_for(|&s| s) => return,
                _ = sleep(Duration::from_millis(150)) => {}
            }
        }
    }

    /// Records whether the native system tray initialized cleanly so sidecar `WindowCraftState`
    /// and pushed window events publish the authoritative `closeEffect`.
    pub fn set_tray_available(&self, available: bool) {
        let mut guard = match self.tray_available.write() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        *guard = Some(available);
    }

    pub async fn notify_tray_available(&self, available: bool) {
        self.set_tray_available(available);
        let mut conn_rx = self.connection_state_tx.subscribe();
        let mut shutdown_rx = self.lifecycle.subscribe_shutdown();
        for _ in 0..10 {
            if self.lifecycle.is_shutting_down() {
                return;
            }
            let _ = conn_rx.borrow_and_update();
            if self
                .invoke(
                    "sidecar.set_tray_available",
                    Some(json!({ "available": available })),
                )
                .await
                .is_ok()
            {
                return;
            }
            tokio::select! {
                changed = conn_rx.changed() => {
                    if changed.is_err() {
                        return;
                    }
                }
                _ = shutdown_rx.wait_for(|&s| s) => return,
                _ = sleep(Duration::from_millis(150)) => {}
            }
        }
    }

    /// Signals the sidecar to enter graceful update drain (`sidecar.update_begin_drain` with
    /// `externalInstaller: true`), pausing local execution and marking the WSS node as
    /// `draining` so in-flight turns can finish cleanly before the installer replaces binaries.
    pub async fn begin_update_drain(&self) -> bool {
        self.update_drain
            .begin_with(self.lifecycle.is_shutting_down(), || {
                self.invoke(
                    "sidecar.update_begin_drain",
                    Some(json!({ "externalInstaller": true })),
                )
            })
            .await
    }

    /// Cancels an active external update drain (`sidecar.update_cancel_drain`) when the owner
    /// declines an upgrade quit or the installer exits early, restoring normal online dispatch.
    pub async fn cancel_update_drain(&self) -> bool {
        self.update_drain
            .cancel_with(self.lifecycle.is_shutting_down(), || {
                self.invoke("sidecar.update_cancel_drain", None)
            })
            .await
    }

    pub fn endpoint(&self) -> &SidecarEndpoint {
        &self.endpoint
    }

    pub fn is_shutting_down(&self) -> bool {
        self.lifecycle.is_shutting_down()
    }

    /// Revoke the crashed launch before a reconnect can replay its credential to a reused port.
    pub(crate) fn invalidate_local_gateway(self: &Arc<Self>, generation: u64) {
        let mut guard = self
            .local_gateway_state
            .write()
            .unwrap_or_else(|p| p.into_inner());
        if guard
            .as_ref()
            .is_some_and(|binding| binding.generation >= generation)
        {
            return;
        }
        let cleared = LocalGatewayBinding {
            url: String::new(),
            generation,
            passphrase: None,
        };
        let params = cleared.ipc_params();
        *guard = Some(cleared);
        drop(guard);
        let sup = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let _ = sup.invoke("sidecar.set_gateway_url", Some(params)).await;
        });
    }

    /// Updates both stored local Gateway URL and any already-running sidecar process via IPC,
    /// awaiting positive acknowledgement matching both `gatewayUrl` and `generation` (bounded retry
    /// while sidecar boots) so WebView onboarding never races an unbound or stale sidecar.
    pub async fn notify_local_gateway_url(
        &self,
        url: String,
        generation: u64,
        passphrase: Option<String>,
    ) -> Result<(), HostBridgeRpcError> {
        let binding =
            update_local_gateway_state(&self.local_gateway_state, &url, generation, passphrase)
                .ok_or_else(|| {
                    HostBridgeRpcError::fail_closed("empty or stale local gateway binding")
                })?;
        let trimmed = &binding.url;
        let mut last_err =
            HostBridgeRpcError::unavailable("sidecar did not acknowledge gateway URL");
        let mut conn_rx = self.connection_state_tx.subscribe();
        let mut shutdown_rx = self.lifecycle.subscribe_shutdown();
        for attempt in 0..30 {
            if self.lifecycle.is_shutting_down() {
                return Err(HostBridgeRpcError::unavailable(
                    "sidecar supervisor is shutting down",
                ));
            }
            let _ = conn_rx.borrow_and_update();
            match self
                .invoke("sidecar.set_gateway_url", Some(binding.ipc_params()))
                .await
            {
                Ok(val) => {
                    let ok = val.get("ok").and_then(Value::as_bool) == Some(true);
                    let acked_url = val
                        .get("gatewayUrl")
                        .and_then(Value::as_str)
                        .map(|s| s.trim().trim_end_matches('/'));
                    let acked_gen = val.get("generation").and_then(Value::as_u64);
                    if ok && acked_url == Some(trimmed.as_str()) && acked_gen == Some(generation) {
                        return Ok(());
                    }
                    last_err = HostBridgeRpcError::fail_closed(format!(
                        "sidecar.set_gateway_url returned mismatched acknowledgement (expected url={trimmed}, gen={generation})"
                    ));
                }
                Err(err) if err.code == "fail_closed" => return Err(err),
                Err(err) => {
                    last_err = err;
                }
            }
            if attempt + 1 < 30 {
                tokio::select! {
                    changed = conn_rx.changed() => {
                        if changed.is_err() {
                            break;
                        }
                    }
                    _ = shutdown_rx.wait_for(|&s| s) => {
                        return Err(HostBridgeRpcError::unavailable(
                            "sidecar supervisor is shutting down",
                        ));
                    }
                    _ = sleep(Duration::from_millis(50)) => {}
                }
            }
        }
        eprintln!(
            "[leaf-desktop] error: sidecar.set_gateway_url handoff failed ({}): {}",
            last_err.code, last_err.message
        );
        Err(last_err)
    }

    pub(crate) fn configure_embedded_ipc(&self, cmd: &mut Command) -> Result<(), String> {
        let entry = resolve_sidecar_script_path(self.resource_dir.as_deref())
            .ok_or_else(|| "bundle_incomplete: missing desktop IPC worker".to_string())?;
        cmd.env("LEAF_DESKTOP_IPC_ENTRY", entry)
            .env("LEAF_DESKTOP_SIDECAR_SOCK", &self.endpoint.address)
            .env_remove(SIDECAR_AUTH_TOKEN_ENV_VAR);
        Ok(())
    }

    pub(crate) fn bind_embedded_ipc(&self, pid: u32, token: String) {
        self.embedded_boot.send_replace(Some((pid, token)));
    }
}
