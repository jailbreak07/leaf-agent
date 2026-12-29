# Leaf Agent

**English** · **[简体中文](../README.md)** · [Quickstart & Troubleshooting](./quickstart.en.md) · [Multi-Node Guide](./multi-node.en.md)

**Upgrade single-threaded AI coding CLIs into a local-first parallel workbench.**

> **UI Language Note**: Leaf Agent's runtime, CLI (`leaf` / `ctx`), and core English guides support English workflows end to end. This initial open-source release focuses on Chinese-speaking developers first, so the Web Console and Desktop UI (as well as [`docs/welcome.md`](./welcome.md) and [`docs/install-skill.md`](./install-skill.md)) currently ship with a Simplified Chinese interface.

Stop staring at a blocked terminal cursor waiting for one task to finish before you can ask the next question. Leaf Agent lets you run AI like a focused engineering team: your main chat stays responsive while background workers research, edit in isolated Git worktrees, run tests, and review code in parallel—interrupting you only when an actual decision is required.

---

## How It Differs from Single-Threaded CLIs (Claude Code / Codex)

Single-threaded CLIs work well when editing one file at a time, then bottleneck as soon as work spans multiple tasks or long test cycles. Leaf Agent is built for **parallel execution and multi-step delivery**:

| Scenario | Single-Threaded CLI (Claude Code / Codex) | Leaf Agent |
| --- | --- | --- |
| **Research while coding** | Asking a side question interrupts the active run—or forces you to juggle terminal tabs manually | **Non-blocking main chat**: dispatch background workers at any time while continuing to chat in the main thread |
| **Deep technical investigation** | Context fills up with raw tool logs; findings get buried across hundreds of terminal lines | **Structured async deliverables**: read-only researchers inspect code and references independently, returning structured HTML/Markdown reports |
| **Managing concurrent work** | Multiple terminal windows lose track of state once closed | **Issue-scoped board & artifacts**: each task gets its own issue thread, status, and `deliverables/<issueId>/` directory |
| **Token cost & latency** | Repeated cold starts or bloated single-thread histories burn tokens and slow responses | **Prefix cache reuse + clean isolation**: keeps hot session prefixes where helpful and spawns fresh zero-prior reviewers for adversarial checks |
| **Human-in-the-loop rhythm** | Either nags for approval on every shell command or drifts off-course for dozens of turns | **Focused issue-thread checkpoints**: routine steps run in the background while trade-offs are discussed in the relevant issue thread |

---

## 3-Minute Setup

