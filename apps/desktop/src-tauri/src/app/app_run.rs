use super::*;

pub fn run() {
    let isolated = match instance::configure() {
        Ok(isolated) => isolated,
        Err(err) => handle_fatal_boot_failure("profile_isolation", &err.to_string()),
    };
    prepare_host_environment();
    let selftest_enabled = is_ipc_selftest_enabled();
    let selftest_dispatched = Arc::new(AtomicBool::new(false));
    let selftest_real_reported = Arc::new(Mutex::new(false));
    let selftest_reported_for_setup = Arc::clone(&selftest_real_reported);

    let nav_guard_plugin: tauri::plugin::TauriPlugin<tauri::Wry> =
        tauri::plugin::Builder::<tauri::Wry, ()>::new("leaf-nav-guard")
            .on_navigation(move |webview, url| {
                let allowed_gateway = webview
                    .app_handle()
                    .try_state::<AppState>()
                    .and_then(|s| s.local_runtime.allowed_gateway_url());
                #[cfg(debug_assertions)]
                let dev_url: Option<&str> = Some("http://localhost:5173");
                #[cfg(not(debug_assertions))]
                let dev_url: Option<&str> = None;

                match decide_window_navigation(webview.label(), url, allowed_gateway.as_deref(), dev_url) {
                    WebviewExternalLinkDecision::AllowInWebview => true,
                    WebviewExternalLinkDecision::OpenInViewerWindow(safe_url) => {
                        eprintln!(
                            "[leaf-desktop] intercepted viewer webview navigation to {}; opening in viewer window",
                            safe_url
                        );
                        open_authenticated_viewer_window(webview.app_handle().clone(), safe_url, isolated);
                        false
                    }
                    WebviewExternalLinkDecision::OpenInSystemBrowser(safe_url) => {
                        eprintln!(
                            "[leaf-desktop] intercepted external webview navigation to {}; opening in system browser",
                            safe_url
                        );
                        open_external_url_in_background(safe_url);
                        false
                    }
                    WebviewExternalLinkDecision::BlockDangerous(reason) => {
                        eprintln!(
                            "[leaf-desktop] blocked untrusted webview navigation to {} ({reason}; allowed gateway: {:?})",
                            url.as_str(),
                            allowed_gateway
                        );
                        false
                    }
                }
            })
            .build();

    let mut builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    {
        builder = builder.menu(macos_menu);
    }
    if !isolated {
        builder = builder
            .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
                #[cfg(any(target_os = "macos", test))]
                let restarted_from_invocation = macos_upgrade::restart_if_updated_from_args(
                    app,
                    args.first().map(String::as_str),
                );
                #[cfg(not(any(target_os = "macos", test)))]
                let restarted_from_invocation = false;
                if !restarted_from_invocation {
                    reopen_main_window(app, true);
                }
                dispatch_validated_deep_links_from_args(app, &args, "single_instance");
            }))
            .plugin(tauri_plugin_global_shortcut::Builder::new().build());
    }
    let app = match builder
        .plugin(nav_guard_plugin)
        .setup(move |app| {
            let handle = app.handle().clone();
            #[cfg(any(target_os = "macos", test))]
            if !isolated {
                // LaunchServices restart can discard the isolated environment.
                macos_upgrade::remember_bundle(&handle);
            }
            #[cfg(target_os = "macos")]
            notification::install(&handle);
            let quit_guard = Arc::new(QuitGuardState::new());
            let windows_upgrade = Arc::new(platform_windows::WindowsUpgradeCoordinator::new(
                &app.config().identifier,
                platform_windows::should_listen_for_upgrade(isolated),
            ));
            let package_upgrade = Arc::new(PackageUpgradeDrainCoordinator::new());
            let resource_dir = app.path().resource_dir().ok().map(strip_windows_verbatim_prefix);
            let sidecar = SidecarSupervisor::new(
                handle.clone(),
                resource_dir.clone(),
            );
            let local_runtime = LocalRuntimeManager::new(
                handle.clone(),
                Arc::clone(&sidecar),
                resource_dir,
            );

            // Overlap both Node processes with
            // native setup, but keep the first navigation behind the main window build.
            #[cfg(unix)]
            install_unix_signal_shutdown_handler(
                handle.clone(),
                Arc::clone(&sidecar),
                Arc::clone(&local_runtime),
                Arc::clone(&quit_guard),
                Arc::clone(&package_upgrade),
            );
            #[cfg(windows)]
            if platform_windows::should_listen_for_upgrade(isolated) {
                let check_app = handle.clone();
                let check_sidecar = Arc::clone(&sidecar);
                let check_runtime = Arc::clone(&local_runtime);
                let check_upgrade = Arc::clone(&windows_upgrade);
                let installer_active_event = platform_windows::upgrade_installer_active_event_name(
                    &app.config().identifier,
                );
                let shutdown_app = handle.clone();
                let shutdown_sidecar = Arc::clone(&sidecar);
                let shutdown_runtime = Arc::clone(&local_runtime);
                let shutdown_upgrade = Arc::clone(&windows_upgrade);
                let event = platform_windows::upgrade_event_name(&app.config().identifier);
                if let Err(err) = platform_windows::listen_for_upgrade(
                    &event,
                    move || {
                        let generation = check_upgrade.prepare_for_signal();
                        if check_sidecar.is_shutting_down() {
                            check_upgrade.mark_completed();
                            return true;
                        }
                        let deferred = tauri::async_runtime::block_on(async {
                            check_sidecar.begin_update_drain().await;
                            defer_upgrade_shutdown_if_busy(
                                &check_app,
                                &check_sidecar,
                                "installer_upgrade",
                            )
                            .await
                        });
                        if deferred {
                            check_upgrade.mark_deferred(generation);
                            eprintln!(
                                "[leaf-desktop] deferred Windows installer shutdown because active tasks are running or unconfirmed (draining)"
                            );
                            if platform_windows::is_upgrade_installer_active(
                                &installer_active_event,
                            ) {
                                let drain_app = check_app.clone();
                                let drain_sidecar = Arc::clone(&check_sidecar);
                                let drain_runtime = Arc::clone(&check_runtime);
                                let drain_upgrade = Arc::clone(&check_upgrade);
                                let drain_installer_event = installer_active_event.clone();
                                tauri::async_runtime::spawn(async move {
                                    loop {
                                        tokio::time::sleep(Duration::from_secs(1)).await;
                                        if !drain_upgrade.is_active_for(generation)
                                            || drain_sidecar.is_shutting_down()
                                        {
                                            break;
                                        }
                                        if !platform_windows::is_upgrade_installer_active(
                                            &drain_installer_event,
                                        ) {
                                            if drain_upgrade.clear_if_generation(generation) {
                                                eprintln!(
                                                    "[leaf-desktop] Windows installer exited while tasks were active; cancelling update drain"
                                                );
                                                drain_sidecar.cancel_update_drain().await;
                                            }
                                            break;
                                        }
                                        let live = drain_sidecar
                                            .query_live_active_tasks(QUIT_STATUS_POLL_TIMEOUT_MS)
                                            .await;
                                        if live == ActiveTaskState::Known(0)
                                            && drain_upgrade.is_active_for(generation)
                                            && platform_windows::is_upgrade_installer_active(
                                                &drain_installer_event,
                                            )
                                            && !drain_sidecar.is_shutting_down()
                                        {
                                            drain_upgrade.mark_completed();
                                            eprintln!(
                                                "[leaf-desktop] active tasks drained during Windows installer upgrade; running bounded shutdown"
                                            );
                                            cleanup_webview_downloads(&drain_app);
                                            shutdown_services_bounded(
                                                &drain_sidecar,
                                                &drain_runtime,
                                            )
                                            .await;
                                            drain_app.exit(0);
                                            tokio::time::sleep(Duration::from_millis(
                                                EXIT_FALLBACK_PROCESS_EXIT_WAIT_MS,
                                            ))
                                            .await;
                                            cleanup_webview_downloads(&drain_app);
                                            std::process::exit(0);
                                        }
                                    }
                                });
                            } else if check_upgrade.clear_if_generation(generation) {
                                eprintln!(
                                    "[leaf-desktop] Windows installer exited before drain watcher started; cancelling update drain"
                                );
                                let cancel_sidecar = Arc::clone(&check_sidecar);
                                tauri::async_runtime::spawn(async move {
                                    cancel_sidecar.cancel_update_drain().await;
                                });
                            }
                            return false;
                        }
                        check_upgrade.mark_completed();
                        true
                    },
                    move || {
                        // The installer needs the whole host to exit, even with a
                        // hidden main window. Drain both Node children before exit,
                        // and keep a bounded process-exit fallback if the native loop stalls.
                        shutdown_upgrade.mark_completed();
                        eprintln!(
                            "[leaf-desktop] received Windows UpgradeShutdown (idle); running bounded shutdown for sidecar and local runtime"
                        );
                        tauri::async_runtime::block_on(async {
                            cleanup_webview_downloads(&shutdown_app);
                            shutdown_services_bounded(&shutdown_sidecar, &shutdown_runtime).await;
                            shutdown_app.exit(0);
                            tokio::time::sleep(Duration::from_millis(
                                EXIT_FALLBACK_PROCESS_EXIT_WAIT_MS,
                            ))
                            .await;
                            cleanup_webview_downloads(&shutdown_app);
                            std::process::exit(0);
                        });
                    },
                ) {
                    eprintln!("[leaf-desktop] warning: cannot listen for NSIS shutdown: {err}");
                }
            }
            let (window_ready, window_rx) = tokio::sync::oneshot::channel();
            sidecar.start_supervisor_loop(local_runtime::resolve_explicit_gateway_override().is_none());
            local_runtime.start_async(window_rx);
            let abort_setup = |_: &tauri::Error| shutdown_services(&sidecar, &local_runtime);

            let hotkey_registration = if isolated {
                GlobalHotkeyRegistration {
                    emergency_stop_label: None,
                    quick_dispatch_label: None,
                    warnings: Vec::new(),
                }
            } else {
                tray_and_hotkeys::register_global_hotkeys(&handle, Arc::clone(&sidecar))
                    .inspect_err(abort_setup)?
            };
            // Publish actual registered shortcut / fallback / unbound state from Rust to sidecar & UI
            let registered_panic_label = hotkey_registration.emergency_stop_label.clone();
            let panic_hotkey_registered = registered_panic_label.is_some();
            if !isolated {
                sidecar.set_registered_panic_hotkey(
                    registered_panic_label.clone(),
                    panic_hotkey_registered,
                );
            }
            let mut tray_available = true;
            if let Err(err) = tray_and_hotkeys::setup_tray_with_panic_label(
                &handle,
                Arc::clone(&sidecar),
                hotkey_registration.emergency_stop_label.as_deref(),
            ) {
                tray_available = false;
                eprintln!("[leaf-desktop] warning: could not initialize system tray icon: {err}");
            }
            sidecar.set_tray_available(tray_available);

            let startup_deep_links = if isolated {
                Vec::new()
            } else {
                extract_validated_deep_links_from_args(std::env::args().skip(1))
            };
            app.manage(AppState {
                downloads: Mutex::default(),
                webview_downloads: Mutex::new(WebviewDownloads::new()),
                pending_deep_links: Mutex::new(DeepLinkQueueState::new(startup_deep_links)),
                sidecar: Arc::clone(&sidecar),
                local_runtime: Arc::clone(&local_runtime),
                quit_guard,
                windows_upgrade,
                package_upgrade,
                tray_available,
                hotkey_registration,
            });

            // Construct the `"main"` WebView window via `WebviewWindowBuilder::from_config`
            // so `on_new_window` (`target="_blank"` / `window.open`) intercepts popup requests,
            // strictly validates `http://`/`https://`, and opens them in the OS default browser.
            if app.get_webview_window("main").is_none() {
                if let Some(main_cfg) = app
                    .config()
                    .app
                    .windows
                    .iter()
                    .find(|w| w.label == "main")
                    .cloned()
                {
                    write_webview_boot_inflight_marker();
                    let boot_appearance = local_runtime::read_persisted_boot_appearance();
                    let mut window = WebviewWindowBuilder::from_config(app, &main_cfg)
                        .inspect_err(abort_setup)?
                        .disable_drag_drop_handler();
                    // Explicit colors are available before build. Resolve the system palette
                    // from the native window once it exists, while it is still hidden.
                    let follows_system =
                        matches!(boot_appearance.theme.as_deref(), None | Some("system"));
                    if !follows_system {
                        let (r, g, b) =
                            local_runtime::boot_window_background_rgb(&boot_appearance, None);
                        window = window.background_color(Color(r, g, b, 255));
                    }
                    if let Some(init_script) =
                        local_runtime::build_boot_appearance_init_script(&boot_appearance)
                    {
                        window = window.initialization_script(init_script);
                    }
                    if isolated {
                        window = window
                            .data_directory(local_runtime::resolve_local_data_dir().join("webview"))
                            .incognito(true);
                    }
                    let new_window_handle = handle.clone();
                    let built_window = window
                        .on_new_window(move |url, _features| {
                            handle_webview_new_window_request(&new_window_handle, "main", &url, isolated)
                        })
                        .on_download(handle_webview_download_event)
                        .build()
                        .inspect_err(abort_setup)?;
                    if follows_system {
                        let (r, g, b) = local_runtime::boot_window_background_rgb(
                            &boot_appearance,
                            native_window_theme(&built_window),
                        );
                        let _ = built_window.set_background_color(Some(Color(r, g, b, 255)));
                    }
                    #[cfg(target_os = "linux")]
                    linux_drop::attach(&built_window).inspect_err(abort_setup)?;
                    restore_main_window_bounds(&built_window);
                    // Restore geometry while hidden, then expose the window at its final position.
                    built_window.show().inspect_err(abort_setup)?;
                } else {
                    shutdown_services(&sidecar, &local_runtime);
                    return Err("missing main window configuration".into());
                }
            }

            if !isolated {
                let sidecar_for_hotkey = Arc::clone(&sidecar);
                tauri::async_runtime::spawn(async move {
                    sidecar_for_hotkey
                        .notify_registered_panic_hotkey(registered_panic_label, panic_hotkey_registered)
                        .await;
                });
            }
            let sidecar_for_tray = Arc::clone(&sidecar);
            tauri::async_runtime::spawn(async move {
                sidecar_for_tray.notify_tray_available(tray_available).await;
            });

            if selftest_enabled {
                let reported = Arc::clone(&selftest_reported_for_setup);
                app.listen(IPC_SELFTEST_RESULT_EVENT, move |event| {
                    let mut guard = match reported.lock() {
                        Ok(g) => g,
                        Err(poisoned) => poisoned.into_inner(),
                    };
                    if *guard {
                        return;
                    }
                    *guard = true;
                    let parsed: Value = serde_json::from_str(event.payload()).unwrap_or_else(|err| {
                        json!({
                            "ok": false,
                            "passed": 0,
                            "total": 4,
                            "error": format!("invalid selftest payload JSON: {err}"),
                            "raw": event.payload(),
                            "results": [],
                        })
                    });
                    write_ipc_selftest_report(&parsed);
                });
            }

            let _ = window_ready.send(());
            Ok(())
        })
        .on_page_load(move |webview, payload| {
            if matches!(payload.event(), PageLoadEvent::Started) {
                if let Some(state) = webview.try_state::<AppState>() {
                    state
                        .webview_downloads
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove_for_window(webview.label());
                    if webview.label() == "main" {
                        state
                            .pending_deep_links
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .mark_consumer_not_ready();
                        let old = std::mem::take(
                            &mut *state.downloads.lock().unwrap_or_else(|e| e.into_inner()),
                        );
                        tauri::async_runtime::spawn_blocking(move || drop(old));
                    }
                }
            }
            if webview.label() != "main" {
                return;
            }
            if matches!(payload.event(), PageLoadEvent::Finished) {
                clear_webview_boot_inflight_marker();
            }
            if !selftest_enabled || !matches!(payload.event(), PageLoadEvent::Finished) {
                return;
            }
            let url = payload.url();
            let allowed_gateway = webview
                .app_handle()
                .try_state::<AppState>()
                .and_then(|s| s.local_runtime.allowed_gateway_url());
            if !is_ipc_selftest_target_url(url)
                && !allowed_gateway
                    .as_deref()
                    .map(|gw| url_matches_allowed_origin(url, gw))
                    .unwrap_or(false)
            {
                return;
            }
            if selftest_dispatched.swap(true, Ordering::SeqCst) {
                return;
            }
            let origin = url.as_str().to_string();
            if let Err(err) = webview.eval(IPC_SELFTEST_SCRIPT) {
                let mut guard = match selftest_real_reported.lock() {
                    Ok(g) => g,
                    Err(poisoned) => poisoned.into_inner(),
                };
                if !*guard {
                    *guard = true;
                    write_ipc_selftest_report(&json!({
                        "ok": false,
                        "passed": 0,
                        "total": 4,
                        "origin": origin,
                        "error": format!("webview.eval failed: {err}"),
                        "results": [],
                    }));
                }
                return;
            }
            let reported_timeout = Arc::clone(&selftest_real_reported);
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_secs(IPC_SELFTEST_TIMEOUT_SECS)).await;
                let guard = match reported_timeout.lock() {
                    Ok(g) => g,
                    Err(poisoned) => poisoned.into_inner(),
                };
                if !*guard {
                    // Timeout report does not set *guard = true, so a late real event can still overwrite it.
                    write_ipc_selftest_report(&json!({
                        "ok": false,
                        "timedOut": true,
                        "passed": 0,
                        "total": 4,
                        "origin": origin,
                        "error": "timed out waiting for webview-acl-selftest event (possible Tauri remote.urls ACL rejection)",
                        "results": [],
                    }));
                }
            });
        })
        .on_window_event(|window, event| match event {
            WindowEvent::Destroyed => {
                if window.label() == "main" {
                    cancel_pending_main_window_bounds_save();
                    save_main_window_bounds(window);
                }
                if let Some(state) = window.try_state::<AppState>() {
                    state
                        .webview_downloads
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove_for_window(window.label());
                }
            }
            WindowEvent::CloseRequested { api, .. } => {
                if window.label() != "main" {
                    return;
                }
                cancel_pending_main_window_bounds_save();
                save_main_window_bounds(window);
                // Keep main available for confirmation even when a viewer outlives it.
                api.prevent_close();
                tauri::async_runtime::spawn(handle_main_window_close(window.clone()));
            }
            WindowEvent::Moved(_) | WindowEvent::Resized(_) if window.label() == "main" => {
                schedule_main_window_bounds_save(window.clone());
            }
            #[cfg(any(target_os = "macos", test))]
            WindowEvent::Focused(true) => {
                let _ = macos_upgrade::check_on_window_focus(window.app_handle());
            }
            _ => {}
        })
        .invoke_handler(desktop_commands())
        .build(tauri::generate_context!())
    {
        Ok(built) => built,
        Err(err) => handle_fatal_boot_failure("tauri_host_build", &err.to_string()),
    };

    app.run(|app_handle, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } => {
            let raw_args: Vec<String> = urls.into_iter().map(|u| u.to_string()).collect();
            reopen_main_window(app_handle, true);
            dispatch_validated_deep_links_from_args(app_handle, &raw_args, "macos_open_url");
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows,
            ..
        } => {
            let needs_focus = app_handle.get_webview_window("main").is_some_and(|main| {
                dock_reopen_needs_focus(
                    has_visible_windows,
                    main.is_visible().unwrap_or(false),
                    main.is_minimized().unwrap_or(false),
                )
            });
            reopen_main_window(app_handle, needs_focus);
        }
        RunEvent::ExitRequested {
            api, code: None, ..
        } => {
            // Native quits (Cmd+Q / OS quit) always need their own live task check.
            if tauri::async_runtime::block_on(emit_quit_confirmation_if_needed(
                app_handle,
                "native_quit",
            )) {
                api.prevent_exit();
            }
        }
        RunEvent::Exit => {
            cleanup_webview_downloads(app_handle);
            if let Some(state) = app_handle.try_state::<AppState>() {
                shutdown_services(&state.sidecar, &state.local_runtime);
                #[cfg(target_os = "linux")]
                launch_pending_linux_upgrade(app_handle, &state.quit_guard);
            }
            #[cfg(any(target_os = "macos", test))]
            macos_upgrade::launch_pending_replacement_on_exit(app_handle);
        }
        _ => {}
    });
}
