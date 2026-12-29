//! Resolve the desktop profile once, before Tauri starts threads or registers its
//! single-instance plugin. All native path resolvers and both children must see
//! the same absolute directory, even when the runtime changes working directory.
use std::io;
use std::path::{Path, PathBuf};

fn absolute(path: &Path) -> io::Result<PathBuf> {
    let path = std::env::current_dir()?.join(path);
    #[cfg(not(windows))]
    let path = crate::sidecar::normalize_posix_path_lexically(&path);
    Ok(path)
}

fn isolated_dir(
    default: &Path,
    explicit: Option<&str>,
    force: bool,
) -> io::Result<Option<PathBuf>> {
    if let Some(raw) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        let dir = absolute(Path::new(raw))?;
        let default = absolute(default)?;
        if dir != default {
            std::fs::create_dir_all(&dir)?;
            let resolved = dir.canonicalize()?;
            if default.canonicalize().is_ok_and(|other| other == resolved) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "LEAF_DATA_DIR aliases the default profile",
                ));
            }
            return Ok(Some(dir));
        }
    }
    if force {
        // Never delete a user's work on exit. Flag-only launches get a fresh profile.
        return Ok(Some(
            tempfile::Builder::new()
                .prefix("leaf-isolated-")
                .tempdir()?
                .keep(),
        ));
    }
    Ok(None)
}

pub(crate) fn isolated() -> bool {
    std::env::var("LEAF_ISOLATED_INSTANCE").as_deref() == Ok("1")
}

