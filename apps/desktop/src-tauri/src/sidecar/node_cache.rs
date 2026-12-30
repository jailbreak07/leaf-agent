use super::*;

struct NodeRuntimeCacheState {
    cached: Option<NodeRuntimeResolution>,
    in_flight: Option<(u64, watch::Receiver<Option<NodeRuntimeResolution>>)>,
    probe_id: u64,
}

/// Instance-scoped singleflight cache for Node.js >= 24.15.0 runtime preflight shared between
/// `SidecarSupervisor` and `LocalRuntimeManager` without process-global mutable state.
///
/// - Concurrent `retry = false` callers share one in-flight probe (both success and failure).
/// - Successful `Ready` selections are reused until an explicit `retry = true` invalidates them.
/// - Failed (`Missing` / `TooOld`) selections are never persisted, so later calls re-probe.
/// - Dropping a leading probe future cleans up `in_flight` via RAII so followers seamlessly retry.
pub(crate) struct NodeRuntimeCache {
    state: std::sync::Mutex<NodeRuntimeCacheState>,
}

struct InFlightProbeGuard<'a> {
    cache: &'a NodeRuntimeCache,
    probe_id: u64,
    tx: Option<watch::Sender<Option<NodeRuntimeResolution>>>,
}

impl<'a> InFlightProbeGuard<'a> {
    pub(super) fn finish(mut self, result: &NodeRuntimeResolution) {
        {
            let mut state = self.cache.state.lock().unwrap_or_else(|p| p.into_inner());
            if state.probe_id == self.probe_id {
                state.in_flight = None;
                if matches!(result, NodeRuntimeResolution::Ready { .. }) {
                    state.cached = Some(result.clone());
                }
            }
        }
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(Some(result.clone()));
        }
    }
}

impl Drop for InFlightProbeGuard<'_> {
    fn drop(&mut self) {
        if self.tx.is_some() {
            let mut state = self.cache.state.lock().unwrap_or_else(|p| p.into_inner());
            if state.probe_id == self.probe_id {
                state.in_flight = None;
            }
        }
    }
}

impl NodeRuntimeCache {
    pub(crate) fn new() -> Self {
        Self {
            state: std::sync::Mutex::new(NodeRuntimeCacheState {
                cached: None,
                in_flight: None,
                probe_id: 0,
            }),
        }
    }

    // Status snapshots must never block on an in-flight async preflight.
    pub(crate) fn node_binary_hint(&self) -> String {
        let state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(NodeRuntimeResolution::Ready { binary, .. }) = state.cached.as_ref() {
            return binary.clone();
        }
        "node".to_string()
    }

    pub(crate) async fn resolve_with<F, Fut>(
        &self,
        retry: bool,
        mut probe: F,
    ) -> NodeRuntimeResolution
    where
        F: FnMut() -> Fut,
        Fut: std::future::Future<Output = NodeRuntimeResolution>,
    {
        let mut force_refresh = retry;
        loop {
            let role = {
                let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
                if force_refresh {
                    force_refresh = false;
                    state.cached = None;
                    state.probe_id = state.probe_id.wrapping_add(1);
                    let probe_id = state.probe_id;
                    let (tx, rx) = watch::channel(None);
                    state.in_flight = Some((probe_id, rx));
                    Ok((probe_id, tx))
                } else if let Some(ready) = state.cached.as_ref() {
                    return ready.clone();
                } else if let Some((_, rx)) = state.in_flight.as_ref() {
                    Err(rx.clone())
                } else {
                    state.probe_id = state.probe_id.wrapping_add(1);
                    let probe_id = state.probe_id;
                    let (tx, rx) = watch::channel(None);
                    state.in_flight = Some((probe_id, rx));
                    Ok((probe_id, tx))
                }
            };

            match role {
                Ok((probe_id, tx)) => {
                    let guard = InFlightProbeGuard {
                        cache: self,
                        probe_id,
                        tx: Some(tx),
                    };
                    let result = probe().await;
                    guard.finish(&result);
                    return result;
                }
                Err(mut rx) => {
                    if let Ok(guard) = rx.wait_for(|v| v.is_some()).await {
                        if let Some(result) = guard.as_ref() {
                            return result.clone();
                        }
                    }
                    // Leading probe was cancelled/dropped before producing a result; loop to retry.
                }
            }
        }
    }

    pub(crate) async fn resolve(
        &self,
        resource_dir: Option<&Path>,
        retry: bool,
    ) -> NodeRuntimeResolution {
        self.resolve_with(retry, || probe_node_runtime(resource_dir))
            .await
    }
}

pub(crate) fn is_sidecar_ready_stdout_line(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() || !trimmed.starts_with('{') {
        return false;
    }
    serde_json::from_str::<Value>(trimmed)
        .ok()
        .and_then(|v| {
            v.get("event")
                .and_then(Value::as_str)
                .map(|ev| ev == "sidecar.ready")
        })
        .unwrap_or(false)
}

async fn probe_node_runtime(resource_dir: Option<&Path>) -> NodeRuntimeResolution {
    let bundled_candidates = if explicit_node_bin_override().is_some() {
        Vec::new()
    } else {
        collect_bundled_node_candidates(resource_dir)
    };
    let bundled_for_fast_path = bundled_candidates.clone();
    select_node_runtime_with_bundled(
        &bundled_candidates,
        collect_node_binary_candidates,
        |cand| {
            let bin = cand.to_string();
            let is_bundled = bundled_for_fast_path
                .iter()
                .any(|candidate| candidate == cand);
            async move {
                if is_bundled {
                    // The packaged runtime is shipped and version-pinned with the desktop
                    // bundle. Avoid a cold-start `node -v` subprocess for it. System-selected
                    // runtimes still receive the real bounded probe below.
                    let (major, minor, patch) = MIN_NODE_VERSION;
                    return NodeCandidateProbe::Version {
                        raw: format!("v{}", minimum_node_version()),
                        major,
                        minor,
                        patch,
                    };
                }
                probe_node_binary_version(&bin).await
            }
        },
    )
    .await
}

/// Reads a single newline-delimited UTF-8 IPC frame without allocating beyond `max_bytes`.
/// Returns `Ok(None)` on clean EOF before any bytes are read, and fails closed with `Err(...)`
/// if a frame exceeds `max_bytes` (with or without a trailing newline).
pub(crate) async fn read_bounded_line<R>(
    reader: &mut R,
    max_bytes: usize,
) -> Result<Option<String>, String>
where
    R: AsyncBufRead + Unpin,
{
    let mut buf = Vec::new();
    loop {
        let available = reader
            .fill_buf()
            .await
            .map_err(|e| format!("IPC read failed ({e})"))?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            let line = String::from_utf8(buf)
                .map_err(|e| format!("IPC frame is not valid UTF-8 ({e})"))?;
            return Ok(Some(line));
        }

        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let to_take = pos + 1;
            if buf.len().saturating_add(to_take) > max_bytes {
                reader.consume(to_take);
                return Err(format!(
                    "IPC frame exceeded maximum allowed size ({max_bytes} bytes)"
                ));
            }
            buf.extend_from_slice(&available[..to_take]);
            reader.consume(to_take);
            let line = String::from_utf8(buf)
                .map_err(|e| format!("IPC frame is not valid UTF-8 ({e})"))?;
            return Ok(Some(line));
        }

        let len = available.len();
        if buf.len().saturating_add(len) > max_bytes {
            reader.consume(len);
            return Err(format!(
                "IPC frame exceeded maximum allowed size ({max_bytes} bytes)"
            ));
        }
        buf.extend_from_slice(available);
        reader.consume(len);
    }
}
