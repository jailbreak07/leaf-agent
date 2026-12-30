use super::*;

#[tokio::test]
async fn drain_runtime_stderr_continues_after_oversized_and_non_utf8_lines() {
    use tokio::io::AsyncWriteExt;

    let base = std::env::temp_dir().join(format!("leaf-rust-stderr-drain-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let log_path = base.join("local-runtime.log");
    let recent_stderr: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));

    // Small 4 KiB pipe buffer guarantees write_all would hit BrokenPipe or deadlock
    // immediately if the stderr drainer ever stopped draining before EOF.
    let (mut writer, reader) = tokio::io::duplex(4096);
    let drain_log_path = log_path.clone();
    let drain_ring = Arc::clone(&recent_stderr);
    let drain_task = tokio::spawn(async move {
        drain_runtime_stderr(
            reader,
            &drain_log_path,
            &drain_ring,
            MAX_RUNTIME_LOG_LINE_BYTES,
        )
        .await;
    });

    let oversized_len = MAX_RUNTIME_LOG_LINE_BYTES + 64 * 1024;
    let mut huge_line = Vec::with_capacity(oversized_len + 1);
    huge_line.extend_from_slice(b"STDERR_HUGE:");
    huge_line.resize(oversized_len, b'E');
    huge_line.push(b'\n');

    let mut huge_binary = vec![0xffu8; MAX_RUNTIME_LOG_LINE_BYTES + 16 * 1024];
    huge_binary.push(b'\n');

    timeout(Duration::from_secs(5), async {
        writer
            .write_all(&huge_line)
            .await
            .expect("write huge stderr line");
        writer
            .write_all(b"stderr-binary:\xff\xfe:ok\n")
            .await
            .expect("write non-utf8 stderr line");
        writer
            .write_all(&huge_binary)
            .await
            .expect("write huge binary stderr line");
        writer
            .write_all(b"stderr-normal-after-oversized\n")
            .await
            .expect("write trailing normal stderr line");
        writer.shutdown().await.expect("close stderr writer");
    })
    .await
    .expect("stderr writer timed out (pipe stopped draining)");

    timeout(Duration::from_secs(5), drain_task)
        .await
        .expect("stderr drainer did not finish at EOF")
        .expect("stderr drainer task panicked");

    let ring = recent_stderr.lock().unwrap().clone();
    assert_eq!(
        ring.len(),
        4,
        "all 4 stderr lines should be recorded in ring buffer"
    );
    assert!(ring[0].starts_with("STDERR_HUGE:"));
    assert!(ring[0].ends_with("...[truncated 65536 bytes]"));
    assert_eq!(ring[1], "stderr-binary:\u{FFFD}\u{FFFD}:ok");
    assert!(ring[2].ends_with("...[truncated 16384 bytes]"));
    assert_eq!(ring[3], "stderr-normal-after-oversized");

    let log_content = std::fs::read_to_string(&log_path).expect("read stderr log");
    assert!(log_content.contains("[stderr] STDERR_HUGE:"));
    assert!(log_content.contains("...[truncated 65536 bytes]"));
    assert!(log_content.contains("[stderr] stderr-binary:\u{FFFD}\u{FFFD}:ok"));
    assert!(log_content.contains("[stderr] stderr-normal-after-oversized"));
    assert!(!log_content.contains("runtime stderr read error"));

    let _ = std::fs::remove_dir_all(&base);
}

