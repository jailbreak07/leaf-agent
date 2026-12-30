use super::*;

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn login_shell_probe_captures_completed_output() {
    let mut command = std::process::Command::new("/bin/sh");
    command.env_clear().args([
        "-c",
        "printf '__LEAF_HOST_ENV_START__\\0PATH=/usr/bin:/bin\\0__LEAF_HOST_ENV_END__\\0'; printf 'shell noise' >&2",
    ]);
    let parsed = super::read_login_shell_env_output(&mut command, Duration::from_millis(250))
        .expect("a completed shell must preserve its environment output");
    assert_eq!(
        parsed.get("PATH").map(String::as_str),
        Some("/usr/bin:/bin")
    );
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn login_shell_probe_exits_immediately_after_early_shell_exit() {
    let timeout = Duration::from_millis(250);
    let mut fastest = timeout;
    // Take the best of three to tolerate a scheduling stall on a busy CI host.
    for _ in 0..3 {
        let mut command = std::process::Command::new("/bin/sh");
        command
            .env_clear()
            .args(["-c", "printf 'PATH=/usr/bin\\n'; exit 0"]);
        let started = std::time::Instant::now();
        assert!(super::read_login_shell_env_output(&mut command, timeout).is_none());
        fastest = fastest.min(started.elapsed());
    }
    assert!(
        fastest < Duration::from_millis(30),
        "early exit took {fastest:?}"
    );
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn login_shell_probe_rejects_partial_frames_even_with_inherited_stdout() {
    for script in [
        "/bin/sleep 1 & printf '__LEAF_HOST_ENV_START__\\0PATH=/usr/bin\\0'",
        "printf '\\0__LEAF_HOST_ENV_END__\\0'",
    ] {
        let mut command = std::process::Command::new("/bin/sh");
        command.env_clear().args(["-c", script]);
        let started = std::time::Instant::now();
        let timeout = Duration::from_millis(250);
        assert!(super::read_login_shell_env_output(&mut command, timeout).is_none());
        assert!(started.elapsed() < Duration::from_millis(200));
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn login_shell_probe_still_bounds_running_profiles() {
    let mut command = std::process::Command::new("/bin/sh");
    command.env_clear().args(["-c", "exec /bin/sleep 5"]);
    let started = std::time::Instant::now();
    let timeout = Duration::from_millis(250);
    assert!(super::read_login_shell_env_output(&mut command, timeout).is_none());
    let elapsed = started.elapsed();
    assert!(
        elapsed >= timeout,
        "probe timeout was shortened: {elapsed:?}"
    );
    assert!(
        elapsed < Duration::from_secs(1),
        "probe exceeded its bound: {elapsed:?}"
    );
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn login_shell_probe_allows_cleanup_before_forced_exit() {
    let dir = tempfile::tempdir().unwrap();
    let mut command = std::process::Command::new("/bin/sh");
    command.env_clear().current_dir(dir.path()).args([
        "-c",
        "trap ': > cleaned; exit 0' TERM; while :; do /bin/sleep 1; done",
    ]);
    let timeout = Duration::from_millis(250);
    assert!(super::read_login_shell_env_output(&mut command, timeout).is_none());
    assert!(dir.path().join("cleaned").exists());
}

#[test]
fn parses_framed_gui_login_shell_env_allowlist_and_merges_posix_path() {
    let raw = b"banner noise\n__LEAF_HOST_ENV_START__\0PATH=/opt/homebrew/bin:/usr/bin\0SSH_AUTH_SOCK=/tmp/agent.sock\0LEAF_KERNEL_SOCK=/tmp/other.sock\0OTHER_SOCK=/tmp/other.sock\0XDG_DATA_HOME=/Users/dev/.local/share\0XDG_CACHE_HOME=/Users/dev/.cache\0LEAF_WORKTREE_BASE_DIR=/Users/dev/wt\0OPENAI_API_KEY=fixture-value\0GITHUB_TOKEN=fixture-token\0__LEAF_HOST_ENV_END__\0";
    let parsed = super::parse_framed_login_shell_env(raw).expect("valid shell frame");
    assert_eq!(
        parsed.get("SSH_AUTH_SOCK").map(String::as_str),
        Some("/tmp/agent.sock")
    );
    assert!(!parsed.contains_key("LEAF_KERNEL_SOCK"));
    assert!(!parsed.contains_key("OTHER_SOCK"));
    assert_eq!(
        parsed.get("PATH").map(String::as_str),
        Some("/opt/homebrew/bin:/usr/bin")
    );
    assert_eq!(
        parsed.get("XDG_DATA_HOME").map(String::as_str),
        Some("/Users/dev/.local/share")
    );
    assert_eq!(
        parsed.get("XDG_CACHE_HOME").map(String::as_str),
        Some("/Users/dev/.cache")
    );
    assert_eq!(
        parsed.get("LEAF_WORKTREE_BASE_DIR").map(String::as_str),
        Some("/Users/dev/wt")
    );
    assert_eq!(
        parsed.get("OPENAI_API_KEY").map(String::as_str),
        Some("fixture-value")
    );
    assert_eq!(
        parsed.get("GITHUB_TOKEN").map(String::as_str),
        Some("fixture-token")
    );

    assert_eq!(
        super::merge_posix_path_values("/opt/homebrew/bin:/usr/bin/", Some("/usr/bin:/bin")),
        "/opt/homebrew/bin:/usr/bin/:/bin"
    );
}

#[test]
fn nul_framed_gui_login_shell_env_preserves_multiline_values_and_filters_session_keys() {
    let raw = b"__LEAF_HOST_ENV_START__\0CERT=first line\nsecond=line\0PWD=/tmp/profile\0CLAUDE_CODE_ENTRYPOINT=1\0BASH_FUNC_foo%%=() { echo nope; }\0VSCODE_PID=42\0KEEP=value\0__LEAF_HOST_ENV_END__\0";
    let parsed = super::parse_framed_login_shell_env(raw).expect("valid shell frame");
    assert_eq!(
        parsed.get("CERT").map(String::as_str),
        Some("first line\nsecond=line")
    );
    assert_eq!(parsed.get("KEEP").map(String::as_str), Some("value"));
    assert!(!parsed.contains_key("PWD"));
    assert!(!parsed.contains_key("CLAUDE_CODE_ENTRYPOINT"));
    assert!(!parsed.contains_key("BASH_FUNC_foo%%"));
    assert!(!parsed.contains_key("VSCODE_PID"));
}
