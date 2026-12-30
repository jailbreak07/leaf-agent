use super::*;

#[cfg(unix)]
use crate::sidecar::write_fake_node_script;

#[cfg(unix)]
#[tokio::test]
async fn bundled_node_takes_priority_over_system_node_and_reports_bundled_source() {
    use crate::sidecar::{
        collect_bundled_node_candidates_for, probe_node_binary_version,
        select_node_runtime_with_bundled, NodeRuntimeSource,
    };

    let base = std::env::temp_dir().join(format!(
        "leaf-runtime-bundled-priority-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&base);
    let res_dir = base.join("app-resources");
    let bundled_node = res_dir.join("resources/runtime/node/bin/node");
    write_fake_node_script(&bundled_node, "#!/bin/sh\necho v24.15.0\n", true);

    let bundled_candidates =
        collect_bundled_node_candidates_for(Some(&res_dir), None, None, None, false);
    assert_eq!(
        bundled_candidates,
        vec![bundled_node.to_string_lossy().into_owned()]
    );

    let mut system_scanned = false;
    let resolution = select_node_runtime_with_bundled(
        &bundled_candidates,
        || {
            system_scanned = true;
            Vec::new()
        },
        |cand| {
            let bin = cand.to_string();
            async move { probe_node_binary_version(&bin).await }
        },
    )
    .await;
    assert!(
        !system_scanned,
        "healthy bundled Node must skip system discovery: {resolution:?}"
    );

    match resolution {
        NodeRuntimeResolution::Ready {
            binary,
            version,
            source,
            probed,
        } => {
            assert_eq!(binary, bundled_node.to_string_lossy());
            assert_eq!(version, "v24.15.0");
            assert_eq!(source, NodeRuntimeSource::Bundled);
            assert_eq!(source.as_str(), "bundled");
            assert_eq!(probed.len(), 1);
        }
        other => panic!("expected Ready with bundled Node, got {other:?}"),
    }

    let _ = std::fs::remove_dir_all(&base);
}

#[cfg(unix)]
#[tokio::test]
async fn non_executable_or_missing_bundled_node_falls_back_to_system_node() {
    use crate::sidecar::{
        collect_bundled_node_candidates_for, probe_node_binary_version,
        select_node_runtime_with_bundled, NodeRuntimeSource,
    };

    let base = std::env::temp_dir().join(format!(
        "leaf-runtime-bundled-fallback-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&base);
    let res_dir = base.join("app-resources");
    let non_exec_bundled = res_dir.join("resources/runtime/node/bin/node");
    let system_node = base.join("sys/bin/node");
    write_fake_node_script(&non_exec_bundled, "#!/bin/sh\necho v24.15.0\n", false);
    write_fake_node_script(&system_node, "#!/bin/sh\necho v24.21.0\n", true);

    // Non-executable bundled binary must be skipped by candidate discovery
    let bundled_candidates =
        collect_bundled_node_candidates_for(Some(&res_dir), None, None, None, false);
    assert!(
        bundled_candidates.is_empty(),
        "non-executable bundled node must not be selected: {bundled_candidates:?}"
    );

    let resolution = select_node_runtime_with_bundled(
        &bundled_candidates,
        || vec![system_node.to_string_lossy().into_owned()],
        |cand| {
            let bin = cand.to_string();
            async move { probe_node_binary_version(&bin).await }
        },
    )
    .await;

    match resolution {
        NodeRuntimeResolution::Ready {
            binary,
            version,
            source,
            probed,
        } => {
            assert_eq!(binary, system_node.to_string_lossy());
            assert_eq!(version, "v24.21.0");
            assert_eq!(source, NodeRuntimeSource::System);
            assert_eq!(source.as_str(), "system");
            assert_eq!(probed.len(), 1);
        }
        other => panic!("expected Ready with system fallback Node, got {other:?}"),
    }

    let _ = std::fs::remove_dir_all(&base);
}

#[cfg(unix)]
#[tokio::test]
async fn broken_or_too_old_bundled_node_falls_back_to_system_node_with_diagnostics() {
    use crate::sidecar::{
        collect_bundled_node_candidates_for, probe_node_binary_version,
        select_node_runtime_with_bundled, NodeRuntimeSource,
    };

    let base = std::env::temp_dir().join(format!(
        "leaf-runtime-bundled-broken-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&base);
    let res_dir = base.join("app-resources");
    let old_bundled = res_dir.join("resources/runtime/node/bin/node");
    let system_node = base.join("sys/bin/node");
    write_fake_node_script(&old_bundled, "#!/bin/sh\necho v24.14.99\n", true);
    write_fake_node_script(&system_node, "#!/bin/sh\necho v25.0.0\n", true);

    let bundled_candidates =
        collect_bundled_node_candidates_for(Some(&res_dir), None, None, None, false);
    assert_eq!(bundled_candidates.len(), 1);

    let resolution = select_node_runtime_with_bundled(
        &bundled_candidates,
        || vec![system_node.to_string_lossy().into_owned()],
        |cand| {
            let bin = cand.to_string();
            async move { probe_node_binary_version(&bin).await }
        },
    )
    .await;

    match resolution {
        NodeRuntimeResolution::Ready {
            binary,
            version,
            source,
            probed,
        } => {
            assert_eq!(binary, system_node.to_string_lossy());
            assert_eq!(version, "v25.0.0");
            assert_eq!(source, NodeRuntimeSource::System);
            assert_eq!(probed.len(), 2);
            let summary = format_probed_node_candidates(&probed);
            assert!(summary.contains("v24.14.99"));
            assert!(summary.contains("v25.0.0"));
        }
        other => panic!("expected Ready via system fallback, got {other:?}"),
    }

    // Also verify crashing bundled binary falls back to system Node
    write_fake_node_script(&old_bundled, "#!/bin/sh\nexit 127\n", true);
    let resolution_broken = select_node_runtime_with_bundled(
        &bundled_candidates,
        || vec![system_node.to_string_lossy().into_owned()],
        |cand| {
            let bin = cand.to_string();
            async move { probe_node_binary_version(&bin).await }
        },
    )
    .await;
    match resolution_broken {
        NodeRuntimeResolution::Ready {
            binary,
            source,
            probed,
            ..
        } => {
            assert_eq!(binary, system_node.to_string_lossy());
            assert_eq!(source, NodeRuntimeSource::System);
            assert_eq!(probed.len(), 2);
            assert!(
                matches!(&probed[0].probe, crate::sidecar::NodeCandidateProbe::Failed { reason }
                    if reason.ends_with(" 127")),
                "expected bundled script to exit with status 127: {probed:?}"
            );
        }
        other => {
            panic!("expected Ready via system fallback after broken bundled node, got {other:?}")
        }
    }

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn bundled_node_candidate_discovery_supports_windows_node_exe_layout() {
    use crate::sidecar::collect_bundled_node_candidates_for;

    let base = std::env::temp_dir().join(format!(
        "leaf-runtime-bundled-win-layout-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&base);
    let res_dir = base.join("win-resources");
    let win_node = res_dir
        .join("resources")
        .join("runtime")
        .join("node")
        .join("node.exe");
    std::fs::create_dir_all(win_node.parent().unwrap()).unwrap();
    std::fs::write(&win_node, b"MZ-fake-node-exe").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&win_node, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    let found = collect_bundled_node_candidates_for(Some(&res_dir), None, None, None, true);
    assert_eq!(found, vec![win_node.to_string_lossy().into_owned()]);

    let _ = std::fs::remove_dir_all(&base);
}
