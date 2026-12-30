use super::*;

pub(super) fn build_scan_local_tools_rpc_params(opts: Option<Value>) -> Option<Value> {
    let obj = opts.and_then(|v| match v {
        Value::Object(map) => Some(map),
        _ => None,
    })?;
    let mut sanitized = serde_json::Map::new();
    if let Some(quick) = obj.get("quick").and_then(Value::as_bool) {
        sanitized.insert("quick".to_string(), Value::Bool(quick));
    }
    if sanitized.is_empty() {
        None
    } else {
        Some(json!({ "opts": Value::Object(sanitized) }))
    }
}

#[tauri::command]
pub(super) async fn leaf_desktop_scan_local_tools(
    webview: tauri::Webview,
    state: State<'_, AppState>,
    opts: Option<Value>,
) -> Result<Value, HostBridgeRpcError> {
    ensure_local_control_plane_webview(&webview, &state)?;
    let params = build_scan_local_tools_rpc_params(opts);
    state
        .sidecar
        .invoke("leaf_desktop_scan_local_tools", params)
        .await
}

#[tauri::command]
pub(super) async fn leaf_desktop_get_capability_config(
    webview: tauri::Webview,
    state: State<'_, AppState>,
) -> Result<Value, HostBridgeRpcError> {
    ensure_local_control_plane_webview(&webview, &state)?;
    state
        .sidecar
        .invoke("leaf_desktop_get_capability_config", None)
        .await
}

#[tauri::command]
pub(super) async fn leaf_desktop_save_capability_config(
    webview: tauri::Webview,
    state: State<'_, AppState>,
    patch: Value,
) -> Result<Value, HostBridgeRpcError> {
    ensure_local_control_plane_webview(&webview, &state)?;
    state
        .sidecar
        .invoke(
            "leaf_desktop_save_capability_config",
            Some(json!({ "patch": patch })),
        )
        .await
}

#[tauri::command]
pub(super) async fn leaf_desktop_pause_node(
    webview: tauri::Webview,
    state: State<'_, AppState>,
    request: Value,
) -> Result<Value, HostBridgeRpcError> {
    ensure_local_control_plane_webview(&webview, &state)?;
    state
        .sidecar
        .invoke(
            "leaf_desktop_pause_node",
            Some(json!({ "request": request })),
        )
        .await
}

#[tauri::command]
pub(super) async fn leaf_desktop_panic_stop(
    webview: tauri::Webview,
    state: State<'_, AppState>,
    request: Value,
) -> Result<Value, HostBridgeRpcError> {
    ensure_local_control_plane_webview(&webview, &state)?;
    let source = request
        .get("source")
        .and_then(Value::as_str)
        .unwrap_or("panel");
    state.sidecar.emergency_panic_stop(source).await
}

#[tauri::command]
pub(super) async fn leaf_desktop_get_node_status(
    webview: tauri::Webview,
    state: State<'_, AppState>,
) -> Result<Value, HostBridgeRpcError> {
    ensure_local_control_plane_webview(&webview, &state)?;
    state
        .sidecar
        .invoke("leaf_desktop_get_node_status", None)
        .await
}

#[tauri::command]
pub(super) async fn leaf_desktop_open_quick_dispatch(
    webview: tauri::Webview,
    state: State<'_, AppState>,
    request: Value,
) -> Result<Value, HostBridgeRpcError> {
    ensure_local_control_plane_webview(&webview, &state)?;
    state
        .sidecar
        .invoke(
            "leaf_desktop_open_quick_dispatch",
            Some(json!({ "request": request })),
        )
        .await
}

#[tauri::command]
pub(super) async fn leaf_desktop_get_local_runtime_status(
    webview: tauri::Webview,
    state: State<'_, AppState>,
) -> Result<Value, HostBridgeRpcError> {
    ensure_local_runtime_recovery_webview(&webview, &state)?;
    serde_json::to_value(state.local_runtime.status())
        .map_err(|e| HostBridgeRpcError::fail_closed(e.to_string()))
}

#[tauri::command]
pub(super) async fn leaf_desktop_retry_local_runtime(
    webview: tauri::Webview,
    state: State<'_, AppState>,
) -> Result<Value, HostBridgeRpcError> {
    ensure_local_runtime_recovery_webview(&webview, &state)?;
    let status = state.local_runtime.retry().await;
    serde_json::to_value(status).map_err(|e| HostBridgeRpcError::fail_closed(e.to_string()))
}

#[tauri::command]
pub(super) fn leaf_desktop_upgrade_pending(
    webview: tauri::Webview,
    state: State<'_, AppState>,
) -> Result<bool, HostBridgeRpcError> {
    ensure_local_control_plane_webview(&webview, &state)?;
    Ok(state.quit_guard.upgrade_pending())
}

#[tauri::command]
pub(super) async fn leaf_desktop_restart_after_upgrade(
    webview: tauri::Webview,
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, HostBridgeRpcError> {
    ensure_local_control_plane_webview(&webview, &state)?;
    if !state.quit_guard.upgrade_pending() {
        return Err(HostBridgeRpcError::unavailable("没有待重启的新版安装包"));
    }
    state.sidecar.begin_update_drain().await;
    if defer_upgrade_if_busy(&app_handle, &state.sidecar, &state.quit_guard).await {
        let generation = state.package_upgrade.begin_drain();
        spawn_package_upgrade_drain_watcher(
            app_handle.clone(),
            Arc::clone(&state.sidecar),
            Arc::clone(&state.local_runtime),
            Arc::clone(&state.quit_guard),
            Arc::clone(&state.package_upgrade),
            generation,
        );
        return Ok(json!({ "deferred": true }));
    }
    leaf_desktop_confirm_quit(app_handle, state).await
}

#[tauri::command]
pub(super) async fn leaf_desktop_confirm_quit(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, HostBridgeRpcError> {
    state.quit_guard.reset();
    state.windows_upgrade.mark_completed();
    state.package_upgrade.mark_completed();
    refresh_quit_menu(&app_handle);
    shutdown_services_bounded(&state.sidecar, &state.local_runtime).await;
    app_handle.exit(0);
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub(super) async fn leaf_desktop_cancel_quit(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, HostBridgeRpcError> {
    state.quit_guard.reset();
    refresh_quit_menu(&app_handle);
    let _ = state.windows_upgrade.mark_cancelled();
    let _ = state.package_upgrade.cancel();
    state.sidecar.cancel_update_drain().await;
    emit_pending_upgrade(&app_handle, &state.quit_guard);
    Ok(json!({ "ok": true }))
}
