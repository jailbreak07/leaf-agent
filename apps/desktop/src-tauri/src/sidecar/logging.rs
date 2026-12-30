use super::*;

pub(super) fn spawn_sidecar_ready_stdout_watcher<R>(stdout: R) -> oneshot::Receiver<()>
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    let (ready_tx, ready_rx) = oneshot::channel();
    tokio::spawn(async move {
        let mut ready_tx = Some(ready_tx);
        let mut reader = BoundedLogLineReader::new(BufReader::new(stdout), 64 * 1024);
        loop {
            match reader.next_line().await {
                Ok(Some(line)) => {
                    if !line.truncated && is_sidecar_ready_stdout_line(&line.text) {
                        if let Some(tx) = ready_tx.take() {
                            let _ = tx.send(());
                        }
                        break;
                    }
                }
                Ok(None) | Err(_) => return,
            }
        }
        // Keep draining stdout until EOF so the sidecar child never receives EPIPE/SIGPIPE
        // if any dependency writes to stdout after startup.
        let _ = tokio::io::copy(&mut reader.reader, &mut tokio::io::sink()).await;
    });
    ready_rx
}

fn rotated_log_path(base: &Path, index: usize) -> PathBuf {
    let mut os = base.as_os_str().to_os_string();
    os.push(format!(".{index}"));
    PathBuf::from(os)
}

pub(crate) struct BoundedRollingLogWriter {
    path: PathBuf,
    max_bytes: u64,
    max_backups: usize,
    current_size: u64,
    file: Option<std::fs::File>,
}

impl BoundedRollingLogWriter {
    pub(crate) fn new(path: PathBuf, max_bytes: u64, max_backups: usize) -> Self {
        let current_size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        Self {
            path,
            max_bytes: max_bytes.max(1),
            max_backups,
            current_size,
            file: None,
        }
    }

    fn ensure_parent_dir(&self) -> std::io::Result<()> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
            }
        }
        Ok(())
    }

    fn open_file(&mut self, truncate: bool) -> std::io::Result<()> {
        self.ensure_parent_dir()?;
        let mut opts = std::fs::OpenOptions::new();
        opts.create(true).write(true);
        if truncate {
            opts.truncate(true);
        } else {
            opts.append(true);
        }
        let file = opts.open(&self.path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&self.path, std::fs::Permissions::from_mode(0o600));
        }
        self.current_size = if truncate {
            0
        } else {
            file.metadata()
                .map(|m| m.len())
                .unwrap_or(self.current_size)
        };
        self.file = Some(file);
        Ok(())
    }

    fn rotate(&mut self) -> std::io::Result<()> {
        // Close active handle before renaming so Windows does not reject rename on an open file.
        self.file = None;
        if self.max_backups == 0 {
            return self.open_file(true);
        }
        let oldest = rotated_log_path(&self.path, self.max_backups);
        if oldest.exists() {
            let _ = std::fs::remove_file(&oldest);
        }
        for idx in (1..self.max_backups).rev() {
            let src = rotated_log_path(&self.path, idx);
            if src.exists() {
                let dst = rotated_log_path(&self.path, idx + 1);
                let _ = std::fs::remove_file(&dst);
                let _ = std::fs::rename(&src, &dst);
            }
        }
        if self.path.exists() {
            let dst1 = rotated_log_path(&self.path, 1);
            let _ = std::fs::remove_file(&dst1);
            let _ = std::fs::rename(&self.path, &dst1);
        }
        self.open_file(true)
    }

    pub(crate) fn write_line(&mut self, line: &str) -> std::io::Result<()> {
        use std::io::Write as _;
        let incoming = (line.len() as u64).saturating_add(1);
        if self.file.is_none() {
            self.open_file(false)?;
        }
        if self.current_size > 0 && self.current_size.saturating_add(incoming) > self.max_bytes {
            self.rotate()?;
        }
        if let Some(file) = self.file.as_mut() {
            file.write_all(line.as_bytes())?;
            file.write_all(b"\n")?;
            file.flush()?;
            self.current_size = self.current_size.saturating_add(incoming);
        }
        Ok(())
    }
}

async fn drain_sidecar_stderr_to_log<R>(
    stderr: R,
    log_path: PathBuf,
    max_bytes: u64,
    max_backups: usize,
    max_line_bytes: usize,
    child_pid: Option<u32>,
) where
    R: tokio::io::AsyncRead + Unpin,
{
    let mut writer = BoundedRollingLogWriter::new(log_path, max_bytes, max_backups);
    if let Some(pid) = child_pid {
        let _ = writer.write_line(&format!("[leaf-desktop] sidecar stderr attached pid={pid}"));
    }
    let mut reader = BoundedLogLineReader::new(BufReader::new(stderr), max_line_bytes);
    loop {
        match reader.next_line().await {
            Ok(Some(line)) => {
                let formatted = line.format_for_log();
                if formatted.is_empty() {
                    continue;
                }
                #[cfg(debug_assertions)]
                eprintln!("[leaf-sidecar] {formatted}");
                let _ = writer.write_line(&formatted);
            }
            Ok(None) => break,
            Err(err) => {
                let _ =
                    writer.write_line(&format!("[leaf-desktop] sidecar stderr read error: {err}"));
                break;
            }
        }
    }
}

