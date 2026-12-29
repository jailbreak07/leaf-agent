//! CLI entrypoint for `leaf-proc`, designed for Node host invocation and Tauri sidecar bundling.

use std::env;
use std::io::Write;
use std::path::PathBuf;
use std::process::ExitCode;

#[cfg(not(windows))]
use leaf_proc::map_unix_exit_code;
use leaf_proc::{
    probe_capabilities_json, run_envelope, EnvelopeConfig, StatusWriter, DEFAULT_DRAIN_TIMEOUT_MS,
    DEFAULT_GRACE_MS,
};

fn usage() -> &'static str {
    "Usage: leaf-proc [OPTIONS] -- <PROGRAM> [ARGS...]\n\
     Options:\n\
       --probe                      Print JSON OS capability probe and exit 0\n\
       --envelope-id <ID>           Unique envelope identifier (default: pid-based)\n\
       --cwd <DIR>                  Working directory for child process\n\
       --grace-ms <MS>              Graceful shutdown window before forced kill (default: 1500)\n\
       --drain-timeout-ms <MS>      Max drain wait for 0 active descendants (default: 3000)\n\
       --allow-breakaway            Windows: enable JOB_OBJECT_LIMIT_BREAKAWAY_OK\n\
       --windows-hide               Windows: avoid opening a new console window\n\
       --owner-pipe <PATH>          Owner watchdog pipe path (EOF/STOP triggers teardown)\n\
       --owner-fd <FD>              POSIX: inherited owner watchdog fd (EOF/STOP triggers teardown)\n\
       --owner-pid <PID>            Windows: owner process PID (death triggers immediate teardown)\n\
       --status-file <PATH>         Append NDJSON lifecycle events to file\n\
       -h, --help                   Show this help message"
}

fn parse_args<I: IntoIterator<Item = String>>(iter: I) -> Result<Option<EnvelopeConfig>, String> {
    let mut args = iter.into_iter();
    let _bin = args.next();

    let mut envelope_id: Option<String> = None;
    let mut cwd: Option<PathBuf> = None;
    let mut grace_ms = DEFAULT_GRACE_MS;
    let mut drain_timeout_ms = DEFAULT_DRAIN_TIMEOUT_MS;
    let mut allow_breakaway = false;
    let mut windows_hide = false;
    let mut owner_pipe: Option<String> = None;
    let mut owner_fd: Option<i32> = None;
    let mut owner_pid: Option<u32> = None;
    let mut status_file: Option<PathBuf> = None;

    let mut program: Option<String> = None;
    let mut child_args: Vec<String> = Vec::new();
    let mut in_child_args = false;

    while let Some(arg) = args.next() {
        if in_child_args {
            if program.is_none() {
                program = Some(arg);
            } else {
                child_args.push(arg);
            }
            continue;
        }
        match arg.as_str() {
            "--probe" => {
                println!("{}", probe_capabilities_json());
                return Ok(None);
            }
            "-h" | "--help" => {
                println!("{}", usage());
                return Ok(None);
            }
            "--" => {
                in_child_args = true;
            }
            "--envelope-id" => {
                envelope_id = Some(
                    args.next()
                        .ok_or_else(|| "--envelope-id requires a value".to_string())?,
                );
            }
            "--cwd" => {
                cwd =
                    Some(PathBuf::from(args.next().ok_or_else(|| {
                        "--cwd requires a directory path".to_string()
                    })?));
            }
            "--grace-ms" => {
                let raw = args
                    .next()
                    .ok_or_else(|| "--grace-ms requires a number".to_string())?;
                grace_ms = raw
                    .parse::<u64>()
                    .map_err(|_| format!("invalid --grace-ms value: {}", raw))?;
            }
            "--drain-timeout-ms" => {
                let raw = args
                    .next()
                    .ok_or_else(|| "--drain-timeout-ms requires a number".to_string())?;
                drain_timeout_ms = raw
                    .parse::<u64>()
                    .map_err(|_| format!("invalid --drain-timeout-ms value: {}", raw))?;
            }
            "--allow-breakaway" => {
                allow_breakaway = true;
            }
            "--windows-hide" => {
                windows_hide = true;
            }
            "--owner-pipe" => {
                owner_pipe = Some(
                    args.next()
                        .ok_or_else(|| "--owner-pipe requires a path".to_string())?,
                );
            }
            "--owner-fd" => {
                let raw = args
                    .next()
                    .ok_or_else(|| "--owner-fd requires a non-negative integer fd".to_string())?;
                let parsed = raw
                    .parse::<i32>()
                    .map_err(|_| format!("invalid --owner-fd value: {}", raw))?;
                if parsed < 0 {
                    return Err(format!("invalid --owner-fd value (must be >= 0): {}", raw));
                }
                owner_fd = Some(parsed);
            }
            "--owner-pid" => {
                let raw = args
                    .next()
                    .ok_or_else(|| "--owner-pid requires a positive integer PID".to_string())?;
                let parsed = raw
                    .parse::<u32>()
                    .map_err(|_| format!("invalid --owner-pid value: {}", raw))?;
                if parsed == 0 {
                    return Err("invalid --owner-pid value: 0".to_string());
                }
                owner_pid = Some(parsed);
            }
            "--status-file" => {
                status_file =
                    Some(PathBuf::from(args.next().ok_or_else(|| {
                        "--status-file requires a path".to_string()
                    })?));
            }
            other if other.starts_with('-') => {
                return Err(format!("unknown option: {}", other));
            }
            other => {
                program = Some(other.to_string());
                in_child_args = true;
            }
        }
    }

    let program = program.ok_or_else(|| "missing <PROGRAM> after '--'".to_string())?;
    let envelope_id = envelope_id.unwrap_or_else(|| format!("leaf-env-{}", std::process::id()));

    Ok(Some(EnvelopeConfig {
        envelope_id,
        program,
        args: child_args,
        cwd,
        grace_ms,
        drain_timeout_ms,
        allow_breakaway,
        windows_hide,
        owner_pipe,
        owner_fd,
        owner_pid,
        status_file,
    }))
}

