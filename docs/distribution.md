# Sharing Leaf Agent

[中文首页](../README.md) · [English guide](./README.en.md) · [Installers](https://github.com/jailbreak07/leaf-agent/releases/latest) · [Project](https://github.com/jailbreak07/leaf-agent)

## One sentence

Leaf Agent reuses the coding CLIs already signed in on your machine, runs independent work in parallel and returns only when a real decision needs your call.

## 50 字简介

复用本机已登录的 Claude Code、Codex、Antigravity、OpenCode、Pi、Kimi Code、Devin 并行推进多件事，把长周期 Context 管干净，只在真要拍板时找你。

## 50 words

Leaf Agent runs parallel coding work through Claude Code, Codex, Antigravity, OpenCode, Pi, Kimi Code or Devin. It can also use an API key, Ollama or LM Studio. Keep chatting while isolated worktrees inspect code, implement changes and run tests. Review interactive HTML deliveries, then inspect the recorded request Context at `/traces` when needed.

## What to show

- **A developer leaving terminal juggling behind** can ask Leaf to check callers and review flaky tests in separate issues, then keep chatting while each result arrives.
- **A maintainer revisiting an upgrade** can reply to the original issue days later. The handoff, selected records and interactive report remain available for the next decision.
- **A reviewer comparing simultaneous patches** can request separate Git worktrees and inspect the changed files and test evidence before merging.
- **A debugging session that went off course** can open `/traces` and compare recorded request Context across turns or compactions: built-in API and local model modes record full raw prompts, message history, and tool definitions for each request, while external CLI mode records the full six-layer system context, issue state, and inbox payload injected into that CLI.

## Visuals

The README uses real Estuary console captures in both GitHub themes. The workbench shows an interactive HTML report. The second pair shows the request-level Context X-Ray. Both use sample project data. The export figures illustrate a decision and do not measure Leaf Agent performance.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/workbench-dark.webp">
  <source media="(prefers-color-scheme: light)" srcset="./assets/workbench-light.webp">
  <img src="./assets/workbench-light.webp" alt="Estuary workbench in Leaf Agent">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/context-xray-dark.webp">
  <source media="(prefers-color-scheme: light)" srcset="./assets/context-xray-light.webp">
  <img src="./assets/context-xray-light.webp" alt="Context X-Ray in Leaf Agent">
</picture>

The [1280 × 640 social preview](./assets/social-preview-1280x640.png) is ready for the repository's GitHub social image setting.

## Suggested repository metadata

**About**  Reuse signed-in coding CLIs, run parallel work, and inspect the exact Context behind every result.

**Topics**  `ai-agents` · `coding-agent` · `developer-tools` · `context-engineering` · `parallel-work` · `worktrees` · `claude-code` · `codex` · `ollama`

## Facts to check before sharing

| Claim | Limits and evidence |
| --- | --- |
| Reuses signed-in coding CLIs | Bring your own login or model. Provider charges and rate limits still apply. [Runtime discovery and setup](../packages/cli/src/doctor-setup.ts) |
| Agents can work in parallel | Concurrency depends on available slots and runtimes. Avoid fixed speedup claims. [Delegation](../packages/cli/src/ctx/commands/work.ts) · [Capacity](../packages/cli/src/ctx/commands/pool-capacity.ts) |
| Handoffs preserve selected messages | A handoff can omit a relevant message. Saved records remain searchable with [selection](../packages/cli/src/ctx/commands/context.ts), [handoff](../packages/runner/src/compact-handoff.ts) and [search](../packages/cli/src/ctx/commands/search.ts). |
| Separate Git worktrees are available on demand | Worktrees separate changes. Local mode defaults to `full_access`, so tasks can access files outside the checkout. [Worktree creation](../packages/execd/src/worktree/git-create.ts) · [Permissions](../.github/SECURITY.md) |
| Records live locally | Tools may send code and prompts to providers. Desktop checks GitHub for updates by default. [Network and credentials](../.github/SECURITY.md) |
| Desktop bundles Node.js | Check the release for platforms, checksums and signing status. [Desktop build](../.github/workflows/desktop-cross-platform.yml) · [Release files](../apps/desktop/scripts/prepare-github-release.mjs) |
| Conversations can be exported as Markdown | Treat exports, screenshots and attachments as private until reviewed. [Markdown export](../packages/store/src/markdown-export.ts) |

## Sharing checklist

- Link the [release page](https://github.com/jailbreak07/leaf-agent/releases/latest) so the installer and matching checksum list stay together.
- For a source build, link to the [browser console instructions](./README.en.md#3-run-the-browser-console-from-source).
- Use the original [Leaf symbol](../apps/console/src/assets/leaf/symbol-small.svg) when making another project image.
- Check visible paths, account names and message contents before sharing a new screenshot.
