# Sharing Leaf Agent

[中文首页](../README.md) · [English guide](./README.en.md) · [Installers](https://github.com/jailbreak07/leaf-agent/releases/latest) · [Project](https://github.com/jailbreak07/leaf-agent)

## One sentence

Leaf Agent lets you run parallel tasks through Claude Code, Codex or Antigravity and return only when a decision needs your call.

## 50 字简介

直接复用本机已登录的 Claude Code / Codex / Antigravity 并行推进多件事，后台分头跑，主对话照常聊，只在需要拿主意时回来拍板。

## 50 words

Leaf Agent runs coding tasks in parallel using tools you already have. Ask one agent to check callers while another runs tests. Keep chatting, then review the findings in each issue. Days later, reply there to change direction. Your records stay local. Your chosen model provider can receive task context.

## What to show

- **Developers switching between terminals** can ask for a caller audit and a test review in separate issues. Keep chatting, then open each issue to read the findings.
- **Maintainers revisiting an upgrade** can return to a compatibility discussion and ask to keep v1 for one more release. Compare the follow-up with the original request and report.
- **Reviewers checking simultaneous patches** can request separate Git worktrees for two independent changes. Inspect each diff and test result before merging.

## Facts to check before sharing

| Claim | Limits and evidence |
| --- | --- |
| Reuses signed-in coding CLIs | Bring your own login or model. Provider charges and rate limits still apply. [Runtime discovery and setup](../packages/cli/src/doctor-setup.ts) |
| Agents can work in parallel | Concurrency depends on available slots and runtimes. Avoid fixed speedup claims. [Delegation](../packages/cli/src/ctx/commands/work.ts) · [Capacity](../packages/cli/src/ctx/commands/pool-capacity.ts) |
| A handoff can preserve selected messages | An agent can omit a relevant message. A saved record can be looked up even if it was left out of a summary. [Selection](../packages/cli/src/ctx/commands/context.ts) · [Handoff](../packages/runner/src/compact-handoff.ts) · [Search](../packages/cli/src/ctx/commands/search.ts) |
| Separate Git worktrees are available on demand | Worktrees separate changes. Local mode defaults to `full_access`, so tasks can access files outside the checkout. [Worktree creation](../packages/execd/src/worktree/git-create.ts) · [Permissions](../.github/SECURITY.md) |
| Records live locally | Tools may send code and prompts to providers. Desktop checks GitHub for updates by default. [Network and credentials](../.github/SECURITY.md) |
| Desktop bundles Node.js | The UI is primarily in Simplified Chinese. Check the release for platforms, checksums and signing status. [Desktop build](../.github/workflows/desktop-cross-platform.yml) · [Release files](../apps/desktop/scripts/prepare-github-release.mjs) |
| Conversations can be exported as Markdown | Treat exports, screenshots and attachments as private until reviewed. [Markdown export](../packages/store/src/markdown-export.ts) |

## Assets

Use the [original SVG mark](../apps/console/src/assets/leaf/symbol-small.svg) and [workflow illustration](./assets/parallel-work.svg). Label the diagram as an example. For a screenshot, use a sample repository and check visible paths, account names and message contents.

Link to the [release page](https://github.com/jailbreak07/leaf-agent/releases/latest) so readers can get the installer and checksum list together. For source builds, link to the [browser console instructions](./README.en.md#run-from-source).
