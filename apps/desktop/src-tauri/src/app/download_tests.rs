use super::*;

#[test]
fn download_uses_only_suggested_basename_and_persists_utf8() {
    assert_eq!(
        super::download_name(r"../folder\inbox:42.txt"),
        "inbox_42.txt"
    );
    assert_eq!(super::download_name(".."), "download.txt");
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("导出.json");
    let text = r#"{"data":"你好"}"#;
    super::save_download(&path, text).unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
    super::save_download(&path, "replacement").unwrap();
    assert_eq!(std::fs::read_to_string(path).unwrap(), "replacement");
}

#[test]
fn fallback_reserves_private_paths_and_ignores_duplicate_cancellation() {
    let mut staging = super::WebviewDownloads::new();
    let key = (
        "main".to_owned(),
        Url::parse("https://example.org/one").unwrap(),
    );
    let (staged, _) = staging.reserve(key.clone(), "../outside".into()).unwrap();
    let root = staging.directory.as_ref().unwrap().path();
    assert_eq!(staged.parent(), Some(root));
    assert_ne!(staged.file_name().unwrap(), "outside");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(root.metadata().unwrap().permissions().mode() & 0o077, 0);
    }
    assert!(!staged.exists());
    std::fs::write(&staged, [0, 255, 128]).unwrap();
    let (other, _) = staging.reserve(key.clone(), "dup".into()).unwrap();
    assert_ne!(staged, other);
    std::fs::write(&other, b"other").unwrap();
    assert!(staging.reserve(key.clone(), "over limit".into()).is_none());
    assert!(staging.finish(&key, None, false).is_empty());
    let uri = Url::from_file_path(&other).unwrap();
    let (completed, ok) = staging
        .finish(&key, Some(uri.as_str().as_ref()), true)
        .pop()
        .unwrap();
    assert!(ok);
    assert_eq!(completed.suggested, "dup");
    assert_eq!(std::fs::read(&completed.source).unwrap(), b"other");
    drop(completed);
    assert!(!other.exists());
    assert!(staging.finish(&key, Some(&other), true).is_empty());
    let source = staging
        .finish(&key, Some(&staged), true)
        .pop()
        .unwrap()
        .0
        .source;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("copy");
    super::persist_staged_download(source, path.clone()).unwrap();
    assert_eq!(std::fs::read(path).unwrap(), [0, 255, 128]);
    assert!(!staged.exists());
    let (next, _) = staging.reserve(key.clone(), "again".into()).unwrap();
    assert_ne!(next, staged);
    std::fs::write(&next, b"partial").unwrap();
    drop(staging.finish(&key, None, false));
    assert!(!next.exists());
}

#[test]
fn pathless_downloads_never_consume_an_inflight_sibling() {
    let mut staging = super::WebviewDownloads::new();
    let key = (
        "main".to_owned(),
        Url::parse("https://example.org/shared").unwrap(),
    );
    let (a, _) = staging.reserve(key.clone(), "a".into()).unwrap();
    let (b, _) = staging.reserve(key.clone(), "b".into()).unwrap();
    std::fs::write(&b, b"complete").unwrap();
    assert!(staging.finish(&key, None, true).is_empty());
    assert!(b.exists());
    std::fs::write(&a, b"complete").unwrap();
    let done = staging.finish(&key, None, true);
    assert_eq!(done.len(), 2);
    assert!(done.iter().all(|(_, ok)| *ok));
    drop(done);
    assert!(!a.exists() && !b.exists());

    let (a, _) = staging.reserve(key.clone(), "a".into()).unwrap();
    let (_b, _) = staging.reserve(key.clone(), "b".into()).unwrap();
    std::fs::write(&a, b"complete").unwrap();
    assert!(staging.finish(&key, None, false).is_empty());
    assert!(a.exists());
    let done = staging.finish(&key, Some(&a), true);
    assert_eq!(done.len(), 2);
    assert_eq!(done[0].0.suggested, "a");
    assert!(done[0].1);
    assert!(!done[1].1);
}

#[test]
fn binary_download_only_publishes_complete_byte_chunks_and_discards_abandoned_streams() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("file.bin");
    std::fs::write(&path, b"existing").unwrap();
    let streams = super::DownloadStreams::default();
    streams.begin("id".into(), path.clone(), true).unwrap();
    assert!(streams.begin("id".into(), path.clone(), true).is_err());
    assert!(streams.advance("other", "finish", None, None).is_err());
    assert!(streams
        .advance("id", "append", Some("text".into()), None)
        .is_err());
    assert!(streams
        .advance("id", "append", None, Some(vec![0; 65537]))
        .is_err());
    streams
        .advance("id", "append", None, Some(vec![0, 255]))
        .unwrap();
    streams
        .advance("id", "append", None, Some(vec![128]))
        .unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), b"existing");
    let saved = streams.advance("id", "finish", None, None).unwrap();
    assert_eq!(saved.as_ref(), Some(&path));
    assert_eq!(std::fs::read(&path).unwrap(), [0, 255, 128]);

    streams.begin("next".into(), path.clone(), true).unwrap();
    streams
        .advance("next", "append", None, Some(vec![1]))
        .unwrap();
    streams.begin("backup".into(), path.clone(), false).unwrap();
    streams.advance("backup", "abort", None, None).unwrap();
    assert!(streams.advance("backup", "finish", None, None).is_err());
    let partial = streams.active.lock().unwrap()["next"]
        .file
        .path()
        .to_owned();
    drop(streams);
    assert!(!partial.exists());
    assert_eq!(std::fs::read(&path).unwrap(), [0, 255, 128]);
}

