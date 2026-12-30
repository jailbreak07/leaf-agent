use super::*;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidatedLeafDeepLink {
    pub action: String,
    pub target_path: String,
    pub query: std::collections::BTreeMap<String, String>,
}

fn decode_hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Inspects the raw authority+path portion of a `leaf://` URL *before* `Url::parse` can silently
/// normalize/collapse WHATWG dot-segments (`/../`, `/./`, `/%2e%2e/`, `/.%2e/`, `/%2e./`), and
/// rejects backslashes (`\`, `%5c`) as well as percent-encoded slashes (`%2f`) or control bytes.
fn contains_raw_deep_link_path_traversal(raw_authority_and_path: &str) -> bool {
    if raw_authority_and_path.contains('\\') {
        return true;
    }
    let bytes = raw_authority_and_path.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (
                decode_hex_nibble(bytes[i + 1]),
                decode_hex_nibble(bytes[i + 2]),
            ) {
                let decoded = (hi << 4) | lo;
                if matches!(decoded, b'/' | b'\\' | 0) || decoded.is_ascii_control() {
                    return true;
                }
                i += 3;
                continue;
            }
        }
        i += 1;
    }

    for raw_seg in raw_authority_and_path.split('/') {
        if raw_seg.is_empty() {
            continue;
        }
        if raw_seg == "." || raw_seg == ".." {
            return true;
        }
        let seg_bytes = raw_seg.as_bytes();
        let mut decoded = Vec::with_capacity(seg_bytes.len());
        let mut idx = 0;
        while idx < seg_bytes.len() {
            if seg_bytes[idx] == b'%' && idx + 2 < seg_bytes.len() {
                if let (Some(hi), Some(lo)) = (
                    decode_hex_nibble(seg_bytes[idx + 1]),
                    decode_hex_nibble(seg_bytes[idx + 2]),
                ) {
                    decoded.push((hi << 4) | lo);
                    idx += 3;
                    continue;
                }
            }
            decoded.push(seg_bytes[idx]);
            idx += 1;
        }
        if decoded.as_slice() == b"." || decoded.as_slice() == b".." {
            return true;
        }
    }

    false
}

/// Strictly validates a `leaf://` deep-link URL against an explicit route action whitelist
/// and rejects credentials, ports, path traversal, and external redirect parameters.
pub fn parse_and_validate_leaf_deep_link(raw: &str) -> Result<ValidatedLeafDeepLink, &'static str> {
    const FORBIDDEN_REDIRECT_KEYS: &[&str] = &[
        "url",
        "redirect",
        "redirect_uri",
        "redirect_url",
        "next",
        "return_to",
        "returnto",
        "target",
        "href",
        "src",
        "callback",
        "callback_url",
    ];

    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err("deep_link_length_invalid");
    }
    // Reject embedded control characters (such as \t, \r, \n) before Url::parse, because the
    // WHATWG URL parser silently strips ASCII tabs/newlines and could otherwise synthesize `..`.
    if trimmed.chars().any(char::is_control) {
        return Err("deep_link_control_char_forbidden");
    }
    if let Some(after_scheme) = trimmed
        .get(..5)
        .filter(|prefix| prefix.eq_ignore_ascii_case("leaf:"))
        .and_then(|_| trimmed.get(5..))
    {
        let raw_hier_end = after_scheme.find(['?', '#']).unwrap_or(after_scheme.len());
        let raw_authority_and_path = &after_scheme[..raw_hier_end];
        if !raw_authority_and_path.starts_with("//") {
            return Err("deep_link_scheme_invalid");
        }
        if contains_raw_deep_link_path_traversal(raw_authority_and_path) {
            return Err("deep_link_path_traversal_forbidden");
        }
    }
    let url = Url::parse(trimmed).map_err(|_| "deep_link_parse_failed")?;
    if url.scheme() != "leaf" {
        return Err("deep_link_scheme_invalid");
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("deep_link_credentials_forbidden");
    }
    if url.port().is_some() {
        return Err("deep_link_port_forbidden");
    }

    let mut segments: Vec<String> = Vec::new();
    if let Some(host) = url.host_str().filter(|h| !h.is_empty()) {
        segments.push(host.to_string());
    }
    for seg in url.path().split('/').filter(|s| !s.is_empty()) {
        segments.push(seg.to_string());
    }
    if segments.len() > 5 {
        return Err("deep_link_path_too_deep");
    }
    for seg in &segments {
        if seg.is_empty()
            || seg.len() > 64
            || !seg
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return Err("deep_link_segment_invalid");
        }
    }

    let action = segments
        .first()
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_else(|| "open".to_string());
    if !ALLOWED_DEEP_LINK_ACTIONS.contains(&action.as_str()) {
        return Err("deep_link_action_not_whitelisted");
    }
    let target_path = if segments.len() > 1 {
        segments[1..].join("/")
    } else {
        String::new()
    };

    let mut query = std::collections::BTreeMap::new();
    for (k, v) in url.query_pairs() {
        if query.len() >= 16 {
            return Err("deep_link_too_many_query_params");
        }
        let key = k.trim();
        if key.is_empty()
            || key.len() > 64
            || !key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        {
            return Err("deep_link_query_key_invalid");
        }
        let key_lower = key.to_ascii_lowercase();
        if FORBIDDEN_REDIRECT_KEYS.contains(&key_lower.as_str()) {
            return Err("deep_link_redirect_param_forbidden");
        }
        if v.len() > 512 || v.chars().any(char::is_control) {
            return Err("deep_link_query_value_invalid");
        }
        let val_trimmed_lower = v.trim_start().to_ascii_lowercase();
        if val_trimmed_lower.starts_with("http://")
            || val_trimmed_lower.starts_with("https://")
            || val_trimmed_lower.starts_with("javascript:")
            || val_trimmed_lower.starts_with("data:")
            || val_trimmed_lower.starts_with("file:")
            || val_trimmed_lower.starts_with("vbscript:")
            || val_trimmed_lower.starts_with("blob:")
            || val_trimmed_lower.starts_with("//")
        {
            return Err("deep_link_external_url_value_forbidden");
        }
        query.insert(key.to_string(), v.into_owned());
    }

    Ok(ValidatedLeafDeepLink {
        action,
        target_path,
        query,
    })
}