pub(super) fn spawn_sidecar_stderr_logger<R>(stderr: R, log_path: PathBuf, child_pid: Option<u32>)
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    tokio::spawn(async move {
        drain_sidecar_stderr_to_log(
            stderr,
            log_path,
            SIDECAR_STDERR_LOG_MAX_BYTES,
            SIDECAR_STDERR_LOG_MAX_BACKUPS,
            SIDECAR_STDERR_MAX_LINE_BYTES,
            child_pid,
        )
        .await;
    });
}

/// A single newline-delimited log line read with a hard memory cap and lossy UTF-8 decoding.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct BoundedLogLine {
    pub text: String,
    pub truncated: bool,
    pub discarded_bytes: usize,
}

impl BoundedLogLine {
    /// Formats the line for log output, appending a truncation marker when bytes beyond
    /// the per-line preview cap were discarded while draining through `\n` or EOF.
    pub(crate) fn format_for_log(&self) -> String {
        let trimmed = self.text.trim();
        if self.truncated {
            if trimmed.is_empty() {
                format!("[truncated {} bytes]", self.discarded_bytes)
            } else {
                format!("{trimmed} ...[truncated {} bytes]", self.discarded_bytes)
            }
        } else {
            trimmed.to_string()
        }
    }
}

/// Stateful, cancellation-safe bounded line reader for subprocess `stdout`/`stderr` log streams.
///
/// Unlike [`read_bounded_line`] (which fails closed on oversized or non-UTF-8 IPC frames),
/// this reader continuously drains child stdio pipes until genuine EOF without ever aborting on
/// oversized lines or invalid UTF-8 bytes, and without allocating more than `max_bytes` per line:
/// - Bytes beyond `max_bytes` are discarded in-place until `\n` (or EOF).
/// - Invalid UTF-8 sequences (including multi-byte UTF-8 characters split at `max_bytes`) are
///   decoded via `String::from_utf8_lossy` instead of failing the reader.
/// - Transient `ErrorKind::Interrupted` (`EINTR`) reads are retried automatically.
/// - Partial-line state lives on `self`, so `next_line()` is cancellation-safe in `tokio::select!`.
pub(crate) struct BoundedLogLineReader<R> {
    reader: R,
    max_bytes: usize,
    buf: Vec<u8>,
    discarded_bytes: usize,
    truncating: bool,
}

impl<R> BoundedLogLineReader<R>
where
    R: AsyncBufRead + Unpin,
{
    pub(crate) fn new(reader: R, max_bytes: usize) -> Self {
        Self {
            reader,
            max_bytes,
            buf: Vec::new(),
            discarded_bytes: 0,
            truncating: false,
        }
    }

    fn finish_line(&mut self) -> BoundedLogLine {
        let mut raw = std::mem::take(&mut self.buf);
        let truncated = self.truncating;
        let discarded_bytes = self.discarded_bytes;
        self.truncating = false;
        self.discarded_bytes = 0;

        if !truncated && raw.ends_with(b"\r") {
            raw.pop();
        }

        let text = match String::from_utf8(raw) {
            Ok(valid) => valid,
            Err(err) => String::from_utf8_lossy(err.as_bytes()).into_owned(),
        };

        BoundedLogLine {
            text,
            truncated,
            discarded_bytes,
        }
    }

    /// Reads the next log line, returning `Ok(None)` only on genuine EOF with no buffered bytes.
    pub(crate) async fn next_line(&mut self) -> std::io::Result<Option<BoundedLogLine>> {
        loop {
            let available = match self.reader.fill_buf().await {
                Ok(slice) => slice,
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(err) => return Err(err),
            };

            if available.is_empty() {
                if self.buf.is_empty() && !self.truncating {
                    return Ok(None);
                }
                return Ok(Some(self.finish_line()));
            }

            if let Some(pos) = available.iter().position(|&b| b == b'\n') {
                let to_consume = pos + 1;
                let mut line_chunk = &available[..pos];
                if line_chunk.ends_with(b"\r") {
                    line_chunk = &line_chunk[..line_chunk.len() - 1];
                }
                if !self.truncating {
                    let remaining_cap = self.max_bytes.saturating_sub(self.buf.len());
                    if line_chunk.len() <= remaining_cap {
                        self.buf.extend_from_slice(line_chunk);
                    } else {
                        self.buf.extend_from_slice(&line_chunk[..remaining_cap]);
                        self.discarded_bytes = self
                            .discarded_bytes
                            .saturating_add(line_chunk.len() - remaining_cap);
                        self.truncating = true;
                    }
                } else {
                    self.discarded_bytes = self.discarded_bytes.saturating_add(line_chunk.len());
                }
                self.reader.consume(to_consume);
                return Ok(Some(self.finish_line()));
            }

            let len = available.len();
            if !self.truncating {
                let remaining_cap = self.max_bytes.saturating_sub(self.buf.len());
                if len <= remaining_cap {
                    self.buf.extend_from_slice(available);
                } else {
                    self.buf.extend_from_slice(&available[..remaining_cap]);
                    self.discarded_bytes = self.discarded_bytes.saturating_add(len - remaining_cap);
                    self.truncating = true;
                }
            } else {
                self.discarded_bytes = self.discarded_bytes.saturating_add(len);
            }
            self.reader.consume(len);
        }
    }
}
