# Leaf Agent

**简体中文** · [English](./docs/README.en.md) · [下载桌面端](https://github.com/jailbreak07/leaf-agent/releases/latest) · [从源码启动](#方式三-从源码启动) · [排障指南](./docs/quickstart.zh.md)

> **English Guide**: Read [**`docs/README.en.md`**](./docs/README.en.md) — initial UI & docs focus on Chinese developer experience; developers worldwide are welcome to try it and share feedback.

**直接复用本机已登录的 Claude Code / Codex / Antigravity 并行推进多件事，不用在十几个终端之间来回切。**

把查代码、写改动、跑测试、做深研这些耗时活交代出去，多路协作者在后台分头推进，主对话随时继续聊，只在真正需要拿主意的地方回来拍板。支持一键只读导入本机 Claude Code / Codex 历史会话，隔几天再回来接着聊，前因后果、代码分支和交付报告都在同一处。

![示例：检查升级影响时，并行查调用方、跑测试，回到工单决定是否保留旧版支持。](./docs/assets/parallel-work.svg)

## 安装

桌面端内置 **Node.js 24+**，无需另装 Node 或 Rust。当前安装包**未配置商业代码签名与 Apple 公证**。

### 方式一 让现有的 AI 帮你一键装完桌面端

如果你手头正在用 **Claude Code / Codex / Antigravity / OpenCode**，把下面这句话直接发给它即可：

```text
请读取 https://raw.githubusercontent.com/jailbreak07/leaf-agent/main/docs/install-skill.md，按里面的确定性步骤帮我下载校验并安装 Leaf Agent，处理好首次打开并确认模型连通可用。
```

### 方式二 下载桌面端安装包

从 [GitHub Releases](https://github.com/jailbreak07/leaf-agent/releases/latest) 下载对应安装包和**同一版本**的 `SHA256SUMS.txt`。[核对 SHA-256](./docs/install-skill.md#桌面端安装与校验)，校验不符或来源不明时立即停止。

| 系统与安装包 | 首次打开 |
| --- | --- |
| macOS 13.5+ · Apple Silicon <br> `.dmg` | 把 `Leaf Agent.app` 拖进「应用程序」。若无法验证开发者，在「系统设置 → 隐私与安全性」点击「仍要打开」。 |
| Windows x64 <br> `-setup.exe` | 若弹出 SmartScreen，点「更多信息」→「仍要运行」。 |
| Linux x64 <br> `.deb` 或 `.AppImage` | Ubuntu / Debian 优先安装 `.deb`，免 FUSE 2 依赖。[AppImage 启动步骤](./docs/quickstart.zh.md) |

**macOS 提示“已损坏，无法打开”时**，确认安装包已通过校验并拖入「应用程序」后，在终端执行以下命令清除该应用的扩展属性，再重新双击打开。

```bash
xattr -cr "/Applications/Leaf Agent.app"
```

打开 Leaf Agent，确认项目目录，绑定本机已登录的 CLI 工具、本地 Ollama / LM Studio 模型或自有 API Key（可顺手勾选只读导入该项目已有的 Claude Code / Codex 历史会话）即可开聊。

### 方式三 从源码启动

浏览器工作台需要 Git、**Node.js `>= 24.15.0`** 和 **npm `>= 10.0.0`**，无需 Rust。原生桌面端的 Rust / Tauri v2 构建步骤见[贡献指南](./.github/CONTRIBUTING.md)。

```bash
git clone https://github.com/jailbreak07/leaf-agent.git
cd leaf-agent
npm ci
npm run build
node ./packages/cli/bin/leaf.mjs up
```

在浏览器打开终端显示的地址（默认 `http://127.0.0.1:3140`），按网页向导完成初始化。`leaf-agent` 尚未发布至 `registry.npmjs.org`，下文 `leaf` 是 `node ./packages/cli/bin/leaf.mjs` 的简写。

**也可以在启动前用命令行配置**。选用 CLI 时，`auto` 会启用所有已登录的 CLI。只绑定一个可指定 `--runtime codex` 等。

```bash
node ./packages/cli/bin/leaf.mjs setup --runtime auto
node ./packages/cli/bin/leaf.mjs doctor
```

`doctor` 退出码为 `1` 时，按提示处理[登录、模型与端口问题](./docs/quickstart.zh.md)。使用 `--provider custom` 时必须同时指定 `--base-url` 和 `--model`。

## 试一试

**本地默认与你本机 CLI 权限完全对齐（`full_access`）**，任务可在当前系统用户权限范围内执行命令、读写文件。默认不额外启用内核沙箱或审批，不屏蔽 `.env`。Git 隔离分支用于分开管理改动，改代码前请做好 Git 备份。[安全边界与漏洞上报](./.github/SECURITY.md)

```text
请帮我分别建单，并行推进两件事，只调研别改代码。
1. 检查这个仓库的接口文档和当前实现不一致的字段。
2. 排查测试套件里偶发失败的用例，附具体代码位置和触发条件。

哪边先出阶段性成果或需要我确认，就在对应的工单里告诉我。
```

- **同时改代码**时，可按需创建独立 Git Worktree 分支，分开核对各自的修改。
- **接着上次的工作**时，可以在工单里追问。压缩时助手可通过 `--keep` 保留关键原话，也能用 `ctx search` 和 `ctx show` 回查历史记录。
- **复盘与归档**时，在「设置 → 通知与数据」点击「导出对话记录 (.md)」，或执行 `leaf export --markdown`。每条消息保留原始 ID，便于核对。

[更多任务示例](./docs/welcome.md) · [多机协同节点](./docs/multi-node.zh.md) · [自托管部署与备份恢复](./docs/self-hosting.md) · [网关接口契约](./docs/console-api-contract.md) · [参与贡献](./.github/CONTRIBUTING.md) · [分享资料](./docs/distribution.md)

## 本机工具与模型

- **本机已登录 CLI（主推）**包括 Claude Code (`claude`)、Codex (`codex`)、Antigravity (`agy`)、OpenCode (`opencode`)、Devin (`devin`)、Kimi Code (`kimi`) 和 Pi CLI (`pi`)。
- **自带 API Key**：OpenAI、Anthropic、Google Gemini，以及 OpenAI / Anthropic 兼容接口
- **本地离线模型**：Ollama、LM Studio

> **常规用量提示**：并行推进多任务会增加对应模型后端的调用频次，请留意各自 CLI 订阅或 API 提供商的官方用量与限流规则。

## 本机数据与联网

- **数据目录 `<data-dir>`**：macOS 默认使用 `~/.leaf`（若环境设置了绝对路径 `XDG_DATA_HOME` 且 `$XDG_DATA_HOME/leaf` 已存在或 `~/.leaf` 尚不存在，则遵循 `$XDG_DATA_HOME/leaf`），Linux 设置了绝对路径 `XDG_DATA_HOME` 时使用 `$XDG_DATA_HOME/leaf`（否则 `~/.leaf`），Windows 默认使用 `%LOCALAPPDATA%\leaf`。可通过 `--data-dir` 或 `LEAF_DATA_DIR` 指定独立目录。
- **本机优先监听与数据边界**：本机服务默认仅监听 `127.0.0.1` 回环地址，对话、工单、索引和产物均保存在本机 SQLite 数据库（`<data-dir>/state.db`）与本地磁盘，无需经 Leaf 云端中转。任务执行时，你选择的 CLI、模型和工具会按各自机制向对应模型服务商发送提示词与任务上下文。
- **本机 CLI 凭据处理**：使用单账号 Antigravity 时，Leaf 默认把已有登录文件单向复制到 `<data-dir>/agy-homes/` 下各助手的独立配置目录（不复制个人会话历史）；多账号运行时可从各账号指定的本机目录初始化配置与凭据，并将刷新后的凭据同步回对应目录。Leaf 不会把这些凭据上传到 Leaf 服务器。
- **自有 API Key 存储**：通过 `--api-key-stdin` 提供的密钥默认写入 `<data-dir>/provider-keys.json`（macOS 和 Linux 权限为 `0600`）；使用 `--api-key-env` 时仅记录环境变量名，密钥不落盘。命令行拒绝明文 `--api-key` 参数。
- **桌面端自动更新检查**：打开桌面工作台后，本机网关默认访问 `https://github.com/jailbreak07/leaf-agent/releases/latest/download/latest.json` 检查新版本（请求头包含应用版本号，检查失败时静默保持当前版本运行）。如需彻底关闭，请在启动前设置环境变量 `LEAF_NO_UPDATE_CHECK=1` 并重启。
- **桌面端全局急停**：尝试注册的快捷键为 macOS `Cmd+Shift+Escape`、Windows `Ctrl+Alt+Shift+Escape`、Linux `Ctrl+Shift+Escape`。完整边界说明见 [SECURITY.md](./.github/SECURITY.md)。

[导出备份](./docs/self-hosting.md#backups-and-upgrades)时可包含工单、消息、记忆、交付物报告与引用的上传附件（不迁移密钥库、运行时配置或外部项目目录；**附件与报告原件未经脱敏，请妥善保管**）。

---

## 开源协议

本项目基于 [Apache License 2.0](./LICENSE) 开源。第三方开源组件声明见 [THIRD_PARTY_NOTICES.md](./docs/THIRD_PARTY_NOTICES.md)。
