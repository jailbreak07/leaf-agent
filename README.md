<h1>
  <a href="https://leafagent.app">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/leaf-mark-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="./docs/assets/leaf-mark-light.svg">
      <img src="./docs/assets/leaf-mark-light.svg" alt="Leaf Agent" height="36" align="absmiddle">
    </picture>
  </a>
  Leaf Agent
</h1>

**复用本机已登录的编程 CLI，并行推进多件事，把长周期任务的上下文管干净。**

**简体中文** · [English](./docs/README.en.md) · [官网](https://leafagent.app) · [下载桌面端 (v0.1.6)](https://github.com/jailbreak07/leaf-agent/releases/latest) · [快速上手](#快速上手) · [多机协同](./docs/multi-node.zh.md) · [自托管](./docs/self-hosting.md) · [Apache-2.0](./LICENSE)

<a href="./docs/assets/workbench-light.webp">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/workbench-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/workbench-light.webp">
    <img src="./docs/assets/workbench-light.webp" alt="Leaf Agent 三栏工作台：左栏待拍板与待读交付、中栏可交互决策报告、右栏本单对话与看轨迹入口">
  </picture>
</a>

*示例项目 · Codex 核对 API，Claude Code 排查 SQLite 写锁。点击图片查看原图。*

直接调度你本机已登录的 **Claude Code、Codex、Antigravity、OpenCode、Pi、Kimi Code、Devin**，也可接入自有 API Key 或本地 **Ollama / LM Studio**。主对话随时继续聊，后台多路可用隔离的 Git Worktree 分头查代码、改实现、跑测试；日常执行过程自动收起，待读交付物、新回复和需要你拍板的事项会浮出到左栏。

## 快速上手

### 方式一：下载三端桌面安装包（内置 Node.js 24+）

前往 [GitHub Releases](https://github.com/jailbreak07/leaf-agent/releases/latest) 下载对应安装包及同版本 `SHA256SUMS.txt`（免装 Node 或 Rust）。当前安装包暂未配置商业代码签名与 Apple 公证，首次打开前请先核对 SHA-256：

- **macOS 13.5+（Apple Silicon `.dmg`）**<br>
  在下载目录执行 `shasum -a 256 Leaf-Agent-*.dmg`，与 `SHA256SUMS.txt` 中对应条目核对一致后，将 `Leaf Agent.app` 拖入 `/Applications`。若系统拦截未公证应用，可在「系统设置 → 隐私与安全性」点击「仍要打开」，或执行 `xattr -cr "/Applications/Leaf Agent.app"` 后重开。
- **Windows x64（`-setup.exe`）**<br>
  在 PowerShell 执行 `Get-FileHash .\Leaf-Agent-*-windows-x64-setup.exe -Algorithm SHA256` 与 `SHA256SUMS.txt` 核对一致后运行；若弹出 SmartScreen，点「更多信息」→「仍要运行」。
- **Linux x64（`.deb` / `.AppImage`）**<br>
  执行 `sha256sum -c SHA256SUMS.txt --ignore-missing` 确认 `OK`。Ubuntu / Debian 推荐 `sudo apt install ./Leaf-Agent-*-linux-x64.deb`；AppImage 依赖说明见 [快速上手与排障](./docs/quickstart.zh.md)。

启动后确认项目目录，即可一键复用本机已登录的 CLI、接入本地 Ollama / LM Studio 或填写 API Key，并按需勾选只读导入该项目已有的 Claude Code / Codex 会话历史。

### 方式二：从源码启动（Git + Node.js `>= 24.15.0`）

浏览器工作台仅需 Git、**Node.js `>= 24.15.0`** 与 **npm `>= 10.0.0`**（原生桌面壳的 Rust / Tauri v2 构建见 [CONTRIBUTING.md](./.github/CONTRIBUTING.md)）：

> `git clone https://github.com/jailbreak07/leaf-agent.git`<br>
> `cd leaf-agent`<br>
> `npm ci && npm run build`<br>
> `node ./packages/cli/bin/leaf.mjs up`

浏览器打开终端输出的地址（默认 `http://127.0.0.1:3140`）按向导完成绑定。`leaf-agent` 暂未发布至 `registry.npmjs.org`，命令行可用 `node ./packages/cli/bin/leaf.mjs` 执行（如启动前自动探测本机已登录 CLI）：

> `node ./packages/cli/bin/leaf.mjs setup --runtime auto`<br>
> `node ./packages/cli/bin/leaf.mjs doctor`

接入自定义兼容 API 时，先在当前终端导出密钥环境变量 `CUSTOM_KEY`，再执行 `setup`（详细参数见 [快速上手与排障](./docs/quickstart.zh.md)）：

> `node ./packages/cli/bin/leaf.mjs setup --runtime api --provider custom --base-url '<url>' --model '<id>' --api-key-env CUSTOM_KEY`

### 方式三：交给你正在用的编程 CLI 自动下载校验安装

如果你手头已打开 **Claude Code、Codex、Antigravity 或 OpenCode**，可先阅读[安装指南](./docs/install-skill.md)，再把下面这段指令发给它：

> 请读取 https://raw.githubusercontent.com/jailbreak07/leaf-agent/main/docs/install-skill.md
> 按文档中的确定性步骤下载并校验当前系统的最新正式版安装包，完成安装启动，并验证我的模型推理连通可用。

## 第一个并行任务

在可信代码仓（建议先保持 Git 工作区干净以便随时回滚）试试把两件正交排查拆单并行：

> 请分别建单并行排查两件事，只做实证分析，不改代码：
>
> 1. 核对当前仓库公开文档与代码实际参数、默认值不一致的地方；
> 2. 找出测试套件里依赖宿主机环境或偶发超时的脆弱用例，标出具体文件行号与触发条件。
>
> 哪边先出结果就在对应工单交付报告。

- 需要多路同时改代码时，直接要求「用隔离 Git Worktree 分支并行处理」，验收通过后再合入主分支。
- 桌面端全局急停快捷键：macOS `Cmd+Shift+Escape` · Windows `Ctrl+Alt+Shift+Escape` · Linux `Ctrl+Shift+Escape`。
- 对话与工单离线归档：在「设置 → 通知与数据 → 导出对话记录 (.md)」一键导出，或运行 `node ./packages/cli/bin/leaf.mjs export --markdown`（保留原始消息编号）。
- 更多开箱即用的并行场景提示词见 [welcome.md](./docs/welcome.md)。

## 核心能力

### 1. 多路隔离并行，跨天回来不断片

在主对话一句话拆出多张独立工单，可在隔离的 Git Worktree 分支里并行改代码、跑验证，互不污染当前工作区。首次绑定项目时可只读导入本机既有的 Claude Code / Codex 历史会话；隔几天回来在原工单里追问，即可顺着保留下来的上下文与验收结论继续推进。

### 2. 交付可交互 HTML 报告，在结论上划词批注与拍板

架构对比、性能账本与改动取舍直接汇总成可交互 HTML 交付物，不再让你从几千行终端日志里翻结论。你可以在报告正文、Markdown 和代码变更（Diff）上直接划词高亮、攒批追问，或点选方案一键填入回复草稿。

### 3. 点「看轨迹」逐层查验每次请求的真实上下文

当某轮结果跑偏时，点击任意助手消息右上角的 **「看轨迹」** 图标（或打开 `/traces`），即可查看该轮记录的上下文构成——系统提示词、置顶记忆、压缩交接、工作区状态、原话引用与工具调用步骤，并对照相邻回合或上下文压缩前后的变化。

跨任务引用原话默认在单轮 32K Token 引用预算内直接展开，超长记录保留完整编号供随时回查；内置 API / 本地模型记录原始请求载荷，外部 CLI 记录注入该 CLI 的系统上下文与工单输入。

<a href="./docs/assets/context-xray-light.webp">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/context-xray-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/context-xray-light.webp">
    <img src="./docs/assets/context-xray-light.webp" alt="Leaf Agent 请求级上下文解剖台（/traces）：示例项目的六层上下文体积分解与压缩交接原文">
  </picture>
</a>

## 支持的运行时与模型

- **本机已登录编程 CLI**：Claude Code (`claude`)、Codex (`codex`)、Antigravity (`agy`)、OpenCode (`opencode`)、Pi (`pi`)、Kimi Code (`kimi`)、Devin (`devin`)。
- **自有 API Key**：OpenAI、Anthropic、Google Gemini，以及任意 OpenAI / Anthropic 兼容接口。
- **本地离线模型**：Ollama、LM Studio。

并行任务会按实际并发消耗你所绑定 CLI 或 API 账号的额度，请遵循对应服务商的使用条款与限流规则。

## 文档与数据边界

- **本地优先存储**：服务默认仅监听 `127.0.0.1`，对话、工单、全文索引与交付物均保存在本机数据目录（`state.db` 与本地文件）。桌面端默认检查 GitHub Release 更新，启动前设置 `LEAF_NO_UPDATE_CHECK=1` 可关闭。
- **本机执行权限**：本地模式默认采用 `full_access` 权限（可读写当前系统用户有权访问的文件并执行命令），你所选的 CLI 或模型会将对应任务上下文发送至其模型服务商。数据目录规则与安全模型详见 [SECURITY.md](./.github/SECURITY.md)。
- macOS 的 `<data-dir>` 默认为 `~/.leaf`。若 `XDG_DATA_HOME` 是绝对路径，且 `$XDG_DATA_HOME/leaf` 已存在或 `~/.leaf` 尚不存在，则使用 `$XDG_DATA_HOME/leaf`。本地保存的 API Key 位于 `<data-dir>/provider-keys.json`。
- **进阶指南**：[快速上手与排障](./docs/quickstart.zh.md) · [多机节点协同](./docs/multi-node.zh.md) · [Docker 与自托管备份](./docs/self-hosting.md) · [Console 接口契约](./docs/console-api-contract.md) · [架构与贡献指南](./.github/CONTRIBUTING.md)

## 开源协议

基于 [Apache License 2.0](./LICENSE) 开源。第三方开源软件与内置运行时许可证声明见 [THIRD_PARTY_NOTICES.md](./docs/THIRD_PARTY_NOTICES.md)。
