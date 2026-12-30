use super::*;

#[test]
fn dock_reopens_hidden_or_minimized_main_even_with_visible_viewers() {
    assert!(super::dock_reopen_needs_focus(true, false, false));
    assert!(super::dock_reopen_needs_focus(true, true, true));
    assert!(super::dock_reopen_needs_focus(false, true, false));
    assert!(!super::dock_reopen_needs_focus(true, true, false));
}

#[test]
fn main_close_only_hides_on_confirmed_tray_hide() {
    use super::{main_window_close_effect, WindowCloseEffect::*};

    let hide = json!({ "state": { "hideOnClose": true } });
    let quit = json!({ "state": { "hideOnClose": false }, "shouldExitProcess": false });
    let override_exit = json!({ "hidden": true, "shouldExitProcess": true });
    assert_eq!(main_window_close_effect(false, Some(&hide)), Quit);
    assert_eq!(main_window_close_effect(false, None), Quit);
    assert_eq!(main_window_close_effect(true, Some(&hide)), Hide);
    assert_eq!(main_window_close_effect(true, Some(&quit)), Quit);
    assert_eq!(main_window_close_effect(true, Some(&override_exit)), Quit);
    // A missing or malformed reply must still reach the quit guard.
    assert_eq!(main_window_close_effect(true, None), Quit);
    assert_eq!(main_window_close_effect(true, Some(&json!({}))), Quit);
}

#[test]
fn skip_user_quit_probe_only_before_gateway_and_sidecar_can_report_work() {
    use super::can_skip_user_quit_probe;

    for phase in ["starting", "error", "crashed"] {
        assert!(can_skip_user_quit_probe(phase, false, 0, false));
        // A live Gateway can precede the sidecar handoff and publication of ready.
        assert!(!can_skip_user_quit_probe(phase, true, 0, false));
        assert!(!can_skip_user_quit_probe(phase, false, 1, false));
        // The connected sidecar may have its own remote execution leases.
        assert!(!can_skip_user_quit_probe(phase, false, 0, true));
    }
    for phase in ["ready", "unknown"] {
        assert!(!can_skip_user_quit_probe(phase, false, 0, false));
    }
}

#[test]
fn r83_exit_shutdown_budget_grants_graceful_wal_checkpoint_window() {
    assert_eq!(EXIT_SHUTDOWN_MAX_BLOCK_MS, 6_500);
    let budget = Duration::from_millis(EXIT_SHUTDOWN_MAX_BLOCK_MS);
    let grace = crate::local_runtime::compute_bounded_shutdown_grace(budget);
    assert_eq!(grace, Duration::from_millis(5_500));
    assert!(
        grace > Duration::from_millis(crate::local_runtime::LOCAL_RUNTIME_SHUTDOWN_TIMEOUT_MS),
        "host grace must exceed the inline child shutdown budget"
    );
    assert!(
        budget.saturating_sub(grace) >= Duration::from_millis(1_000),
        "must leave >= 1000ms headroom for force-kill and reap"
    );
}