pub(crate) fn extract_validated_deep_links_from_args<I, S>(args: I) -> Vec<ValidatedLeafDeepLink>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut out = Vec::new();
    for raw in args {
        if out.len() >= 4 {
            break;
        }
        let trimmed = raw.as_ref().trim();
        if trimmed
            .get(..7)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("leaf://"))
        {
            match parse_and_validate_leaf_deep_link(trimmed) {
                Ok(link) => out.push(link),
                Err(reason) => {
                    eprintln!("[leaf-desktop] rejected invalid leaf:// deep link ({reason})");
                }
            }
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedLeafDeepLink {
    pub action: String,
    pub target_path: String,
    pub query: std::collections::BTreeMap<String, String>,
    pub source: String,
    /// Process-local monotonic ordering token. It lets the WebView reject a stale replay
    /// when a live event and the cold-start pull cross the async IPC boundary.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sequence: Option<u64>,
}

impl QueuedLeafDeepLink {
    pub(crate) fn from_validated(link: ValidatedLeafDeepLink, source: &str) -> Self {
        Self::from_validated_with_sequence(link, source, None)
    }

    fn from_validated_with_sequence(
        link: ValidatedLeafDeepLink,
        source: &str,
        sequence: Option<u64>,
    ) -> Self {
        Self {
            action: link.action,
            target_path: link.target_path,
            query: link.query,
            source: source.to_string(),
            sequence,
        }
    }
}

/// Bounded FIFO deep-link buffer bridging cold start, WebView boot->Console navigation,
/// `single_instance`, and macOS `RunEvent::Opened` until a frontend consumer mounts and
/// calls `leaf_desktop_take_pending_deep_links`.
#[derive(Debug, Default)]
pub(crate) struct DeepLinkQueueState {
    pending: std::collections::VecDeque<QueuedLeafDeepLink>,
    consumer_ready: bool,
    next_sequence: u64,
}

impl DeepLinkQueueState {
    pub(crate) fn new(initial: Vec<ValidatedLeafDeepLink>) -> Self {
        let mut state = Self::default();
        let _ = state.enqueue_or_take_for_emit(initial, "startup_args");
        state
    }

    pub(crate) fn mark_consumer_not_ready(&mut self) {
        self.consumer_ready = false;
    }

    pub(crate) fn enqueue_or_take_for_emit(
        &mut self,
        links: Vec<ValidatedLeafDeepLink>,
        source: &str,
    ) -> Vec<QueuedLeafDeepLink> {
        let queued: Vec<QueuedLeafDeepLink> = links
            .into_iter()
            .map(|link| {
                let sequence = self.next_sequence;
                self.next_sequence = self.next_sequence.saturating_add(1);
                QueuedLeafDeepLink::from_validated_with_sequence(link, source, Some(sequence))
            })
            .collect();
        if self.consumer_ready {
            return queued;
        }
        for item in queued {
            while self.pending.len() >= MAX_PENDING_DEEP_LINKS {
                self.pending.pop_front();
            }
            self.pending.push_back(item);
        }
        Vec::new()
    }

    pub(crate) fn requeue_after_emit_failure(&mut self, failed: Vec<QueuedLeafDeepLink>) {
        if failed.is_empty() {
            return;
        }
        self.consumer_ready = false;
        for item in failed {
            while self.pending.len() >= MAX_PENDING_DEEP_LINKS {
                self.pending.pop_front();
            }
            self.pending.push_back(item);
        }
    }

    pub(crate) fn take_pending_and_mark_ready(&mut self) -> Vec<QueuedLeafDeepLink> {
        let pending = self.pending.drain(..).collect();
        self.consumer_ready = true;
        pending
    }
}

fn emit_queued_deep_link(
    app: &tauri::AppHandle,
    link: &QueuedLeafDeepLink,
) -> Result<(), tauri::Error> {
    app.emit(DEEP_LINK_EVENT_CHANNEL, link)
}

#[tauri::command]
pub(super) fn leaf_desktop_take_pending_deep_links(
    webview: tauri::Webview,
    state: State<'_, AppState>,
) -> Result<Vec<QueuedLeafDeepLink>, HostBridgeRpcError> {
    ensure_local_control_plane_webview(&webview, &state)?;
    let pending = state
        .pending_deep_links
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take_pending_and_mark_ready();
    Ok(pending)
}

pub(super) fn dispatch_validated_deep_links_from_args<I, S>(
    app: &tauri::AppHandle,
    args: I,
    source: &str,
) where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let links = extract_validated_deep_links_from_args(args);
    if links.is_empty() {
        return;
    }
    if let Some(state) = app.try_state::<AppState>() {
        let to_emit = state
            .pending_deep_links
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .enqueue_or_take_for_emit(links, source);
        if to_emit.is_empty() {
            return;
        }
        let mut failed = Vec::new();
        for link in to_emit {
            if emit_queued_deep_link(app, &link).is_err() {
                failed.push(link);
            }
        }
        if !failed.is_empty() {
            state
                .pending_deep_links
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .requeue_after_emit_failure(failed);
        }
        return;
    }
    for link in links {
        let queued = QueuedLeafDeepLink::from_validated(link, source);
        let _ = emit_queued_deep_link(app, &queued);
    }
}
