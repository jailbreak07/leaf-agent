use super::*;

pub fn is_loopback_bind_host(host: &str) -> bool {
    let normalized = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    normalized == "127.0.0.1"
        || normalized == "::1"
        || normalized == "localhost"
        || normalized.starts_with("127.")
}

fn is_truthy_env_flag(raw: Option<&str>) -> bool {
    raw.map(|s| {
        let lower = s.trim().to_ascii_lowercase();
        lower == "1" || lower == "true" || lower == "yes"
    })
    .unwrap_or(false)
}

pub fn read_persisted_lan_bind_enabled(data_dir: &Path) -> bool {
    let Ok(raw) = std::fs::read_to_string(resolve_desktop_lan_bind_path(data_dir)) else {
        return false;
    };
    serde_json::from_str::<Value>(raw.trim())
        .ok()
        .and_then(|v| v.get("enabled").and_then(Value::as_bool))
        .unwrap_or(false)
}

pub fn read_persisted_lan_auth_passphrase(data_dir: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(resolve_desktop_lan_auth_passphrase_path(data_dir)).ok()?;
    let trimmed = raw.trim();
    if trimmed.len() >= 16 {
        Some(trimmed.to_string())
    } else {
        None
    }
}

/// Resolves the effective Gateway bind host and auth passphrase for local desktop runtime.
/// Security invariant:
/// - Defaults to loopback `127.0.0.1`.
/// - Opt-in LAN exposure (`LEAF_DESKTOP_LAN_PAIRING=1`, `<data_dir>/desktop-lan-bind.json`,
///   or explicit non-loopback `LEAF_GATEWAY_HOST`) is ONLY allowed when an authentication
///   passphrase is configured (`LEAF_AUTH_PASSPHRASE` or `<data_dir>/desktop-lan-auth-passphrase`
///   with >= 16 chars). Otherwise fails closed back to `127.0.0.1` so Gateway is never exposed
///   unauthenticated on `0.0.0.0`.
pub fn resolve_local_gateway_lan_bind_policy(
    host_env: Option<&str>,
    lan_pairing_env: Option<&str>,
    auth_passphrase_env: Option<&str>,
    data_dir: &Path,
) -> (String, Option<String>, bool) {
    let explicit_host = host_env
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let lan_requested =
        is_truthy_env_flag(lan_pairing_env) || read_persisted_lan_bind_enabled(data_dir);
    let candidate_host = explicit_host.unwrap_or_else(|| {
        if lan_requested {
            "0.0.0.0".to_string()
        } else {
            "127.0.0.1".to_string()
        }
    });
    let env_passphrase = auth_passphrase_env
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    if is_loopback_bind_host(&candidate_host) {
        return (candidate_host, env_passphrase, false);
    }

    let effective_passphrase =
        env_passphrase.or_else(|| read_persisted_lan_auth_passphrase(data_dir));
    match effective_passphrase {
        Some(pass) => (candidate_host, Some(pass), true),
        None => ("127.0.0.1".to_string(), None, false),
    }
}

pub fn read_persisted_desktop_port(data_dir: &Path) -> Option<u16> {
    let raw = std::fs::read_to_string(resolve_desktop_port_path(data_dir)).ok()?;
    let port = raw.trim().parse::<u16>().ok()?;
    if port >= 1024 {
        Some(port)
    } else {
        None
    }
}

pub(crate) fn ensure_private_state_parent_dir(path: &Path) -> std::io::Result<&Path> {
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    let parent = path.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    std::fs::create_dir_all(parent)?;
    #[cfg(unix)]
    let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
    Ok(parent)
}

pub(crate) fn write_private_state_file(path: &Path, contents: &str) -> std::io::Result<()> {
    use std::io::Write;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    let parent = ensure_private_state_parent_dir(path)?;

    // Create an exclusive sibling (0600 on Unix) and remove it on any error before persist.
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    #[cfg(unix)]
    tmp.as_file()
        .set_permissions(std::fs::Permissions::from_mode(0o600))?;
    tmp.write_all(contents.as_bytes())?;
    tmp.as_file().sync_all()?;
    tmp.persist(path)?;
    Ok(())
}

pub fn write_persisted_desktop_port(data_dir: &Path, port: u16) -> std::io::Result<()> {
    if port < 1024 {
        return Ok(());
    }
    write_private_state_file(&resolve_desktop_port_path(data_dir), &format!("{port}\n"))
}

