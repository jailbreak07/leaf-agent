---
name: issue
description: Write, update, or close Leaf issues (`ctx issue`) and build `.html`/`.md` deliverables under `deliverables/<issueId>/`. Use whenever synthesizing R&D, algorithm, infra, or product findings into an issue readout, asking an Owner decision (`--needs-reply`), refreshing a drifted overview (`body`), deferring or filing problems, or creating/editing any deliverable report or decision page — even without explicit "issue" wording. Skip for ephemeral chat replies, standing memory pins, repo code/docs edits, `settings`, or `compact`.
---

# Issue Management & Deliverables

- **Bottom Line Up Front & Plain language**: Write the issue overview and thread for a cold reader in their language (`<= 600 tokens` by default, `<= 1,000 tokens` ceiling; `<= 3` focused questions; compact tables for narrow panes). Make the takeaway, why it matters, and any needed decision clear on first scan; cite prior directives briefly when relevant.
- **Match the reader's lens, cut universal noise**: Pack signal for the cognitive lens evident in context (e.g., **Product/Business**, **Systems/R&D**, **Algorithm/Context**, **Infra/Ops**) without adding profile-detection steps or dumbing down technical substance. Across *all* lenses, strip effort brags (`edited 9 files, -1,420 LOC, 84/84 tests`), coined buzzwords, internal actor IDs (`agent1`, `del-*`), unrequested commit hashes in Owner prose, fake binary choices, and `Reply A or B` / `Reply ok` tails.

## 1. Calibrated Examples (Bad -> Good)

- **Algorithm / Context — high-density synthesis, zero question** (`FYI` + `![[...]]`)
  - *Bad*: "Ran 48 heterogeneous two-tier scout funnel benchmarks. Funneling optimizes cache budget on large tasks; see the 900-line report below and share your thoughts."
  - *Good*:
```text
Prepending a cheap scout model hurts short tasks because 96% of single-model turns hit 0.1x prompt-cache reads, whereas handoff summaries pay full output rates:
- <= 10 steps: +13.1% cost (handoff output exceeds cache savings)
- ~30 steps (>= 20k uncached search tokens): -16.2% cost (break-even crossover)
- >= 75 steps: -36.4% cost at equal pass rate

![[deliverables/<issueId>/scout-cache-crossover.html|Scout Handoff vs. Single-Model Cache Cost Curve]]

Default routing stays single-session, invoking scout pre-search only above 20k uncached search tokens.
```
- **Systems / R&D — architectural trade-off on broken invariant** (`--needs-reply`)
  - *Bad*: "After 4 trace passes across 12 files, found IPC desync and mutex contention. Pick Option A (ring queue) or Option B (timeout). Reply A or B."
  - *Good*: "When a sleeping tab stops draining events, the 128 KB Unix socket buffer fills while the publisher holds `StateMutex`, stalling all CLI commands. **Per-client 256-frame ring buffer (Recommended)** drops intermediate stdout frames with a `gap_seq` marker for SQLite catch-up on wake (zero lock contention, ~60-line client catch-up); a **2s socket write timeout** is 10 lines but disconnects tabs asleep >1 min. Proceed with the ring buffer?"
- **Product / Business — fix obvious defects directly, ask only real scope** (`--needs-reply`)
  - *Bad*: "Settings exposes unwired permission and import toggles. Option A: hide dead toggles; Option B: keep visible; also pick compact layout A or spaced B. Reply A/B + Layout A/B."
  - *Good*: "The 'Permission Tiers' and 'External Import' switches in Settings aren't wired up yet — turning permissions off still runs tasks with full access. I'll pull both dead switches so users aren't misled; should we build permission tiers for this release, or cut them for now?"
- **Infra / Operations — verified delta & ceiling, zero effort brag** (`FYI` / `close`)
  - *Bad*: "Export refactor closed the loop across 9 files (`stream-writer.ts`, -1,420 LOC), 84/84 tests green. Reply ok to close."
  - *Good*: "Replaced full-table export buffering with backpressured 64 KB streaming: 200k-row peak RSS dropped `1.8 GB -> 42 MB`, finishing last month's live 180k-row statement in `3.4s` with matching totals. Batches above `1M` rows still split across two async runs."