pub(crate) fn configure() -> io::Result<bool> {
    let explicit = std::env::var_os("LEAF_DATA_DIR");
    let explicit = explicit
        .as_ref()
        .map(|s| s.to_str().ok_or(io::ErrorKind::InvalidInput))
        .transpose()?;
    let default = crate::local_runtime::default_data_dir();
    let Some(dir) = isolated_dir(&default, explicit, isolated())? else {
        return Ok(false);
    };
    let dir = dir.to_str().ok_or(io::ErrorKind::InvalidInput)?;
    // Called only at single-threaded startup. Do not inherit another Leaf
    // session's sockets, settings, remote pairing, credentials or gateway URL.
    for (key, _) in std::env::vars_os() {
        let name = key.to_string_lossy().to_ascii_uppercase();
        let allow_dev_override = cfg!(any(debug_assertions, test))
            && matches!(
                name.as_str(),
                "LEAF_NODE_BIN"
                    | "LEAF_DESKTOP_NODE_BIN"
                    | "LEAF_DESKTOP_RUNTIME_ROOT"
                    | "LEAF_DESKTOP_SIDECAR_ENTRY"
                    | "LEAF_DESKTOP_PICK_DIR"
            );
        if name.starts_with("LEAF_")
            && !allow_dev_override
            && !matches!(
                name.as_str(),
                "LEAF_DESKTOP_IPC_SELFTEST"
                    | "LEAF_DESKTOP_DISABLE_GPU"
                    | "LEAF_DESKTOP_SUPPRESS_FATAL_DIALOG"
                    | "LEAF_NO_UPDATE_CHECK"
                    | "LEAF_DISABLE_UPDATE_CHECK"
                    | "LEAF_SKILLS_DIR"
                    | "LEAF_MODEL_PROVIDER"
                    | "LEAF_TEST_FORCE_DRIVER"
                    | "LEAF_RUNNER_AUTO_DISPATCH"
                    | "LEAF_REQUIRE_AUTH"
                    | "LEAF_AUTH_PASSPHRASE"
                    | "LEAF_SANDBOX_MODE"
                    | "LEAF_SANDBOX_DENY_READ"
                    | "LEAF_CODEX_DISABLE_WORKSPACE_NETWORK"
                    | "LEAF_SKIP_CLI_AUTH_PROBE"
                    | "LEAF_SKIP_SHELL_ENV_HYDRATION"
            )
        {
            std::env::remove_var(key);
        }
    }
    std::env::set_var("LEAF_ISOLATED_INSTANCE", "1");
    std::env::set_var("LEAF_DATA_DIR", dir);
    std::env::set_var("LEAF_GATEWAY_HOST", "127.0.0.1");
    std::env::set_var("LEAF_GATEWAY_PORT", "0");
    std::env::set_var("LEAF_DESKTOP_DISABLE_WSS", "1");
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_default_launches_join_the_daily_instance() {
        let home = tempfile::tempdir().unwrap();
        let default = home.path().join(".leaf");
        for value in [None, Some("  "), default.to_str()] {
            assert_eq!(isolated_dir(&default, value, false).unwrap(), None);
        }
        let custom = home.path().join("另一个实例");
        assert_eq!(
            isolated_dir(&default, custom.to_str(), false).unwrap(),
            Some(custom.clone())
        );
        assert_eq!(
            isolated_dir(&default, custom.to_str(), true).unwrap(),
            Some(custom)
        );
        let first = isolated_dir(&default, None, true).unwrap().unwrap();
        let second = isolated_dir(&default, default.to_str(), true)
            .unwrap()
            .unwrap();
        assert_ne!(first, second);
        for dir in [first, second] {
            assert!(dir.is_absolute() && dir.is_dir() && dir != default);
            std::fs::remove_dir(dir).unwrap();
        }
    }

    #[test]
    fn startup_pins_relative_profile_before_resolving_any_endpoint() {
        const PROBE: &str = "DESKTOP_PROFILE_CHILD_TEST";
        if std::env::var_os(PROBE).is_none() {
            // Run startup in a dedicated process so other tests keep their environment.
            let tmp = tempfile::tempdir().unwrap();
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "instance::tests::startup_pins_relative_profile_before_resolving_any_endpoint",
                ])
                .current_dir(tmp.path())
                .env(PROBE, "1")
                .env("HOME", tmp.path())
                .env("LEAF_DATA_DIR", "profile")
                .env_remove("LEAF_ISOLATED_INSTANCE")
                .env("LEAF_GATEWAY_PORT", "17820")
                .env("LEAF_GATEWAY_URL", "http://127.0.0.1:17820")
                .env("LEAF_DESKTOP_GATEWAY_URL", "http://127.0.0.1:17820")
                .env("LEAF_DESKTOP_SIDECAR_SOCK", "daily.sock")
                .env("LEAF_CTX_PROXY_SOCK", "proxy.sock")
                .env("LEAF_STATE_DB", "daily.db")
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }

        assert!(configure().unwrap());
        let dir = std::env::current_dir().unwrap().join("profile");
        assert_eq!(crate::local_runtime::resolve_local_data_dir(), dir);
        for key in [
            "LEAF_DESKTOP_GATEWAY_URL",
            "LEAF_GATEWAY_URL",
            "LEAF_DESKTOP_SIDECAR_SOCK",
            "LEAF_CTX_PROXY_SOCK",
            "LEAF_STATE_DB",
        ] {
            assert!(std::env::var_os(key).is_none(), "{key}");
        }
        assert_eq!(std::env::var("LEAF_GATEWAY_PORT").unwrap(), "0");
        assert_eq!(std::env::var("LEAF_GATEWAY_HOST").unwrap(), "127.0.0.1");
        assert_eq!(std::env::var("LEAF_DESKTOP_DISABLE_WSS").unwrap(), "1");
        let endpoint = crate::sidecar::resolve_sidecar_endpoint(None, None);
        std::env::remove_var("LEAF_DATA_DIR");
        std::env::remove_var("LEAF_ISOLATED_INSTANCE");
        assert_ne!(
            endpoint,
            crate::sidecar::resolve_sidecar_endpoint(None, None)
        );
    }

    #[cfg(unix)]
    #[test]
    fn alias_to_daily_data_fails_before_registering_any_plugin() {
        let home = tempfile::tempdir().unwrap();
        let alias = home.path().join("alias");
        std::os::unix::fs::symlink(home.path(), &alias).unwrap();
        assert!(isolated_dir(home.path(), alias.to_str(), false).is_err());
    }
}