#[tokio::test]
async fn stdout_boot_and_post_ready_drain_survive_oversized_and_non_utf8_lines() {
    use tokio::io::AsyncWriteExt;

    let base = std::env::temp_dir().join(format!("leaf-rust-stdout-drain-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let log_path = base.join("local-runtime.log");
    let recent_stderr: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));

    let (mut writer, reader) = tokio::io::duplex(4096);
    let mut stdout_reader =
        BoundedLogLineReader::new(BufReader::new(reader), MAX_RUNTIME_LOG_LINE_BYTES);
    let (_shutdown_tx, mut shutdown_rx) = tokio::sync::watch::channel(false);

    let producer = tokio::spawn(async move {
        // Pre-ready oversized (>256 KiB) + non-UTF-8 noise before leaf.ready
        let mut pre_huge = Vec::with_capacity(MAX_RUNTIME_LOG_LINE_BYTES + 32 * 1024 + 1);
        pre_huge.extend_from_slice(b"PRE_READY_HUGE:");
        pre_huge.resize(MAX_RUNTIME_LOG_LINE_BYTES + 32 * 1024, b'P');
        pre_huge.push(b'\n');
        writer
            .write_all(&pre_huge)
            .await
            .expect("write pre-ready huge line");
        writer
            .write_all(b"pre-ready-non-utf8:\x80\xff\n")
            .await
            .expect("write pre-ready non-utf8 line");
        writer
            .write_all(
                b"{\"event\":\"leaf.ready\",\"gateway\":{\"url\":\"http://127.0.0.1:17820\"}}\n",
            )
            .await
            .expect("write leaf.ready line");

        // Post-ready oversized (>256 KiB) + non-UTF-8 + normal trailing line
        let mut post_huge = Vec::with_capacity(MAX_RUNTIME_LOG_LINE_BYTES + 48 * 1024 + 1);
        post_huge.extend_from_slice(b"POST_READY_HUGE:");
        post_huge.resize(MAX_RUNTIME_LOG_LINE_BYTES + 48 * 1024, b'S');
        post_huge.push(b'\n');
        writer
            .write_all(&post_huge)
            .await
            .expect("write post-ready huge line");
        writer
            .write_all(b"post-ready-non-utf8:\xf0\x28\x8c\x28\n")
            .await
            .expect("write post-ready non-utf8 line");
        writer
            .write_all(b"stdout-normal-after-oversized\n")
            .await
            .expect("write post-ready normal line");
        writer.shutdown().await.expect("close stdout writer");
    });

    let ready_url = wait_for_local_runtime_ready_line(
        &mut stdout_reader,
        None,
        &log_path,
        &recent_stderr,
        Instant::now() + Duration::from_secs(5),
        &mut shutdown_rx,
    )
    .await
    .expect("should not be cancelled by shutdown")
    .expect("leaf.ready must succeed after oversized and non-utf8 startup lines");
    assert_eq!(ready_url, "http://127.0.0.1:17820");

    // Continue post-ready draining until genuine EOF using the same reader instance.
    let mut poll_tick = tokio::time::interval(Duration::from_millis(10));
    poll_tick.tick().await;
    let mut post_lines = Vec::new();
    timeout(Duration::from_secs(5), async {
        loop {
            tokio::select! {
                line_res = stdout_reader.next_line() => {
                    match line_res.expect("stdout drain must not error on oversized/non-utf8") {
                        Some(line) => {
                            let formatted = line.format_for_log();
                            if !formatted.is_empty() {
                                ensure_log_dir_and_append(&log_path, &format!("[stdout] {formatted}"));
                                post_lines.push(formatted);
                            }
                        }
                        None => break,
                    }
                }
                _ = poll_tick.tick() => {}
            }
        }
    })
    .await
    .expect("post-ready stdout drain timed out");

    producer.await.expect("producer task panicked");

    assert_eq!(post_lines.len(), 3);
    assert!(post_lines[0].starts_with("POST_READY_HUGE:"));
    assert!(post_lines[0].ends_with("...[truncated 49152 bytes]"));
    assert!(post_lines[1].starts_with("post-ready-non-utf8:"));
    assert!(post_lines[1].contains('\u{FFFD}'));
    assert_eq!(post_lines[2], "stdout-normal-after-oversized");

    let log_content = std::fs::read_to_string(&log_path).expect("read stdout log");
    assert!(log_content.contains("[stdout] PRE_READY_HUGE:"));
    assert!(log_content.contains("...[truncated 32768 bytes]"));
    assert!(log_content.contains("[stdout] pre-ready-non-utf8:\u{FFFD}\u{FFFD}"));
    assert!(log_content.contains("[stdout] stdout-normal-after-oversized"));

    let _ = std::fs::remove_dir_all(&base);
}

#[cfg(unix)]
#[tokio::test]
async fn real_unix_pipe_stderr_drainer_prevents_epipe_and_deadlock() {
    use tokio::io::AsyncWriteExt;

    let base =
        std::env::temp_dir().join(format!("leaf-rust-unix-pipe-drain-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let log_path = base.join("local-runtime.log");
    let recent_stderr: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));

    let (mut tx, rx) = tokio::net::unix::pipe::pipe().expect("create unix pipe");
    let drain_log_path = log_path.clone();
    let drain_ring = Arc::clone(&recent_stderr);
    let drain_task = tokio::spawn(async move {
        drain_runtime_stderr(rx, &drain_log_path, &drain_ring, MAX_RUNTIME_LOG_LINE_BYTES).await;
    });

    // Write >1 MiB across an oversized line + invalid UTF-8 + subsequent normal log line;
    // exceeds the OS pipe buffer (~64 KiB) many times over, proving continuous draining.
    let mut huge = vec![b'X'; MAX_RUNTIME_LOG_LINE_BYTES * 3 + 123];
    huge.push(b'\n');

    timeout(Duration::from_secs(5), async {
        tx.write_all(&huge)
            .await
            .expect("unix pipe write huge line");
        tx.write_all(b"raw:\xc3\x28:end\n")
            .await
            .expect("unix pipe write invalid utf8");
        tx.write_all(b"unix-pipe-still-open-and-drained\n")
            .await
            .expect("unix pipe write trailing normal line");
        drop(tx);
    })
    .await
    .expect("unix pipe writer timed out (pipe deadlock)");

    timeout(Duration::from_secs(5), drain_task)
        .await
        .expect("unix pipe drainer timed out")
        .expect("unix pipe drainer panicked");

    let ring = recent_stderr.lock().unwrap().clone();
    assert_eq!(ring.len(), 3);
    assert!(ring[0].ends_with(&format!(
        "...[truncated {} bytes]",
        MAX_RUNTIME_LOG_LINE_BYTES * 2 + 123
    )));
    assert_eq!(ring[1], "raw:\u{FFFD}(:end");
    assert_eq!(ring[2], "unix-pipe-still-open-and-drained");

    let _ = std::fs::remove_dir_all(&base);
}
