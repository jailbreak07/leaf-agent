# Leaf Agent

**简体中文** · **[English](./docs/README.en.md)** · [快速上手与排障](./docs/quickstart.zh.md) · [多机协同节点](./docs/multi-node.zh.md)

**Context is all you need — 把单线程 AI 编程助手升级为并行工作台。**

> **English Documentation**: Read [**`README.en.md`**](./docs/README.en.md) ([Quickstart](./docs/quickstart.en.md) · [Multi-Node Guide](./docs/multi-node.en.md)).
> Leaf Agent is a local-first, parallel AI workspace for coding, deep research, and multi-task execution. This initial open-source release focuses primarily on Chinese developer experience and documentation, and developers worldwide are welcome to try it out and share feedback.

你不用再盯着终端里的光标傻等一条命令跑完才能问下一句。Leaf Agent 让你像带一个小团队一样使用本机已有的 AI CLI：主聊天保持清爽，多个任务按工单在后台并行推进，长周期上下文通过内嵌 ID 与主动压缩持续保真，只在真正需要你拍板时轻敲一下。

---

## 核心差异化：Context is all you need

单线程 CLI 很适合“一次专注改一个文件”，但只要任务一多、周期一长，上下文就会迅速塞满、多件事互相串台、历史决策散落在终端滚动条里找不到。Leaf Agent 围绕**并行执行 + 长周期 Context 保真**而设计：

- **按工单隔离的并行 CLI 编排**：直接复用你本机已装好、登录好的官方 CLI，在主聊天之外同时派出多个后台协作者调研、写代码和跑验证；每个任务拥有独立工单线程与产物目录，需要并行改代码时**按需创建隔离 Git Worktree 分支**，不污染主分支。
- **内嵌 ID 锚定的主动式 Agentic Compact**：每条对话、工单回复与笔记都带有稳定的内部 ID 与可检索索引。上下文接近上限时，由 Agent 主动整理交接并通过 `--keep` 锚定关键用户原话；即使经历数百次压缩，仍可通过内嵌 ID（`ctx show` / `ctx search`）精准找回历史逐字原话与决策依据，而不是靠黑盒摘要硬猜。
- **带原始 ID 的可读 Markdown 对话与工单导出**：随时在工作台「设置 → 通知与数据」点击「导出对话记录 (.md)」，或执行 `leaf export --markdown`（可加 `--issue <工单号>` 导出单个工单），一键导出清晰可读的 Markdown 记录，每条消息保留原始 ID 便于核对、复盘与归档。

| 痛点场景 | 单线程 CLI（Claude Code / Codex） | Leaf Agent |
| --- | --- | --- |
| **边干活边调研** | 问一个新问题就打断当前任务，或者手动开一堆终端窗口来回切 | **并行多任务不卡主聊**：随时派出多个后台协作者干活，主聊照常对话 |
| **深度技术调研** | 上下文越塞越满，输出散落在几百行终端日志里难以复盘 | **后台异步调研出完整报告**：只读调研员独立查资料、看代码，回来交付结构化 HTML / Markdown 报告 |
| **同时管几件事** | 多个终端窗口互相串台，关掉窗口就忘了进度 | **跨线程工单看板管进度**：每个任务独立建单、独立产物目录，按需在独立 Git Worktree 中改代码 |
| **长周期 Context 与 Token 效率** | 上下文滚满后黑盒压缩丢原话，或重开冷会话反复重喂背景烧 Token | **KV 前缀复用 + 主动式 Agentic Compact**：尽量复用已有会话缓存前缀，压缩时按内嵌 ID 保留关键原话并支持跨数百次压缩精准回溯 |
| **人机协作节奏** | 要么每步弹窗确认打断思路，要么跑偏几十步才发现 | **常规推进不打断，关键取舍归工单**：明确的事后台直接做完，遇到方案取舍在对应工单集中讨论，其他任务照常跑 |

---

## 3 分钟上手

