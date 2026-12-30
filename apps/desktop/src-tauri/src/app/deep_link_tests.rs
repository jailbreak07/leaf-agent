#[test]
fn validates_leaf_deep_link_whitelist_and_rejects_redirects() {
    let open_root = super::parse_and_validate_leaf_deep_link("leaf://").unwrap();
    assert_eq!(open_root.action, "open");
    assert_eq!(open_root.target_path, "");

    let issue_link =
        super::parse_and_validate_leaf_deep_link("leaf://issue/I101?tab=comments").unwrap();
    assert_eq!(issue_link.action, "issue");
    assert_eq!(issue_link.target_path, "I101");
    assert_eq!(
        issue_link.query.get("tab").map(String::as_str),
        Some("comments")
    );

    let oauth_link =
        super::parse_and_validate_leaf_deep_link("leaf:///oauth/callback?code=abc_123&state=s1")
            .unwrap();
    assert_eq!(oauth_link.action, "oauth");
    assert_eq!(oauth_link.target_path, "callback");
    assert_eq!(
        oauth_link.query.get("code").map(String::as_str),
        Some("abc_123")
    );

    let dotted_query_link =
        super::parse_and_validate_leaf_deep_link("leaf://issue/I102?ui.tab=v0.1.4&filter=a%2Fb")
            .unwrap();
    assert_eq!(dotted_query_link.action, "issue");
    assert_eq!(dotted_query_link.target_path, "I102");
    assert_eq!(
        dotted_query_link.query.get("ui.tab").map(String::as_str),
        Some("v0.1.4")
    );
    assert_eq!(
        dotted_query_link.query.get("filter").map(String::as_str),
        Some("a/b")
    );

    for traversal in [
        "leaf://issue/../etc/passwd",
        "leaf://issue/%2e%2e/etc/passwd",
        "leaf://issue/.%2e/etc/passwd",
        "leaf://issue/%2E./etc/passwd",
        "leaf://issue/./I1",
        "leaf://issue/%2e/I1",
        "leaf://issue/%2E/I1",
        "leaf://issue%2f..%2fetc/passwd",
        "leaf://issue%2F..%2Fetc/passwd",
        r"leaf://issue\..\etc",
        "leaf://issue%5c..%5cetc",
        "leaf://issue%5C..%5Cetc",
        "leaf:///evil/../issue/I1",
        "leaf://issue/..",
        "leaf://issue/.",
    ] {
        assert_eq!(
            super::parse_and_validate_leaf_deep_link(traversal),
            Err("deep_link_path_traversal_forbidden"),
            "expected path traversal deep link to be rejected pre-parse: {traversal}"
        );
    }

    for invalid in [
        "https://leafagent.app/open",
        "javascript:alert(1)",
        "leaf:issue/I102",
        "leaf://user:pass@open",
        "leaf://open:8080/workbench",
        "leaf://evil-action/run",
        "leaf://issue/../etc/passwd",
        "leaf://issue/.\n./etc/passwd",
        "leaf://issue/.\t./etc/passwd",
        "leaf://open?redirect=https://evil.example",
        "leaf://open?state=https://evil.example",
        "leaf://open?state=javascript:alert(1)",
        "leaf://open?state=//evil.example/pwn",
    ] {
        assert!(
            super::parse_and_validate_leaf_deep_link(invalid).is_err(),
            "expected invalid deep link to be rejected: {invalid}"
        );
    }

    let extracted = super::extract_validated_deep_links_from_args([
        "/usr/bin/leaf-desktop",
        "--disable-gpu",
        "leaf://evil/skip",
        "leaf://workbench/active?panel=issues",
    ]);
    assert_eq!(extracted.len(), 1);
    assert_eq!(extracted[0].action, "workbench");
    assert_eq!(extracted[0].target_path, "active");
}

#[test]
fn deep_link_queue_buffers_cold_start_and_early_single_instance_with_bounded_fifo() {
    let initial = super::extract_validated_deep_links_from_args(["leaf://issue/I103?tab=comments"]);
    let mut queue = super::DeepLinkQueueState::new(initial);

    // Before frontend mounts, single_instance links are buffered instead of dropped
    let early = super::extract_validated_deep_links_from_args(["leaf://settings/nodes"]);
    let live_before_ready = queue.enqueue_or_take_for_emit(early, "single_instance");
    assert!(live_before_ready.is_empty());

    // Main WebView navigation preserves buffered links until the consumer pulls them
    queue.mark_consumer_not_ready();
    let drained = queue.take_pending_and_mark_ready();
    assert_eq!(drained.len(), 2);
    assert_eq!(drained[0].action, "issue");
    assert_eq!(drained[0].target_path, "I103");
    assert_eq!(drained[0].source, "startup_args");
    assert_eq!(drained[0].sequence, Some(0));
    assert_eq!(drained[1].action, "settings");
    assert_eq!(drained[1].target_path, "nodes");
    assert_eq!(drained[1].source, "single_instance");
    assert_eq!(drained[1].sequence, Some(1));

    // Second pull is empty while consumer remains ready
    assert!(queue.take_pending_and_mark_ready().is_empty());

    // Once consumer is ready, new single_instance links emit immediately without queueing
    let live = queue.enqueue_or_take_for_emit(
        super::extract_validated_deep_links_from_args(["leaf://workbench/board"]),
        "single_instance",
    );
    assert_eq!(live.len(), 1);
    assert_eq!(live[0].action, "workbench");
    assert_eq!(live[0].target_path, "board");
    assert_eq!(live[0].sequence, Some(2));
    assert!(queue.take_pending_and_mark_ready().is_empty());

    // Emit failure requeues and marks consumer not ready until next pull
    queue.requeue_after_emit_failure(live);
    let recovered = queue.take_pending_and_mark_ready();
    assert_eq!(recovered.len(), 1);
    assert_eq!(recovered[0].action, "workbench");

    // Bounded FIFO cap drops oldest entries past MAX_PENDING_DEEP_LINKS
    queue.mark_consumer_not_ready();
    for idx in 1..=(super::MAX_PENDING_DEEP_LINKS + 5) {
        let link =
            super::parse_and_validate_leaf_deep_link(&format!("leaf://issue/I{idx}")).unwrap();
        assert!(queue
            .enqueue_or_take_for_emit(vec![link], "single_instance")
            .is_empty());
    }
    let capped = queue.take_pending_and_mark_ready();
    assert_eq!(capped.len(), super::MAX_PENDING_DEEP_LINKS);
    assert_eq!(capped[0].target_path, "I6");
    assert_eq!(
        capped[super::MAX_PENDING_DEEP_LINKS - 1].target_path,
        format!("I{}", super::MAX_PENDING_DEEP_LINKS + 5)
    );
}
