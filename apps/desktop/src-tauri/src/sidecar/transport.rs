use super::*;

#[cfg(unix)]
pub(crate) fn verify_unix_socket_parent_safe(socket_path: &Path) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt;

    let parent = socket_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "socket path has no parent directory".to_string())?;
    let meta = std::fs::symlink_metadata(parent)
        .map_err(|e| format!("cannot stat socket parent directory ({e})"))?;
    if meta.file_type().is_symlink() {
        return Err("refusing symlinked socket parent directory".to_string());
    }
    if !meta.is_dir() {
        return Err("socket parent path is not a directory".to_string());
    }
    let expected_uid = current_euid();
    if meta.uid() != expected_uid {
        return Err(format!(
            "socket parent directory UID {} does not match current user UID {}",
            meta.uid(),
            expected_uid
        ));
    }
    if (meta.mode() & 0o077) != 0 {
        return Err(format!(
            "socket parent directory must be mode 0700 (got 0o{:o})",
            meta.mode() & 0o7777
        ));
    }
    Ok(())
}

#[cfg(unix)]
fn verify_unix_socket_safe(path: &str) -> Result<(), String> {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};

    verify_unix_socket_parent_safe(Path::new(path))?;
    let meta = std::fs::symlink_metadata(path)
        .map_err(|e| format!("cannot stat sidecar IPC socket ({e})"))?;
    if meta.file_type().is_symlink() || !meta.file_type().is_socket() {
        return Err("refusing symlink or non-socket desktop sidecar IPC endpoint".to_string());
    }
    let expected_uid = current_euid();
    if meta.uid() != expected_uid {
        return Err(format!(
            "sidecar IPC socket UID {} does not match current user UID {}",
            meta.uid(),
            expected_uid
        ));
    }
    if (meta.mode() & 0o077) != 0 {
        return Err(format!(
            "sidecar IPC socket must be mode 0600 (got 0o{:o})",
            meta.mode() & 0o777
        ));
    }
    Ok(())
}

#[cfg(unix)]
pub(crate) fn verify_unix_peer_uid(
    stream: &tokio::net::UnixStream,
    label: &str,
) -> Result<(), String> {
    let cred = stream
        .peer_cred()
        .map_err(|e| format!("failed to read {label} peer credentials ({e})"))?;
    let expected_uid = current_euid();
    if cred.uid() != expected_uid {
        return Err(format!(
            "{label} peer UID {} does not match current user UID {}",
            cred.uid(),
            expected_uid
        ));
    }
    Ok(())
}

#[cfg(unix)]
pub(crate) fn verify_unix_peer_pid(
    stream: &tokio::net::UnixStream,
    expected_server_pid: Option<u32>,
    label: &str,
) -> Result<(), String> {
    let Some(expected_pid) = expected_server_pid else {
        return Ok(());
    };
    let cred = stream
        .peer_cred()
        .map_err(|e| format!("failed to read {label} peer credentials ({e})"))?;
    let actual_pid = cred.pid().ok_or_else(|| {
        format!("{label} peer PID unavailable while expecting spawned child PID {expected_pid}")
    })?;
    if actual_pid <= 0 || u32::try_from(actual_pid).ok() != Some(expected_pid) {
        return Err(format!(
            "{label} peer PID {actual_pid} does not match spawned child PID {expected_pid}"
        ));
    }
    Ok(())
}

