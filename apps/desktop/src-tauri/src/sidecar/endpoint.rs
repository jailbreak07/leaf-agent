use super::*;

pub fn resolve_sidecar_stderr_log_path(data_dir: &Path) -> PathBuf {
    data_dir.join("logs").join(SIDECAR_STDERR_LOG_FILENAME)
}

/// Returns the JSON-RPC timeout budget in milliseconds for a sidecar method.
pub fn rpc_timeout_ms_for_method(method: &str) -> u64 {
    match method {
        "leaf_desktop_panic_stop" => PANIC_RPC_TIMEOUT_MS,
        "sidecar.window_close_requested"
        | "sidecar.update_begin_drain"
        | "sidecar.update_cancel_drain" => QUIT_STATUS_POLL_TIMEOUT_MS,
        _ => DEFAULT_RPC_TIMEOUT_MS,
    }
}

pub(crate) fn connect_wait_timeout_ms_for_method(method: &str) -> u64 {
    match method {
        "leaf_desktop_panic_stop" => PANIC_CONNECT_WAIT_TIMEOUT_MS,
        // Use an existing connection, but never queue a stale close or drain RPC on reconnect.
        "sidecar.window_close_requested"
        | "sidecar.update_begin_drain"
        | "sidecar.update_cancel_drain" => 0,
        _ => CONNECT_WAIT_TIMEOUT_MS,
    }
}

/// Serializable IPC error returned from Tauri commands; matches `toHostBridgeError` in `@leaf/console`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HostBridgeRpcError {
    pub code: String,
    pub message: String,
}

impl HostBridgeRpcError {
    pub fn unavailable(message: impl Into<String>) -> Self {
        Self {
            code: "unavailable".to_string(),
            message: message.into(),
        }
    }