- **Mid-stream pivot — rewrite living `body` as present truth** (`--replace-body`)
  - *Bad*: "Shipping Windows + macOS installers... [Dec 20] Windows hit SmartScreen. [Dec 22] Pausing Windows per comment #9; shipping macOS + Docker."
  - *Good*:
```text
Desktop launch ships macOS (.dmg) and Docker first; Windows is held until EV code-signing clears SmartScreen warnings.

![[deliverables/<issueId>/release-checklist.html|macOS & Docker Launch Checklist]]

Gate: EV certificate under vendor review (ETA Thursday); macOS and Docker passed clean-machine cold-start checks.
```

## 2. Lifecycle & Living Overview

States: `todo` -> `doing` -> `done` (`ctx issue close <Ixxxx> --file -`) | `cancelled` (`--cancel`); `ctx issue reopen <Ixxxx> [--to todo|doing]`. Blockers: `--blocked-by` / `--add-blocker` / `--remove-blocker`; deferral: `--defer-until <dur|date|forever|none>`; obsolete requests: `ctx issue resolve <Ixxxx> <Q1> --reason obsolete` (Owner replies auto-resolve as `answered`; AI actors never pass `--reason answered`).

- **Deferral vs. Owner timer**: `--defer-until` wakes only the assignee via `<sys kind="issue.revisit">` and **never** notifies the Owner. For timed Owner follow-ups, use `ctx post --to <own-id> --when <dur> --ref <Ixxxx> -m '<action>'`; check `ctx show <Ixxxx>` on revisit.
- **Living `body`**: Open with a plain sentence (no `#` heading or raw ID), stay within `<= 600 tokens` by default (`<= 1,000` ceiling), and keep discussion in `ctx issue say`. Rewrite via `ctx issue set <Ixxxx> --replace-body --file -` (never `-m`; check `ctx show <Ixxxx> --json` first to preserve active decisions and `![[...]]` cards) whenever direction shifts and before closing. Open a fresh issue when a settled topic enters a new phase.

## 3. Role & Delivery Boundaries (`root` vs. `worker`)

`create`, `set`, and `close` are internal-only; surface Owner updates explicitly via `ctx issue say`.

- **`root`**: FYI via `ctx issue say <Ixxxx> --to user --file -` (no chat mirror). Decisions via `ctx issue say <Ixxxx> --to user --needs-reply --file -` (never on `create`/`set`/`post`; opens `Q1` while keeping agent assignee — `user` is never assigned). Escalate only real trade-offs or external gates; ask once (`close`/`resolve` != approval) and check `ctx show <Ixxxx>` on timeout (`--idempotency-key <key>` on `say`/`close`; `ctx issue list` before `create`). Route internally via `[--to <actor-id>] [--handoff <actor-id|none>]`.
- **`worker`**: Never pass `--to user` or `--needs-reply` (`PERMISSION_DENIED` on Owner-exposed/pending-decision issues); leave shared/parent-owned issues untouched, update writable deliverables in place, and report via `ctx post --to parent [--read now|soon|next] [--end] --file -`. On assigned unexposed issues, use `--replace-body --file -` and `ctx issue say <Ixxxx> --to parent --file -` (wakes as `now`; no double-post). Deduplicate (`ctx issue list --all --grep "<q>"`) before filing uncovered problems as What & Why (`--status todo --assignee none`, zero premature fix).

## 4. Issue-Bound Deliverables (`deliverables/<issueId>/`)

- **Format & path**: Prefer self-contained HTML when layout or interaction helps. Markdown suits linear text and verbatim documents. Let the intended audience and destination guide presentation. Save only under injected `Deliverables dir` (`<persistentWorkDir>/deliverables/<issueId>/<slug>.html` or `.md`) — never `/tmp` or repo/worktree `./deliverables/`. Read-only workers return text to `parent`.
- **Reference vs. Embed**: `[[Ixxxx]]` is an inline jump link. Embed cards unfenced on their own line via `![[deliverables/<issueId>/<slug>.html|Title]]` or `![[deliverables/<issueId>/<slug>.md]]` (once per thread, preserved on edits); state the core takeaway in prose rather than hiding conclusions in the attachment.
- **Read `references/artifacts.md` first** before creating or editing any file under `deliverables/<issueId>/`.