/// Persists `ready_port` to `<dataDir>/desktop-port` ONLY when no valid port is persisted yet
/// and the launch did not explicitly request ephemeral port `0`.
///
/// Never overwrites an existing persisted `desktop-port` when a transient conflict forces
/// fallback to another port, so the next restart returns to the original WebView Origin and
/// preserves all `localStorage` drafts, attachments, and layout preferences.
pub fn persist_desktop_port_if_unset(
    data_dir: &Path,
    ready_port: u16,
    explicit_port_env: Option<&str>,
) -> std::io::Result<bool> {
    if ready_port < 1024 {
        return Ok(false);
    }
    let explicitly_zero = explicit_port_env.map(str::trim).is_some_and(|v| v == "0");
    if explicitly_zero {
        return Ok(false);
    }
    if read_persisted_desktop_port(data_dir).is_some() {
        return Ok(false);
    }
    write_persisted_desktop_port(data_dir, ready_port)?;
    Ok(true)
}

pub(super) fn is_loopback_port_available(host: &str, port: u16) -> bool {
    use socket2::{Domain, Socket, Type};
    use std::net::ToSocketAddrs;

    let trimmed = host.trim();
    let bind_host = if trimmed.eq_ignore_ascii_case("localhost") {
        "127.0.0.1"
    } else if trimmed.starts_with('[') && trimmed.ends_with(']') && trimmed.len() > 2 {
        &trimmed[1..trimmed.len() - 1]
    } else if trimmed.contains('[') || trimmed.contains(']') {
        return false;
    } else {
        trimmed
    };
    if bind_host.is_empty() {
        return false;
    }
    // Avoid std::net::TcpListener::bind (which enables SO_REUSEADDR on Unix and
    // lets 127.0.0.1:<port> bind on macOS even while 0.0.0.0:<port> is listening).
    // On Windows, SO_EXCLUSIVEADDRUSE must precede bind for the same reason.
    (bind_host, port).to_socket_addrs().is_ok_and(|mut addrs| {
        addrs.any(|addr| {
            // The probe socket must be dropped before checking the corresponding wildcard
            // address. On Windows, an existing default wildcard listener can coexist with an
            // exclusive bind to 127.0.0.1/[::1], so the specific-address probe alone is not
            // sufficient to detect the conflict.
            let specific_probe_ok = Socket::new(Domain::for_address(addr), Type::STREAM, None)
                .and_then(|socket| {
                    #[cfg(windows)]
                    socket.set_exclusive_address(true)?;
                    socket.bind(&addr.into())?;
                    #[cfg(windows)]
                    if addr.ip().is_unspecified() {
                        // Never call listen() on a non-loopback wildcard on Windows. Winsock's
                        // firewall authorization layer can show a desktop prompt for it.
                        return Ok(());
                    }
                    socket.listen(1)
                })
                .is_ok();
            if !specific_probe_ok {
                return false;
            }

            #[cfg(windows)]
            if port != 0 && !addr.ip().is_unspecified() {
                use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};

                let wildcard_ip = if addr.is_ipv4() {
                    IpAddr::V4(Ipv4Addr::UNSPECIFIED)
                } else {
                    IpAddr::V6(Ipv6Addr::UNSPECIFIED)
                };
                let wildcard = SocketAddr::new(wildcard_ip, port);
                // Bind only for the wildcard probe. In particular, do not listen() here on
                // Windows because a non-loopback wildcard listener can trigger a firewall
                // authorization dialog during desktop cold start.
                return Socket::new(Domain::for_address(wildcard), Type::STREAM, None)
                    .and_then(|socket| {
                        socket.set_exclusive_address(true)?;
                        socket.bind(&wildcard.into())
                    })
                    .is_ok();
            }

            true
        })
    })
}

/// Selects a deterministic, stable local Gateway port so browser `localStorage` (theme, drafts,
/// starred issues, unread position) survives desktop restarts:
///   1. Honors explicit `LEAF_GATEWAY_PORT` when valid.
///   2. Reuses `<dataDir>/desktop-port` if still free on loopback.
///   3. Probes preferred range `17820..=17829` for the first free port.
///   4. Falls back to ephemeral `0` only if all 10 preferred ports are occupied.
pub fn select_stable_local_gateway_port_with_probe<F>(
    data_dir: &Path,
    port_env: Option<&str>,
    mut is_available: F,
) -> u16
where
    F: FnMut(u16) -> bool,
{
    if let Some(explicit_port) = port_env
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| s.parse::<u16>().ok())
    {
        return explicit_port;
    }
    let saved_port = read_persisted_desktop_port(data_dir);
    if let Some(saved) = saved_port {
        if is_available(saved) {
            return saved;
        }
    }
    for candidate in PREFERRED_LOCAL_GATEWAY_PORT_START..=PREFERRED_LOCAL_GATEWAY_PORT_END {
        if Some(candidate) == saved_port {
            continue;
        }
        if is_available(candidate) {
            return candidate;
        }
    }
    0
}

