use super::*;

impl LocalRuntimeManager {
    pub(super) async fn launch_internal(
        self: &Arc<Self>,
        launch: RuntimeLaunch,
    ) -> LaunchAttemptOutcome {
        let _guard = self.boot_lock.lock().await;
        if self.lifecycle.is_shutting_down() {
            return LaunchAttemptOutcome::Superseded(self.status());
        }
        let my_gen = self.state.begin_launch().await;

        let retry = matches!(launch, RuntimeLaunch::Retry);
        let auto_restart_meta = match launch {
            RuntimeLaunch::AutoRestart {
                attempt,
                max_attempts,
            } => Some((attempt, max_attempts)),
            _ => None,
        };
        let is_auto_restart = auto_restart_meta.is_some();
        if retry || is_auto_restart {
            self.lifecycle
                .terminate_active_child(Duration::from_millis(
                    LOCAL_RUNTIME_GRACEFUL_EXIT_TIMEOUT_MS,
                ))
                .await;
            self.cleanup_tracked_pid_file();
        }

        let platform = current_platform_name().to_string();
        let install_command = default_node_install_command_for(&platform).to_string();
        let data_dir = resolve_local_data_dir();
        let log_path = resolve_local_runtime_log_path(&data_dir);
        let log_path_str = log_path.to_string_lossy().into_owned();
        let initial_node_bin = self.sidecar.node_binary_hint();

        let make_status =
            |phase: &str,
             error_code: Option<&str>,
             gateway_url: Option<String>,
             detected_node_version: Option<String>,
             node_binary: &str,
             node_source: Option<&str>,
             detail: Option<String>| LocalRuntimeBootStatus {
                phase: phase.to_string(),
                error_code: error_code.map(str::to_string),
                gateway_url,
                detected_node_version,
                node_binary: node_binary.to_string(),
                node_source: node_source.map(str::to_string),
                required_node_version: minimum_node_version(),
                install_command: install_command.clone(),
                log_path: log_path_str.clone(),
                detail,
                platform: platform.clone(),
                app_version: DESKTOP_APP_VERSION.to_string(),
                build_sha: DESKTOP_BUILD_SHA.to_string(),
                launch_generation: my_gen,
                auto_restarting: None,
                restart_attempt: None,
                max_restart_attempts: None,
                next_retry_delay_ms: None,
                circuit_open: None,
                theme: None,
                skin: None,
            };

        let mut starting_status = make_status(
            "starting",
            None,
            None,
            None,
            &initial_node_bin,
            None,
            auto_restart_meta.map(|(attempt, max_attempts)| {
                format!("正在自动重启本地 Leaf Agent 服务（第 {attempt}/{max_attempts} 次）…")
            }),
        );
        if let Some((attempt, max_attempts)) = auto_restart_meta {
            starting_status.auto_restarting = Some(true);
            starting_status.restart_attempt = Some(attempt);
            starting_status.max_restart_attempts = Some(max_attempts);
            starting_status.circuit_open = Some(false);
        }
        self.update_status(starting_status);

        let record_failure = |err_status: LocalRuntimeBootStatus, retryable: bool| {
            if is_auto_restart {
                self.state.store_status(&err_status);
            } else {
                self.update_status(err_status.clone());
            }
            LaunchAttemptOutcome::Failed {
                status: err_status,
                exit_code: None,
                retryable,
            }
        };

        // 1. Explicit external Gateway URL override (e.g., LEAF_DESKTOP_GATEWAY_URL)
        if let Some(override_url) = resolve_explicit_gateway_override() {
            ensure_log_dir_and_append(
                &log_path,
                &format!("[leaf-desktop] using explicit gateway override: {override_url}"),
            );
            if let Err(err) = self
                .handoff_gateway_to_sidecar(&override_url, my_gen, &log_path, None, launch)
                .await
            {
                let Some(failed_gen) = self.state.claim_handoff_failure_generation(my_gen).await
                else {
                    return LaunchAttemptOutcome::Superseded(self.status());
                };
                let mut err_status = make_status(
                    "error",
                    Some("sidecar_handoff_failed"),
                    None,
                    None,
                    &initial_node_bin,
                    None,
                    Some(format!(
                        "本地桌面助手未能确认绑定 Gateway 地址（{}）：{}",
                        err.code, err.message
                    )),
                );
                err_status.launch_generation = failed_gen;
                return record_failure(err_status, true);
            }
            if self.lifecycle.is_shutting_down() || self.state.current_generation() != my_gen {
                return LaunchAttemptOutcome::Superseded(self.status());
            }
            let ready = make_status(
                "ready",
                None,
                Some(override_url.clone()),
                None,
                &initial_node_bin,
                None,
                None,
            );
            self.record_runtime_ready(&ready);
            self.update_status(ready.clone());
            self.navigate_main_window_to_gateway(&override_url);
            return LaunchAttemptOutcome::Ready(ready);
        }

        // 2. Preflight Node.js >= 24.15.0 (preferring bundled runtime Node, falling back to system Node),
        //    sharing the singleflight probe cache with `SidecarSupervisor`.
        let (node_bin, detected_version, node_source) = match self
            .sidecar
            .resolve_node_runtime(retry)
            .await
        {
            NodeRuntimeResolution::Ready {
                binary,
                version,
                source,
                probed,
            } => {
                let summary = format_probed_node_candidates(&probed);
                ensure_log_dir_and_append(
                        &log_path,
                        &format!(
                            "[leaf-desktop] selected Node.js runtime: source={} binary={} version={} (probed={summary})",
                            source.as_str(),
                            binary,
                            version
                        ),
                    );
                (binary, version, source)
            }
            NodeRuntimeResolution::TooOld {
                binary,
                version,
                probed,
            } => {
                let detail = format_node_too_old_detail(&version, &probed);
                ensure_log_dir_and_append(&log_path, &format!("[leaf-desktop] {detail}"));
                let err_status = make_status(
                    "error",
                    Some("node_too_old"),
                    None,
                    Some(version),
                    &binary,
                    None,
                    Some(detail),
                );
                return record_failure(err_status, false);
            }
            NodeRuntimeResolution::Missing {
                binary,
                detail,
                probed,
            } => {
                let msg = format!(
                    "未检测到可用的 Node.js {}+（{detail}）。",
                    minimum_node_version()
                );
                ensure_log_dir_and_append(
                    &log_path,
                    &format!("[leaf-desktop] {msg} [candidates_probed={}]", probed.len()),
                );
                let err_status = make_status(
                    "error",
                    Some("node_missing"),
                    None,
                    None,
                    &binary,
                    None,
                    Some(msg),
                );
                return record_failure(err_status, false);
            }
        };
        let node_source_label = node_source.as_str();

        // 3. Locate bundled runtime (`resources/runtime/`)
        let Some(paths) = resolve_local_runtime_paths(self.resource_dir.as_deref()) else {
            let msg = "未找到内置本地运行环境（resources/runtime 或 apps/console/dist 缺失），请重新安装 Leaf Agent。".to_string();
            ensure_log_dir_and_append(&log_path, &format!("[leaf-desktop] {msg}"));
            let err_status = make_status(
                "error",
                Some("runtime_missing"),
                None,
                Some(detected_version),
                &node_bin,
                Some(node_source_label),
                Some(msg),
            );
            return record_failure(err_status, false);
        };

        // 4. Reap any verified stale orphan `desktop-runtime.mjs up` process recorded in `<data_dir>/run/desktop-local-runtime.pid`,
        //    then spawn bundled `leaf up --mode local --process-model inline --host <host> --port <port> --json`
        let _ = std::fs::create_dir_all(&data_dir);
        #[cfg(any(unix, windows))]
        {
            let _ = cleanup_stale_local_runtime_pid(&data_dir, &log_path).await;
        }
        let pid_path = resolve_local_runtime_pid_path(&data_dir);
        let preferred_work_dir = resolve_local_runtime_work_dir(&data_dir);
        // Never inherit an installer/resource directory as the child cwd.  Installers can remove
        // or replace that tree while the runtime is draining, which otherwise makes relative
        // writes fail or pins user data inside the application bundle.
        let preferred_work_dir = if preferred_work_dir.starts_with(&paths.runtime_root) {
            if data_dir.starts_with(&paths.runtime_root) {
                std::env::temp_dir().join("leaf-runtime-work")
            } else {
                data_dir.clone()
            }
        } else {
            preferred_work_dir
        };
        let work_dir = if std::fs::create_dir_all(&preferred_work_dir).is_ok() {
            preferred_work_dir
        } else {
            if data_dir.starts_with(&paths.runtime_root) {
                std::env::temp_dir().join("leaf-runtime-work")
            } else {
                data_dir.clone()
            }
        };
        let (bind_host, bind_port, lan_auth_passphrase, lan_enabled) =
            resolve_local_gateway_bind_with_policy(&data_dir);
        let explicit_port_env = std::env::var("LEAF_GATEWAY_PORT").ok();
        let has_explicit_port = explicit_port_env
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(|s| s.parse::<u16>().ok())
            .is_some();
        let build_id = desktop_build_id();
        let skills_dir = resolve_local_runtime_skills_dir(&paths);
        ensure_log_dir_and_append(
            &log_path,
            &format!(
                "[leaf-desktop] starting local runtime: version={} build_sha={} node_source={} node={} ({}) entry={} host={} port={} lan_pairing={} data_dir={} skills_dir={} cwd={}",
                DESKTOP_APP_VERSION,
                DESKTOP_BUILD_SHA,
                node_source_label,
                node_bin,
                detected_version,
                paths.entry_script.display(),
                bind_host,
                bind_port,
                lan_enabled,
                data_dir.display(),
                skills_dir.display(),
                work_dir.display()
            ),
        );

        let boot_token = match crate::sidecar::generate_sidecar_auth_token() {
            Ok(token) => token,
            Err(err) => {
                return record_failure(
                    make_status(
                        "error",
                        Some("boot_failed"),
                        None,
                        Some(detected_version),
                        &node_bin,
                        Some(node_source_label),
                        Some(err),
                    ),
                    true,
                );
            }
        };
        let runtime_bin_dir = paths.runtime_root.join("bin");
        let enriched_path =
            build_enriched_runtime_path(&node_bin, node_source, Some(&runtime_bin_dir));
        let _ = ensure_private_state_parent_dir(&pid_path);
        let desktop_pid = std::process::id();
        let desktop_started_at = current_process_start_time();
        let mut written_pid: Option<u32> = None;
        let mut io_pair: Option<(tokio::process::ChildStdout, tokio::process::ChildStderr)> = None;
        let job_object = self.job_object.as_ref();
        let spawn_result = self
            .lifecycle
            .spawn_and_register(
                || {
                    let mut cmd = build_local_runtime_command(
                        &node_bin,
                        &paths,
                        &bind_host,
                        &bind_port,
                        &work_dir,
                        &enriched_path,
                        &data_dir,
                        &skills_dir,
                        &build_id,
                        has_explicit_port,
                    );
                    self.sidecar.configure_embedded_ipc(&mut cmd)?;
                    cmd.env("LEAF_NODE_SOURCE", node_source_label);
                    apply_lan_auth_env(&mut cmd, &bind_host, lan_auth_passphrase.as_deref());

                    #[cfg(unix)]
                    {
                        cmd.process_group(0);
                    }
                    #[cfg(target_os = "windows")]
                    {
                        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                        cmd.creation_flags(CREATE_NO_WINDOW);
                    }

                    let mut spawned = cmd.spawn().map_err(|err| {
                        format!("无法启动本地 Leaf Agent 进程 ({node_bin}): {err}")
                    })?;

                    if let (Some(job), Some(pid)) = (job_object, spawned.id()) {
                        if let Err(err) = job.assign_pid(pid) {
                            log_desktop_process_event(&format!(
                                "runtime Job Object assignment failed for PID {pid}: {err}"
                            ));
                        }
                    }
                    // Persist PID metadata atomically right after spawn() to minimize the
                    // crash window before the child is registered and handed its boot token.
                    if let Some(pid) = spawned.id() {
                        let record = LocalRuntimePidRecord {
                            desktop_pid,
                            desktop_started_at: desktop_started_at.clone(),
                            runtime_pid: pid,
                            runtime_started_at: process_start_time_for_pid(pid),
                            pgid: pid,
                            entry_script: paths.entry_script.to_string_lossy().into_owned(),
                            data_dir: data_dir.to_string_lossy().into_owned(),
                        };
                        if let Err(err) = write_local_runtime_pid_file(&pid_path, &record) {
                            ensure_log_dir_and_append(
                                &log_path,
                                &format!(
                                    "[leaf-desktop] warning: could not write PID file {}: {err}",
                                    pid_path.display()
                                ),
                            );
                        } else {
                            written_pid = Some(pid);
                            self.record_tracked_pid(pid_path.clone(), pid);
                        }
                    }
                    let Some(stdout) = spawned.stdout.take() else {
                        let _ = spawned.start_kill();
                        if let Some(pid) = written_pid.take() {
                            remove_local_runtime_pid_file_if_matches(&pid_path, Some(pid));
                        }
                        self.cleanup_tracked_pid_file();
                        return Err("本地运行环境标准输出管道初始化失败。".to_string());
                    };
                    let Some(stderr) = spawned.stderr.take() else {
                        let _ = spawned.start_kill();
                        if let Some(pid) = written_pid.take() {
                            remove_local_runtime_pid_file_if_matches(&pid_path, Some(pid));
                        }
                        self.cleanup_tracked_pid_file();
                        return Err("本地运行环境错误输出管道初始化失败。".to_string());
                    };
                    io_pair = Some((stdout, stderr));
                    Ok(spawned)
                },
                Duration::from_millis(LOCAL_RUNTIME_GRACEFUL_EXIT_TIMEOUT_MS),
            )
            .await;

        let (stdout, stderr, runtime_pid) = match spawn_result {
            Ok(Some(child_pid)) => match io_pair {
                Some(pair) => {
                    if written_pid != Some(child_pid) {
                        let record = LocalRuntimePidRecord {
                            desktop_pid,
                            desktop_started_at: desktop_started_at.clone(),
                            runtime_pid: child_pid,
                            runtime_started_at: process_start_time_for_pid(child_pid),
                            pgid: child_pid,
                            entry_script: paths.entry_script.to_string_lossy().into_owned(),
                            data_dir: data_dir.to_string_lossy().into_owned(),
                        };
                        if let Err(err) = write_local_runtime_pid_file(&pid_path, &record) {
                            ensure_log_dir_and_append(
                                &log_path,
                                &format!(
                                    "[leaf-desktop] warning: could not write PID file {}: {err}",
                                    pid_path.display()
                                ),
                            );
                        } else {
                            self.record_tracked_pid(pid_path.clone(), child_pid);
                        }
                    }
                    (pair.0, pair.1, child_pid)
                }
                None => {
                    self.lifecycle
                        .terminate_active_child(Duration::from_millis(
                            LOCAL_RUNTIME_GRACEFUL_EXIT_TIMEOUT_MS,
                        ))
                        .await;
                    if let Some(pid) = written_pid {
                        remove_local_runtime_pid_file_if_matches(&pid_path, Some(pid));
                    }
                    self.cleanup_tracked_pid_file();
                    let msg = "本地运行环境管道初始化失败。".to_string();
                    let err_status = make_status(
                        "error",
                        Some("boot_failed"),
                        None,
                        Some(detected_version),
                        &node_bin,
                        Some(node_source_label),
                        Some(msg),
                    );
                    return record_failure(err_status, true);
                }
            },
            Ok(None) => {
                if let Some(pid) = written_pid {
                    remove_local_runtime_pid_file_if_matches(&pid_path, Some(pid));
                }
                self.cleanup_tracked_pid_file();
                return LaunchAttemptOutcome::Superseded(self.status());
            }
            Err(err) => {
                if let Some(pid) = written_pid {
                    remove_local_runtime_pid_file_if_matches(&pid_path, Some(pid));
                }
                self.cleanup_tracked_pid_file();
                ensure_log_dir_and_append(&log_path, &format!("[leaf-desktop] spawn error: {err}"));
                let err_status = make_status(
                    "error",
                    Some("boot_failed"),
                    None,
                    Some(detected_version),
                    &node_bin,
                    Some(node_source_label),
                    Some(err),
                );
                return record_failure(err_status, true);
            }
        };

        if let Err(err) = self
            .lifecycle
            .write_active_child_stdin(runtime_pid, format!("{boot_token}\n").as_bytes())
            .await
        {
            self.lifecycle
                .terminate_active_child(Duration::from_millis(
                    LOCAL_RUNTIME_GRACEFUL_EXIT_TIMEOUT_MS,
                ))
                .await;
            self.cleanup_tracked_pid_file();
            return record_failure(
                make_status(
                    "error",
                    Some("boot_failed"),
                    None,
                    Some(detected_version),
                    &node_bin,
                    Some(node_source_label),
                    Some(err),
                ),
                true,
            );
        }
        self.sidecar.bind_embedded_ipc(runtime_pid, boot_token);

        // Drain stderr continuously into the log file & ring buffer
        let recent_stderr: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let stderr_ring = Arc::clone(&recent_stderr);
        let stderr_log_path = log_path.clone();
        tauri::async_runtime::spawn(async move {
            drain_runtime_stderr(
                stderr,
                &stderr_log_path,
                &stderr_ring,
                MAX_RUNTIME_LOG_LINE_BYTES,
            )
            .await;
        });

        // Wait for `leaf.ready` JSON line on stdout within startup budget
        let mut stdout_reader =
            BoundedLogLineReader::new(BufReader::new(stdout), MAX_RUNTIME_LOG_LINE_BYTES);
        let deadline = Instant::now() + Duration::from_millis(LOCAL_RUNTIME_STARTUP_TIMEOUT_MS);
        let mut shutdown_rx = self.lifecycle.subscribe_shutdown();
        if self.lifecycle.is_shutting_down() {
            return LaunchAttemptOutcome::Superseded(self.status());
        }
        let Some(ready_outcome) = wait_for_local_runtime_ready_line(
            &mut stdout_reader,
            crate::instance::isolated().then_some((runtime_pid, data_dir.as_path())),
            &log_path,
            &recent_stderr,
            deadline,
            &mut shutdown_rx,
        )
        .await
        else {
            return LaunchAttemptOutcome::Superseded(self.status());
        };

        match ready_outcome {
            Ok(gateway_url) => {
                // Persist actual loopback port on initial boot so restarts keep the exact same
                // browser origin and preserve localStorage (theme, drafts, starred issues, unread
                // position). Never overwrite an already-persisted preferred port during a transient
                // fallback so the next restart returns to the original origin.
                if let Ok(parsed_ready) = Url::parse(&gateway_url) {
                    if let Some(ready_port) = parsed_ready.port() {
                        let existing_port = read_persisted_desktop_port(&data_dir);
                        match persist_desktop_port_if_unset(
                            &data_dir,
                            ready_port,
                            explicit_port_env.as_deref(),
                        ) {
                            Ok(false) => {
                                if let Some(persisted_port) = existing_port {
                                    if persisted_port != ready_port {
                                        ensure_log_dir_and_append(
                                            &log_path,
                                            &format!(
                                                "[leaf-desktop] local runtime transiently bound to port {ready_port}; preserving persisted desktop-port {persisted_port}"
                                            ),
                                        );
                                    }
                                }
                            }
                            Ok(true) => {}
                            Err(err) => {
                                ensure_log_dir_and_append(
                                    &log_path,
                                    &format!(
                                        "[leaf-desktop] warning: failed to persist desktop port {ready_port}: {err}"
                                    ),
                                );
                            }
                        }
                    }
                }

                // Keep draining remaining stdout lines AND watch for unexpected post-ready exit.
                let watcher_mgr = Arc::clone(self);
                let stdout_log_path = log_path.clone();
                let watcher_stderr = Arc::clone(&recent_stderr);
                let watcher_node_version = detected_version.clone();
                let watcher_node_bin = node_bin.clone();
                let watcher_platform = platform.clone();
                let watcher_install_cmd = install_command.clone();
                let watcher_log_str = log_path_str.clone();
                tauri::async_runtime::spawn(
                    RuntimeWatcher {
                        watcher_mgr,
                        stdout_log_path,
                        watcher_stderr,
                        watcher_node_version,
                        watcher_node_bin,
                        watcher_platform,
                        watcher_install_cmd,
                        watcher_log_str,
                        my_gen,
                        stdout_reader,
                    }
                    .run(),
                );

                ensure_log_dir_and_append(
                    &log_path,
                    &format!("[leaf-desktop] local runtime ready at {gateway_url}"),
                );
                // Only publish ready status & navigate AFTER sidecar acknowledges matching gatewayUrl + generation.
                if let Err(err) = self
                    .handoff_gateway_to_sidecar(
                        &gateway_url,
                        my_gen,
                        &log_path,
                        lan_auth_passphrase,
                        launch,
                    )
                    .await
                {
                    let Some(failed_gen) =
                        self.state.claim_handoff_failure_generation(my_gen).await
                    else {
                        // Generation was already superseded (e.g. runtime crashed during handoff);
                        // preserve the authoritative `crashed` status instead of clobbering it.
                        return LaunchAttemptOutcome::Superseded(self.status());
                    };
                    self.lifecycle
                        .terminate_active_child(Duration::from_millis(
                            LOCAL_RUNTIME_GRACEFUL_EXIT_TIMEOUT_MS,
                        ))
                        .await;
                    self.cleanup_tracked_pid_file();
                    let mut err_status = make_status(
                        "error",
                        Some("sidecar_handoff_failed"),
                        None,
                        Some(detected_version),
                        &node_bin,
                        Some(node_source_label),
                        Some(format!(
                            "本地桌面助手未能确认绑定 Gateway 地址（{}）：{}",
                            err.code, err.message
                        )),
                    );
                    err_status.launch_generation = failed_gen;
                    return record_failure(err_status, true);
                }
                let ready = make_status(
                    "ready",
                    None,
                    Some(gateway_url.clone()),
                    Some(detected_version.clone()),
                    &node_bin,
                    Some(node_source_label),
                    None,
                );
                match self
                    .state
                    .finish_handoff_and_publish_ready(my_gen, ready, |crashed_gen, exit_code| {
                        build_runtime_crashed_status(
                            crashed_gen,
                            exit_code,
                            &recent_stderr,
                            &log_path,
                            &log_path_str,
                            &detected_version,
                            &node_bin,
                            &install_command,
                            &platform,
                        )
                    })
                    .await
                {
                    PostHandoffOutcome::PublishedReady(published) => {
                        self.record_runtime_ready(&published);
                        let _ = self
                            .app_handle
                            .emit(LOCAL_RUNTIME_BOOT_EVENT_CHANNEL, published.clone());
                        self.navigate_main_window_to_gateway(&gateway_url);
                        LaunchAttemptOutcome::Ready(published)
                    }
                    PostHandoffOutcome::CrashedBeforeReady { status, exit_code } => {
                        if is_auto_restart {
                            self.sidecar
                                .invalidate_local_gateway(status.launch_generation);
                            LaunchAttemptOutcome::Failed {
                                status,
                                exit_code,
                                retryable: true,
                            }
                        } else {
                            self.handle_unexpected_runtime_crash(status, exit_code);
                            LaunchAttemptOutcome::Failed {
                                status: self.status(),
                                exit_code,
                                retryable: true,
                            }
                        }
                    }
                    PostHandoffOutcome::Superseded(current) => {
                        LaunchAttemptOutcome::Superseded(current)
                    }
                }
            }
            Err((code, detail)) => {
                ensure_log_dir_and_append(&log_path, &format!("[leaf-desktop] {code}: {detail}"));
                self.lifecycle
                    .terminate_active_child(Duration::from_millis(
                        LOCAL_RUNTIME_GRACEFUL_EXIT_TIMEOUT_MS,
                    ))
                    .await;
                self.cleanup_tracked_pid_file();
                let err_status = make_status(
                    "error",
                    Some(code),
                    None,
                    Some(detected_version),
                    &node_bin,
                    Some(node_source_label),
                    Some(detail),
                );
                record_failure(err_status, true)
            }
        }
    }
}
