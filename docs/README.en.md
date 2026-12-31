# Leaf Agent

[简体中文](../README.md) · [Desktop](https://github.com/jailbreak07/leaf-agent/releases/latest) · [Source](#3-run-the-browser-console-from-source) · [Help](./quickstart.en.md)

## Reuse the coding CLIs already signed in on your machine. Run several tasks in parallel, keep long-lived Context clean, and come back only when a decision needs you.

Leaf dispatches to **Claude Code, Codex, Antigravity, OpenCode, Pi, Kimi Code and Devin**. You can also bring an API key or a local Ollama / LM Studio model. Keep chatting in the main conversation while isolated worktrees inspect code, implement changes and run tests in parallel. Import existing Claude Code or Codex project sessions read-only on day one, then return days later without starting over.

> **Context is all you need.** Leaf keeps the original request, handoffs, state and execution steps in one traceable control plane.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/workbench-dark.webp">
  <source media="(prefers-color-scheme: light)" srcset="./assets/workbench-light.webp">
  <img src="./assets/workbench-light.webp" alt="Estuary three-pane workbench with an interactive HTML delivery">
</picture>

## Why keep juggling terminals

### A Context control plane that survives long work

Inline original records across assistants with `![[<id>]]` instead of passing a lossy chain of summaries. When the context approaches its waterline, Agentic Compact (`--keep`) locks selected instructions and unresolved evidence by ID. State changes append `<world-delta>` at the tail so the stable prefix stays stable.

### Interactive HTML deliveries instead of terminal noise

Research comparisons, performance ledgers and implementation trade-offs arrive as interactive HTML deliveries. Highlight and annotate report prose, Markdown and code diffs, then batch follow-up questions. Routine coordination stays out of your way; only decisions needing your call and unread deliverables remain in the Pending rail.

### Request-level Context X-Ray at `/traces`

When a result goes off course, open **查 Context** to inspect the recorded request context and compare adjacent turns or blocks before and after compaction. Built-in API and local model modes record the full raw prompts, message history, and tool definitions for each request; external CLI mode records the full six-layer system context, issue state, and inbox payload injected into that CLI.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/context-xray-dark.webp">
  <source media="(prefers-color-scheme: light)" srcset="./assets/context-xray-light.webp">
  <img src="./assets/context-xray-light.webp" alt="Request-level Context X-Ray showing the six context layers">
</picture>

## Three-minute start

### 1. Ask an AI CLI to install it for you

If you already use **Claude Code, Codex, Antigravity or OpenCode**, send it this prompt. It reads the install skill, downloads and verifies the release, completes first launch and checks model connectivity.

```text
Read https://raw.githubusercontent.com/jailbreak07/leaf-agent/main/docs/install-skill.en.md and follow its deterministic steps to download, verify, and install Leaf Agent, complete first launch, and confirm my model connection works.
```

### 2. Download a desktop installer

Get the installer and the matching `SHA256SUMS.txt` from [GitHub Releases](https://github.com/jailbreak07/leaf-agent/releases/latest). Desktop includes **Node.js 24+**, so you do not need to install Node or Rust. The current installers do not have commercial code signing or Apple notarization. Verify the full SHA-256 digest before opening one.

| Platform and installer | Checksum command | First launch |
| --- | --- | --- |
| macOS 13.5+ · Apple Silicon `.dmg` | `shasum -a 256 FILE` | Drag `Leaf Agent.app` to Applications. If macOS cannot verify the developer, use **System Settings → Privacy & Security → Open Anyway**. |
| Windows x64 `-setup.exe` | `Get-FileHash FILE -Algorithm SHA256` | If SmartScreen appears, choose **More info → Run anyway**. |
| Linux x64 `.deb` or `.AppImage` | `sha256sum FILE` | Prefer `.deb` on Ubuntu or Debian. See [AppImage and FUSE instructions](./quickstart.en.md). |

If macOS reports the app as damaged after verification and copying it to Applications, clear the app's extended attributes and reopen it.

```bash
xattr -cr "/Applications/Leaf Agent.app"
```

Open Leaf Agent, choose a project folder and select a signed-in CLI, Ollama / LM Studio model or your own API key. You can also import the project's existing Claude Code or Codex sessions read-only.

### 3. Run the browser console from source

Install Git, **Node.js `>= 24.15.0`** and **npm `>= 10.0.0`**. Rust is only needed for the native desktop build described in the [contributing guide](../.github/CONTRIBUTING.md).

```bash
git clone https://github.com/jailbreak07/leaf-agent.git
cd leaf-agent
npm ci
npm run build
node ./packages/cli/bin/leaf.mjs up
```

Open the printed URL, which defaults to `http://127.0.0.1:3140`, and follow the setup guide. `leaf-agent` is not published to `registry.npmjs.org`, so `leaf` below means `node ./packages/cli/bin/leaf.mjs`.

You can configure a runtime before launch. `auto` enables every signed-in CLI that Leaf discovers. Use `--runtime codex` to bind one runtime.

```bash
node ./packages/cli/bin/leaf.mjs setup --runtime auto
node ./packages/cli/bin/leaf.mjs doctor
```

If `doctor` exits with code 1, follow the [login, model and port checks](./quickstart.en.md) or use browser setup. For a custom API, set the `CUSTOM_KEY` environment variable and run `leaf setup --runtime api --provider custom --base-url <url> --model <id> --api-key-env CUSTOM_KEY`.

## Try it in a trusted repository

Local mode defaults to **`full_access`**. Tasks can run commands and read or change files available to your OS user. Keep a Git backup and review the [security model](../.github/SECURITY.md). To stop work globally in the desktop app, press `Ctrl+Alt+Shift+Escape` on Windows, `Cmd+Shift+Escape` on macOS or `Ctrl+Shift+Escape` on Linux.

```text
Open two issues and investigate in parallel. Leave the code unchanged.
1. Compare the API docs with the implementation. List any mismatched fields.
2. Look for flaky tests. Cite the files and conditions that could cause failures.
Report each result in its issue and flag any decision you need from me.
```

- When editing in parallel, ask for separate Git worktrees. They separate changes while retaining the permissions you selected.
- To revisit a decision, reply in the issue. During compaction an agent can keep selected messages with `--keep`, then use `ctx search` and `ctx show` to look up the saved records.
- To review a conversation offline, use `leaf export --markdown`. The export retains original message IDs.

## Tools and models

- **Signed-in local CLIs** (recommended) include Claude Code (`claude`), Codex (`codex`), Antigravity (`agy`), OpenCode (`opencode`), Pi CLI (`pi`), Kimi Code (`kimi`) and Devin (`devin`).
- **API and local models** include OpenAI, Anthropic, Gemini, compatible endpoints, Ollama and LM Studio.
- Parallel tasks can increase provider usage and hit rate limits. Check the terms and limits for each CLI or API provider.

## Local-first data boundary

- The service listens on `127.0.0.1` by default. Conversations, issues, indexes and deliveries stay in `<data-dir>/state.db` and local files.
- Local mode defaults to the `full_access` permissions of the selected CLI. The chosen CLI, model and tools may send prompts and task context to their providers.
- On macOS, `<data-dir>` defaults to `~/.leaf`. If `XDG_DATA_HOME` is an absolute path and either `$XDG_DATA_HOME/leaf` exists or `~/.leaf` does not, Leaf uses `$XDG_DATA_HOME/leaf`. Locally saved API keys live in `<data-dir>/provider-keys.json`. See [SECURITY.md](../.github/SECURITY.md), the [troubleshooting guide](./quickstart.en.md) and [self-hosting and backups](./self-hosting.md).
- Desktop checks GitHub for updates by default. Set `LEAF_NO_UPDATE_CHECK=1` before launch to disable the check.

[Apache License 2.0](../LICENSE) · [Third-party notices](./THIRD_PARTY_NOTICES.md) · [Distribution resources](./distribution.md)
