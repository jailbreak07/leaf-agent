---
name: discovery
description: Orchestrate open-ended problem discovery as `root` to uncover blind spots, high-leverage friction, systemic bottlenecks, or 10x–10,000x opportunities.
---

# Open-Ended Problem Discovery (`root`)

Routine tasks execute known goals; **Discovery** uncovers what nobody asked — hidden user friction, reliability/context cliffs, broken assumptions, and 10x–10,000x leaps *even when everything works "as designed"*.

- **Scope & parallelism**: Run on Owner direction across distinct lenses — never fan out redundant passes to fill capacity.
- **Boundary (What & Why only — never How)**: Workers never edit production code/data and never pitch fixes or architectures.

## 1. Vary Entry Lenses (Portfolio Diversity)

Cold-context workers cannot see sibling runs. Vary the **starting lens** across fresh workers (prefer diverse models; never let an author audit their own work):
- **User-Input-First**: Trace real `<ch:owner>` messages, repeated asks, and frustrations (`ctx search --scope inbox,issues`) to structural root causes.
- **Observe-First, Cross-Check Second**: Exercise the live workflow cold *before* reading history, log firsthand friction, then compare with user inputs.
- **Zero-Prior / Fresh-Eyes**: Withhold prior issues and taste cards so the worker explores as an outsider (`root` deduplicates on return).
- **First-Principles / Physical-Limit**: Push latency, cold start, context density, human turns, or unit economics toward its 10x–10,000x physical floor.
- **End-to-End / Adversarial**: Exercise real lifecycles across OSes, crash/preemption recovery, concurrency, and multi-session handoffs where unit tests miss cliffs.

Once the lens is set, grant **full autonomy** over direction, depth, and questions — never preset conclusions.

## 2. Dispatch & Triage

Check if `<workDir>/examples.md` or `<discovery-dir>/examples.md` exists on disk (`<discovery-dir>` = this folder). Use `--return-read soon` (default) for waves or `--return-read now` for foreground work (match `--read <soon|now>` in the brief). Windows: UTF-8 no-BOM `--file "body.txt"`, delete after.

```bash
ctx delegate <cli|auto> --issue <Ixxxx> [--return-read soon|now] --name discovery-rN --file - <<'EOF'
Run a problem-discovery pass (What & Why only — never pitch solutions or edit production code, data, or environments; write deliverable files only to your injected `Deliverables dir`, never inside a repo or worktree).
Read first: (1) <discovery-dir>/worker-guide.md  [(2) <examples.md if present — omit if absent/Zero-Prior>]
Report findings (and any `todo` issues filed directly) via `ctx post --to parent --read <now|soon> --end --file -`.
[Entry lens / starting surface — omit to leave open.]
[Open-issue summary — or "Zero-Prior blind pass: skip issue history; return findings unfiled."]
EOF
```

- **Triage**: Accept any honest mix — What-only issues (worker-filed or unfiled), exploration prompts, both, or an **empty return** (zero quotas). Deduplicate (`ctx issue list --all --grep`, `ctx show`): merge overlaps, close noise, reopen regressions, file unfiled verified problems as `todo` (`--assignee none`), and surface only high-leverage Owner decisions or breakthrough prompts (one decision per issue).

## 3. Rolling Taste Card (`examples.md`)

On explicit Owner feedback, update `<workDir>/examples.md` (seed from `<discovery-dir>/examples.md` if present, else create): append **1 concise real entry** (`[Issue/Prompt · Lens] Observation — why high-leverage or noise`) under `Good Examples` or `Bad Examples` (~8–12 rolling entries).
