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
    <img src="./assets/workbench-light.webp" alt="Leaf Agent three-pane workbench with pending decisions, issue conclusions and on-demand views, and the issue conversation">
  </picture>
</a>

*Example project. Codex checks the API contract while Claude Code tests concurrent writes. Click for full size.*

Use your existing **Claude Code, Codex, Antigravity, OpenCode, Pi, Kimi Code, or Devin** login, bring an API key, or connect **Ollama or LM Studio**. Keep chatting while agents work in separate Git worktrees. The sidebar shows new replies, updates to review, and decisions that need your input.

## Quick Start

> **Interface Language:** The Console web and desktop UI currently renders in Simplified Chinese (English UI localization is on the roadmap). English docs pair on-screen controls with their exact labels, such as **「待处理」** (*Pending*).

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

```bash
git clone https://github.com/jailbreak07/leaf-agent.git
cd leaf-agent
npm ci && npm run build
node ./packages/cli/bin/leaf.mjs up
```

Open the URL printed in the terminal (default `http://127.0.0.1:3140`) and follow setup. `leaf-agent` is not published to `registry.npmjs.org`. To detect signed-in CLIs and check the local configuration before starting, run these commands. A successful `doctor` check does not confirm that the model can answer.

```bash
node ./packages/cli/bin/leaf.mjs setup --runtime auto
node ./packages/cli/bin/leaf.mjs doctor
```

For a compatible custom API, export your key as `CUSTOM_KEY` in the current shell. Replace `<url>` and `<id>` with your endpoint and model. See [Quick Start and troubleshooting](./quickstart.en.md) for details.

```bash
node ./packages/cli/bin/leaf.mjs setup \
  --runtime api --provider custom \
  --base-url '<url>' --model '<id>' \
  --api-key-env CUSTOM_KEY
```

### 3. Ask your coding CLI to download, verify, and install it

Review the [installation guide](./install-skill.en.md) first. Then send this to **Claude Code, Codex, Antigravity, or OpenCode**.

```text
https://github.com/jailbreak07/leaf-agent/blob/main/docs/install-skill.en.md
Follow its steps to download and verify the latest stable installer.
Install and launch Leaf Agent, then verify my model can answer.
```

## Your first parallel task

In a trusted repository, keep the Git worktree clean so you can review and roll back. Then ask Leaf to split these two independent checks:

```text
Create two issues and investigate in parallel. Do not edit code.
1. Compare public docs with actual parameters and defaults in the code.
2. Find host-dependent or flaky timeout tests with files and line numbers.
Report each result in its own issue as soon as it is ready.
```

- When several tasks need code changes, ask for isolated Git worktree branches and merge only after verification.
- Desktop emergency stop shortcuts are macOS `Cmd+Shift+Escape`, Windows `Ctrl+Alt+Shift+Escape`, and Linux `Ctrl+Shift+Escape`.
- Export conversations and issues from **「设置」 → 「通知与数据」 → 「导出对话记录 (.md)」** (*Settings → Notifications & data → Export conversations*), or run `node ./packages/cli/bin/leaf.mjs export --markdown` to preserve original message IDs.
- See [more examples in Simplified Chinese](./welcome.md).

## Core capabilities

### 1. Run your existing coding CLIs in parallel

Reuse your existing Claude Code, Codex, Antigravity, or OpenCode login without setting up separate API billing. You can also use your own API keys and local models alongside these tools. Ask Leaf to split one request into several tasks. Agents can review code, make changes, and run tests in parallel on separate branches without disturbing your working directory.

### 2. Plain-language conclusions and inline quoting without terminal noise

Leaf handles routine work in the background. The **「待处理」** (*Pending*) tab shows only results to review and decisions that need your input. Routine comparisons and trade-offs arrive as concise prose with a recommended default—reserving standalone HTML views for UI prototypes or heavy interactive data drill-downs. Highlight passages in issue replies, Markdown, diffs, or views to batch follow-up questions.

### 3. Pick up long-running tasks days later

When you first connect a project, you can import its Claude Code and Codex sessions without changing the originals. As work progresses, Leaf automatically summarizes key constraints, test results, and open questions and carries them forward. Return to the same issue days later and continue where you left off.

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
