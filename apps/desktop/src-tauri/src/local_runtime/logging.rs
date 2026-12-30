use super::*;

pub(super) struct RollingLogPool {
    writers: Mutex<HashMap<PathBuf, BoundedRollingLogWriter>>,
    max_bytes: u64,
    max_backups: usize,
}

impl RollingLogPool {
    pub(super) fn new(max_bytes: u64, max_backups: usize) -> Self {
        Self {
            writers: Mutex::new(HashMap::new()),
            max_bytes,
            max_backups,
        }
    }

    pub(super) fn append(&self, log_path: &Path, line: &str) {
        let mut guard = match self.writers.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        let writer = guard.entry(log_path.to_path_buf()).or_insert_with(|| {
            BoundedRollingLogWriter::new(log_path.to_path_buf(), self.max_bytes, self.max_backups)
        });
        let failed = writer.write_line(line).is_err();
        if failed {
            guard.remove(log_path);
        }
    }
}

fn local_runtime_log_pool() -> &'static RollingLogPool {
    static POOL: OnceLock<RollingLogPool> = OnceLock::new();
    POOL.get_or_init(|| {
        RollingLogPool::new(LOCAL_RUNTIME_LOG_MAX_BYTES, LOCAL_RUNTIME_LOG_MAX_BACKUPS)
    })
}

pub(super) fn ensure_log_dir_and_append(log_path: &Path, line: &str) {
    local_runtime_log_pool().append(log_path, line);
}

/// Continuously drains a child process `stderr` stream until genuine EOF using a bounded,
/// lossy line reader so oversized lines (>256 KiB) or invalid UTF-8 never terminate draining
/// and cause `EPIPE` crashes in the child.
pub(super) async fn drain_runtime_stderr<R>(
    reader: R,
    log_path: &Path,
    recent_stderr: &Arc<Mutex<Vec<String>>>,
    max_line_bytes: usize,
) where
    R: tokio::io::AsyncRead + Unpin,
{
    let mut line_reader = BoundedLogLineReader::new(BufReader::new(reader), max_line_bytes);
    loop {
        match line_reader.next_line().await {
            Ok(Some(line)) => {
                let formatted = line.format_for_log();
                if formatted.is_empty() {
                    continue;
                }
                ensure_log_dir_and_append(log_path, &format!("[stderr] {formatted}"));
                let mut ring = match recent_stderr.lock() {
                    Ok(g) => g,
                    Err(poisoned) => poisoned.into_inner(),
                };
                if ring.len() >= MAX_RECENT_STDERR_LINES {
                    ring.remove(0);
                }
                ring.push(formatted);
            }
            Ok(None) => break,
            Err(err) => {
                ensure_log_dir_and_append(
                    log_path,
                    &format!("[leaf-desktop] runtime stderr read error: {err}"),
                );
                break;
            }
        }
    }
}

/// Scans startup `stdout` lines for the `leaf.ready` JSON announcement while tolerating
/// oversized (>256 KiB) and non-UTF-8 log lines without aborting boot or losing pipe sync.
/// Returns `None` if shutdown was signalled before readiness or error.
pub(super) async fn wait_for_local_runtime_ready_line<R>(
    stdout_reader: &mut BoundedLogLineReader<R>,
    isolated_child: Option<(u32, &Path)>,
    log_path: &Path,
    recent_stderr: &Arc<Mutex<Vec<String>>>,
    deadline: Instant,
    shutdown_rx: &mut tokio::sync::watch::Receiver<bool>,
) -> Option<Result<String, (&'static str, String)>>
where
    R: tokio::io::AsyncBufRead + Unpin,
{
    loop {
        if *shutdown_rx.borrow() {
            return None;
        }
        let read_step = tokio::select! {
            res = timeout_at(deadline, stdout_reader.next_line()) => res,
            _ = shutdown_rx.wait_for(|&s| s) => return None,
        };
        match read_step {
            Ok(Ok(Some(line))) => {
                let formatted = line.format_for_log();
                if !formatted.is_empty() {
                    ensure_log_dir_and_append(log_path, &format!("[stdout] {formatted}"));
                    if !line.truncated {
                        if let Some(url) = ready_gateway_url(&formatted, isolated_child) {
                            return Some(Ok(url));
                        }
                    }
                }
            }
            Ok(Ok(None)) => {
                let tail = recent_stderr
                    .lock()
                    .ok()
                    .map(|lines| lines.join("\n"))
                    .unwrap_or_default();
                let (code, detail) = classify_local_runtime_boot_error(&tail);
                return Some(Err((code, detail)));
            }
            Ok(Err(err)) => {
                return Some(Err((
                    "boot_failed",
                    format!("读取本地服务启动输出失败：{err}"),
                )));
            }
            Err(_) => {
                return Some(Err((
                    "boot_timeout",
                    format!(
                        "本地 Leaf Agent 启动超时（>{} 秒），请检查端口占用或日志。",
                        LOCAL_RUNTIME_STARTUP_TIMEOUT_MS / 1000
                    ),
                )));
            }
        }
    }
}
