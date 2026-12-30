use super::*;

pub fn current_platform_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

pub fn default_node_install_command_for(platform: &str) -> &'static str {
    match platform {
        "macos" => "brew install node@24",
        "windows" => "winget install OpenJS.NodeJS.LTS",
        _ => "fnm install 24 && fnm default 24",
    }
}

// Node reports the address inline, e.g. "listen EACCES: permission denied ::1:17820".
// Ignore unrelated access errors (files, pipes, privileged ports and stack frames).
fn is_nonprivileged_listen_denied(lower: &str) -> bool {
    lower.lines().any(|line| {
        let Some((_, message)) = line.split_once("listen eacces:") else {
            return false;
        };
        let message = message.trim_start();
        // leaf up --json wraps the same message in a cli.fatal error string.
        let endpoint = message
            .strip_prefix("permission denied ")
            .unwrap_or(message)
            .trim_start()
            .split([' ', '\t', '"'])
            .next()
            .unwrap_or_default();
        let Some((host, port)) = endpoint.rsplit_once(':') else {
            return false;
        };
        let host = host.trim_start_matches('[').trim_end_matches(']');
        (host == "localhost" || host.parse::<IpAddr>().is_ok())
            && matches!(port.parse::<u16>(), Ok(1024..))
    })
}

fn unwrap_cli_json_error_line(line: &str) -> String {
    let line_no_cr = line.strip_suffix('\r').unwrap_or(line);
    let trimmed = line_no_cr.trim();
    if trimmed.is_empty() || !trimmed.ends_with('}') {
        return line_no_cr.to_string();
    }
    let Some(brace_idx) = line_no_cr.find('{') else {
        return line_no_cr.to_string();
    };
    let candidate = line_no_cr[brace_idx..].trim();
    if let Ok(val) = serde_json::from_str::<Value>(candidate) {
        let is_cli_err = matches!(
            val.get("event").and_then(Value::as_str),
            Some("cli.fatal" | "cli.error")
        );
        if is_cli_err {
            if let Some(err_msg) = val
                .get("error")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let prefix = &line_no_cr[..brace_idx];
                return if prefix.trim().is_empty() {
                    err_msg.to_string()
                } else {
                    format!("{prefix}{err_msg}")
                };
            }
        }
    }
    line_no_cr.to_string()
}

pub(crate) fn unwrap_cli_json_error_stderr(stderr_tail: &str) -> String {
    let trimmed = stderr_tail.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    trimmed
        .lines()
        .map(unwrap_cli_json_error_line)
        .collect::<Vec<_>>()
        .join("\n")
}

/// Classifies local runtime startup stderr output into truthful, actionable error codes so
/// IPC conflicts (`ipc_in_use`) or port conflicts (`port_in_use`) are never misdiagnosed as
/// missing Node.js installations.
pub fn classify_local_runtime_boot_error(stderr_tail: &str) -> (&'static str, String) {
    let cleaned = unwrap_cli_json_error_stderr(stderr_tail);
    let trimmed = cleaned.trim();
    let lower = trimmed.to_ascii_lowercase();
    let has_in_use = lower.contains("already in use") || lower.contains("eaddrinuse");
    let mentions_ipc_endpoint = lower.contains("kernel.sock")
        || lower.contains(r"\\.\pipe\")
        || lower.contains("//./pipe/")
        || lower.contains("named pipe");
    if lower.contains("already running in")
        || lower.contains("ipc endpoint already in use")
        || lower.contains("already in use by a live server")
        || lower.contains("state db already in use")
        || (mentions_ipc_endpoint && has_in_use)
    {
        return (
            "ipc_in_use",
            format!(
                "检测到另一个 Leaf Agent 或终端 leaf up 实例正在使用同一数据目录，请先停止该实例后点击重试。\n{trimmed}"
            ),
        );
    }
    if is_nonprivileged_listen_denied(&lower) {
        return (
            "port_in_use",
            format!(
                "本地服务端口被占用或被系统保留（例如 Windows 上的 Hyper-V），请改用空闲端口后重试。\n{trimmed}"
            ),
        );
    }
    if has_in_use {
        return (
            "port_in_use",
            format!("本地服务监听端口已被占用，请释放端口后重试。\n{trimmed}"),
        );
    }
    if trimmed.is_empty() {
        (
            "boot_failed",
            "本地 Leaf Agent 服务在就绪前意外退出，请查看日志文件。".to_string(),
        )
    } else {
        (
            "boot_failed",
            format!("本地 Leaf Agent 启动失败：{trimmed}"),
        )
    }
}

pub fn parse_node_version_output(stdout: &str) -> Option<(u64, u64, u64)> {
    let first_line = stdout.lines().map(str::trim).find(|l| !l.is_empty())?;
    parse_nvm_version_tuple(first_line)
}

pub(crate) fn format_node_too_old_detail(version: &str, probed: &[ProbedNodeCandidate]) -> String {
    let summary = format_probed_node_candidates(probed);
    format!(
        "检测到本机最高 Node.js 版本为 {version}，低于要求（已探测：{summary}），Leaf Agent 需要 Node.js >= {}。",
        minimum_node_version()
    )
}

#[allow(clippy::too_many_arguments)]
pub(super) fn build_runtime_crashed_status(
    crashed_gen: u64,
    exit_code: Option<i32>,
    recent_stderr: &Mutex<Vec<String>>,
    log_path: &Path,
    log_path_str: &str,
    detected_node_version: &str,
    node_binary: &str,
    install_command: &str,
    platform: &str,
) -> LocalRuntimeBootStatus {
    let raw_stderr_tail = recent_stderr
        .lock()
        .ok()
        .map(|lines| lines.join("\n"))
        .unwrap_or_default();
    let stderr_tail = unwrap_cli_json_error_stderr(&raw_stderr_tail);
    let code_label = exit_code
        .map(|c| format!("退出码 {c}"))
        .unwrap_or_else(|| "异常中止".to_string());
    let detail = if stderr_tail.trim().is_empty() {
        format!("本地 Leaf Agent 后台服务意外退出（{code_label}）。")
    } else {
        format!(
            "本地 Leaf Agent 后台服务意外退出（{code_label}）：{}",
            stderr_tail.trim()
        )
    };
    ensure_log_dir_and_append(
        log_path,
        &format!("[leaf-desktop] runtime_crashed ({code_label}): {detail}"),
    );
    LocalRuntimeBootStatus {
        phase: "crashed".to_string(),
        error_code: Some("runtime_crashed".to_string()),
        gateway_url: None,
        detected_node_version: Some(detected_node_version.to_string()),
        node_binary: node_binary.to_string(),
        node_source: None,
        required_node_version: minimum_node_version(),
        install_command: install_command.to_string(),
        log_path: log_path_str.to_string(),
        detail: Some(detail),
        platform: platform.to_string(),
        app_version: DESKTOP_APP_VERSION.to_string(),
        build_sha: DESKTOP_BUILD_SHA.to_string(),
        launch_generation: crashed_gen,
        auto_restarting: None,
        restart_attempt: None,
        max_restart_attempts: None,
        next_retry_delay_ms: None,
        circuit_open: None,
        theme: None,
        skin: None,
    }
}
