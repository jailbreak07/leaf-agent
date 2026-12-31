<h1>
  <a href="https://leafagent.app">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./assets/leaf-mark-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="./assets/leaf-mark-light.svg">
      <img src="./assets/leaf-mark-light.svg" alt="Leaf Agent" height="36" align="absmiddle">
    </picture>
  </a>
  Leaf Agent
</h1>

**Run your coding CLIs in parallel and pick up long-running tasks where you left off.**

[简体中文](../README.md) · **English** · [Website](https://leafagent.app) · [Download (v0.1.6)](https://github.com/jailbreak07/leaf-agent/releases/latest) · [Quick Start](#quick-start) · [Multi-node](./multi-node.en.md) · [Self-hosting](./self-hosting.md) · [Apache-2.0](../LICENSE)

<a href="./assets/workbench-light.webp">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/workbench-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="./assets/workbench-light.webp">
    <img src="./assets/workbench-light.webp" alt="Leaf Agent three-pane workbench with pending decisions, an interactive report, and the View Trace entry point">
  </picture>
</a>

*Example project. Codex checks the API contract while Claude Code tests concurrent writes. Click for full size.*

Use your existing **Claude Code, Codex, Antigravity, OpenCode, Pi, Kimi Code, or Devin** login, bring an API key, or connect **Ollama or LM Studio**. Keep chatting while agents work in separate Git worktrees. The sidebar shows new replies, reports to review, and decisions that need your input.

## Quick Start

> **Interface Language:** The Console web and desktop UI currently renders in Simplified Chinese (English UI localization is on the roadmap). English docs pair on-screen controls with their exact labels, such as **「看轨迹」** (*View Trace*).

### 1. Download a desktop installer (Node.js 24+ included)

Open [GitHub Releases](https://github.com/jailbreak07/leaf-agent/releases/latest) and download the installer plus the matching `SHA256SUMS.txt` (no Node or Rust install required). Current installers do not have commercial code signing or Apple notarization. Verify the SHA-256 digest before first launch.

- **macOS 13.5+ (Apple Silicon `.dmg`)**<br>
  From the download directory, run `shasum -a 256 Leaf-Agent-*.dmg` and compare the result with the matching `SHA256SUMS.txt` entry. Then drag `Leaf Agent.app` to `/Applications`. If macOS blocks the unnotarized app, choose **System Settings → Privacy & Security → Open Anyway**, or run `xattr -cr "/Applications/Leaf Agent.app"` and reopen it.
- **Windows x64 (`-setup.exe`)**<br>
  In PowerShell, run `Get-FileHash .\Leaf-Agent-*-windows-x64-setup.exe -Algorithm SHA256` and compare it with `SHA256SUMS.txt`. If SmartScreen appears, choose **More info → Run anyway**.
- **Linux x64 (`.deb` / `.AppImage`)**<br>
  Run `sha256sum -c SHA256SUMS.txt --ignore-missing` and confirm `OK`. Ubuntu and Debian users should prefer `sudo apt install ./Leaf-Agent-*-linux-x64.deb`. See [Quick Start and troubleshooting](./quickstart.en.md) for AppImage dependencies.

Start the app, choose a project directory, and either reuse a signed-in CLI, connect Ollama / LM Studio, or enter an API key. You can also import that project's existing Claude Code or Codex sessions read-only.

### 2. Run the browser console from source (Git + Node.js `>= 24.15.0`)

The browser workbench needs Git, **Node.js `>= 24.15.0`**, and **npm `>= 10.0.0`**. The Rust / Tauri v2 native shell build is documented in [CONTRIBUTING.md](../.github/CONTRIBUTING.md).

> `git clone https://github.com/jailbreak07/leaf-agent.git`<br>
> `cd leaf-agent`<br>
> `npm ci && npm run build`<br>
> `node ./packages/cli/bin/leaf.mjs up`

Open the URL printed in the terminal (default `http://127.0.0.1:3140`) and follow setup. `leaf-agent` is not published to `registry.npmjs.org`. To detect signed-in CLIs and check the local configuration before starting, run these commands. A successful `doctor` check does not confirm that the model can answer.

> `node ./packages/cli/bin/leaf.mjs setup --runtime auto`<br>
> `node ./packages/cli/bin/leaf.mjs doctor`

For a compatible custom API, export your key as `CUSTOM_KEY` in the current shell. Replace `<url>` and `<id>` with your endpoint and model. See [Quick Start and troubleshooting](./quickstart.en.md) for details.

> `node ./packages/cli/bin/leaf.mjs setup --runtime api --provider custom --base-url '<url>' --model '<id>' --api-key-env CUSTOM_KEY`

### 3. Ask your coding CLI to download, verify, and install it

Review the [installation guide](./install-skill.en.md) first. Then send this to **Claude Code, Codex, Antigravity, or OpenCode**.

> Read https://raw.githubusercontent.com/jailbreak07/leaf-agent/main/docs/install-skill.en.md
> and follow its steps to download and verify the latest stable installer for my platform. Install and launch Leaf Agent, then confirm that my model can answer a request.

## Your first parallel task

In a trusted repository, keep the Git worktree clean so you can review and roll back. Then ask Leaf to split these two independent checks:

> Create two issues and investigate them in parallel. Do not edit code.
>
> 1. Compare the public docs with the actual parameters and defaults in the code.
> 2. Find tests that depend on the host environment or occasionally time out. Give the files, line numbers, and conditions that trigger each problem.
>
> Report each result in its own issue as soon as it is ready.

- When several tasks need code changes, ask for isolated Git worktree branches and merge only after verification.
- Desktop emergency stop shortcuts are macOS `Cmd+Shift+Escape`, Windows `Ctrl+Alt+Shift+Escape`, and Linux `Ctrl+Shift+Escape`.
- Export conversations and issues from **「设置」 → 「通知与数据」 → 「导出对话记录 (.md)」** (*Settings → Notifications & data → Export conversations*), or run `node ./packages/cli/bin/leaf.mjs export --markdown` to preserve original message IDs.
- See [more examples in Simplified Chinese](./welcome.md).

## Core capabilities

### 1. Return to the same task days later

Ask Leaf to split a request into independent issues. Agents can change code and run tests in separate Git worktrees while you keep using your checkout. When you first connect a project, you can import its Claude Code and Codex sessions without modifying the originals. Continue in the same issue to keep the earlier discussion and test results in view.

### 2. Review results in interactive HTML reports

Read the trade-offs in a report alongside the issue conversation. Highlight passages in a report, Markdown, or a code diff and ask about them together. A report can also offer choices that fill in a draft reply for you to review.

### 3. Inspect the context behind a reply

Use **「看轨迹」** (*View Trace*) in the upper-right corner of an assistant message, or open `/traces`. Inspect the system prompt, pinned memories, handoff summary, workspace state, expanded references, and tool calls. Compare consecutive turns or check what carried over after compaction.

References share a budget of 32,000 estimated tokens per turn. You can retrieve longer records by ID. For built-in API and local model runs, Leaf records the request payload. For external CLIs, it records the system context and task input it passed to the CLI.

<a href="./assets/context-xray-light.webp">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/context-xray-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="./assets/context-xray-light.webp">
    <img src="./assets/context-xray-light.webp" alt="Leaf Agent request-level Context X-Ray at /traces, showing six context layers and the handoff from the example project">
  </picture>
</a>

## Supported runtimes and models

- **Signed-in coding CLIs**: Claude Code (`claude`), Codex (`codex`), Antigravity (`agy`), OpenCode (`opencode`), Pi (`pi`), Kimi Code (`kimi`), and Devin (`devin`).
- **Your own API key**: OpenAI, Anthropic, Google Gemini, and compatible OpenAI or Anthropic endpoints.
- **Local models**: Ollama and LM Studio.

Parallel tasks use the quota of the CLI or API account you attach. Follow each provider's terms and rate limits.

## Data and security boundaries

- **Local-first storage**: The service listens on `127.0.0.1` by default. Conversations, issues, full-text indexes, and deliveries stay in the local data directory as `state.db` and local files. Desktop builds check GitHub Release updates by default. Set `LEAF_NO_UPDATE_CHECK=1` before launch to disable the check.
- **Local execution permissions**: Local mode defaults to `full_access` and can read or write files your OS user may access and run commands. Remote models receive the task context through your selected CLI or API. See [SECURITY.md](../.github/SECURITY.md) for the data-directory and security model.
- On macOS, `<data-dir>` defaults to `~/.leaf`. If `XDG_DATA_HOME` is an absolute path and either `$XDG_DATA_HOME/leaf` exists or `~/.leaf` does not, Leaf uses `$XDG_DATA_HOME/leaf`. Locally saved API keys live in `<data-dir>/provider-keys.json`.
- **Further guides**: [Quick Start and troubleshooting](./quickstart.en.md) · [Multi-node coordination](./multi-node.en.md) · [Docker and self-hosting backups](./self-hosting.md) · [Console API contract](./console-api-contract.md) · [Architecture and contributing](../.github/CONTRIBUTING.md)

## License

Licensed under the [Apache License 2.0](../LICENSE). See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for third-party and bundled runtime licenses.
