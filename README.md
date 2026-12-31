# Leaf Agent

**简体中文** · [English](./docs/README.en.md) · [下载桌面端](https://github.com/jailbreak07/leaf-agent/releases/latest) · [从源码启动](#方式三从源码启动) · [排障指南](./docs/quickstart.zh.md)

## 复用本机已登录的编程 CLI 并行推进多件事，把长周期 Context 管干净，只在真要拍板时找你。

直接调度本机已登录的 **Claude Code、Codex、Antigravity、OpenCode、Pi、Kimi Code、Devin**，也可接自带 API Key 或本地 Ollama / LM Studio。主对话随时继续聊，后台多路隔离 Worktree 分头查代码、改实现、跑测试。首日可一键只读导入本机既有 Claude Code / Codex 项目历史，隔几天回来接着干不断片。

> **Context is all you need.** Leaf 把原始请求、交接、状态和执行步骤留在同一个可回查的控制面里。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/workbench-dark.webp">
  <source media="(prefers-color-scheme: light)" srcset="./docs/assets/workbench-light.webp">
  <img src="./docs/assets/workbench-light.webp" alt="Estuary 三栏工作台与可交互 HTML 交付物实机图">
</picture>

## 为什么不用十几个终端硬扛

### 长周期不断片的 Context 控制面

跨助手传原话用 `![[<id>]]` 按原始记录无损内联，拒绝多级传话失真。上下文临近水位线时，通过 Agentic Compact（`--keep`）按 ID 精准锁住关键指令与未决现场。状态变化只向尾部纯追加 `<world-delta>`，保持前缀稳定。

### 交付可交互 HTML 报告，而非刷屏终端日志

调研对比、性能账本与改动取舍直接生成可交互 HTML 交付物。你可以在报告正文、Markdown 和代码 Diff 上直接划词高亮批注、攒批追问。后台协调与执行过程自动收起，只有需要你拍板的事项和尚未阅读的交付结果才会留在左侧「待处理」。

### 请求级无损 Context 解剖台（`/traces`）

任何一轮结果跑偏，点一下「查 Context」即可展开对应请求的上下文解剖视图，支持相邻回合与压缩前后逐块 Diff。内置 API / 本地模型模式完整记录每次请求的原始提示词、历史消息与工具定义；外部 CLI 模式完整记录注入该 CLI 的六层系统上下文、工单状态与收件箱载荷。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/context-xray-dark.webp">
  <source media="(prefers-color-scheme: light)" srcset="./docs/assets/context-xray-light.webp">
  <img src="./docs/assets/context-xray-light.webp" alt="Context X-Ray 请求级上下文解剖台实机图">
</picture>

## 三分钟上手

### 方式一：把安装指令发给手头正在用的 AI CLI 一键装完

让 **Claude Code、Codex、Antigravity 或 OpenCode** 读取安装技能，自动下载校验并完成首次连通确认。

```text
请读取 https://raw.githubusercontent.com/jailbreak07/leaf-agent/main/docs/install-skill.md，按里面的确定性步骤帮我下载校验并安装 Leaf Agent，处理好首次打开并确认模型连通可用。
```

### 方式二：下载三端桌面安装包

从 [GitHub Releases](https://github.com/jailbreak07/leaf-agent/releases/latest) 下载对应安装包和同一版本的 `SHA256SUMS.txt`。桌面端内置 **Node.js 24+**，无需另装 Node 或 Rust。当前安装包未配置商业代码签名与 Apple 公证，打开前先核对完整 SHA-256。

| 系统与安装包 | 校验命令 | 首次打开 |
| --- | --- | --- |
| macOS 13.5+ · Apple Silicon `.dmg` | `shasum -a 256 FILE` | 把 `Leaf Agent.app` 拖进「应用程序」。若无法验证开发者，在「系统设置 → 隐私与安全性」点击「仍要打开」。 |
| Windows x64 `-setup.exe` | `Get-FileHash FILE -Algorithm SHA256` | 若弹出 SmartScreen，点「更多信息」→「仍要运行」。 |
| Linux x64 `.deb` 或 `.AppImage` | `sha256sum FILE` | Ubuntu / Debian 优先安装 `.deb`。[AppImage 启动步骤](./docs/quickstart.zh.md) |

macOS 提示“已损坏，无法打开”时，确认安装包已经通过校验并拖入「应用程序」，再执行：

```bash
xattr -cr "/Applications/Leaf Agent.app"
```

打开 Leaf Agent，确认项目目录，绑定本机已登录的 CLI 工具、本地 Ollama / LM Studio 模型或自有 API Key。也可以勾选只读导入该项目已有的 Claude Code / Codex 历史会话。

### 方式三：从源码启动

浏览器工作台需要 Git、**Node.js `>= 24.15.0`** 和 **npm `>= 10.0.0`**，无需 Rust。原生桌面端的 Rust / Tauri v2 构建步骤见[贡献指南](./.github/CONTRIBUTING.md)。

```bash
git clone https://github.com/jailbreak07/leaf-agent.git
cd leaf-agent
npm ci
npm run build
node ./packages/cli/bin/leaf.mjs up
```

在浏览器打开终端显示的地址，默认是 `http://127.0.0.1:3140`，按网页向导完成初始化。`leaf-agent` 尚未发布至 `registry.npmjs.org`，下文 `leaf` 是 `node ./packages/cli/bin/leaf.mjs` 的简写。

也可以在启动前用命令行配置。选用 CLI 时，`auto` 会启用所有已登录的 CLI。只绑定一个可指定 `--runtime codex` 等。

```bash
node ./packages/cli/bin/leaf.mjs setup --runtime auto
node ./packages/cli/bin/leaf.mjs doctor
```

接入自定义 API 时，用 `leaf setup --runtime api --provider custom --base-url <url> --model <id> --api-key-env CUSTOM_KEY`，将密钥保存在环境变量 `CUSTOM_KEY` 中。

## 试一试

本地默认与你本机 CLI 权限完全对齐（`full_access`），可以读写当前系统用户有权访问的文件并执行命令。改代码前请做好 **Git 备份**。桌面端可全局急停，Windows 按 `Ctrl+Alt+Shift+Escape`，macOS 按 `Cmd+Shift+Escape`，Linux 按 `Ctrl+Shift+Escape`。

在可信项目中试试这段提示词，让 Leaf 分别建单并行推进两件事：

```text
请帮我分别建单，并行推进两件事，只调研别改代码。
1. 检查这个仓库的接口文档和当前实现不一致的字段。
2. 排查测试套件里偶发失败的用例，附具体代码位置和触发条件。
哪边先出阶段性成果或需要我确认，就在对应的工单里告诉我。
```

- 多个任务同时改代码时，用独立的 Git Worktree 隔离分支，方便分别审查和回滚。
- 接着上次的工作时，可以在工单里追问。压缩时助手可通过 `--keep` 保留关键原话，也能用 `ctx search` 和 `ctx show` 回查历史记录。
- 复盘与归档时，在「设置 → 通知与数据」点击「导出对话记录 (.md)」，或执行 `leaf export --markdown`。每条消息保留原始 ID，便于核对。

## 支持的工具与模型

- **本机已登录 CLI（主推复用）**：Claude Code (`claude`)、Codex (`codex`)、Antigravity (`agy`)、OpenCode (`opencode`)、Pi CLI (`pi`)、Kimi Code (`kimi`) 和 Devin (`devin`)。
- **自有 API Key**：OpenAI、Anthropic、Google Gemini，以及 OpenAI / Anthropic 兼容接口。
- **本地离线模型**：Ollama、LM Studio。

并行任务会增加调用频次，请遵循各 CLI 和 API 提供商的官方用量与限流规则。

## 本机优先的数据边界

- 默认只监听 `127.0.0.1`，对话、工单、索引和交付物保存在本机 `<data-dir>/state.db` 与本地磁盘。
- 默认与本机 CLI 的 `full_access` 权限对齐，任务会按你选择的 CLI、模型和工具向对应服务商发送提示词与任务上下文。
- macOS 的 `<data-dir>` 默认为 `~/.leaf`。若 `XDG_DATA_HOME` 是绝对路径，且 `$XDG_DATA_HOME/leaf` 已存在或 `~/.leaf` 尚不存在，则使用 `$XDG_DATA_HOME/leaf`。本地保存的 API Key 位于 `<data-dir>/provider-keys.json`。详见 [SECURITY.md](./.github/SECURITY.md)、[排障指南](./docs/quickstart.zh.md) 和[自托管与备份](./docs/self-hosting.md)。
- 桌面端默认检查 GitHub 更新，需要彻底关闭时，在启动前设置 `LEAF_NO_UPDATE_CHECK=1`。

## 开源协议

本项目基于 [Apache License 2.0](./LICENSE) 开源。第三方开源组件声明见 [THIRD_PARTY_NOTICES.md](./docs/THIRD_PARTY_NOTICES.md)。
