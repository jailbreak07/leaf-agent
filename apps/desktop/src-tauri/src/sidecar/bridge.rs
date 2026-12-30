use super::*;

impl SidecarSupervisor {
    // A single pump serializes reconnects and cached state replay across runtime restarts.
    async fn bridge_embedded_once(self: &Arc<Self>) -> Result<(), String> {
        let mut boot = self.embedded_boot.subscribe();
        let mut shutdown = self.lifecycle.subscribe_shutdown();
        let binding = tokio::select! {
            _ = shutdown.wait_for(|&s| s) => return Ok(()),
            value = boot.wait_for(Option::is_some) => value.ok().and_then(|v| (*v).clone()),
        };
        let Some((pid, token)) = binding else {
            return Ok(());
        };
        self.connect_and_pump(Some(pid), &token, None).await
    }

    /// Only an external Gateway needs a standalone IPC process.
    pub fn start_supervisor_loop(self: &Arc<Self>, embedded: bool) {
        let supervisor = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let mut backoff = SidecarBackoffState::new();
            run_sidecar_supervisor_loop(&supervisor.lifecycle, &mut backoff, |retry| {
                let sup = Arc::clone(&supervisor);
                async move {
                    let run_result = if embedded {
                        sup.bridge_embedded_once().await
                    } else {
                        sup.spawn_and_bridge_once(retry).await
                    };
                    sup.clear_connection("Desktop sidecar disconnected").await;
                    run_result
                }
            })
            .await;
        });
    }

    async fn spawn_and_bridge_once(self: &Arc<Self>, retry: bool) -> Result<(), String> {
        if self.lifecycle.is_shutting_down() {
            return Ok(());
        }

        let (node_bin, node_source) = match self.resolve_node_runtime(retry).await {
            NodeRuntimeResolution::Ready {
                binary,
                version,
                source,
                ..
            } => {
                eprintln!(
                    "[leaf-desktop] sidecar selected Node.js runtime source={} binary={} version={}",
                    source.as_str(),
                    binary,
                    version
                );
                (binary, source)
            }
            NodeRuntimeResolution::TooOld {
                version, probed, ..
            } => {
                let summary = format_probed_node_candidates(&probed);
                return Err(format!(
                    "Node.js >= {} is required for desktop sidecar (best detected: {version}; detected: {summary})",
                    minimum_node_version()
                ));
            }
            NodeRuntimeResolution::Missing { detail, .. } => {
                return Err(format!(
                    "Node.js >= {} was not found for desktop sidecar ({detail})",
                    minimum_node_version()
                ));
            }
        };
        let data_dir = resolve_local_data_dir();
        let stderr_log_path = resolve_sidecar_stderr_log_path(&data_dir);
        #[cfg(any(unix, windows))]
        cleanup_stale_sidecar_pid(&data_dir, &self.endpoint.address, &stderr_log_path).await;

        let enriched_path = build_enriched_runtime_path(&node_bin, node_source, None);
        let Some(entry) = resolve_sidecar_script_path(self.resource_dir.as_deref()) else {
            return Err(
                "bundle_incomplete: desktop sidecar entry script is missing from application bundle"
                    .to_string(),
            );
        };
        let runtime_paths = resolve_local_runtime_paths(self.resource_dir.as_deref());
        let endpoint_address = self.endpoint.address.clone();
        let boot_auth_token = generate_sidecar_auth_token()?;
        let local_gw_url = self
            .local_gateway_state
            .read()
            .ok()
            .and_then(|g| g.as_ref().map(|binding| binding.url.clone()))
            .filter(|url| !url.is_empty());
        let env_has_gateway_url = std::env::var("LEAF_GATEWAY_URL")
            .ok()
            .map(|v| !v.trim().is_empty())
            .unwrap_or(false);
        let pid_path = resolve_sidecar_pid_path(&data_dir);
        let _ = crate::local_runtime::ensure_private_state_parent_dir(&pid_path);
        let desktop_pid = std::process::id();
        let desktop_started_at = crate::local_runtime::current_process_start_time();
        let mut written_pid: Option<u32> = None;
        let job_object = self.job_object.as_ref();
        let mut child_stdout: Option<tokio::process::ChildStdout> = None;
        let mut child_stderr: Option<tokio::process::ChildStderr> = None;

        let spawn_result =
            self.lifecycle
                .spawn_and_register(
                    || {
                        let mut cmd = Command::new(&node_bin);
                        cmd.arg(&entry)
                            .arg("--socket")
                            .arg(&endpoint_address)
                            .arg(SIDECAR_AUTH_STDIN_FLAG)
                            .env("PATH", &enriched_path)
                            .env("LEAF_NODE_BIN", &node_bin)
                            .env("LEAF_NODE_SOURCE", node_source.as_str())
                            .env("LEAF_DESKTOP_SIDECAR_SOCK", &endpoint_address)
                            .env("LEAF_DESKTOP_SIDECAR_READY_STDOUT", "1")
                            .env_remove("LEAF_AUTH_PASSPHRASE")
                            .env_remove(SIDECAR_AUTH_TOKEN_ENV_VAR)
                            .env("LEAF_DESKTOP_EXIT_ON_STDIN_EOF", "1")
                            .stdin(Stdio::piped())
                            .stdout(Stdio::piped())
                            .stderr(Stdio::piped())
                            .kill_on_drop(true);

                        // Sidecar chunks live outside the runtime tree that owns skills and prompts.
                        if let Some(paths) = &runtime_paths {
                            cmd.env("LEAF_RUNTIME_ROOT", &paths.runtime_root);
                        }
                        if !crate::instance::isolated() && !env_has_gateway_url {
                            if let Some(ref gw_url) = local_gw_url {
                                cmd.env("LEAF_GATEWAY_URL", gw_url);
                            }
                        }

                        #[cfg(unix)]
                        {
                            // Spawn sidecar in its own process group so teardown kills the entire
                            // process tree (`-pid`) and never leaks orphan grandchildren.
                            cmd.process_group(0);
                        }

                        #[cfg(target_os = "windows")]
                        {
                            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                            cmd.creation_flags(CREATE_NO_WINDOW);
                        }

                        let mut spawned = cmd.spawn().map_err(|err| {
                            format!("failed to spawn Node 24 sidecar ({node_bin}): {err}")
                        })?;

                        if let (Some(job), Some(pid)) = (job_object, spawned.id()) {
                            if let Err(err) = job.assign_pid(pid) {
                                log_desktop_process_event(&format!(
                                    "sidecar Job Object assignment failed for PID {pid}: {err}"
                                ));
                            }
                        }
                        // Persist PID metadata atomically right after spawn() to minimize the
                        // crash window before the child is registered and handed its auth token.
                        if let Some(pid) = spawned.id() {
                            let pid_record = SidecarPidRecord {
                                desktop_pid,
                                desktop_started_at: desktop_started_at.clone(),
                                sidecar_pid: pid,
                                sidecar_started_at:
                                    crate::local_runtime::process_start_time_for_pid(pid),
                                pgid: pid,
                                entry_script: entry.to_string_lossy().into_owned(),
                                socket_address: endpoint_address.clone(),
                                data_dir: data_dir.to_string_lossy().into_owned(),
                            };
                            if let Err(err) = write_sidecar_pid_file(&pid_path, &pid_record) {
                                log_desktop_process_event(&format!(
                                    "warning: could not write sidecar PID file {}: {err}",
                                    pid_path.display()
                                ));
                            } else {
                                written_pid = Some(pid);
                                self.record_tracked_pid(pid_path.clone(), pid);
                            }
                        }
                        child_stdout = spawned.stdout.take();
                        child_stderr = spawned.stderr.take();
                        Ok(spawned)
                    },
                    Duration::from_millis(SIDECAR_GRACEFUL_EXIT_TIMEOUT_MS),
                )
                .await;

        let child_pid = match spawn_result {
            Ok(Some(pid)) => {
                if written_pid != Some(pid) {
                    let pid_record = SidecarPidRecord {
                        desktop_pid,
                        desktop_started_at: desktop_started_at.clone(),
                        sidecar_pid: pid,
                        sidecar_started_at: crate::local_runtime::process_start_time_for_pid(pid),
                        pgid: pid,
                        entry_script: entry.to_string_lossy().into_owned(),
                        socket_address: endpoint_address.clone(),
                        data_dir: data_dir.to_string_lossy().into_owned(),
                    };
                    if let Err(err) = write_sidecar_pid_file(&pid_path, &pid_record) {
                        log_desktop_process_event(&format!(
                            "warning: could not write sidecar PID file {}: {err}",
                            pid_path.display()
                        ));
                    } else {
                        self.record_tracked_pid(pid_path.clone(), pid);
                    }
                }
                pid
            }
            Ok(None) => {
                if let Some(pid) = written_pid {
                    remove_sidecar_pid_file_if_matches(&pid_path, Some(pid));
                }
                self.cleanup_tracked_pid_file();
                return Ok(());
            }
            Err(err) => {
                if let Some(pid) = written_pid {
                    remove_sidecar_pid_file_if_matches(&pid_path, Some(pid));
                }
                self.cleanup_tracked_pid_file();
                return Err(err);
            }
        };

        if let Some(stderr) = child_stderr {
            spawn_sidecar_stderr_logger(stderr, stderr_log_path, Some(child_pid));
        }

        let token_frame = format!("{boot_auth_token}\n");
        let stdin_write = timeout(
            Duration::from_millis(2_000),
            self.lifecycle
                .write_active_child_stdin(child_pid, token_frame.as_bytes()),
        )
        .await;
        match stdin_write {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                self.terminate_child().await;
                return Err(err);
            }
            Err(_) => {
                self.terminate_child().await;
                return Err("timed out writing sidecar auth token to stdin".to_string());
            }
        }

        let bridge_outcome = self
            .connect_and_pump(Some(child_pid), &boot_auth_token, child_stdout)
            .await;
        self.terminate_child().await;
        bridge_outcome
    }

    async fn connect_and_pump(
        self: &Arc<Self>,
        expected_server_pid: Option<u32>,
        auth_token: &str,
        child_stdout: Option<tokio::process::ChildStdout>,
    ) -> Result<(), String> {
        let deadline = tokio::time::Instant::now() + Duration::from_millis(CONNECT_WAIT_TIMEOUT_MS);
        let mut shutdown_rx = self.lifecycle.subscribe_shutdown();
        let mut ready_rx = child_stdout.map(spawn_sidecar_ready_stdout_watcher);
        let mut connect_retry_ms: u64 = 10;
        let (mut reader, mut writer) = loop {
            if self.lifecycle.is_shutting_down() {
                return Ok(());
            }
            if self
                .embedded_boot
                .borrow()
                .as_ref()
                .is_some_and(|(pid, token)| {
                    Some(*pid) != expected_server_pid || token != auth_token
                })
            {
                return Ok(());
            }
            match connect_local_ipc(&self.endpoint, expected_server_pid).await {
                Ok(pair) => break pair,
                Err(err) => {
                    if let Some(status) = self.lifecycle.try_wait_child().await {
                        return Err(format!(
                            "sidecar exited before IPC ready (status: {status}); last connect error: {err}"
                        ));
                    }
                    if tokio::time::Instant::now() >= deadline {
                        return Err(format!(
                            "timed out connecting to sidecar IPC {}: {err}",
                            self.endpoint.address
                        ));
                    }
                    if let Some(rx) = ready_rx.as_mut() {
                        tokio::select! {
                            biased;
                            _ = shutdown_rx.wait_for(|&s| s) => return Ok(()),
                            _ = rx => {
                                // Sidecar emitted `sidecar.ready` (or closed stdout on early exit):
                                // wake immediately without waiting for the fallback timer.
                                ready_rx = None;
                                connect_retry_ms = 10;
                                continue;
                            }
                            _ = sleep(Duration::from_millis(connect_retry_ms)) => {}
                        }
                    } else {
                        tokio::select! {
                            _ = sleep(Duration::from_millis(connect_retry_ms)) => {}
                            _ = shutdown_rx.wait_for(|&s| s) => return Ok(()),
                        }
                    }
                    connect_retry_ms = (connect_retry_ms * 2).min(60);
                }
            }
        };

        // Fail-closed: authenticate this IPC stream with the per-boot cryptographic token before
        // publishing `ActiveConnection` or allowing any JSON-RPC commands/events.
        authenticate_sidecar_ipc_stream(&mut reader, &mut writer, auth_token).await?;

        let (writer_tx, mut writer_rx) = mpsc::unbounded_channel::<String>();
        {
            let mut conn_guard = self.connection.lock().await;
            if self.lifecycle.is_shutting_down() {
                return Ok(());
            }
            // Restore the binding before replaying the cached pause or accepting new RPCs.
            if let Some(binding) = self
                .local_gateway_state
                .read()
                .unwrap_or_else(|p| p.into_inner())
                .as_ref()
            {
                let frame = json!({
                    "jsonrpc": "2.0",
                    "method": "sidecar.set_gateway_url",
                    "params": binding.ipc_params(),
                });
                let _ = writer_tx.send(format!("{frame}\n"));
            }
            if self.node_paused.load(Ordering::SeqCst) {
                let frame = json!({
                    "jsonrpc": "2.0",
                    "method": "leaf_desktop_pause_node",
                    "params": { "request": { "paused": true } },
                });
                let _ = writer_tx.send(format!("{frame}\n"));
            }
            *conn_guard = Some(ActiveConnection { writer_tx });
        }
        let next_gen = *self.connection_state_tx.borrow() + 1;
        let _ = self.connection_state_tx.send(next_gen);

        let writer_task = tokio::spawn(async move {
            while let Some(frame) = writer_rx.recv().await {
                if writer.write_all(frame.as_bytes()).await.is_err() {
                    break;
                }
            }
        });

        // Always push the registered panic hotkey, tray availability, and active update drain onto each fresh/reconnected sidecar session.
        self.maybe_sync_registered_panic_hotkey();
        self.maybe_sync_tray_available();
        self.maybe_sync_update_drain();
        let active_poll_sup = Arc::clone(self);
        let active_poll_task = tokio::spawn(async move {
            #[cfg(any(target_os = "macos", windows, target_os = "linux"))]
            let power = {
                let wake_sup = Arc::clone(&active_poll_sup);
                crate::power::monitor(active_poll_sup.app_handle.clone(), move |sleep_ms| {
                    let sup = Arc::clone(&wake_sup);
                    tauri::async_runtime::spawn(async move {
                        if sup.lifecycle.is_shutting_down() {
                            return;
                        }
                        let _ = sup
                            .invoke(
                                "sidecar.system_wake",
                                Some(serde_json::json!({ "sleepMs": sleep_ms })),
                            )
                            .await;
                    });
                })
            };
            loop {
                if active_poll_sup.lifecycle.is_shutting_down() {
                    break;
                }
                let tasks = active_poll_sup.query_live_active_tasks(900).await;
                #[cfg(any(target_os = "macos", windows, target_os = "linux"))]
                power.send(tasks);
                #[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
                let _ = &tasks;
                // Keep active work responsive, while a hidden idle tray no longer wakes every
                // three seconds to traverse UDS -> HTTP -> SQLite -> disk. A later visible-window
                // probe naturally refreshes the count and active work returns to the fast cadence.
                let hidden = active_poll_sup
                    .app_handle
                    .get_webview_window("main")
                    .and_then(|window| window.is_visible().ok())
                    .map(|visible| !visible)
                    .unwrap_or(false);
                let delay = match tasks {
                    crate::tray_and_hotkeys::ActiveTaskState::Known(0) if hidden => 60,
                    crate::tray_and_hotkeys::ActiveTaskState::Known(0) => 30,
                    crate::tray_and_hotkeys::ActiveTaskState::Unknown => 30,
                    crate::tray_and_hotkeys::ActiveTaskState::Known(_) => 3,
                };
                tokio::time::sleep(Duration::from_secs(delay)).await;
            }
        });

        let read_result: Result<(), String> = loop {
            match read_bounded_line(&mut reader, MAX_IPC_LINE_BYTES).await {
                Ok(None) => break Ok(()),
                Ok(Some(line)) => self.handle_incoming_line(&line).await,
                Err(err) => break Err(format!("sidecar IPC read error: {err}")),
            }
        };

        active_poll_task.abort();
        // Close the disconnect-vs-`invoke` race window BEFORE aborting `writer_task`:
        // atomically clear `self.connection` and drain `self.pending` first so no `invoke`
        // can enqueue a frame onto a doomed writer or wait until RPC timeout.
        self.clear_connection("Desktop sidecar disconnected").await;
        writer_task.abort();
        read_result
    }
}