> **Before You Install (Runtime & Code-Signing Status)**
> - **Node.js 24+ runtime**: The Desktop app **bundles Node.js 24+**—you do not need Node installed to run the app. External **Node.js 24+** (`>= 24.15.0`, from [nodejs.org](https://nodejs.org/) or `brew` / `winget` / `fnm` / `nvm`) is only required if you use the standalone terminal CLI or build from source.
> - **Unsigned builds**: Current desktop installers are not yet signed with commercial code-signing certificates or Apple notarization. Your OS will prompt once on first launch; follow the one-time step for your platform below.

### Option 1: Let Your Existing AI Coding Tool Install It

If you already run **Claude Code, Codex, Antigravity, or OpenCode**, paste this prompt:

```text
Read https://raw.githubusercontent.com/jailbreak07/leaf-agent/main/docs/install-skill.md and follow its deterministic steps to download, verify (SHA256SUMS.txt), and install Leaf Agent for my OS, handle first-launch gatekeeping, and confirm runtime readiness.
```

It will fetch the current platform installer, verify `SHA256SUMS.txt`, walk through first-launch OS gatekeeping, detect your already signed-in local CLIs, and confirm local service health.

### Option 2: Download the Desktop App (macOS / Windows / Linux)

Download the latest immutable versioned installer from GitHub Releases and check its SHA-256 before opening it.

- **Browser download page**: [GitHub Releases](https://github.com/jailbreak07/leaf-agent/releases/latest) (**macOS Apple Silicon `.dmg`** [macOS 13.5+], **Windows x64 `.exe`**, **Linux x64 `.AppImage`** and **`.deb`**)
- **SHA-256 checksums**: [`SHA256SUMS.txt`](https://github.com/jailbreak07/leaf-agent/releases/latest/download/SHA256SUMS.txt)
- **Agent / CLI installer guide**: [`install-skill.md`](./install-skill.md)

> **First-Launch Gatekeeping for Unsigned Builds**
> - **macOS**: Drag `Leaf Agent.app` into `/Applications`, then handle the one-time Gatekeeper prompt:
>   1. **"Cannot verify developer"**: Open **System Settings → Privacy & Security** and click **Open Anyway**.
>   2. **"Leaf Agent is damaged and can't be opened"**: Clear the quarantine attribute once in Terminal, then launch normally:
>      ```bash
>      xattr -cr "/Applications/Leaf Agent.app"
>      ```
> - **Windows**: If Microsoft Defender SmartScreen appears, click **More info** → **Run anyway**.
> - **Linux**: On Ubuntu / Debian, prefer the `.deb` package (`sudo apt install -y ./Leaf-Agent-*.deb` using the downloaded filename—no FUSE dependency required). For `.AppImage`, install FUSE 2 first (`sudo apt install -y libfuse2t64` on Ubuntu 24.04; `sudo apt install -y libfuse2` on Ubuntu 22.04), then mark executable and launch:
>   ```bash
>   chmod +x ./Leaf-Agent-*.AppImage && ./Leaf-Agent-*.AppImage
>   ```

On launch, the Desktop app starts its embedded local service (reusing its last saved port or picking a free loopback port in `17820..17829`) and opens a **30-second onboarding wizard**: pick a workspace directory, bind your existing signed-in CLIs or an API key / local model, and start working.

### Option 3: Build and Run from Source in Terminal (Node.js 24+)

If you prefer running from the terminal or developing against the repository (requires **Node.js `>= 24.15.0`** and **npm `>= 10.0.0`**):

```bash
# 1. Clone the repository, install workspace dependencies, and build runtime packages + Web Console
git clone https://github.com/jailbreak07/leaf-agent.git
cd leaf-agent
npm ci
npm run build

# 2. Auto-detect signed-in local CLIs, Ollama / LM Studio, or existing API configs
#    `--runtime auto` enables all detected signed-in CLIs; pass `--runtime codex` (etc.) to bind one.
#    Pass `--workspace /path/to/project` to skip the first-run browser workspace picker; add `--json` for scripts/CI.
#    (Run `npm link` in the repository root if you want to invoke `leaf` instead of `node ./packages/cli/bin/leaf.mjs`.)
node ./packages/cli/bin/leaf.mjs setup --runtime auto

# Or configure your own API key (openai|anthropic|gemini|custom; plaintext --api-key is rejected)
# `--provider custom` requires both `--base-url` and `--model`.
# If you installed with `--omit=optional`, pure API mode also requires `@earendil-works/pi-ai`.
printf '%s' "$API_KEY" | node ./packages/cli/bin/leaf.mjs setup --runtime api --provider openai --model gpt-5 --api-key-stdin
# Or store only the environment variable name (zero key material written to disk):
node ./packages/cli/bin/leaf.mjs setup --runtime api --provider anthropic --model claude-sonnet-4-5 --api-key-env ANTHROPIC_API_KEY

# 3. Run deterministic readiness check (exit codes: 0 ready / 1 action needed / 2 usage error; add --json for scripts)
node ./packages/cli/bin/leaf.mjs doctor

# 4. Start the local service and open the printed URL in your browser (default: http://127.0.0.1:3140; pass --port 8080 for a custom port)
node ./packages/cli/bin/leaf.mjs up
```

> **npm package status**: `leaf-agent` is not published on `registry.npmjs.org` yet (npm release coming soon). For terminal usage today, build and run from source above (or run `npm link` in the repository root to add `leaf` to `PATH`); if you prefer zero external Node.js setup, download the Desktop installer via **Option 1** or **Option 2** above ([GitHub Releases](https://github.com/jailbreak07/leaf-agent/releases/latest)).

#### Building the Native Desktop App from Source (Rust / Tauri v2)

`npm run build` above builds only the Node runtime and browser Web Console, not the native desktop shell. To run or package the native Rust / Tauri v2 desktop app (`apps/desktop` and `crates/leaf-proc`), also install a Rust toolchain (CI pins the version in [`rust-toolchain.toml`](../rust-toolchain.toml); crate MSRV `rust-version = 1.85`), the Tauri v2 CLI (`cargo tauri`), and OS WebView/build prerequisites, then follow [`apps/desktop/README.md`](../apps/desktop/README.md) and [`CONTRIBUTING.md`](../.github/CONTRIBUTING.md) to run `cargo tauri dev` or `cargo tauri build --no-sign` inside `apps/desktop`.

---

## Documentation & Guides

- [**Self-hosting**](./self-hosting.md) with Docker Compose or a single Linux systemd service, HTTPS and backups.
- [**Quickstart & Troubleshooting (`docs/quickstart.en.md`)**](./quickstart.en.md) — 3-minute Desktop + CLI walkthrough, bundled CLI binary paths, and deterministic fixes for HTTP/HTTPS proxies, CLI login states, port conflicts, and clean uninstallation.
- [**Multi-Node Pairing & Remote Execution (`docs/multi-node.en.md`)**](./multi-node.en.md) — Pair secondary machines over LAN/VPN (`leaf node pair-code`, `leaf node pair`, `leaf node connect`) and dispatch remote tasks with isolated Git worktrees via CAS sync.
- [**First 5 Tasks (`docs/welcome.md`)**](./welcome.md) — Copy-pasteable multi-agent workflows (Chinese) showcasing parallel option research, dual-worktree coding + adversarial review, and first-principles codebase audits.
- [**Console API Contract (`docs/console-api-contract.md`)**](./console-api-contract.md) — HTTP/SSE Gateway contract powering the Web Console and Desktop UI.
- [**Contributing (`CONTRIBUTING.md`)**](../.github/CONTRIBUTING.md) & [**Security Policy (`SECURITY.md`)**](../.github/SECURITY.md).

---

## Supported Local CLIs, API Providers & Offline Models

Leaf Agent **recommends reusing your already signed-in local coding CLIs** out of the box, while supporting **BYO API keys** and **local offline models** interchangeably:

- **Signed-in local CLIs (recommended)**: Claude Code (`claude`), Codex (`codex`), Antigravity (`agy`), OpenCode (`opencode`), Devin (`devin`), Kimi Code (`kimi`), and Pi CLI (`pi`).
- **Bring-your-own API key**: OpenAI, Anthropic, Google Gemini, and any OpenAI- or Anthropic-compatible endpoint (`chat`, `responses`, or `anthropic` wire modes).
- **Local offline models**: Ollama and LM Studio.

> **Rate-Limit Note**: Running parallel workers multiplies request concurrency against your configured backend. Keep each CLI subscription's or API provider's official usage limits and rate-limit rules in mind.

---

## Local Architecture, Permissions & Network Access

```text
Your machine
├── Desktop app / browser workbench (dynamic desktop port, CLI default 127.0.0.1:3140)
├── Local Control Kernel & SQLite Store (<data-dir>/state.db)
├── Isolated Execution Workspaces (Git worktrees for parallel edits without polluting main)
└── Local Model Runtimes (delegates to official signed-in CLIs / local Ollama / BYO API keys)
```

- **Data directory (`<data-dir>`)**: Resolves to `~/.leaf` on macOS (or `$XDG_DATA_HOME/leaf` when `XDG_DATA_HOME` is an absolute path and either `$XDG_DATA_HOME/leaf` already exists or `~/.leaf` does not yet exist), `$XDG_DATA_HOME/leaf` on Linux when `XDG_DATA_HOME` is an absolute path (otherwise `~/.leaf`), and `%LOCALAPPDATA%\leaf` on Windows. Override per command or instance with `--data-dir <dir>` or `LEAF_DATA_DIR`.
- **Loopback-first local gateway**: Listens on `127.0.0.1` by default. Conversations, issues, and deliverables live on your local disk without a Leaf cloud relay. Selected CLIs, models, and tools send prompts and task context directly to their respective providers.
- **Transparent execution permissions**: Task permissions follow the configured access mode and your installed CLI. Local mode defaults to `full_access`: tasks run commands and read/write files with your OS user's permissions. Leaf adds no per-command approval popups, does not mask `.env` files, and does not disable MCP servers enabled in your CLIs. Git worktrees isolate parallel code edits rather than acting as an OS sandbox—keep Git backups for easy rollback.
- **Local CLI credentials**: Single-account Antigravity copies existing login files one way into per-worker profiles under `<data-dir>/agy-homes/` by default (excluding personal chat history). Multi-account setups initialize worker homes from each account's local directory and synchronize refreshed credentials back to it. Leaf never uploads these credentials to Leaf servers.
- **BYO API key storage**: Keys supplied via `--api-key-stdin` are stored in `<data-dir>/provider-keys.json` (`0600` on macOS and Linux); `--api-key-env` records only the variable name. Plaintext `--api-key` CLI flags are rejected.
- **Desktop update checks**: Opening the desktop workbench triggers an automatic check against `https://github.com/jailbreak07/leaf-agent/releases/latest/download/latest.json` (sending the app version in request headers). Set `LEAF_NO_UPDATE_CHECK=1` before launch to disable update checks.
- **Desktop emergency stop**: Defaults to `Cmd+Shift+Escape` on macOS, `Ctrl+Alt+Shift+Escape` on Windows, and `Ctrl+Shift+Escape` on Linux. See [SECURITY.md](../.github/SECURITY.md) for full boundary details.

### Workspace Backup & Restore

In the UI, open **Settings → Notifications & Data** (**设置 → 通知与数据**) to export or restore a backup into a fresh empty workspace, or use the CLI (replace `leaf` with `node ./packages/cli/bin/leaf.mjs` if you have not run `npm link`):

```sh
leaf export --include-attachments > leaf-workspace.json
leaf import leaf-workspace.json --data-dir ./restored
leaf up --data-dir ./restored
```

Backups capture issues, messages, memory notes, deliverable reports, and referenced uploaded attachments (excluding `provider-keys.json`, runtime settings, active tasks, or external Git repositories; **raw attachment and report files are exported unmodified—store archives securely**). See [`docs/self-hosting.md`](./self-hosting.md#backups-and-upgrades) for JSON v3 size limits, `attachmentsComplete` verification, and offline extraction.

---

## License

Licensed under the [Apache License, Version 2.0](../LICENSE). Third-party open-source notices are listed in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