pub fn resolve_local_gateway_bind_for_data_dir(
    host_env: Option<&str>,
    port_env: Option<&str>,
    data_dir: &Path,
) -> (String, String) {
    let host = host_env
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("127.0.0.1")
        .to_string();
    let port = select_stable_local_gateway_port_with_probe(data_dir, port_env, |candidate| {
        is_loopback_port_available(&host, candidate)
    });
    (host, port.to_string())
}

pub fn resolve_explicit_gateway_override_from(
    desktop_url: Option<&str>,
    gateway_url: Option<&str>,
    disable_local: Option<&str>,
) -> Option<String> {
    if let Some(raw) = desktop_url.map(str::trim).filter(|s| !s.is_empty()) {
        if raw.starts_with("http://") || raw.starts_with("https://") {
            return Some(raw.trim_end_matches('/').to_string());
        }
    }
    let disabled = disable_local
        .map(|s| {
            let l = s.trim().to_ascii_lowercase();
            l == "1" || l == "true" || l == "yes"
        })
        .unwrap_or(false);
    if disabled {
        if let Some(raw) = gateway_url.map(str::trim).filter(|s| !s.is_empty()) {
            if raw.starts_with("http://") || raw.starts_with("https://") {
                return Some(raw.trim_end_matches('/').to_string());
            }
        }
    }
    None
}

pub(crate) fn resolve_explicit_gateway_override() -> Option<String> {
    let desktop_url = std::env::var("LEAF_DESKTOP_GATEWAY_URL").ok();
    let gateway_url = std::env::var("LEAF_GATEWAY_URL").ok();
    let disable_local = std::env::var("LEAF_DESKTOP_DISABLE_LOCAL_RUNTIME").ok();
    resolve_explicit_gateway_override_from(
        desktop_url.as_deref(),
        gateway_url.as_deref(),
        disable_local.as_deref(),
    )
}

pub(super) fn resolve_local_gateway_bind_with_policy(
    data_dir: &Path,
) -> (String, String, Option<String>, bool) {
    let host_env = std::env::var("LEAF_GATEWAY_HOST").ok();
    let port_env = std::env::var("LEAF_GATEWAY_PORT").ok();
    let lan_pairing_env = std::env::var("LEAF_DESKTOP_LAN_PAIRING").ok();
    let auth_passphrase_env = std::env::var("LEAF_AUTH_PASSPHRASE").ok();
    let (effective_host, lan_passphrase, lan_enabled) = resolve_local_gateway_lan_bind_policy(
        host_env.as_deref(),
        lan_pairing_env.as_deref(),
        auth_passphrase_env.as_deref(),
        data_dir,
    );
    let (bind_host, bind_port) = resolve_local_gateway_bind_for_data_dir(
        Some(effective_host.as_str()),
        port_env.as_deref(),
        data_dir,
    );
    (bind_host, bind_port, lan_passphrase, lan_enabled)
}

pub(super) fn ready_gateway_url(
    line: &str,
    isolated_child: Option<(u32, &Path)>,
) -> Option<String> {
    let trimmed = line.trim();
    if trimmed.is_empty() || !trimmed.starts_with('{') {
        return None;
    }
    let parsed: Value = serde_json::from_str(trimmed).ok()?;
    if parsed.get("event").and_then(Value::as_str) != Some("leaf.ready") {
        return None;
    }
    let url = parsed
        .pointer("/gateway/url")
        .and_then(Value::as_str)
        .map(str::trim)?;
    let mut parsed_url = Url::parse(url).ok()?;
    if let Some((pid, dir)) = isolated_child {
        let db = Path::new(parsed.pointer("/kernel/stateDbPath")?.as_str()?);
        let expected_db = dir.join("state.db");
        let same_db = db == expected_db
            || db
                .canonicalize()
                .ok()
                .zip(expected_db.canonicalize().ok())
                .is_some_and(|(a, b)| a == b);
        if parsed.pointer("/gateway/pid")?.as_u64()? != u64::from(pid)
            || parsed.pointer("/kernel/pid")?.as_u64()? != u64::from(pid)
            || !same_db
            || parsed_url.scheme() != "http"
            || parsed_url.host_str() != Some("127.0.0.1")
            || parsed_url.port().unwrap_or(0) == 0
            || parsed_url.origin().ascii_serialization() != url.trim_end_matches('/')
        {
            return None;
        }
    }
    if parsed_url.scheme() != "http" && parsed_url.scheme() != "https" {
        return None;
    }
    let is_unspecified_ip = parsed_url
        .host_str()
        .map(|h| h.trim_start_matches('[').trim_end_matches(']'))
        .and_then(|h| h.parse::<IpAddr>().ok())
        .map(|ip| ip.is_unspecified())
        .unwrap_or(false);
    if is_unspecified_ip {
        let _ = parsed_url.set_host(Some("127.0.0.1"));
    }
    Some(parsed_url.as_str().trim_end_matches('/').to_string())
}