#[test]
fn streamed_backup_only_replaces_destination_on_completion() {
    use std::io::Write;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("backup.json");
    std::fs::write(&path, "original").unwrap();
    let begin = || super::PendingDownload::new(path.clone(), false).unwrap();
    let mut cancelled = begin();
    cancelled.file.write_all(b"partial").unwrap();
    drop(cancelled);
    let mut saved = begin();
    saved.file.write_all("测试".as_bytes()).unwrap();
    saved.file.write_all(b"123").unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "original");
    saved.complete().unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "测试123");
}

#[test]
fn webview_downloads_caps_window_destroy_cleanup_and_explicit_tempdir_teardown() {
    assert_eq!(
        super::EXIT_FALLBACK_PROCESS_EXIT_WAIT_MS,
        EXIT_SHUTDOWN_MAX_BLOCK_MS + 1_000
    );

    let mut downloads = super::WebviewDownloads::new();
    let temp_root = downloads.directory.as_ref().unwrap().path().to_path_buf();
    assert!(temp_root.is_dir());

    // Per-window cap = 2, global cap = 3, max staged bytes = 16
    let (p_v1, _) = downloads
        .reserve_with_limits(
            (
                "viewer-1".into(),
                Url::parse("https://example.org/a.bin").unwrap(),
            ),
            "a.bin".into(),
            2,
            3,
            16,
        )
        .expect("viewer-1 slot 1");
    let (p_v2, _) = downloads
        .reserve_with_limits(
            (
                "viewer-1".into(),
                Url::parse("https://example.org/b.bin").unwrap(),
            ),
            "b.bin".into(),
            2,
            3,
            16,
        )
        .expect("viewer-1 slot 2");
    std::fs::write(&p_v1, b"1234").unwrap();
    std::fs::write(&p_v2, b"5678").unwrap();
    // Exceeds per-window cap (2)
    assert!(downloads
        .reserve_with_limits(
            (
                "viewer-1".into(),
                Url::parse("https://example.org/c.bin").unwrap()
            ),
            "c.bin".into(),
            2,
            3,
            16,
        )
        .is_none());
    // Oversized data: URL rejected before staging
    assert!(downloads
        .reserve_with_limits(
            (
                "main".into(),
                Url::parse("data:text/plain,0123456789abcdef0123456789").unwrap()
            ),
            "big.txt".into(),
            2,
            3,
            16,
        )
        .is_none());
    let (p_main, _) = downloads
        .reserve_with_limits(
            (
                "main".into(),
                Url::parse("https://example.org/m.bin").unwrap(),
            ),
            "m.bin".into(),
            2,
            3,
            16,
        )
        .expect("main slot 1 (global 3/3)");
    std::fs::write(&p_main, b"abcd").unwrap();
    // Exceeds global cap (3)
    assert!(downloads
        .reserve_with_limits(
            (
                "viewer-2".into(),
                Url::parse("https://example.org/d.bin").unwrap()
            ),
            "d.bin".into(),
            2,
            3,
            16,
        )
        .is_none());

    // Closing viewer-1 cleans up ONLY viewer-1 staged entries & unlinks their temp files
    assert_eq!(downloads.remove_for_window("viewer-1"), 2);
    assert!(!p_v1.exists() && !p_v2.exists());
    assert!(p_main.exists());

    // Oversized staged file is rejected by persist_staged_download_bounded and unlinked
    let finished_main = downloads
        .finish(
            &(
                "main".into(),
                Url::parse("https://example.org/m.bin").unwrap(),
            ),
            None,
            true,
        )
        .pop()
        .unwrap()
        .0;
    let out_dir = tempfile::tempdir().unwrap();
    let dest = out_dir.path().join("too-big.bin");
    assert!(super::persist_staged_download_bounded(finished_main.source, dest.clone(), 2).is_err());
    assert!(!dest.exists());
    assert!(!p_main.exists());

    // Explicit exit cleanup deletes active files AND removes /tmp/leaf-download-* before std::process::exit(0)
    let (p_exit, _) = downloads
        .reserve_with_limits(
            (
                "main".into(),
                Url::parse("https://example.org/exit.bin").unwrap(),
            ),
            "exit.bin".into(),
            2,
            3,
            1024,
        )
        .unwrap();
    std::fs::write(&p_exit, b"exit").unwrap();
    downloads.clear_all_and_cleanup_dir();
    assert!(!p_exit.exists());
    assert!(!temp_root.exists());
}
