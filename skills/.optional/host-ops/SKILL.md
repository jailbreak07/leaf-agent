---
name: host-ops
description: Opt-in self-hosted Leaf Agent operations: host diagnostics, read-only SQLite inspection, runtime policy tuning, and upgrades.
---

# Host Ops & Private Debugging (Opt-In Skill)

This skill collects self-hosted operational and debugging workflows so the default open-source `ctx` collaboration surface stays focused on the 14 generic collaboration primitives (`show`, `status`, `ps`, `log`, `search`, `post`, `inbox`, `wait`, `issue`, `note`, `compact`, `cancel`, `delegate`, `actor`).

## 1. Opt-In Activation & Scope

- **Not enabled by default**: kept under `skills/.optional/host-ops/` so generic open-source installations do not auto-inject host administration instructions into agent prompts.
- **Enable for a Root Coordinator** via either:
  - `LEAF_SKILLS_DIR="<repo>/skills:<repo>/skills/.optional"` (or `<repo>/skills:<repo>/skills/.optional/host-ops`), or
  - copying/symlinking `skills/.optional/host-ops` into `<workDir>/.leaf/skills/host-ops`.
- **Role boundary**: Root / host operators only. Workers never receive this skill and must escalate host diagnostics, runtime policy changes, or release operations to `parent`.

## 2. Host Diagnostics (`ctx status --diag`)

- Fast zero-token pull summary across kernel, gateway, and execd:
  ```bash
  ctx status --diag --summary
  ```
- Fresh structured JSON snapshot, optional gateway/execd endpoints, and baseline diffing:
  ```bash
  ctx status --diag --refresh --json
  ctx status --diag --summary --baseline /path/to/prev.json --save-snapshot /path/to/cur.json
  ctx status --diag --gateway http://127.0.0.1:4318 --token "$TOKEN" --timeout 2000
  ```

## 3. Read-Only SQLite Inspection (`ctx sql`)

- Prefer `ctx show`, `ctx ps`, `ctx log`, and `ctx search` first. Use `ctx sql` only for host-level debugging when physical state inspection is required:
  ```bash
  ctx sql --tables
  ctx sql --schema [TABLE]
  ctx sql "SELECT id, status, updated_at FROM actors ORDER BY updated_at DESC" --limit 50 --json
  ctx sql - --full <<'EOF'
  SELECT id, status, title FROM issues WHERE status != 'done' ORDER BY updated_at DESC LIMIT 20
  EOF
  ```
- Guardrails: opens `LEAF_STATE_DB` strictly read-only (`readOnly: true` + `PRAGMA query_only = ON`) and allows single-statement `SELECT`, `WITH ... SELECT`, `EXPLAIN`, and read-only `PRAGMA` introspection only. The command requires a local database and has no remote SQL RPC. It prevents accidental writes and caps output by default. Anyone with database read access can see the same data.

## 4. Runtime Policy Tuning (`leaf policy`)

- Always inspect current state and preview diffs before mutating runtime policy (`nodeDispatch` lives under `runtimePolicy.nodeDispatch`, not at top level):
  ```bash
  leaf policy get --json
  leaf policy diff <dot.path> <jsonValue>
  leaf policy diff <dot.path> --unset
  leaf policy set <dot.path> <jsonValue> --expected-revision <N>
  leaf policy set <dot.path> --unset --expected-revision <N>
  ```
- Guardrails: restricted to authorized root actors (`LEAF_ROOT_TOKEN` / root actor policy check).

## 5. Upgrades and recovery

Follow [the self-hosting guide](../../../docs/self-hosting.md) for service configuration, backups and upgrades.
