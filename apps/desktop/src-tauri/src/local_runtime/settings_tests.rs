use super::*;

use std::net::TcpListener;

#[test]
fn boot_appearance_reads_settings_json_resolves_skin_rgb_and_builds_safe_init_script() {
    let tmp = tempfile::tempdir().expect("create tempdir");
    let default_settings = resolve_local_settings_path_with(tmp.path(), None, None);
    assert_eq!(default_settings, tmp.path().join("settings.json"));
    let custom_settings =
        resolve_local_settings_path_with(tmp.path(), None, Some("/custom/leaf/settings.json"));
    assert_eq!(custom_settings, PathBuf::from("/custom/leaf/settings.json"));
    let explicit_dir_wins = resolve_local_settings_path_with(
        tmp.path(),
        Some("/explicit/data"),
        Some("/custom/leaf/settings.json"),
    );
    assert_eq!(explicit_dir_wins, tmp.path().join("settings.json"));

    // Missing file -> empty appearance, no init script, but native canvas still matches the
    // current system appearance before the WebView CSS is available.
    let missing = read_persisted_boot_appearance_from_path(&default_settings);
    assert_eq!(missing, BootAppearance::default());
    assert_eq!(boot_window_background_rgb(&missing, None), (242, 245, 243));
    assert_eq!(build_boot_appearance_init_script(&missing), None);

    // Valid persisted Console uiPrefs.
    std::fs::write(
        &default_settings,
        r#"{"uiPrefs":{"theme":"dark","skin":"iris","fontSize":"lg"},"uiPrefsUpdatedAt":1700000000000}"#,
    )
    .expect("write settings.json");
    let persisted = read_persisted_boot_appearance_from_path(&default_settings);
    assert_eq!(
        persisted,
        BootAppearance {
            theme: Some("dark".to_string()),
            skin: Some("iris".to_string()),
        }
    );
    assert_eq!(
        boot_window_background_rgb(&persisted, Some(tauri::Theme::Light)),
        (23, 26, 33)
    );
    assert_eq!(
        build_boot_appearance_init_script(&persisted).as_deref(),
        Some(r#"window.__LEAF_BOOT_APPEARANCE__={"theme":"dark","skin":"iris"};"#)
    );

    // System theme keeps skin in init script and resolves the native backdrop immediately.
    let system_estuary = parse_boot_appearance_from_settings_json(
        r#"{"uiPrefs":{"theme":"system","skin":"estuary"}}"#,
    );
    assert_eq!(
        boot_window_background_rgb(&system_estuary, Some(tauri::Theme::Dark)),
        (20, 23, 23)
    );
    assert_eq!(
        build_boot_appearance_init_script(&system_estuary).as_deref(),
        Some(r#"window.__LEAF_BOOT_APPEARANCE__={"theme":"system","skin":"estuary"};"#)
    );
    let linen_dark =
        parse_boot_appearance_from_settings_json(r#"{"uiPrefs":{"theme":"dark","skin":"linen"}}"#);
    assert_eq!(
        boot_window_background_rgb(&linen_dark, Some(tauri::Theme::Light)),
        (21, 20, 19)
    );
    let slate_light =
        parse_boot_appearance_from_settings_json(r#"{"uiPrefs":{"theme":"light","skin":"slate"}}"#);
    assert_eq!(
        boot_window_background_rgb(&slate_light, Some(tauri::Theme::Dark)),
        (243, 244, 246)
    );

    // Untrusted / malformed values are rejected fail-closed.
    let bad = parse_boot_appearance_from_settings_json(
        r#"{"uiPrefs":{"theme":"dark\";alert(1)//","skin":"<script>"}}"#,
    );
    assert_eq!(bad, BootAppearance::default());
    assert_eq!(build_boot_appearance_init_script(&bad), None);
    assert_eq!(
        parse_boot_appearance_from_settings_json("not valid json"),
        BootAppearance::default()
    );
}

#[test]
fn boot_background_follows_native_theme_only_for_system_preferences() {
    use tauri::Theme::{Dark, Light};
    let mut appearance = BootAppearance {
        theme: None,
        skin: Some("estuary".to_string()),
    };
    let dark = (20, 23, 23);
    let light = (242, 245, 243);
    for theme in [None, Some("system".to_string())] {
        appearance.theme = theme;
        assert_eq!(boot_window_background_rgb(&appearance, Some(Dark)), dark);
        assert_eq!(boot_window_background_rgb(&appearance, Some(Light)), light);
        assert_eq!(boot_window_background_rgb(&appearance, None), light);
    }
    appearance.theme = Some("light".to_string());
    assert_eq!(boot_window_background_rgb(&appearance, Some(Dark)), light);
    appearance.theme = Some("dark".to_string());
    assert_eq!(boot_window_background_rgb(&appearance, Some(Light)), dark);
    assert_eq!(boot_window_background_rgb(&appearance, None), dark);
}

#[test]
fn port_conflict_probe_detects_direct_wildcard_ipv6_and_skips_occupied_persisted_ports() {
    let tmp = tempfile::tempdir().expect("create tempdir");

    // 1. Direct loopback listener on 127.0.0.1 blocks 127.0.0.1, localhost (case-insensitive),
    //    and wildcard 0.0.0.0. Keep listeners bound for the duration of conflict assertions so
    //    concurrent `cargo test` threads or OS processes cannot steal a dropped ephemeral port
    //    (avoiding drop -> rebind TOCTOU races on macOS).
    let direct_listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind 127.0.0.1:0");
    let direct_port = direct_listener.local_addr().unwrap().port();
    assert!(!is_loopback_port_available("127.0.0.1", direct_port));
    assert!(!is_loopback_port_available("localhost", direct_port));
    assert!(!is_loopback_port_available("LOCALHOST", direct_port));
    assert!(!is_loopback_port_available("0.0.0.0", direct_port));

    // Wildcard 0.0.0.0 listener must also block 127.0.0.1, localhost, and 0.0.0.0 even on
    // macOS (where `std::net::TcpListener::bind`'s `SO_REUSEADDR` would otherwise allow it).
    let wildcard_listener = TcpListener::bind(("0.0.0.0", 0)).expect("bind 0.0.0.0:0");
    let wildcard_port = wildcard_listener.local_addr().unwrap().port();
    assert!(!is_loopback_port_available("127.0.0.1", wildcard_port));
    assert!(!is_loopback_port_available("localhost", wildcard_port));
    assert!(!is_loopback_port_available("0.0.0.0", wildcard_port));

    // Positive loopback probe using kernel-allocated ephemeral port 0 (atomic, zero TOCTOU).
    assert!(is_loopback_port_available("127.0.0.1", 0));
    assert!(is_loopback_port_available("localhost", 0));
    assert!(is_loopback_port_available("LOCALHOST", 0));
    assert!(is_loopback_port_available("0.0.0.0", 0));

    // End-to-end `resolve_local_gateway_bind_for_data_dir`: when `<data_dir>/desktop-port`
    // points at an occupied port, it skips the occupied port without overwriting `desktop-port`
    // (preserving WebView origin on future restarts once the port frees).
    write_persisted_desktop_port(tmp.path(), direct_port).expect("persist occupied port");
    let (bind_host, chosen_port_str) =
        resolve_local_gateway_bind_for_data_dir(None, None, tmp.path());
    assert_eq!(bind_host, "127.0.0.1");
    let chosen_port: u16 = chosen_port_str.parse().expect("valid u16 port");
    assert_ne!(
        chosen_port, direct_port,
        "occupied persisted desktop-port must be skipped"
    );
    assert_eq!(
        read_persisted_desktop_port(tmp.path()),
        Some(direct_port),
        "fallback port selection must preserve original persisted desktop-port"
    );
    assert!(
        !persist_desktop_port_if_unset(tmp.path(), 17825, None).unwrap(),
        "persist_desktop_port_if_unset must not overwrite an existing persisted port"
    );

    // Model a subsequent restart after `direct_port` becomes free without dropping and
    // re-probing the live OS ephemeral port (which races under parallel `cargo test`).
    let restored_port =
        select_stable_local_gateway_port_with_probe(tmp.path(), None, |candidate| {
            candidate == direct_port
        });
    assert_eq!(restored_port, direct_port);
    drop(wildcard_listener);
    drop(direct_listener);

    // 2. Explicit valid LEAF_GATEWAY_PORT wins directly; malformed / out-of-range falls back.
    assert_eq!(
        resolve_local_gateway_bind_for_data_dir(None, Some(" 18912 "), tmp.path()),
        ("127.0.0.1".to_string(), "18912".to_string())
    );
    assert_eq!(
        select_stable_local_gateway_port_with_probe(tmp.path(), Some(" 18912 "), |_| false),
        18912
    );
    assert_eq!(
        select_stable_local_gateway_port_with_probe(tmp.path(), Some("70000"), |p| p == 17824),
        17824
    );
    assert_eq!(
        select_stable_local_gateway_port_with_probe(tmp.path(), Some("invalid"), |_| false),
        0,
        "when persisted and all 17820..=17829 ports are occupied, must fall back to ephemeral 0"
    );

    // 3. IPv6 loopback (`::1` and bracketed `[::1]`) conflict detection when kernel IPv6 is enabled.
    if let Ok(v6_listener) = TcpListener::bind(("::1", 0)) {
        let v6_port = v6_listener.local_addr().unwrap().port();
        assert!(!is_loopback_port_available("::1", v6_port));
        assert!(!is_loopback_port_available("[::1]", v6_port));
        assert!(is_loopback_port_available("::1", 0));
        assert!(is_loopback_port_available("[::1]", 0));
        drop(v6_listener);
    }

    // 4. Unresolvable / malformed hosts fail closed without panicking.
    assert!(!is_loopback_port_available("", 17820));
    assert!(!is_loopback_port_available("[", 17820));
    assert!(!is_loopback_port_available("999.999.999.999", 17820));
}
