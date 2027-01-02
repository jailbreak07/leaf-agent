---
name: compact
description: Hand off context cleanly to a fresh session via ctx compact.
---

# Compact

## Reference syntax

Handoffs auto-expand unfenced `![[<id>]]` and line slices `![[<id>#Lstart-Lend]]` within the 32K-token budget (skipped inside backticks or code fences). Inbox accepts `inbox:<actor>:<seq>` or `inbox:<seq>`; `[[Ixxxx]]` jumps to issues and `![[deliverables/<Ixxxx>/<slug>.html|Title]]` embeds a card. Keep private pins to safe lines.

Run `ctx compact` calmly when receiving a long-history `<sys kind="compact_hint">` or at a clean milestone (after finishing an atomic delivery step or between completed issues). Regardless of hint urgency, follow the same **few calm steps** at identical fidelity: (1) save durable findings via `ctx note`, (2) pass decisive `<ch:owner id="...">` (and `<ch:parent id="...">` for Workers) plus checkpoint `note` IDs to `--keep`, (3) run the Pre-Commit Anti-Omission Self-Check, and (4) commit `ctx compact`.

**Multi-issue warm worker tiered compaction**: When a long-lived worker owns or has touched multiple issues across turns, distill by issue state:
- **`done` / closed issues**: Strip step-by-step tool logs completely, retaining only **1–2 lines of durable module facts** and ruled-out **Why-Not** dead ends (plus cold signpost IDs if deep history is ever needed).
- **`doing` / open issues**: Preserve full live state, active constraints, verbatim anchors, and Owner/parent quote references (`--keep`).

**Compression target**: Keep handoffs crisp and deduplicated. Cut repetition, closed inventories, and raw logs — never cut Owner corrections, active constraints, unresolved failures, or ruled-out dead ends.

## Live `<world>` vs. Handoff Scope

- **Injected automatically in `<world>`**: Bound `<issue>`, `<open_owner_requests>`, Root `<active_issues>` (paginate via `ctx issue list --backlog` on truncation; do not copy the `doing` list), `<workers>`, `<waits>`, `<scheduled_messages>`, and `<background_commands>`. Always verify live status in `<world>` (or `ctx show <id>` if truncated/unavailable) before acting; an absent row proves neither completion nor failure.
- **Managed by the control plane**: `<waits>` auto-wake, `<scheduled_messages>` auto-deliver (**do NOT re-schedule**), and `<background_commands>` auto-notify on exit or overdue.
- **Carried by your handoff**: Task intent, true parent/owner chains, and unmerged branch/worktree paths; *why* each wait, timer, background job, or open request exists and what receipt resolves it; Owner mandates, corrections, and `SUPERSEDED` overrides; acceptance bars and **Why-Not** dead ends; verbatim `file:line`, SHA, and env anchors; unresolved anomalies; and prioritized next steps.
- **Zero static duplication**: Never re-copy static `<leaf-system-context>`, `<user-profile>`, or non-conflicting pinned `<memory>` — except an explicit `SUPERSEDED — DO NOT FOLLOW` override when newer truth overturns stale `<memory>` or un-updated config.

## Core Fidelity Principles