> **使用路径一目了然（环境与签名现状）**
> - **下载预构建桌面端（推荐，无需 Node / Rust）**：桌面端已内置 **Node.js 24+**（`>= 24.15.0`），直接从 GitHub Releases 下载对应系统安装包即可打开使用；仅从源码启动本地浏览器工作台时需要本机安装 **Node.js 24+**（`>= 24.15.0`，[nodejs.org](https://nodejs.org/)，或通过 `brew` / `winget` / `fnm` / `nvm` 安装），仅本地编译原生桌面壳时才额外需要 Rust / Tauri v2 工具链。
> - **桌面安装包未商业签名**：当前桌面安装包暂未配置商业代码签名证书与 Apple 公证，首次打开时会触发系统安全拦截，按下方对应系统步骤放行一次即可正常双击使用。

### 方式一：让现有的 AI 帮你一键装完桌面端（最省心）

如果你已经在用 **Claude Code / Codex / Antigravity / OpenCode**，直接把安装指南地址发给它即可：

```text
请读取 https://raw.githubusercontent.com/jailbreak07/leaf-agent/main/docs/install-skill.md，按里面的确定性步骤帮我下载校验并安装 Leaf Agent，处理好首次打开并确认模型连通可用。
```

它会从公开的 GitHub Releases 下载对应系统的预构建安装包并校验 `SHA256SUMS.txt`、处理未签名首次放行、自动识别你本机已登录的 CLI 工具，并验证本机服务就绪。

### 方式二：直接下载预构建桌面端安装包（macOS / Windows / Linux）

前往 GitHub Releases 获取最新构建的预构建桌面端安装包与校验清单（安装包采用带版本号与构建哈希的不可变文件名，无需另装 Node.js 或 Rust）：

- **浏览器下载页**：[GitHub Releases](https://github.com/jailbreak07/leaf-agent/releases/latest)（提供 **macOS Apple Silicon `arm64` `.dmg`** [macOS 13.5+]、**Windows `x64` `-setup.exe`**、**Linux `x64` `.AppImage`** 与 **`.deb`**）
- **SHA-256 校验清单**：[`SHA256SUMS.txt`](https://github.com/jailbreak07/leaf-agent/releases/latest/download/SHA256SUMS.txt)
- **命令行可选下载**（已装 GitHub CLI 时）：`gh release download --repo jailbreak07/leaf-agent --pattern 'SHA256SUMS.txt' --pattern '*<系统后缀>'`（如 `*.dmg`、`*-setup.exe`、`*.deb`、`*.AppImage`）
- **AI / 命令行安装指引**：[`install-skill.md`](./docs/install-skill.md)

> **未签名安装包首次打开提示（坦诚说明）**
> 当前桌面安装包暂未配置商业代码签名证书，操作系统首次打开时会拦截，按系统操作一次即可：
> - **macOS**：将 `Leaf Agent.app` 拖入「应用程序（Applications）」后，按弹窗类型处理一次即可：
>   1. **提示“无法验证开发者”**：在「系统设置 → 隐私与安全性」点击「仍要打开」；
>   2. **提示“已损坏，无法打开”**：打开终端执行一次解除隔离属性：
>   ```bash
>   xattr -cr "/Applications/Leaf Agent.app"
>   ```
>   然后重新双击打开。
> - **Windows**：运行下载的 `*-setup.exe` 安装程序；如弹出 Microsoft Defender SmartScreen 提示，点击 **「更多信息（More info）」** → **「仍要运行（Run anyway）」**。
> - **Linux**：Ubuntu / Debian 推荐优先安装 `.deb`（`sudo apt install -y ./Leaf-Agent-*.deb`，替换为实际下载的文件名，免额外 FUSE 依赖）；如使用 `.AppImage`，Ubuntu 24.04 需先安装 `libfuse2t64`（`sudo apt install -y libfuse2t64`；Ubuntu 22.04 等旧版为 `sudo apt install -y libfuse2`），再赋予可执行权限后运行：
>   ```bash
>   chmod +x ./Leaf-Agent-*.AppImage && ./Leaf-Agent-*.AppImage
>   ```

双击打开桌面端后，应用会自动拉起本机服务并进入 **30 秒可视化引导**（确认工作目录 → 一键识别本机已登录 CLI，或配置自有 API Key / 本地离线模型 → 连通后直接开聊），日常使用无需手动敲命令行。

### 方式三：从源码快速启动本地浏览器工作台（仅需 Node.js 24+，无需 Rust）

如果你想在终端直接启动本地浏览器工作台（Web Console）或参与 Node/前端开发，只需本机安装 **Node.js `>= 24.15.0`** 与 **npm `>= 10.0.0`**（无需安装 Rust 或 Tauri）：

```bash
# 1. 克隆仓库、安装依赖并构建运行时包与 Web Console（npm run build 执行 build:console && build:dist）
git clone https://github.com/jailbreak07/leaf-agent.git
cd leaf-agent
npm ci
npm run build

# 2. 自动探测本机已登录 CLI / Ollama / LM Studio / 已有 API 配置
#    选用 CLI 时，auto 会启用所有已登录的 CLI；只绑定一个可指定 --runtime codex 等。
#    如需跳过首次打开浏览器时的工作目录选择，可同时传 --workspace /path/to/project；脚本/CI 可追加 --json。
#    （在仓库根目录执行 `npm link` 后，可直接用 `leaf` 替代 `node ./packages/cli/bin/leaf.mjs`）
node ./packages/cli/bin/leaf.mjs setup --runtime auto

# 或配置自有 API Key（支持 openai|anthropic|gemini|custom，禁止命令行明文 --api-key）
# 使用 --provider custom 时必须同时指定 --base-url 和 --model
# 如曾使用 --omit=optional 安装依赖，纯 API 模式需补装可选包 `@earendil-works/pi-ai`
printf '%s' "$API_KEY" | node ./packages/cli/bin/leaf.mjs setup --runtime api --provider openai --model gpt-5 --api-key-stdin
# 或仅引用环境变量名：
node ./packages/cli/bin/leaf.mjs setup --runtime api --provider anthropic --model claude-sonnet-4-5 --api-key-env ANTHROPIC_API_KEY

# 3. 检查环境与运行时就绪状态（退出码：0 就绪 / 1 待处理 / 2 参数错误；脚本解析可加 --json）
node ./packages/cli/bin/leaf.mjs doctor

# 4. 启动本机服务，在浏览器打开终端显示的地址（默认 http://127.0.0.1:3140；指定端口可加 --port 8080；快捷脚本：npm start / npm run dev）
node ./packages/cli/bin/leaf.mjs up
```

> **npm 包发布说明**：`leaf-agent` 尚未发布至 `registry.npmjs.org`（npm 包即将发布）。当前终端运行请使用上方源码方式（如需全局 `leaf` 命令，可在仓库根目录执行 `npm link`）；如果不想在本机安装 Node.js 24+，请直接通过上方「方式一 / 方式二」从 [GitHub Releases](https://github.com/jailbreak07/leaf-agent/releases/latest) 下载预构建桌面端安装包。

#### 本地构建原生桌面端（Rust / Tauri v2，面向桌面端开发者）

上述 `npm run build` 仅构建 Node 运行时与浏览器端 Web Console，不包含原生桌面壳。如果你需要从源码本地运行或打包原生 Rust / Tauri v2 桌面端（`apps/desktop` 与 `crates/leaf-proc`），还需安装 Rust 工具链（CI 锁定版本见 [`rust-toolchain.toml`](./rust-toolchain.toml)，crate 最低要求 `rust-version = 1.85`）、Tauri v2 CLI（`cargo tauri`）以及对应操作系统的 WebView / 桌面构建依赖，然后按 [`apps/desktop/README.md`](./apps/desktop/README.md) 与 [`CONTRIBUTING.md`](./.github/CONTRIBUTING.md) 在 `apps/desktop` 目录运行 `cargo tauri dev` 或 `cargo tauri build --no-sign`。

---

## 装完第一步做什么？

不知道先拿什么任务试手？看这份直白的新手指南：[**`docs/welcome.md`**](./docs/welcome.md)

里面整理了 **5 个在单线程 CLI 里特别别扭、在 Leaf Agent 上最爽的真实任务**（多方案并行调研、双模块并行编码 + 独立对抗审阅、后台长任务托管、跨工单并行推进、第一性代码库体检），直接复制就能发。

更多实操与开发手册：
- [**3 分钟快速上手与排障（`docs/quickstart.zh.md`）**](./docs/quickstart.zh.md)（桌面端与 CLI 配置、代理环境变量、登录态与端口冲突排查）
- [**多机节点配对与远程执行（`docs/multi-node.zh.md`）**](./docs/multi-node.zh.md)（局域网/VPN 多机接入、`leaf node connect`、跨机派活）
- [**自托管部署指南（`docs/self-hosting.md`）**](./docs/self-hosting.md)（Docker Compose、Linux `systemd`、HTTPS 反代与冷备升级）
- [**参与开源贡献（`CONTRIBUTING.md`）**](./.github/CONTRIBUTING.md) · [**网关接口契约**](./docs/console-api-contract.md) · [**安全边界与漏洞上报（`SECURITY.md`）**](./.github/SECURITY.md)

---

## 开箱支持的本机工具与模型

Leaf Agent **主推直接复用你本机已装好、登录好的 CLI 订阅**，同时也清晰支持**自带 API Key** 与**本地离线模型**接入，按需切换：

- **本机已登录 CLI（主推）**包括 Claude Code (`claude`)、Codex (`codex`)、Antigravity (`agy`)、OpenCode (`opencode`)、Devin (`devin`)、Kimi Code (`kimi`) 和 Pi CLI (`pi`)。Cursor IDE 本身没有可直接探测的独立 CLI，不能替代这些命令行工具。
- **自带 API Key**：OpenAI、Anthropic、Google Gemini，以及任意 OpenAI / Anthropic 兼容接口
- **本地离线模型**：Ollama、LM Studio

> **常规用量提示**：并行推进多任务会增加对应模型后端的调用频次，请留意各自 CLI 订阅或 API 提供商的官方用量与限流规则。

---

## 本机架构、权限与联网

```text
你的电脑
├── 桌面端 / 浏览器工作台（桌面端动态选端口，命令行默认使用 127.0.0.1:3140）
├── 本地控制内核与 SQLite 状态库 (<data-dir>/state.db)
├── 按需隔离工作区 (并行改代码时按需创建 Git Worktree，互不污染主分支)
└── 本机模型运行时 (调用已登录官方 CLI / 本地 Ollama / 自有 API Key)
```

- **数据目录 `<data-dir>`**：macOS 默认使用 `~/.leaf`（若环境设置了绝对路径 `XDG_DATA_HOME` 且 `$XDG_DATA_HOME/leaf` 已存在或 `~/.leaf` 尚不存在，则遵循 `$XDG_DATA_HOME/leaf`），Linux 设置了绝对路径 `XDG_DATA_HOME` 时使用 `$XDG_DATA_HOME/leaf`（否则 `~/.leaf`），Windows 默认使用 `%LOCALAPPDATA%\leaf`。可通过 `--data-dir` 或 `LEAF_DATA_DIR` 指定独立目录。
- **本机优先监听与数据边界**：本机服务默认仅监听 `127.0.0.1` 回环地址，对话、工单、索引和产物均保存在本机 SQLite 数据库（`<data-dir>/state.db`）与本地磁盘，无需经 Leaf 云端中转。任务执行时，你选择的 CLI、模型和工具会按各自机制向对应模型服务商发送提示词与任务上下文。
- **权限透明对齐**：本地默认与你本机 CLI 权限完全对齐（`full_access`），不额外套逐次审批弹窗，也不会屏蔽 `.env` 或统一关闭 CLI 中已启用的 MCP 服务，任务可在当前系统用户权限范围内执行命令、读写文件。Git 隔离分支（Worktree）在并行写代码时按需创建，用于分开管理代码改动，并非操作系统级沙箱，改代码前请做好 Git 备份以便随时回滚。
- **本机 CLI 凭据处理**：使用单账号 Antigravity 时，Leaf 默认把已有登录文件单向复制到 `<data-dir>/agy-homes/` 下各助手的独立配置目录（不复制个人会话历史）；多账号运行时可从各账号指定的本机目录初始化配置与凭据，并将刷新后的凭据同步回对应目录。Leaf 不会把这些凭据上传到 Leaf 服务器。
- **自有 API Key 存储**：通过 `--api-key-stdin` 提供的密钥默认写入 `<data-dir>/provider-keys.json`（macOS 和 Linux 权限为 `0600`）；使用 `--api-key-env` 时仅记录环境变量名，密钥不落盘。命令行拒绝明文 `--api-key` 参数。
- **桌面端自动更新检查**：打开桌面工作台后，本机网关默认访问 `https://github.com/jailbreak07/leaf-agent/releases/latest/download/latest.json` 检查新版本（请求头包含应用版本号，检查失败时静默保持当前版本运行）。如需彻底关闭，请在启动前设置环境变量 `LEAF_NO_UPDATE_CHECK=1` 并重启。
- **桌面端全局急停**：默认快捷键为 macOS `Cmd+Shift+Escape`、Windows `Ctrl+Alt+Shift+Escape`、Linux `Ctrl+Shift+Escape`。完整边界说明见 [SECURITY.md](./.github/SECURITY.md)。

### 导出对话记录与备份恢复工作区

- **导出可读 Markdown 对话 / 工单记录**：在「设置 → 通知与数据」点击「导出对话记录 (.md)」，或在命令行导出（保留原始消息 ID，方便用 `ctx show <ID>` 回查逐字原文）：

```sh
leaf export --markdown > leaf-conversation.md
leaf export --markdown --issue <工单号> > issue.md
```

- **整库 JSON 备份与恢复**：在「设置 → 通知与数据」点击「导出备份」或「导入恢复」；也可以在命令行导出并恢复到空数据目录（未执行 `npm link` 时将 `leaf` 替换为 `node ./packages/cli/bin/leaf.mjs`）：

```sh
leaf export --include-attachments > leaf-workspace.json
leaf import leaf-workspace.json --data-dir ./restored
leaf up --data-dir ./restored
```

备份包含工单、消息、记忆、交付物报告与引用的上传附件（不迁移密钥库、运行时配置或外部项目目录；**附件与报告原件未经脱敏，请妥善保管**）。JSON v3 归档格式上限、`attachmentsComplete` 校验与离线解包说明见 [`docs/self-hosting.md`](./docs/self-hosting.md#backups-and-upgrades)。

---

## 开源协议

本项目基于 [Apache License 2.0](./LICENSE) 开源。第三方开源组件声明见 [THIRD_PARTY_NOTICES.md](./docs/THIRD_PARTY_NOTICES.md)。
