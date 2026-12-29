//! Cross-platform macOS `ps` table parsing and fail-closed target selection helpers.
//!
//! Kept free of macOS-only syscalls so Linux/Windows CI (`cargo test`) compiles and verifies
//! all macOS PID-reuse, zombie-filtering, and LaunchServices exemption unit tests alongside macOS.

use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MacosProcIdentity {
    pub pid: i32,
    pub ppid: i32,
    pub pgid: i32,
    pub state: String,
    pub lstart: String,
}

impl MacosProcIdentity {
    pub fn is_zombie(&self) -> bool {
        self.state.starts_with('Z')
    }
}

/// Parses `ps -axo pid=,ppid=,pgid=,stat=,lstart=` (and legacy 4-column output without `stat=`).
pub fn parse_ps_table(stdout: &str) -> Vec<MacosProcIdentity> {
    let mut out = Vec::new();
    for raw_line in stdout.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let Some((pid_s, after_pid)) = line.split_once(char::is_whitespace) else {
            continue;
        };
        let Some((ppid_s, after_ppid)) = after_pid.trim_start().split_once(char::is_whitespace)
        else {
            continue;
        };
        let Some((pgid_s, after_pgid)) = after_ppid.trim_start().split_once(char::is_whitespace)
        else {
            continue;
        };
        let rest = after_pgid.trim_start();
        let (Ok(pid), Ok(ppid), Ok(pgid)) = (
            pid_s.parse::<i32>(),
            ppid_s.parse::<i32>(),
            pgid_s.parse::<i32>(),
        ) else {
            continue;
        };
        if pid <= 0 || rest.is_empty() {
            continue;
        }

        // 5-column format (`stat` followed by 5-token C-locale `lstart` = >=6 tokens total).
        // Also recognize macOS zombie/exiting rows whose `lstart` is omitted or rendered as `-`
        // (e.g. `Z -` or `Z+ -`) so they are never misclassified as live processes with bogus `lstart`.
        let tokens: Vec<&str> = rest.split_whitespace().collect();
        let (state, lstart) = if tokens.len() >= 6 {
            let Some((stat_s, after_stat)) = rest.split_once(char::is_whitespace) else {
                continue;
            };
            (stat_s.to_string(), after_stat.trim().to_string())
        } else if tokens.len() < 5
            && (tokens.first().is_some_and(|t| t.starts_with('Z'))
                || (tokens.len() == 2 && tokens[1] == "-"))
        {
            match rest.split_once(char::is_whitespace) {
                Some((stat_s, after_stat)) => (stat_s.to_string(), after_stat.trim().to_string()),
                None => (tokens[0].to_string(), String::new()),
            }
        } else {
            (String::new(), rest.to_string())
        };

        if lstart.is_empty() || lstart == "-" {
            continue;
        }
        out.push(MacosProcIdentity {
            pid,
            ppid,
            pgid,
            state,
            lstart,
        });
    }
    out
}

/// Parses one root identity, retaining macOS zombie rows whose `lstart` is `-` or omitted.
/// The regular table parser intentionally skips those rows because they cannot be used as live
/// kill targets, while the root capture needs the zombie's `(pid, ppid, pgid, state)` identity
/// until `Child::try_wait()` has reaped it.
pub fn parse_single_root_identity(stdout: &str, pid: i32) -> Option<MacosProcIdentity> {
    if let Some(identity) = parse_ps_table(stdout)
        .into_iter()
        .find(|row| row.pid == pid)
    {
        return Some(identity);
    }
    stdout.lines().find_map(|raw_line| {
        let tokens: Vec<&str> = raw_line.split_whitespace().collect();
        if tokens.len() < 4 || !tokens[3].starts_with('Z') {
            return None;
        }
        let (Ok(row_pid), Ok(ppid), Ok(pgid)) = (
            tokens[0].parse::<i32>(),
            tokens[1].parse::<i32>(),
            tokens[2].parse::<i32>(),
        ) else {
            return None;
        };
        (row_pid == pid).then(|| MacosProcIdentity {
            pid: row_pid,
            ppid,
            pgid,
            state: tokens[3].to_string(),
            lstart: String::new(),
        })
    })
}