fn main() -> ExitCode {
    let cfg = match parse_args(env::args()) {
        Ok(Some(cfg)) => cfg,
        Ok(None) => return ExitCode::SUCCESS,
        Err(msg) => {
            eprintln!("leaf-proc error: {}\n{}", msg, usage());
            return ExitCode::from(2);
        }
    };

    let status = StatusWriter::new(cfg.status_file.clone());
    match run_envelope(&cfg, &status) {
        Ok(outcome) => {
            #[cfg(windows)]
            {
                let _ = std::io::stdout().flush();
                let _ = std::io::stderr().flush();
                std::process::exit(outcome.exit_code);
            }
            #[cfg(not(windows))]
            {
                let _ = std::io::stdout().flush();
                ExitCode::from(map_unix_exit_code(outcome.exit_code))
            }
        }
        Err(err) => {
            eprintln!("leaf-proc error: {}", err);
            ExitCode::from(1)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_negative_owner_fd() {
        let err = parse_args(
            ["leaf-proc", "--owner-fd", "-1", "--", "echo", "ok"]
                .into_iter()
                .map(String::from),
        )
        .unwrap_err();
        assert!(err.contains("--owner-fd"), "unexpected error: {}", err);

        let err_min = parse_args(
            ["leaf-proc", "--owner-fd", "-42", "--", "echo", "ok"]
                .into_iter()
                .map(String::from),
        )
        .unwrap_err();
        assert!(
            err_min.contains("--owner-fd"),
            "unexpected error: {}",
            err_min
        );
    }

    #[test]
    fn accepts_non_negative_owner_fd() {
        let cfg = parse_args(
            ["leaf-proc", "--owner-fd", "3", "--", "echo", "ok"]
                .into_iter()
                .map(String::from),
        )
        .expect("expected valid parse")
        .expect("expected EnvelopeConfig");
        assert_eq!(cfg.owner_fd, Some(3));
    }
}
