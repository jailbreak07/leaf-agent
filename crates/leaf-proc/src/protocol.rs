//! Minimal zero-dependency NDJSON status protocol, CLI config types,
//! line-buffered watchdog command framing, and cross-platform parsing helpers for `leaf-proc`.

use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;

pub const LEAF_ENVELOPE_ID_ENV: &str = "LEAF_ENVELOPE_ID";
pub const DEFAULT_GRACE_MS: u64 = 1_500;
pub const DEFAULT_DRAIN_TIMEOUT_MS: u64 = 3_000;

const MAX_CONTROL_LINE_BYTES: usize = 1024;

#[derive(Debug, Clone)]
pub struct EnvelopeConfig {
    pub envelope_id: String,
    pub program: String,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub grace_ms: u64,
    pub drain_timeout_ms: u64,
    /// Windows-only explicit opt-in for `JOB_OBJECT_LIMIT_BREAKAWAY_OK` when launching
    /// detached desktop applications that must outlive the envelope.
    pub allow_breakaway: bool,
    /// Avoid opening a new console window on Windows.
    pub windows_hide: bool,
    /// Optional path to an owner watchdog pipe (Windows Named Pipe `\\.\pipe\...` or POSIX FIFO).
    pub owner_pipe: Option<String>,
    /// Optional inherited file descriptor (POSIX) whose EOF triggers immediate teardown.
    pub owner_fd: Option<i32>,
    /// Optional owner/host PID (Windows `OpenProcess(SYNCHRONIZE)`) whose death triggers teardown.
    pub owner_pid: Option<u32>,
    /// Optional file path where JSON lifecycle events (`spawned`, `exited`, `drained`) are appended.
    pub status_file: Option<PathBuf>,
}

#[derive(Debug, Clone)]
pub struct EnvelopeOutcome {
    pub exit_code: i32,
    pub backend: &'static str,
    pub root_pid: u32,
    pub killed_count: usize,
    pub exempt_count: usize,
    pub remaining_count: usize,
}

#[derive(Debug, Clone)]
pub struct StatusWriter {
    status_file: Option<PathBuf>,
}

impl StatusWriter {
    pub fn new(status_file: Option<PathBuf>) -> Self {
        Self { status_file }
    }

    pub fn emit_spawned(&self, envelope_id: &str, pid: u32, backend: &str) {
        let line = format!(
            "{{\"event\":\"spawned\",\"envelopeId\":\"{}\",\"pid\":{},\"backend\":\"{}\"}}\n",
            escape_json(envelope_id),
            pid,
            escape_json(backend)
        );
        self.write_line(&line);
    }

    pub fn emit_exited(&self, envelope_id: &str, exit_code: i32) {
        let line = format!(
            "{{\"event\":\"exited\",\"envelopeId\":\"{}\",\"exitCode\":{}}}\n",
            escape_json(envelope_id),
            exit_code
        );
        self.write_line(&line);
    }

    pub fn emit_drained(
        &self,
        envelope_id: &str,
        backend: &str,
        killed: usize,
        exempt: usize,
        remaining: usize,
    ) {
        let line = format!(
            "{{\"event\":\"drained\",\"envelopeId\":\"{}\",\"backend\":\"{}\",\"killed\":{},\"exempt\":{},\"remaining\":{}}}\n",
            escape_json(envelope_id),
            escape_json(backend),
            killed,
            exempt,
            remaining
        );
        self.write_line(&line);
    }

    fn write_line(&self, line: &str) {
        let Some(ref path) = self.status_file else {
            return;
        };
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
            let _ = f.write_all(line.as_bytes());
            let _ = f.flush();
        }
    }
}

pub fn escape_json(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out
}

/// Maps an arbitrary `i32` child exit code to a POSIX 8-bit exit status without mapping
/// non-zero multiples of 256 (e.g. `256`, `512`) to success (`0`).
pub fn map_unix_exit_code(raw: i32) -> u8 {
    if raw == 0 {
        return 0;
    }
    let low = (raw & 0xff) as u8;
    if low == 0 {
        1
    } else {
        low
    }
}

/// Checks whether a macOS environment entry indicates a LaunchServices desktop app
/// (`XPC_SERVICE_NAME=application.*`), which must be exempt from session teardown.
pub fn is_exempt_macos_xpc_env_entry(entry: &str) -> bool {
    if let Some(value) = entry.strip_prefix("XPC_SERVICE_NAME=") {
        return value.starts_with("application.");
    }
    false
}

/// Bounded line-buffered control channel parser for owner watchdog pipes/fds.
/// Properly reassembles split reads (e.g. `"ST"` + `"OP\n"`) so framing boundaries never
/// drop a `STOP` or `KILL` command.
#[derive(Debug, Default)]
pub struct OwnerControlBuffer {
    pending: Vec<u8>,
}

impl OwnerControlBuffer {
    pub fn new() -> Self {
        Self {
            pending: Vec::with_capacity(64),
        }
    }