/// Pure selection helper for macOS process tables with:
/// - Zombie (`Z*`) exclusion
/// - Fail-closed root identity verification (when `root_identity` is `None`, never expands
///   `root_pid`, `ppid == root_pid`, or `pgid == root_pid` so PID reuse after a short-lived
///   root exits before `ps` cannot kill an unrelated host process tree)
/// - Root `(pid, lstart, ppid)` PID-reuse blocking
/// - Transitive LaunchServices GUI app helper subtree exemption
pub fn select_macos_targets_from_table(
    all: &HashMap<i32, MacosProcIdentity>,
    self_pid: i32,
    root_pid: i32,
    root_identity: Option<&MacosProcIdentity>,
    tagged: &HashSet<i32>,
    direct_exempt: &HashSet<i32>,
) -> (Vec<MacosProcIdentity>, HashSet<i32>) {
    select_macos_targets_from_table_with_reap_state(
        all,
        self_pid,
        root_pid,
        root_identity,
        false,
        tagged,
        direct_exempt,
    )
}

/// Same as [`select_macos_targets_from_table`], plus explicit `root_reaped` state from
/// `Child::try_wait()` so a `root_pid` reused within the same 1-second `lstart` tick after
/// reaping is also confirmed recycled and blocked.
pub fn select_macos_targets_from_table_with_reap_state(
    all: &HashMap<i32, MacosProcIdentity>,
    self_pid: i32,
    root_pid: i32,
    root_identity: Option<&MacosProcIdentity>,
    root_reaped: bool,
    tagged: &HashSet<i32>,
    direct_exempt: &HashSet<i32>,
) -> (Vec<MacosProcIdentity>, HashSet<i32>) {
    let live_root = all.get(&root_pid).filter(|cur| !cur.is_zombie());
    let root_confirmed_recycled = live_root.is_some_and(|cur| {
        root_reaped
            || root_identity.is_some_and(|expected| {
                expected.is_zombie()
                    || expected.pid != root_pid
                    || cur.lstart != expected.lstart
                    || cur.ppid != expected.ppid
            })
    });

    // Fail-closed: only allow `root_pid` / `pgid == root_pid` / `ppid == root_pid` tree matching
    // when the captured root identity is valid and has not been confirmed recycled. A root that
    // is still held by Child as an unreaped zombie is safe to use as the process-group owner when
    // it was reparented to this process. Once Child has reaped the root, an absent root remains
    // safe because the kernel cannot recycle its PID while a matching daemon PGID is still live.
    // When `root_identity` is `None`, rely strictly on kernel-env `LEAF_ENVELOPE_ID` (`tagged`).
    let allow_root_tree = root_identity.is_some_and(|expected| {
        expected.pid == root_pid && (!expected.is_zombie() || expected.ppid == self_pid)
    }) && !root_confirmed_recycled;

    // Propagate LaunchServices GUI app exemption transitively to the entire descendant subtree
    // so GUI helper subprocesses (XPC_SERVICE_NAME=0) are never killed.
    let mut exempt = direct_exempt.clone();
    if !exempt.is_empty() {
        loop {
            let mut added = false;
            for (&pid, ident) in all {
                if !ident.is_zombie() && !exempt.contains(&pid) && exempt.contains(&ident.ppid) {
                    exempt.insert(pid);
                    added = true;
                }
            }
            if !added {
                break;
            }
        }
    }

    let mut matched: HashSet<i32> = HashSet::new();
    for (&pid, ident) in all {
        if pid <= 1 || pid == self_pid || ident.is_zombie() {
            continue;
        }
        if root_confirmed_recycled && pid == root_pid {
            continue;
        }
        let matches_root_tree = allow_root_tree
            && (pid == root_pid
                || ident.pgid == root_pid
                || (!root_reaped && ident.ppid == root_pid));
        if matches_root_tree || tagged.contains(&pid) {
            matched.insert(pid);
        }
    }

    loop {
        let mut added = false;
        for (&pid, ident) in all {
            if pid <= 1 || pid == self_pid || ident.is_zombie() {
                continue;
            }
            if root_confirmed_recycled && pid == root_pid {
                continue;
            }
            if !matched.contains(&pid) && matched.contains(&ident.ppid) {
                matched.insert(pid);
                added = true;
            }
        }
        if !added {
            break;
        }
    }

    let mut exempt_matched = HashSet::new();
    let mut targets = Vec::new();
    for pid in matched {
        if exempt.contains(&pid) {
            exempt_matched.insert(pid);
            continue;
        }
        if let Some(ident) = all.get(&pid) {
            if !ident.is_zombie() {
                targets.push(ident.clone());
            }
        }
    }
    (targets, exempt_matched)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn proc_row(pid: i32, ppid: i32, pgid: i32, state: &str, lstart: &str) -> MacosProcIdentity {
        MacosProcIdentity {
            pid,
            ppid,
            pgid,
            state: state.to_string(),
            lstart: lstart.to_string(),
        }
    }

    fn sorted_pids(targets: Vec<MacosProcIdentity>) -> Vec<i32> {
        let mut pids: Vec<i32> = targets.into_iter().map(|t| t.pid).collect();
        pids.sort_unstable();
        pids
    }

    #[test]
    fn root_identity_none_blocks_recycled_root_and_unrelated_tree() {
        let mut all = HashMap::new();
        // Unrelated host process tree that recycled root_pid = 500 after a short-lived root exited
        // before `ps` sampled root_identity (leaving root_identity = None).
        all.insert(500, proc_row(500, 1, 500, "Ss", "Sat Dec 19 14:30:01 2026"));
        all.insert(
            501,
            proc_row(501, 500, 500, "S", "Sat Dec 19 14:30:01 2026"),
        );
        all.insert(
            502,
            proc_row(502, 501, 500, "S", "Sat Dec 19 14:30:02 2026"),
        );
        all.insert(503, proc_row(503, 1, 500, "S", "Sat Dec 19 14:30:02 2026"));
        // Real envelope background orphan carrying LEAF_ENVELOPE_ID and its untagged child.
        all.insert(600, proc_row(600, 1, 600, "S", "Sat Dec 19 14:29:54 2026"));
        all.insert(
            601,
            proc_row(601, 600, 600, "S", "Sat Dec 19 14:29:54 2026"),
        );

        let mut tagged = HashSet::new();
        tagged.insert(600);
        let exempt = HashSet::new();

        let (targets, exempt_matched) =
            select_macos_targets_from_table(&all, 10, 500, None, &tagged, &exempt);
        assert_eq!(sorted_pids(targets), vec![600, 601]);
        assert!(exempt_matched.is_empty());
    }

    #[test]
    fn root_identity_none_returns_empty_when_only_unrelated_recycled_tree_exists() {
        let mut all = HashMap::new();
        all.insert(500, proc_row(500, 1, 500, "S", "Sat Dec 19 14:30:01 2026"));
        all.insert(
            501,
            proc_row(501, 500, 500, "S", "Sat Dec 19 14:30:01 2026"),
        );
        all.insert(502, proc_row(502, 1, 500, "S", "Sat Dec 19 14:30:01 2026"));

        let tagged = HashSet::new();
        let exempt = HashSet::new();

        let (targets, exempt_matched) =
            select_macos_targets_from_table(&all, 10, 500, None, &tagged, &exempt);
        assert!(targets.is_empty());
        assert!(exempt_matched.is_empty());
    }

    #[test]
    fn root_identity_none_still_targets_kernel_tagged_live_root_without_unverified_pgid() {
        let mut all = HashMap::new();
        // Suppose initial `ps` transiently failed (root_identity = None), while our real root
        // is still alive and verified via kernel envp (`tagged` contains 500).
        all.insert(
            500,
            proc_row(500, 10, 500, "S+", "Sat Dec 19 14:29:54 2026"),
        );
        all.insert(
            501,
            proc_row(501, 500, 500, "S", "Sat Dec 19 14:29:54 2026"),
        );
        // Unrelated process sharing pgid 500 without LEAF_ENVELOPE_ID must remain fail-closed.
        all.insert(700, proc_row(700, 1, 500, "S", "Sat Dec 19 14:29:55 2026"));

        let mut tagged = HashSet::new();
        tagged.insert(500);
        let exempt = HashSet::new();

        let (targets, _) = select_macos_targets_from_table(&all, 10, 500, None, &tagged, &exempt);
        assert_eq!(sorted_pids(targets), vec![500, 501]);
    }

    #[test]
    fn verified_root_identity_selects_root_tree_and_pgid_members() {
        let mut all = HashMap::new();
        let root_ident = proc_row(500, 10, 500, "S+", "Sat Dec 19 14:29:54 2026");
        all.insert(500, root_ident.clone());
        all.insert(
            501,
            proc_row(501, 500, 500, "S", "Sat Dec 19 14:29:54 2026"),
        );
        all.insert(
            502,
            proc_row(502, 501, 500, "S", "Sat Dec 19 14:29:55 2026"),
        );
        // Env-scrubbed process-group member.
        all.insert(503, proc_row(503, 1, 500, "S", "Sat Dec 19 14:29:55 2026"));
        // Tagged orphan in another pgid.
        all.insert(600, proc_row(600, 1, 600, "S", "Sat Dec 19 14:29:55 2026"));
        // Unrelated host process.
        all.insert(900, proc_row(900, 1, 900, "S", "Sat Dec 19 14:29:00 2026"));

        let mut tagged = HashSet::new();
        tagged.insert(600);
        let exempt = HashSet::new();

        let (targets, exempt_matched) =
            select_macos_targets_from_table(&all, 10, 500, Some(&root_ident), &tagged, &exempt);
        assert_eq!(sorted_pids(targets), vec![500, 501, 502, 503, 600]);
        assert!(exempt_matched.is_empty());
    }

    #[test]
    fn unreaped_zombie_root_keeps_verified_process_group_targets() {
        let root_ident = proc_row(500, 10, 500, "Z", "");
        let mut all_unreaped = HashMap::new();
        all_unreaped.insert(500, root_ident.clone());
        // The shell has exited, but its daemon child still shares the root PGID and has been
        // reparented. It remains safe to match while Child still owns the unreaped root zombie.
        all_unreaped.insert(501, proc_row(501, 1, 500, "S", "Sat Dec 19 14:29:55 2026"));
        all_unreaped.insert(600, proc_row(600, 1, 600, "S", "Sat Dec 19 14:29:55 2026"));

        let (targets_unreaped, _) = select_macos_targets_from_table_with_reap_state(
            &all_unreaped,
            10,
            500,
            Some(&root_ident),
            false,
            &HashSet::new(),
            &HashSet::new(),
        );
        assert_eq!(sorted_pids(targets_unreaped), vec![501]);

        // After Child::try_wait() reaps the shell, its PID disappears while the daemon PGID
        // remains live. Keep matching that PGID, but do not trust stale ppid == root_pid rows.
        let mut all_reaped_absent = HashMap::new();
        all_reaped_absent.insert(503, proc_row(503, 1, 500, "S", "Sat Dec 19 14:29:55 2026"));
        all_reaped_absent.insert(
            504,
            proc_row(504, 500, 504, "S", "Sat Dec 19 14:29:55 2026"),
        );
        all_reaped_absent.insert(600, proc_row(600, 1, 600, "S", "Sat Dec 19 14:29:55 2026"));
        let mut tagged = HashSet::new();
        tagged.insert(600);
        let (targets_reaped_absent, _) = select_macos_targets_from_table_with_reap_state(
            &all_reaped_absent,
            10,
            500,
            Some(&root_ident),
            true,
            &tagged,
            &HashSet::new(),
        );
        assert_eq!(sorted_pids(targets_reaped_absent), vec![503, 600]);

        // A new live process reusing PID 500 after reap is fail-closed, including its PGID.
        let mut all_reused = all_reaped_absent;
        all_reused.insert(500, proc_row(500, 10, 500, "S", "Sat Dec 19 14:29:55 2026"));
        let (targets_reused, _) = select_macos_targets_from_table_with_reap_state(
            &all_reused,
            10,
            500,
            Some(&root_ident),
            true,
            &tagged,
            &HashSet::new(),
        );
        assert_eq!(sorted_pids(targets_reused), vec![600]);
    }

    #[test]
    fn verified_root_identity_blocks_lstart_mismatch_recycled_root_and_tree() {
        let mut all = HashMap::new();
        all.insert(500, proc_row(500, 1, 500, "S", "Sat Dec 19 14:30:10 2026"));
        all.insert(
            501,
            proc_row(501, 500, 500, "S", "Sat Dec 19 14:30:10 2026"),
        );
        all.insert(502, proc_row(502, 1, 500, "S", "Sat Dec 19 14:30:10 2026"));
        all.insert(600, proc_row(600, 1, 600, "S", "Sat Dec 19 14:29:54 2026"));

        let root_ident = proc_row(500, 10, 500, "S+", "Sat Dec 19 14:29:54 2026");
        let mut tagged = HashSet::new();
        tagged.insert(600);
        let exempt = HashSet::new();

        let (targets, _) =
            select_macos_targets_from_table(&all, 10, 500, Some(&root_ident), &tagged, &exempt);
        assert_eq!(sorted_pids(targets), vec![600]);
    }

    #[test]
    fn blocks_same_second_pid_reuse_via_ppid_mismatch_and_root_reaped_state() {
        let same_second = "Sat Dec 19 14:29:54 2026";
        let root_ident = proc_row(500, 10, 500, "S+", same_second);

        // Subcase A: Same 1-second `lstart`, but unrelated parent (`ppid = 1 != 10`).
        let mut all_ppid = HashMap::new();
        all_ppid.insert(500, proc_row(500, 1, 500, "S", same_second));
        all_ppid.insert(501, proc_row(501, 500, 500, "S", same_second));
        all_ppid.insert(600, proc_row(600, 1, 600, "S", same_second));

        let mut tagged = HashSet::new();
        tagged.insert(600);
        let exempt = HashSet::new();

        let (targets_a, _) = select_macos_targets_from_table(
            &all_ppid,
            10,
            500,
            Some(&root_ident),
            &tagged,
            &exempt,
        );
        assert_eq!(sorted_pids(targets_a), vec![600]);

        // Subcase B: `root_reaped == true` guarantees any live process at `root_pid` is recycled,
        // even with matching `lstart` and `ppid`.
        let mut all_reaped = HashMap::new();
        all_reaped.insert(500, proc_row(500, 10, 500, "S", same_second));
        all_reaped.insert(501, proc_row(501, 500, 500, "S", same_second));
        all_reaped.insert(600, proc_row(600, 1, 600, "S", same_second));

        let (targets_b, _) = select_macos_targets_from_table_with_reap_state(
            &all_reaped,
            10,
            500,
            Some(&root_ident),
            true,
            &tagged,
            &exempt,
        );
        assert_eq!(sorted_pids(targets_b), vec![600]);

        // Subcase C: `root_reaped == true` and `root_pid` is absent (not reused); verified
        // `root_identity` still cleans up env-scrubbed `pgid == root_pid` workers without
        // matching stale `ppid == root_pid` rows.
        let mut all_absent = HashMap::new();
        all_absent.insert(503, proc_row(503, 1, 500, "S", same_second));
        all_absent.insert(504, proc_row(504, 500, 504, "S", same_second));
        all_absent.insert(600, proc_row(600, 1, 600, "S", same_second));

        let (targets_c, _) = select_macos_targets_from_table_with_reap_state(
            &all_absent,
            10,
            500,
            Some(&root_ident),
            true,
            &tagged,
            &exempt,
        );
        assert_eq!(sorted_pids(targets_c), vec![503, 600]);
    }

    #[test]
    fn exempts_launchservices_gui_app_and_helper_subtree_when_root_identity_none() {
        let mut all = HashMap::new();
        all.insert(500, proc_row(500, 1, 500, "S", "Sat Dec 19 14:30:05 2026"));
        all.insert(600, proc_row(600, 1, 600, "S", "Sat Dec 19 14:29:54 2026"));
        all.insert(
            700,
            proc_row(700, 600, 700, "S", "Sat Dec 19 14:29:55 2026"),
        );
        all.insert(
            701,
            proc_row(701, 700, 700, "S", "Sat Dec 19 14:29:55 2026"),
        );
        all.insert(
            702,
            proc_row(702, 701, 700, "S", "Sat Dec 19 14:29:55 2026"),
        );

        let mut tagged = HashSet::new();
        tagged.insert(600);
        tagged.insert(701);
        let mut direct_exempt = HashSet::new();
        direct_exempt.insert(700);

        let (targets, exempt_matched) =
            select_macos_targets_from_table(&all, 10, 500, None, &tagged, &direct_exempt);
        assert_eq!(sorted_pids(targets), vec![600]);
        let mut exempt_sorted: Vec<i32> = exempt_matched.into_iter().collect();
        exempt_sorted.sort_unstable();
        assert_eq!(exempt_sorted, vec![700, 701, 702]);
    }

    #[test]
    fn parse_ps_table_handles_live_zombie_placeholder_and_legacy_rows() {
        let sample = "\
  500   10  500 S+   Sat Dec 19 14:29:54 2026
  501   10  501 Z    Sat Dec 19 14:29:54 2026
  502   10  502 Z    -
  503   10  503 Z+   -
  504   10  504 Z
  505   10  505 S    -
  506   10  506 Sat Dec 19 14:29:54 2026
";
        let rows = parse_ps_table(sample);
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].pid, 500);
        assert_eq!(rows[0].state, "S+");
        assert!(!rows[0].is_zombie());
        assert_eq!(rows[0].lstart, "Sat Dec 19 14:29:54 2026");

        assert_eq!(rows[1].pid, 501);
        assert_eq!(rows[1].state, "Z");
        assert!(rows[1].is_zombie());

        assert_eq!(rows[2].pid, 506);
        assert_eq!(rows[2].state, "");
        assert!(!rows[2].is_zombie());
        assert_eq!(rows[2].lstart, "Sat Dec 19 14:29:54 2026");
    }

    #[test]
    fn parse_single_root_identity_recognizes_mac_os_zombie_placeholder() {
        let identity = parse_single_root_identity("  500   10  500 Z -\n", 500)
            .expect("zombie root identity should be retained");
        assert_eq!(identity.pid, 500);
        assert_eq!(identity.ppid, 10);
        assert_eq!(identity.pgid, 500);
        assert_eq!(identity.state, "Z");
        assert_eq!(identity.lstart, "");
        assert!(identity.is_zombie());
        assert!(parse_single_root_identity("  501   10  501 Z -\n", 500).is_none());
    }
}