1. **Reconcile backward from cutoff — raw tool evidence beats prose**:
   - Audit every claim, including your own latest sent report, against raw tool outputs. Raw tool data wins.
   - **NEVER rewrite an unresolved failure**, non-zero exit, blocked actor, overdue run, partial progress (`k of n`), or non-empty error/violation field in structured telemetry as clean, recovered, or complete.
   - Bind metrics and SHAs to their exact entry ID and timestamp. Trace `sender -> recipient` through the latest close, merge, or reply receipt: drop closed or answered items, keep peer or reviewer role-gated duties under `Waiting on` (never claim another actor's approval or action as your own `Actionable now` step), and tag uncertain post-snapshot state `verify live before acting`.
2. **Preserve all Owner corrections, overrides & speaker boundaries**:
   - Retain **every** Owner mandate, mid-session course correction, scope redline, and delegation shift across the session — later turns on other subtasks never expire an earlier Owner directive.
   - When newer Owner input or tool evidence overturns an earlier assumption, plan, or un-updated `<memory>`, write `SUPERSEDED — DO NOT FOLLOW: <old claim> -> <new truth> (<source id>)` on the first screen.
   - Separate `<ch:owner>` mandates (with source ID) from parent/worker reports, tool notices, and model deductions (`[HYPOTHESIS]`). Never upgrade a model inference or one-off choice into a standing Owner rule, and never swap actor ownership chains.
3. **Keep active constraints, verbatim anchors & owed fixes on the first screen**:
   - Copy file paths, `file:line` spans, CLI commands, SHAs, and IDs **character-for-character** — never normalize path segments or substitute CLI verbs.
   - Keep still-active operational traps, falsified hypotheses (**Why-Not** causal chains: `rejected option -> observed trap -> retry condition`), communicated cross-actor positions, acceptance bars, and warnings or follow-up obligations printed inside passing or failing tool outputs inline on the first screen — including those from earlier checkpoint notes.
   - Write `Next Steps` for the post-compaction successor (omit pre-compaction `ctx compact` retries). If an earlier sent report conflicts with raw tool truth and remains uncorrected at cutoff, sending that factual correction to the exact recipient is `Actionable now #1`, ahead of active violation fixes, overdue checks, and routine work.
4. **One fact, one home — collapse history into trigger signposts**:
   - Group thematically rather than chronologically, stating each item **once** in its canonical section (`Verification Status` records checks *already executed* plus a 1-line summary of remaining gates; pending per-item actions belong once in `Next Steps`).
   - Collapse closed archives and verbose payloads into **one summary line + a cold signpost** (`entry ID + when to read + unique delta`). Never hide active constraints in cold notes.

### Examples (Bad vs. Good)

- **Cutoff state & structured telemetry**
  - Bad: `Policy check clean; rollout confirmed (3/3).` *(treats exit-0 violation list as clean; rounds 2/3 up)*
  - Good: `Policy check exited 0 with active violations: ["legacy-api"] (tool18); rollout at 2/3 nodes (tool21, 14:20Z — node-3 pending).`
- **Superseded belief & owed correction**
  - Bad: `Proceed with dynamic batching.` *(rebounds to retracted plan; hides inaccurate status post)*
  - Good: `SUPERSEDED — DO NOT FOLLOW: dynamic batching -> fixed batch=16 (<ch:owner id="inbox:root:9">). Next #1: correct status sent to reviewer (reported clean before tool24 error).`
- **Speaker attribution & tool-surfaced rules**
  - Bad: `Owner mandated 120s lock timeout.` *(promotes model guess; drops operational rule from tool output)*
  - Good: `[HYPOTHESIS] 120s timeout may stop contention. Tool rule (tool11): never hold write lock across network calls.`
- **Single-home compression & trigger signpost**
  - Bad: *Lists 9 closed PRs and repeats 3 pending reviews in both `Verification Status` and `Next Steps`.*
  - Good: `9 earlier PRs merged (read note4 if auditing per-PR SHAs); 3 open reviews listed once in Next Steps.`

## Running `ctx compact`

`ctx compact [--file <path|-> | -m TEXT] [--actor ID] [--keep id1,id2] [--sources a,b] [--json]` deactivates older view entries up to the compact watermark and writes the handoff note(s); undrained messages remain queued for the next turn.

- **Checkpoints & pins**: Save mid-session checkpoints via `ctx note -m 'TEXT' [--sources a,b]`. Only `root` manages system pins (`ctx note --pin`); **Workers** must not use `--pin` or `--system-pin` (propose durable rules or Owner profile corrections to `parent`).
- **Root-only `<user-profile>` & `<memory>` reconciliation (skip if unchanged)**: Before `ctx compact`, `root` checks whether this phase surfaced durable, cross-task first-party `<ch:owner>` signals, retractions, or corrections. If nothing material changed, skip with zero writes. Otherwise replace the shared profile via `ctx note --pin --scope '[{"roles":["root","worker"]}]' --topic 'user-profile' --sources <ids> --file -` (`<= 2,000 tokens`, connected factual paragraphs in the Owner's language, background data only — never grants permissions) and `ctx note unpin <old-id>` to avoid duplicates, while unpinning expired one-off engineering workarounds in `<memory>` (archived records remain searchable).
  - **8 pure-What elements admitted to `<user-profile>`**:
    1. *Role & dual responsibilities*: what the Owner designs/decides and uses hands-on daily (exclude private career/resume titles).
    2. *Dated stage goals*: active near-term aims with explicit `YYYY-MM` anchors or end conditions; retire when the stage passes.
    3. *Parallel tracks & audience split*: how concurrent lines relate and who each targets (leave paths, branches, and status in issues).
    4. *Cognitive frames & stated blind spots*: how the Owner decomposes problems, concrete examples used, and explicit unfamiliarity points.
    5. *Input & device reality*: real usage settings (e.g., voice dictation homophone slips, personal-device testing) without inferring exclusivity.
    6. *Dual reading vs. debugging modes*: folding execution noise for routine decisions vs. full raw request/context traces when debugging.
    7. *Why behind aesthetic & product trade-offs*: the underlying sensory or UX reason, never raw CSS, hex colors, or border specs.
    8. *Scope limits & explicit rejections*: keep qualifying conditions attached to each claim and keep Owner-rejected mislabels from resurrecting.
  - **4 ironclad guardrails**:
    1. *Zero `How` instructions*: route operational commands, CSS/layout specs, verification checklists, and dispatch SOPs to `<memory>` or skills; never disguise a rule as "the user likes...".
    2. *Term mention `!=` mastery*: naming, pasting, or asking about a technology never proves fluency; never infer skill from job titles or flip a rejected "expert" tag into "beginner".
    3. *First-party `<ch:owner>` evidence & task isolation*: assistant claims, prior profiles, and forwarded third-party text are never independent evidence; count repeated edits/forwards of one event once; keep one-off task requests in their issue and exclude secrets, credentials, finances, and private matters.
    4. *Prune expired `<memory>` pins*: pair reconciliation with `ctx note unpin <id>` for obsolete single-project patches or superseded rules.
- **Verbatim `--keep` relay**: Pass decisive `<ch:owner id="...">` (and `<ch:parent id="...">` for Workers) plus checkpoint `note` IDs to `--keep`. On 2nd+ compactions, **re-pass** still-active `<entry id="...">` IDs from `<compact-handoff>` or they retire; never pass prior `kind="compact"` handoffs or pinned `<memory>` notes to `--keep`. `--sources` records provenance without injecting text.
- **6-section body & `---` splitting**: A standalone `---` line splits input into ordered sibling note records (reassembled in order on resume, with the final note as the 6-section handoff — avoid stray `---` dividers inside sections and do not wrap in `<note>` XML).
- **Invocation**: On Windows without Bash, write UTF-8 without BOM to `"body.txt"`, run `ctx compact --file "body.txt" --keep ...`, and delete `"body.txt"`. On POSIX Bash:

```bash
ctx compact --file - --keep note7,inbox:root:12 --sources tool42,tool43 <<'EOF'
## Goal & Owner Redlines
- Objective, acceptance bars, and session-wide Owner mandates/corrections (with source ID; tag model guesses `[HYPOTHESIS]`).
- Active `SUPERSEDED — DO NOT FOLLOW: <old claim> -> <new truth> (<source id>)` overrides (omit if none).

## Verified State & Anchors
- Confirmed cutoff facts bound to entry IDs/timestamps, verbatim `path/to/file.ts:line` anchors, SHAs, active IDs, env facts, and 1-line archive signposts (`entry ID + when to read + unique delta`).

## Active Workers, Branches & Waits
- Active worker IDs (`del-...`) with true parent/owner, unmerged branch/worktree paths, task intent, and *why* active waits, timers, background jobs, or open requests exist (verify live in `<world>`; or `None`).

## Ruled-Out Errors & Blockers
- Failing commands, error signatures/root causes, **Why-Not** causal chains, tool-surfaced operational rules, and unresolved failures kept verbatim.

## Verification Status
- Executed checks with exact pass/fail counts & baselines, open failures, and 1-line list of remaining gates.

## Next Steps
1. Actionable now: <owed factual corrections first, then violation fixes/overdue checks, then unblocked actions with verbatim paths/commands>
2. Waiting on: <pending external reviews/worker replies/Owner decisions + expected receipt — verify live in `<world>` before acting>
EOF
```

## Pre-Commit Anti-Omission Self-Check

- [ ] **Owner Decisions & Redlines**: every mandate, mid-session correction, scope redline, and `SUPERSEDED` override is attributed accurately or kept via `--keep` (`<ch:owner id="...">` relayed; no `[HYPOTHESIS]` promoted).
- [ ] **Cutoff Truth & Owed Corrections**: claims match latest raw tool outputs; unresolved errors, non-empty violation fields, and partial `k/n` counts are unsmoothed; closed items are dropped; owed fixes lead `Next Steps`.
- [ ] **Exact Anchors**: every `file:line`, CLI command, commit SHA, issue/PR ID, and env fact is verbatim with entry-ID provenance and trigger signposts.
- [ ] **In-Flight Concurrency**: every active worker ID (with true owner), branch/worktree, wait, timer, and background job states intent and expected receipt (external reviews under `Waiting on`).
- [ ] **Ruled-Out Dead Ends**: every diagnosed error root cause, **Why-Not** chain, tool-surfaced rule, and unresolved block is preserved verbatim.
- [ ] **Verification Delta**: executed pass/fail counts vs remaining gates; closed (`done`) issues distilled to 1–2 lines of durable module facts + **Why-Not** dead ends, `doing` issues intact, single-home deduplication, and zero static `<leaf-system-context>` / `<user-profile>` / `<memory>` copies.
