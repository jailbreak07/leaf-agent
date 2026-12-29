//! `leaf-proc`: Cross-platform OS kernel-level Process Envelope library & binary.
//!
//! - Windows: Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, optional
//!   `JOB_OBJECT_LIMIT_BREAKAWAY_OK`), `CREATE_SUSPENDED` -> `AssignProcessToJobObject` ->
//!   `ResumeThread`, `--owner-pid` + `--owner-pipe` host-crash/STOP watchdog, and
//!   `QueryInformationJobObject` zero-active drain.
//! - Linux: cgroup v2 leaf scope (`cgroup.kill`) when writable, with automatic fallback to
//!   `PR_SET_CHILD_SUBREAPER` + `/proc/(pid, starttime)` sweep + `PR_SET_PDEATHSIG` / owner-fd.
//! - macOS: `setpgid` + `LEAF_ENVELOPE_ID` env tagging + `sysctl(KERN_PROCARGS2)` env parsing +
//!   `(pid, lstart)` identity verification with transitive exemption for LaunchServices desktop
//!   apps (`XPC_SERVICE_NAME=application.*`) and their helper subtrees.

pub mod platform;
pub mod protocol;

pub use platform::{probe_capabilities_json, run_envelope};
pub use protocol::{
    is_exempt_macos_xpc_env_entry, map_unix_exit_code, parse_kern_procargs2_env, EnvelopeConfig,
    EnvelopeOutcome, OwnerControlBuffer, StatusWriter, DEFAULT_DRAIN_TIMEOUT_MS, DEFAULT_GRACE_MS,
    LEAF_ENVELOPE_ID_ENV,
};
