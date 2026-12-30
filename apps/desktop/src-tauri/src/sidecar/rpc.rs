use super::*;

impl SidecarSupervisor {
    pub(super) fn maybe_sync_registered_panic_hotkey(self: &Arc<Self>) {
        if self.lifecycle.is_shutting_down() {
            return;
        }
        let hotkey_info = self
            .registered_panic_hotkey
            .read()
            .ok()
            .and_then(|g| g.clone());
        let Some((label, registered)) = hotkey_info else {
            return;
        };
        let sup = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let _ = sup
                .invoke(
                    "sidecar.set_panic_hotkey",
                    Some(json!({ "label": label, "registered": registered })),
                )
                .await;
        });
    }

    pub(super) fn maybe_sync_tray_available(self: &Arc<Self>) {
        if self.lifecycle.is_shutting_down() {
            return;
        }
        let tray_available = self.tray_available.read().ok().and_then(|g| *g);
        let Some(available) = tray_available else {
            return;
        };
        let sup = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let _ = sup
                .invoke(
                    "sidecar.set_tray_available",
                    Some(json!({ "available": available })),
                )
                .await;
        });
    }

    pub(super) fn maybe_sync_update_drain(self: &Arc<Self>) {
        if self.lifecycle.is_shutting_down() {
            return;
        }
        let sup = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let _ = sup
                .update_drain
                .sync_on_reconnect_with(
                    || sup.lifecycle.is_shutting_down(),
                    || {
                        sup.invoke(
                            "sidecar.update_begin_drain",
                            Some(json!({ "externalInstaller": true })),
                        )
                    },
                )
                .await;
        });
    }

    pub(super) async fn handle_incoming_line(self: &Arc<Self>, raw: &str) {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return;
        }
        let parsed: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(_) => return,
        };

        if let Some(id) = parsed.get("id").and_then(Value::as_str) {
            let waiter = {
                let mut map = self.pending.lock().unwrap();
                map.remove(id)
            };
            if let Some(tx) = waiter {
                if let Some(err_obj) = parsed.get("error") {
                    let data = err_obj.get("data");
                    let code = data
                        .and_then(|d| d.get("code"))
                        .and_then(Value::as_str)
                        .unwrap_or("unavailable")
                        .to_string();
                    let message = data
                        .and_then(|d| d.get("message"))
                        .and_then(Value::as_str)
                        .or_else(|| err_obj.get("message").and_then(Value::as_str))
                        .unwrap_or("Desktop sidecar request failed")
                        .to_string();
                    let _ = tx.send(Err(HostBridgeRpcError { code, message }));
                } else {
                    let _ = tx.send(Ok(parsed.get("result").cloned().unwrap_or(Value::Null)));
                }
            }
            return;
        }

        if parsed.get("method").and_then(Value::as_str) == Some(HOST_BRIDGE_EVENT_CHANNEL) {
            if let Some(mut params) = parsed.get("params").cloned() {
                sync_native_state_from_event(
                    &params,
                    &self.node_paused,
                    &self.active_task_count,
                    |config| refresh_tray_tooltip(&self.app_handle, config),
                );
                self.enrich_window_event_close_effect(&mut params);
                let _ = self.app_handle.emit(HOST_BRIDGE_EVENT_CHANNEL, params);
            }
        }
    }

    fn enrich_window_event_close_effect(&self, event: &mut Value) {
        let tray_available = self.tray_available.read().ok().and_then(|g| *g);
        stamp_window_event_close_effect(event, tray_available);
    }

    async fn enqueue_rpc_frame(
        &self,
        id: String,
        line: String,
        tx: RpcSender,
        connect_wait_ms: u64,
    ) -> Result<PendingRpc<'_>, HostBridgeRpcError> {
        let deadline = Instant::now() + Duration::from_millis(connect_wait_ms);
        let mut rx = self.connection_state_tx.subscribe();
        loop {
            if self.lifecycle.is_shutting_down() {
                return Err(HostBridgeRpcError::unavailable(
                    "Desktop host shutting down",
                ));
            }
            let _ = rx.borrow_and_update();
            {
                let conn_guard = self.connection.lock().await;
                if let Some(conn) = conn_guard.as_ref() {
                    let registration = PendingRpc::register(&self.pending, id, tx);
                    if conn.writer_tx.send(line).is_err() {
                        return Err(HostBridgeRpcError::unavailable(
                            "Desktop sidecar IPC channel closed",
                        ));
                    }
                    return Ok(registration);
                }
            }
            if Instant::now() >= deadline {
                return Err(HostBridgeRpcError::unavailable(
                    "Desktop sidecar is starting or reconnecting",
                ));
            }
            match timeout_at(deadline, rx.changed()).await {
                Ok(Ok(())) => continue,
                _ => {
                    return Err(HostBridgeRpcError::unavailable(
                        "Desktop sidecar is starting or reconnecting",
                    ));
                }
            }
        }
    }

    /// Invokes a JSON-RPC 2.0 command on the Node 24 sidecar (`leaf_desktop_*` or `sidecar.*`).
    pub async fn invoke(
        &self,
        method: &str,
        params: Option<Value>,
    ) -> Result<Value, HostBridgeRpcError> {
        let seq = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        let id = format!("tauri-{seq}");
        let (tx, rx) = oneshot::channel();

        let mut frame_obj = serde_json::Map::new();
        frame_obj.insert("jsonrpc".to_string(), json!("2.0"));
        frame_obj.insert("id".to_string(), json!(id));
        frame_obj.insert("method".to_string(), json!(method));
        if let Some(p) = params {
            if p.is_object() {
                frame_obj.insert("params".to_string(), p);
            }
        }
        let mut line = serde_json::to_string(&Value::Object(frame_obj))
            .map_err(|e| HostBridgeRpcError::fail_closed(e.to_string()))?;
        line.push('\n');

        let connect_wait_ms = connect_wait_timeout_ms_for_method(method);
        // An outer timeout (e.g. status polling) may cancel us before our own deadline.
        let _registration = self
            .enqueue_rpc_frame(id, line, tx, connect_wait_ms)
            .await?;

        let timeout_ms = rpc_timeout_ms_for_method(method);
        let outcome = match timeout(Duration::from_millis(timeout_ms), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(HostBridgeRpcError::unavailable(
                "Desktop sidecar disconnected before responding",
            )),
            Err(_) => Err(HostBridgeRpcError::unavailable(format!(
                "Desktop sidecar RPC timed out ({method})"
            ))),
        };
        if method == "leaf_desktop_pause_node" {
            if let Ok(ref val) = outcome {
                if let Some(paused) = val.get("paused").and_then(Value::as_bool) {
                    self.node_paused.store(paused, Ordering::SeqCst);
                }
            }
        }
        outcome
    }

    /// Immediately requests the sidecar panic-stop command from the native emergency shortcut.
    pub async fn emergency_panic_stop(&self, source: &str) -> Result<Value, HostBridgeRpcError> {
        self.invoke(
            "leaf_desktop_panic_stop",
            Some(json!({ "request": { "source": source } })),
        )
        .await
    }

    /// Cleanly tears down IPC connections and terminates the sidecar process on host exit,
    /// always awaiting any in-flight spawn, child termination, or concurrent `shutdown()` caller.
    pub async fn shutdown(&self) {
        let _ = self
            .shutdown_with_timeouts(Duration::from_millis(SIDECAR_GRACEFUL_EXIT_TIMEOUT_MS))
            .await;
    }

    /// Bounded host-exit teardown that caps total wall-clock blocking (preventing multi-second
    /// GUI main-thread freezes in `RunEvent::Exit`) and escalates immediately to process-group
    /// SIGKILL if the budget expires.
    pub async fn shutdown_bounded(&self, total_budget: Duration) -> TeardownState {
        let grace = total_budget
            .saturating_sub(Duration::from_secs(1))
            .min(Duration::from_millis(5_500));
        let outcome = match timeout(total_budget, self.shutdown_with_timeouts(grace)).await {
            Ok(state) => state,
            Err(_) => {
                eprintln!(
                    "[leaf-desktop] warning: bounded shutdown exceeded {:?}; force-killing sidecar process group",
                    total_budget
                );
                self.lifecycle.try_force_kill_active_child_now();
                TeardownState::Aborted
            }
        };
        self.cleanup_tracked_pid_file();
        outcome
    }

    async fn shutdown_with_timeouts(&self, grace_timeout: Duration) -> TeardownState {
        let state = self
            .lifecycle
            .shutdown(grace_timeout, async {
                self.clear_connection("Desktop host shutting down").await;
            })
            .await;
        self.cleanup_tracked_pid_file();
        state
    }

    pub(super) fn record_tracked_pid(&self, pid_path: PathBuf, pid: u32) {
        let mut guard = self
            .tracked_pid_file
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        *guard = Some((pid_path, pid));
    }

    pub(super) fn cleanup_tracked_pid_file(&self) {
        let tracked = {
            let mut guard = self
                .tracked_pid_file
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            guard.take()
        };
        if let Some((pid_path, pid)) = tracked {
            remove_sidecar_pid_file_if_matches(&pid_path, Some(pid));
        }
    }

    pub(super) async fn clear_connection(&self, reason: &str) {
        // Hold `connection` while draining `pending` (matching `enqueue_rpc_frame` lock order)
        // so an in-flight `invoke` can never register a waiter after disconnect cleanup ran.
        let drained: Vec<_> = {
            let mut conn_guard = self.connection.lock().await;
            *conn_guard = None;
            let mut map = self.pending.lock().unwrap();
            map.drain().collect()
        };
        let next_gen = *self.connection_state_tx.borrow() + 1;
        let _ = self.connection_state_tx.send(next_gen);
        for (_, waiter) in drained {
            let _ = waiter.send(Err(HostBridgeRpcError::unavailable(reason)));
        }
    }

    pub(super) async fn terminate_child(&self) {
        self.lifecycle
            .terminate_active_child(Duration::from_millis(SIDECAR_GRACEFUL_EXIT_TIMEOUT_MS))
            .await;
        self.cleanup_tracked_pid_file();
    }
}
