---
name: issue
description: Write, update, or close Leaf issues (`ctx issue`) in plain language — most readouts and `--needs-reply` decisions close in prose with zero `deliverables/` file. Use for issue updates, Owner decisions, refreshing a drifted `body`, deferring/filing problems, or building a genuine standalone deliverable (`deliverables/<issueId>/`). Skip for chat replies, memory pins, repo edits, `settings`, or `compact`.
---

# Issue Management & Deliverables

- **Bottom Line Up Front & Plain language**: Write for a cold reader in their language (`<= 600 tokens` by default, `<= 1,000 tokens` ceiling; `<= 3` focused questions; compact tables for narrow panes). Default to direct natural paragraphs (plus compact lists/tables) stating takeaway, causal why, trade-offs, and a recommended default — **most updates, recaps, and decisions need zero `deliverables/` file**; cite prior directives briefly when relevant.
- **Match the reader's lens, cut universal noise**: Pack signal for the reader's lens (**Product/Business**, **Systems/R&D**, **Algorithm/Context**, **Infra/Ops**) without profile-detection steps or dumbing down substance. Name real domain concepts (`Session`, `Worker`, `Compact`, `Worktree`) directly instead of coy metaphors; strip internal IDs (`agent1`, `del-*`), raw "artifact(s)" labels, effort brags (`edited 9 files, -1,420 LOC, 84/84 tests`), buzzwords, defensive fine print, unrequested hashes, fake binary choices, and `Reply A or B` / `Reply ok` tails.

## 1. Calibrated Examples (Bad -> Good)

- **Algorithm / Context — high-density synthesis, zero attachment** (`FYI`)
  - *Bad*: "Ran 48 scout benchmarks; see `scout-cache-crossover.html` and share thoughts."
  - *Good*:
```text
Prepending a cheap scout model hurts short tasks because 96% of single-model turns hit 0.1x prompt-cache reads, whereas handoff summaries pay full output rates:
- <= 10 steps: +13.1% cost (handoff output exceeds cache savings)
- ~30 steps (>= 20k uncached search tokens): -16.2% cost (break-even crossover)
- >= 75 steps: -36.4% cost at equal pass rate

Default routing stays single-session, invoking scout pre-search only above 20k uncached search tokens.
```
- **Systems / R&D — plain-prose decision + recommended default, zero HTML** (`--needs-reply`)
  - *Bad*: "Found IPC desync. Built an HTML page with Option A/B buttons. Reply A or B."
  - *Good*: "When a sleeping tab stops draining events, the 128 KB socket buffer fills while holding `StateMutex`, stalling CLI commands. **Per-client 256-frame ring buffer (Recommended)** drops intermediate frames with a `gap_seq` marker for SQLite catch-up on wake (zero lock contention, ~60-line catch-up); a **2s write timeout** is 10 lines but disconnects tabs asleep >1 min. Defaulting to the ring buffer — sound good, or prefer the 2s timeout?"
- **Product / Business — fix obvious defects directly, ask only real scope** (`--needs-reply`)
  - *Bad*: "Settings has unwired switches. Option A: hide; B: keep; plus layout A or B."
  - *Good*: "The 'Permission Tiers' and 'External Import' switches in Settings aren't wired up — turning permissions off still runs with full access. I'll pull both dead switches; build permission tiers for this release, or cut them for now (recommended)?"
- **Infra / Operations — verified delta & ceiling, zero effort brag** (`FYI` / `close`)
  - *Bad*: "Export refactor closed across 9 files (-1,420 LOC), 84/84 tests green. Reply ok."
  - *Good*: "Replaced full-table export buffering with backpressured 64 KB streaming: 200k-row peak RSS dropped `1.8 GB -> 42 MB`, finishing last month's 180k-row statement in `3.4s` with matching totals. Batches above `1M` rows still split across two runs."
- **Mid-stream pivot — rewrite living `body` as present truth; `.html` only for real UI prototypes** (`--replace-body`)
  - *Bad*: "Shipping Win + macOS... [Dec 22] Pausing Windows per #9; see `release-checklist.html`."
  - *Good* (prose pivot): "Desktop launch ships macOS (`.dmg`) and Docker first; Windows holds until EV signing clears SmartScreen (vendor ETA Thursday; macOS/Docker passed clean cold-start)."
  - *Good* (UI prototype): pair summary prose with `![[deliverables/<issueId>/onboarding-prototype.html|Onboarding Responsive Prototype]]`.

