use super::*;

pub fn is_allowed_download_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https" | "blob" | "data")
}

pub fn suggested_download_filename(url: &Url, destination: &std::path::Path) -> String {
    if let Some(name) = destination
        .file_name()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return download_name(name);
    }
    if let Some(seg) = url
        .path_segments()
        .and_then(|mut s| s.next_back())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let decoded = percent_decode_lossy(seg);
        return download_name(&decoded);
    }
    "download".to_string()
}

// Wry needs an immediate destination and WKWebView omits the path on completion.
// Allocate the private directory once at setup. Callbacks only reserve/take names.
pub(super) struct WebviewDownloads {
    pub(super) directory: Option<tempfile::TempDir>,
    next: u64,
    active: HashMap<(String, Url), DownloadGroup>,
}

// The numeric staging path is the request ID. Only WKWebView successes
// and some failures omit it, so keep those callbacks together by URL.
#[derive(Default)]
struct DownloadGroup {
    requests: Vec<StagedDownload>,
    pathless: usize,
    succeeded: usize,
    rejected: usize,
}

type SaveChoice = Result<Option<PathBuf>, String>;

pub(super) struct StagedDownload {
    pub(super) source: tempfile::TempPath,
    pub(super) suggested: String,
    choice: tokio::sync::oneshot::Receiver<SaveChoice>,
}

impl WebviewDownloads {
    pub(super) fn new() -> Self {
        let mut builder = tempfile::Builder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(std::fs::Permissions::from_mode(0o700));
        }
        Self {
            directory: builder.prefix("leaf-download-").tempdir().ok(),
            next: 0,
            active: HashMap::new(),
        }
    }

    fn staged_bytes_on_disk(&self) -> u64 {
        self.active
            .values()
            .flat_map(|group| &group.requests)
            .filter_map(|item| std::fs::metadata(&item.source).ok().map(|m| m.len()))
            .fold(0u64, u64::saturating_add)
    }

    pub(super) fn reserve(
        &mut self,
        key: (String, Url),
        suggested: String,
    ) -> Option<(PathBuf, tokio::sync::oneshot::Sender<SaveChoice>)> {
        self.reserve_with_limits(
            key,
            suggested,
            MAX_WEBVIEW_DOWNLOADS_PER_WINDOW,
            MAX_WEBVIEW_DOWNLOADS_GLOBAL,
            MAX_WEBVIEW_DOWNLOAD_BYTES,
        )
    }

    pub(super) fn reserve_with_limits(
        &mut self,
        key: (String, Url),
        suggested: String,
        max_per_window: usize,
        max_global: usize,
        max_staged_bytes: u64,
    ) -> Option<(PathBuf, tokio::sync::oneshot::Sender<SaveChoice>)> {
        let total = self
            .active
            .values()
            .map(|g| g.requests.len())
            .sum::<usize>();
        let window_active = self
            .active
            .iter()
            .filter(|((label, _), _)| label == &key.0)
            .map(|(_, g)| g.requests.len())
            .sum::<usize>();
        if total >= max_global
            || window_active >= max_per_window
            || (key.1.scheme() == "data" && key.1.as_str().len() as u64 > max_staged_bytes)
            || self.staged_bytes_on_disk() >= max_staged_bytes
        {
            if let Some(group) = self.active.get_mut(&key) {
                // Wry may report a pathless failure for a request we refused.
                group.rejected += 1;
            }
            return None;
        }
        self.next += 1;
        let path = self.directory.as_ref()?.path().join(self.next.to_string());
        let source = tempfile::TempPath::try_from_path(path.clone()).ok()?;
        let (send, choice) = tokio::sync::oneshot::channel();
        self.active
            .entry(key)
            .or_default()
            .requests
            .push(StagedDownload {
                source,
                suggested,
                choice,
            });
        Some((path, send))
    }

    pub(super) fn finish(
        &mut self,
        key: &(String, Url),
        path: Option<&std::path::Path>,
        success: bool,
    ) -> Vec<(StagedDownload, bool)> {
        let mut done = Vec::new();
        let Some(group) = self.active.get_mut(key) else {
            return done;
        };
        if let Some(path) = path {
            // WebKitGTK may return a file URI rather than a native path.
            let decoded = path
                .to_str()
                .filter(|s| s.starts_with("file:"))
                .and_then(|s| Url::parse(s).ok()?.to_file_path().ok());
            let path = decoded.as_deref().unwrap_or(path);
            let Some(i) = group.requests.iter().position(|item| &*item.source == path) else {
                return done;
            };
            done.push((group.requests.swap_remove(i), success));
        } else if !success && group.rejected > 0 {
            group.rejected -= 1;
            return done;
        } else {
            group.pathless += 1;
            group.succeeded += usize::from(success);
        }
        // No FIFO assumption: a pathless callback must never publish or
        // unlink a sibling while it is still writing. With mixed results,
        // publish only when the completed files are unambiguous.
        if group.pathless == group.requests.len() {
            let all_ok = group.pathless == group.succeeded;
            let identifiable = group.succeeded > 0
                && group.requests.iter().filter(|r| r.source.is_file()).count() == group.succeeded;
            for item in group.requests.drain(..) {
                let ok = all_ok || (identifiable && item.source.is_file());
                done.push((item, ok));
            }
            self.active.remove(key);
        }
        done
    }

    pub(super) fn remove_for_window(&mut self, window_label: &str) -> usize {
        let mut removed = 0;
        self.active.retain(|(label, _), group| {
            if label != window_label {
                return true;
            }
            removed += group.requests.len();
            false
        });
        removed
    }

    pub(super) fn clear_all_and_cleanup_dir(&mut self) {
        self.active.clear();
        drop(self.directory.take());
    }
}

