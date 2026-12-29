---
name: git-worktree-merge
description: For coordinators integrating a worker’s committed Git worktree, checking conflicts and retiring the worker after verification.
---

# Integrate a worker branch

1. Wait for the worker to finish. Check the reported commit and branch against `git worktree list`. Verify both checkouts are clean and the target is on the intended named branch with no merge in progress.
2. Review `git log --oneline HEAD..<branch>` and `git diff HEAD...<branch>` against the task and write scope. Check any protected files against the target repository’s contracts.
3. In the target checkout, merge one reviewed branch at a time with `git merge <branch>`. Follow local commit conventions. For a required issue trailer, use `git merge --no-ff <branch> -m "Summary" -m "Issue: I123"` with the actual issue number.
4. On conflict, inspect `git status`. Resolve and test, or abort only the merge you started with `git merge --abort`. Keep the worker worktree for follow-up.
5. Verify the combined diff and run the relevant tests before closing the issue. When finished with the worker, run `ctx actor kill <worker-id>`. This removes the worktree and deletes merged managed branches. Squash or cherry-pick can leave the original branch unmerged. Review any preserved branch before discarding it.
