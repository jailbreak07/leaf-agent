# Contributing to Leaf Agent

Thank you for contributing to **Leaf Agent**!

## Development Prerequisites

> **Just want to try Leaf Agent?** Prebuilt unsigned Desktop installers (`macOS arm64 .dmg`, `Windows x64 -setup.exe`, `Linux x64 .AppImage` / `.deb`) are published on [GitHub Releases](https://github.com/jailbreak07/leaf-agent/releases/latest) with Node.js 24+ bundled—no local toolchain required.

- **Node.js** `>= 24.15.0`
- **npm** `>= 10.0.0`
- **Git**
- *(Optional — only for the native Desktop shell)* **Rust** (MSRV `>= 1.85`; CI toolchain pinned in [`rust-toolchain.toml`](../rust-toolchain.toml)), **Tauri v2 CLI** (`cargo tauri`), and OS Tauri v2 dependencies when modifying or packaging `apps/desktop/src-tauri/` or `crates/leaf-proc/`

## Quick-Start Local Browser Console from Source (No Rust Required)

```bash
# 1. Clone the repository and install root workspace dependencies
git clone https://github.com/jailbreak07/leaf-agent.git
cd leaf-agent
npm ci

# 2. Build the Web Console and package dist outputs (`build:console && build:dist`)
npm run build

# 3. Auto-detect local runtimes and verify readiness (add --json for scripts/CI; pass --workspace <dir> to skip browser picker)
node ./packages/cli/bin/leaf.mjs setup --runtime auto
node ./packages/cli/bin/leaf.mjs doctor

# 4. Launch the local browser Console stack (default: http://127.0.0.1:3140; alias: `npm start` / `npm run dev`)
node ./packages/cli/bin/leaf.mjs up
```

## Local UI Development (Browser Hot Reload)

Run `npm ci` once from the repository root (and `npm run build` once if you want `/` served directly from the Gateway). All packages and both apps use the same lockfile.

For hot reload, run `node ./packages/cli/bin/leaf.mjs up --port 4318` and start
`npm run dev:console` (or `npm --prefix apps/console run dev`) in a second terminal. Open the URL Vite prints.
Vite proxies `/api` (including the SSE stream) and `/deliverables` to `http://127.0.0.1:4318`.
If you already have a Gateway on port 3140, set `LEAF_GATEWAY_URL=http://127.0.0.1:3140`
in Vite's environment.

For direct browser requests across ports, start the Gateway with
`LEAF_DEV_CORS_ORIGINS=http://localhost:5173,http://127.0.0.1:5173`.
Only list trusted loopback origins. Each entry grants credentialed API access.
Leave it unset for the Vite proxy and in production.

## Building the Native Rust / Tauri Desktop Shell Locally

To run or package the native Desktop app locally (requires Rust, `cargo tauri`, and OS Tauri v2 dependencies—see [`apps/desktop/README.md`](../apps/desktop/README.md)), stop any standalone `leaf up` stack and run from `apps/desktop`:

```bash
# Native dev shell (prepares Console + sidecar + staged runtime, then opens boot/index.html -> Gateway)
cargo tauri dev

# Local unsigned desktop bundle (also builds crates/leaf-proc and bundles SHA-256 verified Node 24 LTS)
cargo tauri build --no-sign
```

Restart the native session to pick up Console build changes; use Vite (`npm run dev:console`) for browser hot reload.

## Architecture & Repository Layout

```text
Browser / Tauri Desktop Shell (apps/console, apps/desktop)
        │  HTTP + SSE (/api/bootstrap, /api/sync/stream)
        ▼
   @leaf/gateway ──► @leaf/kernel (single-writer SQLite state.db, issues, mail, turn scheduler)
                          │
                     @leaf/runner (agent turn loop, prompt/context assembly, direct API mode)
                          │
          ┌───────────────┴───────────────┐
     @leaf/harness                   @leaf/execd
 (persistent external CLI       (Git worktree isolation, file/shell
  sessions via @botiverse/oar)   tools, sandbox & scoped `ctx` proxy)
          └───────────────┬───────────────┘
                   crates/leaf-proc
          (native Rust OS process-envelope supervisor)
```

- `packages/cli/` — Operator CLI (`leaf` / `leaf-agent`) for host lifecycle, setup, diagnostics, and node pairing, plus the in-session agent collaboration CLI (`ctx`, used by Root/Worker agents for issues, messaging, waits, ID-anchored compaction, and delegation; humans can also invoke it via `leaf ctx ...`)
- `packages/kernel/` — Single-writer SQLite control plane (`state.db`), actor inbox/issue state machine, turn scheduler, and background context-hygiene triggers (`dream`)
- `packages/gateway/` — Loopback-first HTTP/SSE/WebSocket server powering the Web Console, Desktop UI, and paired remote nodes
- `packages/runner/` — Agent turn execution loop, system-prompt & frozen-prefix context builder, ID-anchored active Agentic Compact support, spend tracking, and BYO API runtime
- `packages/harness/` — Unified driver layer over external coding CLIs (`claude`, `codex`, `agy`, `opencode`, `devin`, `kimi`, `pi`) backed by `@botiverse/oar` (Open Agent Runtime)
- `packages/execd/` — On-demand isolated Git worktree materialization/GC, tool execution, OS sandbox drivers, and capability-scoped `ctx` socket proxy
- `packages/store/` — Shared read-only SQLite queries, full-text search index readers, readable Markdown conversation/issue export (`leaf export --markdown [--issue <id>]`), and JSON workspace backup/restore (`leaf export` / `leaf import`)
- `packages/node/` — Local CLI/model discovery probes (`leaf doctor` / `leaf setup`) and LAN/VPN multi-node CAS execution daemon (`leaf node`)
- `packages/platform/` — Zero-side-effect shared contracts, security/path policies, model target parsing, and secret redaction
- `packages/adapter-feishu/` — Optional Gateway IM channel plugin (`leaf-plugin.json`) for Feishu/Lark bot integration (disabled by default in local mode)
- `apps/console/` — Shared Web Console and desktop onboarding UI (React 19 + Vite + Tailwind v4)
- `apps/desktop/` — Cross-platform Tauri v2 native shell, bundled Node 24 sidecar launcher, and static boot screen
- `crates/leaf-proc/` — Native Rust OS process-envelope supervisor ensuring zero orphan subprocess trees across POSIX and Windows Job Objects
- `skills/` — Bundled agent skills (`issue`, `compact`, `discovery`, `settings`, `skill-creator`, `trace-xray`)
- `docs/` — Bilingual user guides, [`self-hosting.md`](../docs/self-hosting.md), and [`console-api-contract.md`](../docs/console-api-contract.md)
- `Dockerfile` and `compose.yaml` — [Self-hosting and systemd guide](../docs/self-hosting.md)
- `test/` — Architecture ratchets (`npm run check:arch`), packaging smoke suites, and harness conformance tests

## Typechecking, Architecture Gates & Tests

Before opening a pull request, run typechecking, architecture ratchets, and the relevant test suites:

```bash
# Typecheck all packages and apps (or `npm run typecheck:packages` for core packages only)
npm run typecheck

# Lint Web Console
npm run lint

# Architecture boundaries, workspace DAG, API/skill contracts, and zero-orphan-test ratchets
# (set LEAF_ARCH_VERBOSE=1 to list individual soft LOC cohesion hints)
npm run check:arch

# Core package unit and integration tests
npm run test:core

# External CLI harness conformance tests
npm run test:harness

# Full test suite
npm test
```

Targeted checks when modifying UI or deployment files:

```bash
# Web Console typecheck, lint, and unit tests
npm --prefix apps/console run typecheck
npm --prefix apps/console run lint
npm --prefix apps/console run check:arch
npm --prefix apps/console test

# Desktop host and sidecar checks
npm --prefix apps/desktop run typecheck:strict
npm --prefix apps/desktop test

# Self-hosted container, systemd & npm-pack hygiene tests (builds first and runs in scrubbed env)
npm run test:packaging
```

Tests must always run against isolated temporary directories and sockets—never point test runs at a live `~/.leaf` or `/var/lib/leaf` workspace.

## Commit Messages

Write a clear, imperative commit summary—[Conventional Commits](https://www.conventionalcommits.org/) style (such as `feat(gateway): ...`, `fix(cli): ...`, `docs: ...`, `test(harness): ...`) is encouraged. For non-trivial changes, use the commit body to explain *what* changed and *why*.

Issue references are optional. When linking a GitHub issue or pull request, reference `#123` (or `Fixes #123`) in the subject or body.

## Pull Request Guidelines

1. **Keep changes focused and minimal**: Fix root causes directly and remove dead code or stale compatibility shims rather than adding redundant wrapper layers.
2. **Include regression coverage**: Every bug fix or behavioral change should include focused tests and pass `npm run check:arch`.
3. **Never commit secrets or machine-specific paths**: Do not commit `.env` files, API keys, OAuth tokens, hostnames, usernames, or personal workspace paths. Use neutral placeholder paths (such as `/path/to/workspace`, `/var/lib/leaf`, or `/opt/leaf`) in documentation and fixtures, and construct any synthetic secret-like test strings via runtime concatenation so they never trigger GitHub Secret Scanning Push Protection.
4. **Preserve security invariants**:
   - Keep the default local bind address at `127.0.0.1`, and require authentication for exposed deployments.
   - Local tasks invoke installed CLIs under their configured access mode (default `full_access`). Do not claim or assume that Leaf blocks CLI-enabled MCP servers or interposes per-command approval prompts.
   - Keep CLI credentials local. Single-account Antigravity copies login files one way into per-worker profiles under `<data-dir>/agy-homes/` by default, and multi-account setups synchronize refreshed credentials back to each account's local directory. Never upload credentials to Leaf servers, and always use temporary homes with synthetic credentials in tests.
   - Desktop update checks contact `https://github.com/jailbreak07/leaf-agent/releases/latest/download/latest.json` by default. Set `LEAF_NO_UPDATE_CHECK=1` before launch for isolated runs, and stub outbound requests in updater tests. See [SECURITY.md](./SECURITY.md#security-model--boundaries).
   - Never accept plaintext API keys via CLI flags or print secrets in logs.
5. **Write clear PR descriptions**: Summarize *what* changed, *why*, and which commands verified the change.

## Reporting Bugs & Security Issues

- For bugs, open a GitHub issue with your OS, Node.js version, reproduction steps, expected vs. actual behavior, and sanitized logs.
- For security vulnerabilities, follow [SECURITY.md](./SECURITY.md) instead of opening a public issue.

## License

By contributing to Leaf Agent, you agree that your contributions will be licensed under the **Apache License, Version 2.0** (see [LICENSE](../LICENSE) and [THIRD_PARTY_NOTICES.md](../docs/THIRD_PARTY_NOTICES.md)).
