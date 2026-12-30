use std::time::{SystemTime, UNIX_EPOCH};

const APP_COMMANDS: &[&str] = &[
    "leaf_desktop_scan_local_tools",
    "leaf_desktop_get_capability_config",
    "leaf_desktop_save_capability_config",
    "leaf_desktop_pause_node",
    "leaf_desktop_panic_stop",
    "leaf_desktop_get_node_status",
    "leaf_desktop_open_quick_dispatch",
    "leaf_desktop_pick_workspace_directory",
    "leaf_desktop_get_local_runtime_status",
    "leaf_desktop_retry_local_runtime",
    "leaf_desktop_confirm_quit",
    "leaf_desktop_cancel_quit",
    "leaf_desktop_upgrade_pending",
    "leaf_desktop_restart_after_upgrade",
    "leaf_desktop_save_text_file",
    "leaf_desktop_send_notification",
    "leaf_desktop_set_unread_count",
    "leaf_desktop_focus_main_window",
    "leaf_desktop_take_pending_deep_links",
];

fn sanitize_build_sha(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(12)
        .collect();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned.to_ascii_lowercase())
    }
}

// Git resolves both .git files and the shared refs directory of linked worktrees.
fn git_path(name: &str) -> Option<std::path::PathBuf> {
    let output = std::process::Command::new("git")
        .args(["rev-parse", "--git-path", name])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    Some(String::from_utf8(output.stdout).ok()?.trim().into())
}

fn watch_build_inputs() {
    // Tauri watches resources/runtime for initial staging. A missing file
    // would make Cargo rerun this script on every unstaged development build.
    let meta = "resources/runtime/packages/cli/dist/.runtime-bundle-meta.json";
    if std::path::Path::new(meta).is_file() {
        println!("cargo:rerun-if-changed={meta}");
    }
    let Some(head) = git_path("HEAD") else {
        return; // Source archives have no Git metadata.
    };
    println!("cargo:rerun-if-changed={}", head.display());
    let Ok(contents) = std::fs::read_to_string(head) else {
        return;
    };
    let Some(reference) = contents.trim().strip_prefix("ref: ").and_then(git_path) else {
        return; // Detached HEAD.
    };
    // A packed branch can become a loose ref on the next commit.
    if !reference.exists() {
        if let Some(packed) = git_path("packed-refs").filter(|p| p.is_file()) {
            println!("cargo:rerun-if-changed={}", packed.display());
        }
    }
    if let Some(path) = reference.ancestors().find(|p| p.exists()) {
        println!("cargo:rerun-if-changed={}", path.display());
    }
}

fn resolve_desktop_build_sha() -> String {
    if let Ok(env_sha) = std::env::var("LEAF_DESKTOP_BUILD_SHA") {
        if let Some(cleaned) = sanitize_build_sha(&env_sha) {
            return cleaned;
        }
    }
    if let Ok(output) = std::process::Command::new("git")
        .args(["rev-parse", "--short=8", "HEAD"])
        .output()
    {
        if output.status.success() {
            let stdout = String::from_utf8_lossy(&output.stdout);
            if let Some(cleaned) = sanitize_build_sha(&stdout) {
                return cleaned;
            }
        }
    }
    "dev".to_string()
}

fn format_utc_from_unix_secs(unix_secs: u64) -> (String, String) {
    let days = (unix_secs / 86_400) as i64;
    let secs_of_day = unix_secs % 86_400;
    let hour = (secs_of_day / 3_600) as u32;
    let minute = ((secs_of_day % 3_600) / 60) as u32;
    let second = (secs_of_day % 60) as u32;

    // Howard Hinnant's civil-from-days algorithm (UTC proleptic Gregorian calendar).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let year = y + if month <= 2 { 1 } else { 0 };

    let iso = format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z");
    let seq = format!("{year:04}{month:02}{day:02}{hour:02}{minute:02}");
    (iso, seq)
}

fn is_iso_utc_prefix(bytes: &[u8]) -> bool {
    if bytes.len() < 20 {
        return false;
    }
    let digit_positions = [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18];
    if !digit_positions.iter().all(|&i| bytes[i].is_ascii_digit()) {
        return false;
    }
    bytes[4] == b'-'
        && bytes[7] == b'-'
        && (bytes[10] == b'T' || bytes[10] == b't')
        && bytes[13] == b':'
        && bytes[16] == b':'
}

fn sanitize_built_at(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return None;
    }
    if !trimmed.bytes().all(|b| {
        b.is_ascii_digit() || matches!(b, b'-' | b':' | b'.' | b'T' | b't' | b'Z' | b'z' | b'+')
    }) {
        return None;
    }
    if !is_iso_utc_prefix(trimmed.as_bytes()) {
        return None;
    }
    Some(trimmed.to_string())
}

fn derive_build_seq_from_iso_utc(iso: &str) -> Option<String> {
    let bytes = iso.as_bytes();
    if !is_iso_utc_prefix(bytes) {
        return None;
    }
    let last = *bytes.last()?;
    if !matches!(last, b'Z' | b'z') {
        return None;
    }
    let mut seq = String::with_capacity(12);
    seq.push_str(&iso[0..4]);
    seq.push_str(&iso[5..7]);
    seq.push_str(&iso[8..10]);
    seq.push_str(&iso[11..13]);
    seq.push_str(&iso[14..16]);
    Some(seq)
}

fn sanitize_build_seq(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 15 {
        return None;
    }
    if !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(trimmed.to_string())
}

fn resolve_desktop_build_timestamp() -> (String, String) {
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let (generated_iso, generated_seq) = format_utc_from_unix_secs(now_secs);

    let built_at = std::env::var("LEAF_DESKTOP_BUILT_AT")
        .ok()
        .and_then(|v| sanitize_built_at(&v))
        .unwrap_or(generated_iso);

    let build_seq = std::env::var("LEAF_DESKTOP_BUILD_SEQ")
        .ok()
        .and_then(|v| sanitize_build_seq(&v))
        .or_else(|| derive_build_seq_from_iso_utc(&built_at))
        .unwrap_or(generated_seq);

    (built_at, build_seq)
}

fn main() {
    watch_build_inputs();
    let build_sha = resolve_desktop_build_sha();
    let (built_at, build_seq) = resolve_desktop_build_timestamp();
    println!("cargo:rustc-env=LEAF_DESKTOP_BUILD_SHA={build_sha}");
    println!("cargo:rerun-if-env-changed=LEAF_DESKTOP_BUILD_SHA");
    println!("cargo:rustc-env=LEAF_DESKTOP_BUILT_AT={built_at}");
    println!("cargo:rerun-if-env-changed=LEAF_DESKTOP_BUILT_AT");
    println!("cargo:rustc-env=LEAF_DESKTOP_BUILD_SEQ={build_seq}");
    println!("cargo:rerun-if-env-changed=LEAF_DESKTOP_BUILD_SEQ");

    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(APP_COMMANDS)),
    )
    .expect("failed to run tauri-build");
}
