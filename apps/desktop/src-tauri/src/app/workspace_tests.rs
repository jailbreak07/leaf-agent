use super::*;

#[test]
fn strips_windows_verbatim_drive_and_unc_prefixes_when_safe() {
    assert_eq!(
        strip_windows_verbatim_prefix(PathBuf::from(r"\\?\C:\Program Files\Leaf Agent\resources")),
        PathBuf::from(r"C:\Program Files\Leaf Agent\resources")
    );
    assert_eq!(
        strip_windows_verbatim_prefix(PathBuf::from(r"\\?\UNC\fileserver\share\Leaf Agent")),
        PathBuf::from(r"\\fileserver\share\Leaf Agent")
    );
    assert_eq!(
        strip_windows_verbatim_prefix(PathBuf::from(r"\\?\unc\nas\apps\leaf")),
        PathBuf::from(r"\\nas\apps\leaf")
    );
}

#[test]
fn windows_verbatim_prefix_counts_utf16_units_including_the_terminator() {
    for (prefix, standard) in [
        (r"\\?\C:\", r"C:\"),
        (r"\\?\UNC\主机\共享\", r"\\主机\共享\"),
    ] {
        for len in [100, 259, 260] {
            // Start with a multibyte character immediately after the drive.
            // The last character occupies two UTF-16 units.
            let name = "叶".repeat(len - standard.encode_utf16().count() - 2) + "🌿";
            let verbatim = PathBuf::from(format!("{prefix}{name}"));
            let normal = PathBuf::from(format!("{standard}{name}"));
            assert_eq!(
                strip_windows_verbatim_prefix(verbatim.clone()),
                if len < 260 { normal } else { verbatim }
            );
        }
    }
}

#[test]
fn preserves_long_verbatim_paths_and_posix_paths() {
    let long_path = format!(r"\\?\C:\{}\resources", "a".repeat(260));
    assert_eq!(
        strip_windows_verbatim_prefix(PathBuf::from(&long_path)),
        PathBuf::from(&long_path)
    );
    let posix = PathBuf::from("/Applications/Leaf Agent.app/Contents/Resources");
    assert_eq!(strip_windows_verbatim_prefix(posix.clone()), posix);
}

#[test]
fn native_folder_picker_path_validation_and_linux_session_guards() {
    assert!(!has_linux_graphical_session_env(None, None));
    assert!(!has_linux_graphical_session_env(Some("   "), Some("")));
    assert!(has_linux_graphical_session_env(Some(":0"), None));
    assert!(has_linux_graphical_session_env(None, Some("wayland-0")));

    assert_eq!(
        normalize_picked_workspace_path_str("/Users/ada/workspace/").unwrap(),
        "/Users/ada/workspace"
    );
    assert_eq!(normalize_picked_workspace_path_str("/").unwrap(), "/");
    assert_eq!(
        normalize_picked_workspace_path_str(r"c:\Users\Ada\workspace\").unwrap(),
        r"C:\Users\Ada\workspace"
    );
    assert_eq!(normalize_picked_workspace_path_str(r"c:\").unwrap(), r"C:\");
    assert!(normalize_picked_workspace_path_str("   ").is_err());
    assert!(normalize_picked_workspace_path_str("/tmp/bad\npath").is_err());

    let tmp = tempfile::tempdir().expect("create tempdir");
    let picked = validate_picked_workspace_directory(tmp.path()).expect("valid directory");
    assert!(!picked.is_empty());

    let missing = tmp.path().join("does-not-exist");
    let missing_err = validate_picked_workspace_directory(&missing).unwrap_err();
    assert_eq!(missing_err.code, "fail_closed");

    let file_path = tmp.path().join("not-a-dir.txt");
    std::fs::write(&file_path, "hello").expect("write test file");
    let file_err = validate_picked_workspace_directory(&file_path).unwrap_err();
    assert_eq!(file_err.code, "fail_closed");
}

#[test]
fn release_pick_dir_override_is_disabled_outside_dev() {
    assert_eq!(
        super::resolve_explicit_pick_dir_override_for(false, Some("/tmp/preset-dir")),
        None
    );
    assert_eq!(
        super::resolve_explicit_pick_dir_override_for(true, Some("  /tmp/dev-dir  ")),
        Some(PathBuf::from("/tmp/dev-dir"))
    );
    assert_eq!(
        super::resolve_explicit_pick_dir_override_for(true, Some("   ")),
        None
    );
}
