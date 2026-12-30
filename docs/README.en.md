# Leaf Agent

[简体中文](../README.md) · [Desktop](https://github.com/jailbreak07/leaf-agent/releases/latest) · [Source](#run-from-source) · [Help](./quickstart.en.md)

**Keep using Claude Code, Codex or Antigravity. Run several tasks in parallel without juggling terminals.**

Ask Leaf to check callers and run tests in parallel while you keep chatting. Import existing local Claude Code or Codex project sessions read-only on day one so you do not start from a blank context. If an upgrade choice needs your call, reply in its issue thread — even days later, alongside the findings, diffs and reports.

![Example workflow with two checks in parallel and one question about v1 support in the issue.](./assets/parallel-work.svg)

The interface is primarily in Simplified Chinese. The desktop app and browser console run locally. Bring a signed-in CLI, an API key or a local model.

## 1-prompt install with an AI CLI

If you already use **Claude Code, Codex, Antigravity, or OpenCode**, send it this prompt:

```text
Read https://raw.githubusercontent.com/jailbreak07/leaf-agent/main/docs/install-skill.en.md and follow its deterministic steps to download, verify, and install Leaf Agent, complete first launch, and confirm my model connection works.
```

## Download desktop

[Open GitHub Releases](https://github.com/jailbreak07/leaf-agent/releases/latest) and get the installer and `SHA256SUMS.txt` from **the same release**. Desktop includes Node.js. You can skip the Node and Rust toolchains.

**The installers lack commercial code signing and Apple notarization.** Compare the full SHA-256 digest with the line for your exact filename before opening it. Stop if the source is unfamiliar, the entry is missing or the digest differs. Replace `FILE` with the downloaded filename.

- macOS — `shasum -a 256 "FILE"`
- Windows PowerShell — `Get-FileHash "FILE" -Algorithm SHA256`
- Linux — `sha256sum "FILE"`

| Platform and file | First launch |
| --- | --- |
| macOS 13.5+ on Apple Silicon <br> `.dmg` | Drag Leaf Agent to Applications. For an unverified developer, use **System Settings → Privacy & Security → Open Anyway**. |
| Windows x64 <br> `-setup.exe` | If SmartScreen appears, choose **More info → Run anyway**. |
| Linux x64 <br> `.deb` or `.AppImage` | Prefer the Debian package on Ubuntu or Debian. See [AppImage and FUSE instructions](./quickstart.en.md). |

If macOS reports the app as **damaged** after you verified the download and copied it to Applications, this command clears extended attributes from that app. Reopen it afterwards.

```bash
xattr -cr "/Applications/Leaf Agent.app"
```

Open Leaf Agent, select a trusted project folder and choose a runtime.

## Run from source

For the browser console, install Git, **Node.js `>= 24.15.0`** and **npm `>= 10.0.0`**. Only the [native desktop build](../.github/CONTRIBUTING.md) needs Rust and Tauri.

```bash
git clone https://github.com/jailbreak07/leaf-agent.git
cd leaf-agent
npm ci
npm run build
node ./packages/cli/bin/leaf.mjs up
```

Open the printed URL (default `http://127.0.0.1:3140`) to choose a folder and runtime. The package is unpublished on `registry.npmjs.org`. In these guides, `leaf` stands for `node ./packages/cli/bin/leaf.mjs`.

**Optional terminal setup before launch** — when auto selects a CLI, it enables all signed-in CLIs it detects. Use `--runtime codex` to select just Codex.

```bash
node ./packages/cli/bin/leaf.mjs setup --runtime auto
node ./packages/cli/bin/leaf.mjs doctor
```

If `doctor` exits with code 1, follow the [login, model and port checks](./quickstart.en.md) or use the browser setup. For a custom API, supply both `--base-url` and `--model` with `--provider custom`.

## Try it in a trusted repository

Local mode defaults to **`full_access`**. Tasks can run commands and read or change files available to your OS user, including `.env`. Enabled MCP servers can remain available. Leaf adds no per-command approval by default. Keep a Git backup and review the [security model](../.github/SECURITY.md).

```text
Open two issues and investigate in parallel. Leave the code unchanged.
1. Compare the API docs with the implementation. List any mismatched fields.
2. Look for flaky tests. Cite the files and conditions that could cause failures.
Report each result in its issue and flag any decision you need from me.
```

- When editing in parallel, ask for separate Git worktrees. They separate changes and share host permissions.
- To revisit a decision, reply in the issue. During compaction an agent can keep selected messages with `--keep` and look up saved records with `ctx search` and `ctx show`. It can still miss context.
- To review a conversation offline, run `leaf export --markdown`. The export retains message IDs.

[Multiple machines](./multi-node.en.md) · [Self-hosting and backups](./self-hosting.md) · [Gateway API](./console-api-contract.md) · [Contributing](../.github/CONTRIBUTING.md) · [Distribution resources](./distribution.md)

## Models and local data

- **Signed-in local CLIs** include Claude Code (`claude`), Codex (`codex`), Antigravity (`agy`), OpenCode (`opencode`), Devin (`devin`), Kimi Code (`kimi`) and Pi CLI (`pi`).
- **API and local models** include OpenAI, Anthropic, Gemini, compatible endpoints, Ollama and LM Studio. Parallel tasks can increase usage and hit provider limits.
- **Storage** defaults to `~/.leaf` on macOS. With an absolute `XDG_DATA_HOME`, macOS uses `$XDG_DATA_HOME/leaf` if that directory exists or `~/.leaf` does not. Linux uses `$XDG_DATA_HOME/leaf` for an absolute XDG path and `~/.leaf` otherwise. Windows defaults to `%LOCALAPPDATA%\leaf`. Override with `LEAF_DATA_DIR`.
- **Network** — local mode listens on loopback by default. Conversations, issues and files live on disk. Your CLI and tools can send task context to their providers. Desktop checks GitHub for updates unless you set `LEAF_NO_UPDATE_CHECK=1` before launch.
- **Credentials** — some runtimes copy login files locally or sync refreshed credentials. API keys supplied via `--api-key-stdin` go to `<data-dir>/provider-keys.json` by default. With `--api-key-env`, Leaf stores only the variable name.
- **Emergency stop** — desktop tries to register `Cmd+Shift+Escape` on macOS, `Ctrl+Alt+Shift+Escape` on Windows and `Ctrl+Shift+Escape` on Linux. The OS or another app can reserve the shortcut.
- **Backups** — [workspace archives](./self-hosting.md#backups-and-upgrades) can contain raw attachments and reports. Protect them and back up your repository separately.

[Apache License 2.0](../LICENSE) · [Third-party notices](./THIRD_PARTY_NOTICES.md)