    /// Feeds newly read bytes into the buffer and returns `true` if a `STOP` or `KILL`
    /// command line (or token at EOF via `finish()`) was observed.
    pub fn feed(&mut self, chunk: &[u8]) -> bool {
        for &b in chunk {
            if b == b'\n' || b == b'\r' {
                if self.check_and_clear() {
                    return true;
                }
            } else if self.pending.len() < MAX_CONTROL_LINE_BYTES {
                self.pending.push(b);
            }
        }
        // Also catch an un-terminated exact STOP/KILL token flushed immediately before EOF.
        let cur = String::from_utf8_lossy(&self.pending);
        let trimmed = cur.trim();
        trimmed == "STOP" || trimmed == "KILL"
    }

    pub fn finish(&mut self) -> bool {
        self.check_and_clear()
    }

    fn check_and_clear(&mut self) -> bool {
        if self.pending.is_empty() {
            return false;
        }
        let line = String::from_utf8_lossy(&self.pending);
        let hit = line
            .split_whitespace()
            .any(|tok| tok == "STOP" || tok == "KILL");
        self.pending.clear();
        hit
    }
}

/// Parses the environment-variable region of a macOS `sysctl(CTL_KERN, KERN_PROCARGS2, pid)`
/// buffer, strictly skipping `argc`, `exec_path`, NUL alignment padding, and all `argc` argv
/// strings so CLI arguments can never spoof `XPC_SERVICE_NAME` or `LEAF_ENVELOPE_ID`.
pub fn parse_kern_procargs2_env(buf: &[u8]) -> Vec<String> {
    if buf.len() < 4 {
        return Vec::new();
    }
    let argc = i32::from_ne_bytes([buf[0], buf[1], buf[2], buf[3]]);
    if argc < 0 {
        return Vec::new();
    }
    let mut pos = 4usize;

    // 1. Skip exec_path C string.
    while pos < buf.len() && buf[pos] != 0 {
        pos += 1;
    }
    // 2. Skip NUL alignment padding between exec_path and argv[0].
    while pos < buf.len() && buf[pos] == 0 {
        pos += 1;
    }
    // 3. Skip exactly `argc` NUL-terminated argv strings.
    for _ in 0..(argc as usize) {
        if pos >= buf.len() {
            return Vec::new();
        }
        while pos < buf.len() && buf[pos] != 0 {
            pos += 1;
        }
        if pos < buf.len() {
            pos += 1;
        }
    }
    // 4. Remaining NUL-terminated strings are envp entries (followed by optional apple[] pairs).
    let mut env_entries = Vec::new();
    while pos < buf.len() {
        if buf[pos] == 0 {
            pos += 1;
            continue;
        }
        let start = pos;
        while pos < buf.len() && buf[pos] != 0 {
            pos += 1;
        }
        let slice = &buf[start..pos];
        if slice.contains(&b'=') {
            env_entries.push(String::from_utf8_lossy(slice).into_owned());
        }
        if pos < buf.len() {
            pos += 1;
        }
    }
    env_entries
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owner_control_buffer_handles_split_writes() {
        let mut buf = OwnerControlBuffer::new();
        assert!(!buf.feed(b"PING\n"));
        assert!(!buf.feed(b"ST"));
        assert!(buf.feed(b"OP\n"));

        let mut buf2 = OwnerControlBuffer::new();
        assert!(!buf2.feed(b"K"));
        assert!(!buf2.feed(b"IL"));
        assert!(buf2.feed(b"L"));
    }

    #[test]
    fn map_unix_exit_code_never_maps_nonzero_multiple_of_256_to_zero() {
        assert_eq!(map_unix_exit_code(0), 0);
        assert_eq!(map_unix_exit_code(1), 1);
        assert_eq!(map_unix_exit_code(143), 143);
        assert_eq!(map_unix_exit_code(256), 1);
        assert_eq!(map_unix_exit_code(0x4000_0100), 1);
        assert_eq!(map_unix_exit_code(258), 2);
    }

    #[test]
    fn parse_kern_procargs2_env_ignores_argv_spoofing() {
        let mut raw = Vec::new();
        let argc: i32 = 3;
        raw.extend_from_slice(&argc.to_ne_bytes());
        // exec_path + NUL padding
        raw.extend_from_slice(b"/usr/bin/node\0\0\0\0");
        // argv[0..3] with spoofed XPC_SERVICE_NAME in argv[2]
        raw.extend_from_slice(b"node\0");
        raw.extend_from_slice(b"worker.js\0");
        raw.extend_from_slice(b"XPC_SERVICE_NAME=application.com.spoof.app\0");
        // real envp
        raw.extend_from_slice(b"PATH=/usr/bin\0");
        raw.extend_from_slice(b"LEAF_ENVELOPE_ID=env-123\0");
        raw.extend_from_slice(b"XPC_SERVICE_NAME=0\0\0");

        let env = parse_kern_procargs2_env(&raw);
        assert!(env.iter().any(|e| e == "LEAF_ENVELOPE_ID=env-123"));
        assert!(!env.iter().any(|e| is_exempt_macos_xpc_env_entry(e)));
    }
}