## 2. Lifecycle & Living Overview

States: `todo` -> `doing` -> `done` (`ctx issue close <Ixxxx> --file -`) | `cancelled` (`--cancel`); `ctx issue reopen <Ixxxx> [--to todo|doing]`. Blockers: `--blocked-by` / `--add-blocker` / `--remove-blocker`; deferral: `--defer-until <dur|date|forever|none>`; obsolete requests: `ctx issue resolve <Ixxxx> <Q1> --reason obsolete` (Owner replies auto-resolve as `answered`; AI actors never pass `--reason answered`).

- **Deferral vs. Owner timer**: `--defer-until` wakes only the assignee via `<sys kind="issue.revisit">` and **never** notifies the Owner. For timed Owner follow-ups, use `ctx post --to <own-id> --when <dur> --ref <Ixxxx> -m '<action>'`; check `ctx show <Ixxxx>` on revisit.
- **Living `body`**: Open with a plain sentence (no `#` heading or raw ID), stay within `<= 600 tokens` by default (`<= 1,000` ceiling), and keep discussion in `ctx issue say`. Rewrite via `ctx issue set <Ixxxx> --replace-body --file -` (never `-m`; check `ctx show <Ixxxx> --json` first to preserve active decisions and `![[...]]` cards) whenever direction shifts and before closing. Open a fresh issue when a settled topic enters a new phase.

## 3. Role & Delivery Boundaries (`root` vs. `worker`)

`create`, `set`, and `close` are internal-only; surface Owner updates explicitly via `ctx issue say`.

- **`root`**: FYI via `ctx issue say <Ixxxx> --to user --file -` (no chat mirror). Decisions via `ctx issue say <Ixxxx> --to user --needs-reply --file -` (never on `create`/`set`/`post`; opens `Q1` while keeping agent assignee — `user` is never assigned). Escalate only real trade-offs/gates, ending with a recommended default; ask once (`close`/`resolve` != approval) and check `ctx show <Ixxxx>` on timeout (`--idempotency-key <key>` on `say`/`close`; `ctx issue list` before `create`). Route internally via `[--to <actor-id>] [--handoff <actor-id|none>]`.
- **`worker` (`responder="self"` vs. consulted)**: Check `<issue responder="...">` in `<world>`. With `responder="self"`, reply via `ctx issue say <Ixxxx> --to user [--needs-reply] --file -` and `--replace-body` (`parent` gets an `<fyi>` — no double-post; wake `parent` `--read now` on merge-ready branches, redlines, or peer conflicts). When consulted (`responder` != `self`), never use `--to user`/`--needs-reply` (`PERMISSION_DENIED`), leave shared issues untouched, update requested deliverables in place, and report via `ctx post --to parent [--ref <Ixxxx>] [--read now|soon|next] [--end] --file -`. Deduplicate before filing (`--status todo --assignee none`).

## 4. Issue-Bound Deliverables (`deliverables/<issueId>/`)

- **High bar — when to write a file vs. never HTML**: Close in plain prose/tables by default. Build `.html` **only** for **(1) UI, web, or visual prototypes** needing live layout/type inspection, or **(2) heavy interactive data views** prose cannot carry (`>= 15`-sample raw-record drill-downs, live sliders/calculators, multi-lens ledgers). Use `.md` only for `> 1,000`-token archival docs or verbatim references exceeding the issue budget. **Never build `.html` for**: routine decisions (`--needs-reply`) or draft-choice buttons; pre-work outline alignment; debugging/bug-fix reports; wrapping `.md` in an HTML reader shell; or padding prose with cards and fake/toy interactive controls.
- **Path & embed**: Save deliverables only under injected `Deliverables dir` (`<persistentWorkDir>/deliverables/<issueId>/<slug>.html` or `.md`) — never `/tmp` or repo/worktree `./deliverables/` (read-only workers return text to `parent`). `[[Ixxxx]]` is an inline jump link; embed files unfenced on their own line via `![[deliverables/<issueId>/<slug>.html|Title]]` or `![[deliverables/<issueId>/<slug>.md]]` (once per thread, kept on edits) and state the takeaway in prose.
- **Read `references/artifacts.md` first** before creating/editing any file under `deliverables/<issueId>/` (including its four plain-language guardrails).
