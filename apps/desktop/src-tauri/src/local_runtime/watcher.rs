use super::*;

pub(super) struct RuntimeWatcher {
    pub(super) watcher_mgr: Arc<LocalRuntimeManager>,
    pub(super) stdout_log_path: PathBuf,
    pub(super) watcher_stderr: Arc<Mutex<Vec<String>>>,
    pub(super) watcher_node_version: String,
    pub(super) watcher_node_bin: String,
    pub(super) watcher_platform: String,
    pub(super) watcher_install_cmd: String,
    pub(super) watcher_log_str: String,
    pub(super) my_gen: u64,
    pub(super) stdout_reader: BoundedLogLineReader<BufReader<tokio::process::ChildStdout>>,
}

impl RuntimeWatcher {
    pub(super) async fn run(self) {
        let Self {
            watcher_mgr,
            stdout_log_path,
            watcher_stderr,
            watcher_node_version,
            watcher_node_bin,
            watcher_platform,
            watcher_install_cmd,
            watcher_log_str,
            my_gen,
            mut stdout_reader,
        } = self;
        let mut stdout_closed = false;
        let mut watch_shutdown_rx = watcher_mgr.lifecycle.subscribe_shutdown();
        let mut watch_gen_rx = watcher_mgr.state.subscribe_generation();
        let mut poll_tick = new_skip_missed_tick_interval(Duration::from_secs(1));
        poll_tick.tick().await;
        let build_crashed = |crashed_gen: u64, exit_code: Option<i32>| {
            build_runtime_crashed_status(
                crashed_gen,
                exit_code,
                &watcher_stderr,
                &stdout_log_path,
                &watcher_log_str,
                &watcher_node_version,
                &watcher_node_bin,
                &watcher_install_cmd,
                &watcher_platform,
            )
        };
        loop {
            if watcher_mgr.lifecycle.is_shutting_down()
                || watcher_mgr.state.current_generation() != my_gen
            {
                return;
            }
            tokio::select! {
                _ = async {
                    let _ = watch_shutdown_rx.wait_for(|&s| s).await;
                } => return,
                _ = async {
                    let _ = watch_gen_rx.wait_for(|&g| g != my_gen).await;
                } => return,
                line_res = stdout_reader.next_line(), if !stdout_closed => {
                    match line_res {
                        Ok(Some(line)) => {
                            let formatted = line.format_for_log();
                            if !formatted.is_empty() {
                                ensure_log_dir_and_append(
                                    &stdout_log_path,
                                    &format!("[stdout] {formatted}"),
                                );
                            }
                        }
                        Ok(None) => {
                            // Never treat stdout EOF on a live child as a crash.
                            // Briefly check for exit; if child is still alive, stop reading
                            // stdout and continue polling child exit via `poll_tick`.
                            for _ in 0..4 {
                                match watcher_mgr
                                    .state
                                    .try_reap_unexpected_exit(my_gen, &build_crashed)
                                    .await
                                {
                                    WatcherProbeResult::Crashed { status, exit_code } => {
                                        watcher_mgr.handle_unexpected_runtime_crash(status, exit_code);
                                        return;
                                    }
                                    WatcherProbeResult::Stop => return,
                                    WatcherProbeResult::StillAlive => {}
                                }
                                tokio::time::sleep(Duration::from_millis(50)).await;
                            }
                            stdout_closed = true;
                            ensure_log_dir_and_append(
                                &stdout_log_path,
                                "[leaf-desktop] runtime stdout closed while child process is still alive; continuing exit watch",
                            );
                        }
                        Err(err) => {
                            // Oversized lines and invalid UTF-8 are handled inside
                            // `BoundedLogLineReader`; only genuine pipe I/O errors reach here.
                            for _ in 0..4 {
                                match watcher_mgr
                                    .state
                                    .try_reap_unexpected_exit(my_gen, &build_crashed)
                                    .await
                                {
                                    WatcherProbeResult::Crashed { status, exit_code } => {
                                        watcher_mgr.handle_unexpected_runtime_crash(status, exit_code);
                                        return;
                                    }
                                    WatcherProbeResult::Stop => return,
                                    WatcherProbeResult::StillAlive => {}
                                }
                                tokio::time::sleep(Duration::from_millis(50)).await;
                            }
                            stdout_closed = true;
                            ensure_log_dir_and_append(
                                &stdout_log_path,
                                &format!(
                                    "[leaf-desktop] runtime stdout read error ({err}) while child process is still alive; continuing exit watch"
                                ),
                            );
                        }
                    }
                }
                _ = poll_tick.tick() => {
                    match watcher_mgr
                        .state
                        .try_reap_unexpected_exit(my_gen, &build_crashed)
                        .await
                    {
                        WatcherProbeResult::Crashed { status, exit_code } => {
                            watcher_mgr.handle_unexpected_runtime_crash(status, exit_code);
                            return;
                        }
                        WatcherProbeResult::Stop => return,
                        WatcherProbeResult::StillAlive => {}
                    }
                }
            }
        }
    }
}