/// Performs the first-frame JSON-RPC 2.0 `sidecar.auth` handshake on a newly connected sidecar
/// IPC stream using the per-boot cryptographic random token. Fails closed on timeout, disconnect,
/// error response, mismatched request ID, or missing `result.authenticated == true`.
pub(crate) async fn authenticate_sidecar_ipc_stream<R, W>(
    reader: &mut R,
    writer: &mut W,
    auth_token: &str,
) -> Result<(), String>
where
    R: AsyncBufRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    let token = auth_token.trim();
    if token.is_empty() {
        return Err("refusing sidecar IPC auth handshake with empty token".to_string());
    }
    const AUTH_REQ_ID: &str = "tauri-auth-0";
    let mut frame = serde_json::to_string(&json!({
        "jsonrpc": "2.0",
        "id": AUTH_REQ_ID,
        "method": SIDECAR_AUTH_METHOD,
        "params": { "token": token },
    }))
    .map_err(|e| format!("failed to serialize sidecar auth frame: {e}"))?;
    frame.push('\n');

    timeout(Duration::from_millis(CONNECT_WAIT_TIMEOUT_MS), async {
        writer
            .write_all(frame.as_bytes())
            .await
            .map_err(|e| format!("failed to send sidecar auth frame: {e}"))?;
        writer
            .flush()
            .await
            .map_err(|e| format!("failed to flush sidecar auth frame: {e}"))?;
        let line = read_bounded_line(reader, MAX_IPC_LINE_BYTES)
            .await?
            .ok_or_else(|| "sidecar closed IPC stream during auth handshake".to_string())?;
        let parsed: Value = serde_json::from_str(line.trim())
            .map_err(|e| format!("invalid sidecar auth response JSON: {e}"))?;
        if parsed.get("id").and_then(Value::as_str) != Some(AUTH_REQ_ID) {
            return Err("sidecar auth response id mismatch".to_string());
        }
        if let Some(err_obj) = parsed.get("error") {
            let msg = err_obj
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("unauthorized");
            return Err(format!("sidecar rejected IPC auth token: {msg}"));
        }
        if parsed
            .pointer("/result/authenticated")
            .and_then(Value::as_bool)
            != Some(true)
        {
            return Err("sidecar auth response missing result.authenticated=true".to_string());
        }
        Ok(())
    })
    .await
    .map_err(|_| "timed out waiting for sidecar IPC auth handshake".to_string())?
}

#[cfg(unix)]
pub(super) async fn connect_local_ipc(
    endpoint: &SidecarEndpoint,
    expected_server_pid: Option<u32>,
) -> Result<
    (
        BufReader<tokio::io::ReadHalf<tokio::net::UnixStream>>,
        tokio::io::WriteHalf<tokio::net::UnixStream>,
    ),
    String,
> {
    if endpoint.kind != SidecarEndpointKind::UnixSocket {
        return Err(format!(
            "refusing non-Unix IPC endpoint on Unix host: {}",
            endpoint.address
        ));
    }
    verify_unix_socket_safe(&endpoint.address)?;
    let stream = tokio::net::UnixStream::connect(&endpoint.address)
        .await
        .map_err(|e| e.to_string())?;
    verify_unix_peer_uid(&stream, "sidecar IPC")?;
    verify_unix_peer_pid(&stream, expected_server_pid, "sidecar IPC")?;
    let (read_half, write_half) = tokio::io::split(stream);
    Ok((BufReader::new(read_half), write_half))
}

#[cfg(windows)]
pub(super) async fn connect_local_ipc(
    endpoint: &SidecarEndpoint,
    expected_server_pid: Option<u32>,
) -> Result<
    (
        BufReader<tokio::io::ReadHalf<tokio::net::windows::named_pipe::NamedPipeClient>>,
        tokio::io::WriteHalf<tokio::net::windows::named_pipe::NamedPipeClient>,
    ),
    String,
> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{SECURITY_ANONYMOUS, SECURITY_SQOS_PRESENT};

    if endpoint.kind != SidecarEndpointKind::WindowsNamedPipe {
        return Err(format!(
            "refusing non-Named-Pipe IPC endpoint on Windows host: {}",
            endpoint.address
        ));
    }
    let validated = validate_windows_named_pipe(&endpoint.address)?;
    let client = tokio::net::windows::named_pipe::ClientOptions::new()
        .security_qos_flags(SECURITY_SQOS_PRESENT | SECURITY_ANONYMOUS)
        .open(&validated)
        .map_err(|e| e.to_string())?;
    crate::platform_windows::verify_named_pipe_server_identity(
        client.as_raw_handle(),
        expected_server_pid,
    )?;
    let (read_half, write_half) = tokio::io::split(client);
    Ok((BufReader::new(read_half), write_half))
}

#[cfg(all(test, unix))]
pub(crate) fn write_fake_node_script(path: &Path, body: &str, executable: bool) {
    use std::os::unix::fs::PermissionsExt;

    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    // A concurrent spawn can inherit even a CLOEXEC writer until exec, making
    // Linux reject the probe with ETXTBSY. Only the child opens the script for
    // writing, and we wait for it to exit before exposing the executable.
    let status = std::process::Command::new("/bin/sh")
        .args(["-c", r#"printf '%s' "$1" > "$2""#, "write-fake-node"])
        .arg(body)
        .arg(path)
        .status()
        .expect("start fake Node script writer");
    assert!(status.success(), "failed to write {path:?}: {status}");
    let mode = if executable { 0o755 } else { 0o644 };
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
}