pub(super) fn cleanup_webview_downloads(app_handle: &tauri::AppHandle) {
    if let Some(state) = app_handle.try_state::<AppState>() {
        state
            .webview_downloads
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear_all_and_cleanup_dir();
    }
}

pub(super) fn download_result(
    app: &tauri::AppHandle,
    suggested: &str,
    saved: Option<&std::path::Path>,
) {
    let name = saved
        .and_then(|path| path.file_name())
        .and_then(|s| s.to_str())
        .unwrap_or(suggested);
    let _ = app.emit(
        DOWNLOAD_RESULT_EVENT_CHANNEL,
        json!({
            "ok": saved.is_some(),
            "fileName": download_name(name),
            "path": saved.map(|p| p.display().to_string()),
        }),
    );
}

pub(super) fn persist_staged_download_bounded(
    source: tempfile::TempPath,
    path: PathBuf,
    max_bytes: u64,
) -> std::io::Result<PathBuf> {
    use std::io::Read as _;
    let input = std::fs::File::open(&source)?;
    let len = input.metadata()?.len();
    if len > max_bytes {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("staged download exceeds {max_bytes} byte limit ({len} bytes)"),
        ));
    }
    let mut bounded = input.take(max_bytes.saturating_add(1));
    let mut pending = PendingDownload::new(path, true)?;
    let copied = std::io::copy(&mut bounded, &mut pending.file)?;
    if copied > max_bytes {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("staged download exceeded {max_bytes} byte limit while persisting"),
        ));
    }
    pending.complete()
}

pub(super) fn persist_staged_download(
    source: tempfile::TempPath,
    path: PathBuf,
) -> std::io::Result<PathBuf> {
    persist_staged_download_bounded(source, path, MAX_WEBVIEW_DOWNLOAD_BYTES)
}

pub(super) fn handle_webview_download_event(
    webview: tauri::Webview,
    event: DownloadEvent<'_>,
) -> bool {
    let state = webview.state::<AppState>();
    match event {
        DownloadEvent::Requested { url, destination } => {
            if !is_allowed_download_url(&url) {
                return false;
            }
            let suggested = suggested_download_filename(&url, destination);
            #[cfg(target_os = "linux")]
            if !has_linux_graphical_session_env(
                std::env::var("DISPLAY").ok().as_deref(),
                std::env::var("WAYLAND_DISPLAY").ok().as_deref(),
            ) {
                download_result(webview.app_handle(), &suggested, None);
                return false;
            }
            let key = (webview.label().to_owned(), url);
            let path = state
                .webview_downloads
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .reserve(key, suggested.clone());
            let Some((path, mut choice)) = path else {
                download_result(webview.app_handle(), &suggested, None);
                return false;
            };
            *destination = path;
            // Ask immediately, in parallel with the transfer. Wry needs a
            // synchronous destination, never block its event loop on a sheet.
            let window = webview.window();
            tauri::async_runtime::spawn(async move {
                tokio::select! {
                    biased;
                    _ = choice.closed() => (),
                    result = choose_download_path(window, suggested) => { let _ = choice.send(result); }
                }
            });
            true
        }
        DownloadEvent::Finished { url, path, success } => {
            let key = (webview.label().to_owned(), url);
            let active = state
                .webview_downloads
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .finish(&key, path.as_deref(), success);
            for (
                StagedDownload {
                    source,
                    suggested,
                    choice,
                },
                success,
            ) in active
            {
                let app = webview.app_handle().clone();
                tauri::async_runtime::spawn(async move {
                    if !success {
                        download_result(&app, &suggested, None);
                        return;
                    }
                    let path = match choice.await {
                        Ok(Ok(Some(path))) => path,
                        Ok(Ok(None)) => return,
                        _ => return download_result(&app, &suggested, None),
                    };
                    let saved =
                        tokio::task::spawn_blocking(move || persist_staged_download(source, path))
                            .await
                            .ok()
                            .and_then(Result::ok);
                    download_result(&app, &suggested, saved.as_deref());
                });
            }
            true
        }
        _ => true,
    }
}