    pub fn fail_closed(message: impl Into<String>) -> Self {
        Self {
            code: "fail_closed".to_string(),
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SidecarEndpointKind {
    UnixSocket,
    WindowsNamedPipe,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SidecarEndpoint {
    pub kind: SidecarEndpointKind,
    pub address: String,
}

pub(crate) fn sha256_hex_16(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(16);
    for b in &digest[..8] {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn is_windows_named_pipe(endpoint: &str) -> bool {
    endpoint.starts_with(r"\\.\pipe\") || endpoint.starts_with("//./pipe/")
}

fn normalize_windows_named_pipe(endpoint: &str) -> String {
    if let Some(rest) = endpoint.strip_prefix("//./pipe/") {
        format!(r"\\.\pipe\{rest}")
    } else {
        endpoint.to_string()
    }
}

/// Validates a Windows Named Pipe address identically to `validateWindowsNamedPipeAddress` in
/// `apps/desktop/src/ipc-endpoint.ts` (`\\.\pipe\<name>`, 1..=128 `[A-Za-z0-9._-]`, no `..`).
pub fn validate_windows_named_pipe(endpoint: &str) -> Result<String, String> {
    let normalized = normalize_windows_named_pipe(endpoint.trim());
    let Some(pipe_name) = normalized.strip_prefix(r"\\.\pipe\") else {
        return Err("Invalid Windows Named Pipe prefix".to_string());
    };
    if pipe_name.is_empty()
        || pipe_name.len() > 128
        || pipe_name.contains("..")
        || !pipe_name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err("Unsafe or malformed Windows Named Pipe name".to_string());
    }
    Ok(normalized)
}

/// Fills `buf` with cryptographically secure random bytes from the host OS CSPRNG
/// (`/dev/urandom` on Unix, CNG `BCryptGenRandom` on Windows) without external crates.
fn fill_os_random_bytes(buf: &mut [u8]) -> Result<(), String> {
    if buf.is_empty() {
        return Ok(());
    }
    #[cfg(unix)]
    {
        use std::io::Read;
        let mut urandom = std::fs::File::open("/dev/urandom")
            .map_err(|e| format!("failed to open /dev/urandom: {e}"))?;
        urandom
            .read_exact(buf)
            .map_err(|e| format!("failed to read /dev/urandom: {e}"))?;
        Ok(())
    }
    #[cfg(windows)]
    {
        #[link(name = "bcrypt")]
        extern "system" {
            fn BCryptGenRandom(
                h_algorithm: *mut core::ffi::c_void,
                pb_buffer: *mut u8,
                cb_buffer: u32,
                dw_flags: u32,
            ) -> i32;
        }
        const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
        let len = u32::try_from(buf.len())
            .map_err(|_| "random byte request length overflow".to_string())?;
        // SAFETY: `buf` is a valid mutable slice of `len` bytes and `BCRYPT_USE_SYSTEM_PREFERRED_RNG`
        // instructs Windows CNG to use the system-preferred CSPRNG with a null algorithm handle.
        let status = unsafe {
            BCryptGenRandom(
                std::ptr::null_mut(),
                buf.as_mut_ptr(),
                len,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        if status != 0 {
            return Err(format!(
                "BCryptGenRandom failed with NTSTATUS 0x{status:08x}"
            ));
        }
        Ok(())
    }
}

/// Generates `byte_len` cryptographic random bytes encoded as lowercase hex (`2 * byte_len` chars).
pub fn generate_cryptographic_random_hex(byte_len: usize) -> Result<String, String> {
    if byte_len == 0 || byte_len > 256 {
        return Err("random hex byte_len must be within 1..=256".to_string());
    }
    let mut bytes = vec![0u8; byte_len];
    fill_os_random_bytes(&mut bytes)?;
    let mut out = String::with_capacity(byte_len * 2);
    for b in bytes {
        let _ = write!(&mut out, "{b:02x}");
    }
    Ok(out)
}

/// Generates a 256-bit (64 lowercase hex char) cryptographic per-boot Sidecar IPC auth token.
pub fn generate_sidecar_auth_token() -> Result<String, String> {
    generate_cryptographic_random_hex(SIDECAR_AUTH_TOKEN_BYTES)
}

/// Generates a 64-bit (16 lowercase hex char) cryptographic per-boot Windows Named Pipe suffix
/// to prevent deterministic named-pipe squatting by local processes.
pub fn generate_windows_pipe_boot_suffix() -> Result<String, String> {
    generate_cryptographic_random_hex(WINDOWS_PIPE_BOOT_SUFFIX_BYTES)
}

/// Appends a validated per-boot random suffix to a Windows Named Pipe endpoint, ensuring the
/// resulting address remains valid (`<= 128` pipe-name chars, strict charset).
pub fn append_windows_pipe_boot_suffix(
    base_pipe: &str,
    boot_suffix: &str,
) -> Result<String, String> {
    let validated_base = validate_windows_named_pipe(base_pipe)?;
    let suffix = boot_suffix.trim();
    if suffix.len() < 8 || suffix.len() > 64 || !suffix.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err("Invalid Windows Named Pipe per-boot random suffix".to_string());
    }
    let suffixed = format!("{validated_base}-{suffix}");
    validate_windows_named_pipe(&suffixed)
}

/// Compares per-boot Windows sidecar pipes by their stable workspace-derived
/// prefix. The final 64-bit hex component is intentionally random on every
/// launch, so a stale PID record must not be rejected merely because the new
/// desktop process has a different boot suffix.
pub fn windows_sidecar_pipe_matches_workspace(recorded: &str, expected: &str) -> bool {
    let Ok(recorded) = validate_windows_named_pipe(recorded) else {
        return false;
    };
    let Ok(expected) = validate_windows_named_pipe(expected) else {
        return false;
    };
    let stable_prefix = |pipe: &str| -> Option<String> {
        let pipe_name = pipe.strip_prefix(r"\\.\pipe\leaf-desktop-sidecar-")?;
        let (workspace_hash, suffix) = pipe_name.rsplit_once('-')?;
        if workspace_hash.len() != 16
            || !workspace_hash.bytes().all(|byte| byte.is_ascii_hexdigit())
            || suffix.len() != WINDOWS_PIPE_BOOT_SUFFIX_BYTES * 2
            || !suffix.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            return None;
        }
        Some(format!(r"\\.\pipe\leaf-desktop-sidecar-{workspace_hash}").to_ascii_lowercase())
    };
    match (stable_prefix(&recorded), stable_prefix(&expected)) {
        (Some(recorded), Some(expected)) => recorded == expected,
        _ => recorded.eq_ignore_ascii_case(&expected),
    }
}

/// Applies a per-boot random suffix to Windows Named Pipe endpoints (when not explicitly overridden
/// in debug/test), leaving Unix Domain Socket endpoints unchanged.
pub fn resolve_per_boot_sidecar_endpoint(
    base: SidecarEndpoint,
    explicit_override: bool,
    windows_boot_suffix: Option<&str>,
) -> Result<SidecarEndpoint, String> {
    if base.kind == SidecarEndpointKind::WindowsNamedPipe && !explicit_override {
        let suffix = windows_boot_suffix.ok_or_else(|| {
            "missing per-boot random suffix for Windows Named Pipe sidecar endpoint".to_string()
        })?;
        return Ok(SidecarEndpoint {
            kind: SidecarEndpointKind::WindowsNamedPipe,
            address: append_windows_pipe_boot_suffix(&base.address, suffix)?,
        });
    }
    Ok(base)
}

#[cfg(unix)]
pub(crate) fn current_euid() -> u32 {
    extern "C" {
        fn geteuid() -> u32;
    }
    // SAFETY: `geteuid` is a standard POSIX syscall with no memory safety preconditions.
    unsafe { geteuid() }
}

/// Normalizes a Windows filesystem path (separator unification, `.`/`..` collapse, trailing
/// separator removal outside roots) identically to `normalizeWindowsSeedPath` in
/// `apps/desktop/src/ipc-endpoint.ts` so SHA-256 Named Pipe hashes match 100% across Rust & TS.
pub fn normalize_windows_seed_path(raw: &str) -> String {
    let replaced = raw.trim().replace('/', "\\");
    if replaced.is_empty() {
        return String::new();
    }

    let bytes = replaced.as_bytes();
    let (prefix, rest) = if replaced.starts_with(r"\\") {
        (r"\\".to_string(), replaced.trim_start_matches('\\'))
    } else if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && bytes[2] == b'\\'
    {
        (
            replaced[..3].to_string(),
            replaced[3..].trim_start_matches('\\'),
        )
    } else if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        (replaced[..2].to_string(), &replaced[2..])
    } else if replaced.starts_with('\\') {
        (r"\".to_string(), replaced.trim_start_matches('\\'))
    } else {
        (String::new(), replaced.as_str())
    };

    let mut parts: Vec<&str> = Vec::new();
    for seg in rest.split('\\') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if let Some(last) = parts.last() {
                if *last != ".." {
                    parts.pop();
                    continue;
                }
            }
            if prefix.is_empty() {
                parts.push("..");
            }
            continue;
        }
        parts.push(seg);
    }

    if parts.is_empty() {
        prefix
    } else {
        format!("{prefix}{}", parts.join(r"\"))
    }
}

#[cfg(target_os = "windows")]
fn resolve_windows_sidecar_pipe_from_data_dir(data_dir: &Path, explicit: Option<&str>) -> String {
    let trimmed_explicit = explicit.map(str::trim).filter(|s| !s.is_empty());
    if let Some(raw) = trimmed_explicit {
        if is_windows_named_pipe(raw) {
            return normalize_windows_named_pipe(raw);
        }
    }
    let seed_raw = match trimmed_explicit {
        Some(raw) => raw.to_string(),
        None => format!(r"{}\run\desktop-sidecar.sock", data_dir.to_string_lossy()),
    };
    let seed_base = normalize_windows_seed_path(&seed_raw);
    let hash = sha256_hex_16(&seed_base.to_lowercase());
    format!(r"\\.\pipe\leaf-desktop-sidecar-{hash}")
}

/// Lexically collapses `.` / `..` / redundant separators / trailing separators in a POSIX path
/// identically to Node's `path.resolve(...)` so SHA-256 socket hashes match 100% across Rust & TS.
#[cfg(not(target_os = "windows"))]
pub(crate) fn normalize_posix_path_lexically(input: &Path) -> PathBuf {
    use std::path::Component;

    let mut normalized = PathBuf::new();
    let mut is_absolute = false;
    let mut parts: Vec<std::ffi::OsString> = Vec::new();
    for comp in input.components() {
        match comp {
            Component::Prefix(p) => normalized.push(p.as_os_str()),
            Component::RootDir => {
                is_absolute = true;
                parts.clear();
            }
            Component::CurDir => {}
            Component::ParentDir => {
                if let Some(last) = parts.last() {
                    if last != ".." {
                        parts.pop();
                        continue;
                    }
                }
                if !is_absolute {
                    parts.push(std::ffi::OsString::from(".."));
                }
            }
            Component::Normal(seg) => parts.push(seg.to_os_string()),
        }
    }
    if is_absolute {
        normalized.push("/");
    }
    for part in parts {
        normalized.push(part);
    }
    if normalized.as_os_str().is_empty() {
        PathBuf::from(".")
    } else {
        normalized
    }
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn resolve_unix_short_socket_path(
    canonical_str: &str,
    temp_dir: &std::path::Path,
    uid: u32,
    safe_bytes: usize,
    short_prefix: &str,
) -> String {
    let normalized = normalize_posix_path_lexically(Path::new(canonical_str));
    let normalized_str = normalized.to_string_lossy().into_owned();
    if normalized_str.len() <= safe_bytes {
        return normalized_str;
    }
    let hash = sha256_hex_16(&normalized_str);
    let dir_name = format!("leaf-{uid}");
    let file_name = format!("{short_prefix}-{hash}.sock");
    let preferred_dir = temp_dir.join(&dir_name);
    let preferred_path = preferred_dir.join(&file_name);
    if preferred_path.to_string_lossy().len() <= safe_bytes {
        return preferred_path.to_string_lossy().to_string();
    }
    let fallback_dir = PathBuf::from("/tmp").join(&dir_name);
    if fallback_dir.to_string_lossy().len() < preferred_dir.to_string_lossy().len() {
        fallback_dir.join(&file_name).to_string_lossy().to_string()
    } else {
        preferred_path.to_string_lossy().to_string()
    }
}

#[cfg(not(target_os = "windows"))]
fn resolve_unix_short_sidecar_path(
    canonical_str: &str,
    temp_dir: &std::path::Path,
    uid: u32,
    safe_bytes: usize,
) -> String {
    resolve_unix_short_socket_path(canonical_str, temp_dir, uid, safe_bytes, "ds")
}

#[cfg(not(target_os = "windows"))]
fn resolve_unix_sidecar_endpoint_from_data_dir(
    data_dir: &Path,
    explicit: Option<&str>,
    platform: &str,
    temp_dir: &Path,
    uid: u32,
) -> SidecarEndpoint {
    if let Some(raw) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        if is_windows_named_pipe(raw) {
            return SidecarEndpoint {
                kind: SidecarEndpointKind::WindowsNamedPipe,
                address: normalize_windows_named_pipe(raw),
            };
        }
    }

    let canonical_raw = explicit
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|raw| {
            let p = PathBuf::from(raw);
            if p.is_absolute() {
                p
            } else {
                std::env::current_dir().map(|cwd| cwd.join(&p)).unwrap_or(p)
            }
        })
        .unwrap_or_else(|| data_dir.join("run").join("desktop-sidecar.sock"));
    let canonical = normalize_posix_path_lexically(&canonical_raw);
    let canonical_str = canonical.to_string_lossy().to_string();
    let safe_bytes = if platform == "macos" { 88 } else { 92 };
    let address = resolve_unix_short_sidecar_path(&canonical_str, temp_dir, uid, safe_bytes);
    SidecarEndpoint {
        kind: SidecarEndpointKind::UnixSocket,
        address,
    }
}

/// Resolves the deterministic cross-platform IPC endpoint matching `@leaf/platform`'s
/// `resolveDesktopIpcEndpoint({ role: 'sidecar' })`.
pub fn resolve_sidecar_endpoint(home_dir: Option<&str>, explicit: Option<&str>) -> SidecarEndpoint {
    if let Some(raw) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        if is_windows_named_pipe(raw) {
            return SidecarEndpoint {
                kind: SidecarEndpointKind::WindowsNamedPipe,
                address: normalize_windows_named_pipe(raw),
            };
        }
    }

    let explicit_home = home_dir.map(str::trim).filter(|s| !s.is_empty());
    let explicit_data_dir = std::env::var("LEAF_DATA_DIR").ok();
    // When `home_dir` is explicitly overridden (e.g. isolated tests), do not leak ambient
    // `LOCALAPPDATA` / `XDG_DATA_HOME` from the host process; `LEAF_DATA_DIR` still wins
    // (matching `resolveDefaultLocalDataDir` in `packages/platform/src/paths.ts`).
    let data_dir = match explicit_home {
        Some(home) => resolve_local_data_dir_with(
            explicit_data_dir.as_deref(),
            None,
            None,
            Some(home),
            current_platform_name(),
        ),
        None => resolve_local_data_dir(),
    };

    #[cfg(target_os = "windows")]
    {
        SidecarEndpoint {
            kind: SidecarEndpointKind::WindowsNamedPipe,
            address: resolve_windows_sidecar_pipe_from_data_dir(&data_dir, explicit),
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        #[cfg(unix)]
        let uid = current_euid();
        #[cfg(not(unix))]
        let uid: u32 = 0;
        resolve_unix_sidecar_endpoint_from_data_dir(
            &data_dir,
            explicit,
            current_platform_name(),
            &std::env::temp_dir(),
            uid,
        )
    }
}

pub(crate) fn resolve_sidecar_script_path_for(
    resource_dir: Option<&Path>,
    exe_dir: Option<&Path>,
    explicit_entry: Option<&Path>,
    manifest_dir: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(explicit) = explicit_entry {
        return Some(explicit.to_path_buf());
    }
    let mut roots = Vec::new();
    if let Some(res_dir) = resource_dir {
        let dir = crate::strip_windows_verbatim_prefix(res_dir.to_path_buf());
        roots.extend([dir.join("resources/sidecar"), dir.join("sidecar")]);
    }
    if let Some(exe_dir) = exe_dir {
        let dir = crate::strip_windows_verbatim_prefix(exe_dir.to_path_buf());
        roots.extend([
            dir.join("resources/sidecar"),
            dir.join("sidecar"),
            dir.join("../Resources/resources/sidecar"),
            dir.join("../Resources/sidecar"),
            dir.join("../lib/Leaf Agent/resources/sidecar"),
            dir.join("../lib/Leaf Agent/sidecar"),
            dir.join("../lib/leaf-desktop/resources/sidecar"),
            dir.join("../lib/leaf-desktop/sidecar"),
        ]);
    }
    if let Some(dir) = manifest_dir {
        roots.push(dir.join("resources/sidecar"));
    }
    // Both beforeDevCommand and beforeBuildCommand stage the same bundled IPC entry.
    roots
        .into_iter()
        .map(|dir| dir.join("ipc-transport.mjs"))
        .find(|entry| entry.is_file())
}

pub(crate) fn resolve_sidecar_script_path(resource_dir: Option<&Path>) -> Option<PathBuf> {
    #[cfg(any(debug_assertions, test))]
    let explicit_entry = std::env::var("LEAF_DESKTOP_SIDECAR_ENTRY")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    #[cfg(not(any(debug_assertions, test)))]
    let explicit_entry: Option<PathBuf> = None;

    let exe_dir = std::env::current_exe()
        .ok()
        .map(crate::strip_windows_verbatim_prefix)
        .and_then(|p| p.parent().map(Path::to_path_buf));

    #[cfg(any(debug_assertions, test))]
    let manifest_dir: Option<PathBuf> = Some(PathBuf::from(env!("CARGO_MANIFEST_DIR")));
    #[cfg(not(any(debug_assertions, test)))]
    let manifest_dir: Option<PathBuf> = None;

    resolve_sidecar_script_path_for(
        resource_dir,
        exe_dir.as_deref(),
        explicit_entry.as_deref(),
        manifest_dir.as_deref(),
    )
}
