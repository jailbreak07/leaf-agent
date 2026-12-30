use super::*;

// The renderer supplies a suggestion only. Never accept a destination path over IPC.
pub(super) fn download_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let safe = base.replace(|c: char| c.is_control() || r#"<>:"|?*"#.contains(c), "_");
    match safe.trim_matches([' ', '.']) {
        "" => "download.txt".to_owned(),
        name => name.to_owned(),
    }
}

pub(super) fn save_download(path: &std::path::Path, text: &str) -> std::io::Result<()> {
    let mut pending = PendingDownload::new(path.to_owned(), false)?;
    pending.file.write_all(text.as_bytes())?;
    pending.complete().map(|_| ())
}

#[derive(Default)]
pub(super) struct DownloadStreams {
    pub(super) active: Mutex<HashMap<String, PendingDownload>>,
}

impl DownloadStreams {
    pub(super) fn begin(&self, id: String, path: PathBuf, binary: bool) -> Result<(), String> {
        let pending = PendingDownload::new(path, binary).map_err(|e| e.to_string())?;
        let mut downloads = self.active.lock().map_err(|e| e.to_string())?;
        if downloads.contains_key(&id) {
            return Err("Duplicate stream id".into());
        }
        downloads.insert(id, pending);
        Ok(())
    }

    pub(super) fn advance(
        &self,
        id: &str,
        phase: &str,
        text: Option<String>,
        bytes: Option<Vec<u8>>,
    ) -> Result<Option<PathBuf>, String> {
        let mut downloads = self.active.lock().map_err(|e| e.to_string())?;
        match phase {
            "append" => {
                let active = downloads.get_mut(id).ok_or("No download in progress")?;
                active.append(text, bytes)?;
            }
            "abort" => {
                downloads.remove(id);
            }
            "finish" => {
                let pending = downloads.remove(id).ok_or("No download in progress")?;
                drop(downloads);
                // Backups display their own completion message after checking the trailer.
                let notify = pending.binary;
                let path = pending.complete().map_err(|e| e.to_string())?;
                return Ok(notify.then_some(path));
            }
            _ => return Err("Invalid download action".into()),
        }
        Ok(None)
    }
}

pub(super) struct PendingDownload {
    binary: bool,
    path: PathBuf,
    pub(super) file: tempfile::NamedTempFile,
}

impl PendingDownload {
    pub(super) fn new(path: PathBuf, binary: bool) -> std::io::Result<Self> {
        let dir = path.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
        let file = tempfile::NamedTempFile::new_in(dir)?;
        Ok(Self { binary, path, file })
    }

    pub(super) fn append(
        &mut self,
        text: Option<String>,
        bytes: Option<Vec<u8>>,
    ) -> Result<(), String> {
        let chunk = match (self.binary, text, bytes) {
            (true, None, Some(bytes)) if bytes.len() <= 65536 => bytes,
            (false, Some(text), None) => text.into_bytes(),
            _ => return Err("Invalid download chunk".into()),
        };
        self.file.write_all(&chunk).map_err(|e| e.to_string())
    }

    pub(super) fn complete(self) -> std::io::Result<PathBuf> {
        self.file.as_file().sync_all()?;
        self.file.persist(&self.path)?;
        Ok(self.path)
    }
}

fn save_dialog_gate() -> &'static tokio::sync::Mutex<()> {
    static GATE: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    GATE.get_or_init(|| tokio::sync::Mutex::new(()))
}

pub(super) async fn choose_download_path(
    window: tauri::Window,
    suggested: String,
) -> Result<Option<PathBuf>, String> {
    // Serialize native modal save sheets globally so rapid download bursts from sandboxed
    // deliverables cannot open dozens of concurrent OS save dialogs on the UI thread.
    let _dialog_guard = save_dialog_gate().lock().await;
    if window
        .app_handle()
        .get_webview_window(window.label())
        .is_none()
    {
        return Ok(None);
    }
    // rfd 0.15 accesses AppKit while constructing the future. Start the sheet on
    // the UI thread, then await its completion without blocking the event loop.
    let (send, receive) = tokio::sync::oneshot::channel();
    let parent = window.clone();
    window
        .run_on_main_thread(move || {
            let dialog = rfd::AsyncFileDialog::new()
                .set_parent(&parent)
                .set_file_name(suggested)
                .save_file();
            let _ = send.send(dialog);
        })
        .map_err(|err| err.to_string())?;
    let dialog = receive.await.map_err(|err| err.to_string())?;
    Ok(dialog.await.map(|handle| handle.path().to_path_buf()))
}

// Keep the existing ACL and command for text, backup streams and binary streams.
// Only the native picker can supply a destination; IPC carries a stream id and chunks.
#[tauri::command]
pub(super) async fn leaf_desktop_save_text_file(
    window: tauri::WebviewWindow,
    name: String,
    text: Option<String>,
    bytes: Option<Vec<u8>>,
    stream: Option<String>,
    phase: Option<String>,
) -> Result<bool, String> {
    let streams = window
        .state::<AppState>()
        .downloads
        .lock()
        .map_err(|e| e.to_string())?
        .clone();
    let suggested = download_name(&name);
    let path = match phase.as_deref() {
        None | Some("start" | "startBinary") => {
            let Some(path) =
                choose_download_path(window.as_ref().window(), suggested.clone()).await?
            else {
                return Ok(false);
            };
            Some(path)
        }
        _ => None,
    };
    tokio::task::spawn_blocking(move || {
        let saved = match (path, phase.as_deref()) {
            (Some(path), None) => {
                save_download(&path, &text.ok_or("Missing text")?).map_err(|e| e.to_string())?;
                Some(path)
            }
            (Some(path), Some(action)) => {
                streams.begin(
                    stream.ok_or("Missing stream id")?,
                    path,
                    action == "startBinary",
                )?;
                None
            }
            (None, Some(action)) => {
                streams.advance(&stream.ok_or("Missing stream id")?, action, text, bytes)?
            }
            _ => return Err("Missing download path".into()),
        };
        if let Some(path) = saved {
            download_result(window.app_handle(), &suggested, Some(&path));
        }
        Ok(true)
    })
    .await
    .map_err(|e| e.to_string())?
}
