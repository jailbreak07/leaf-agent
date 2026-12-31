# 快速上手与排障指南

**[English](./quickstart.en.md)** · **简体中文** · [返回 README](../README.md) · [多机协同节点指南](./multi-node.zh.md)

桌面端与 CLI 配置、代理环境变量、登录态与端口冲突排查。

---

## 1. 选择你的启动方式

### 方式 A：桌面端应用

桌面端已内置 **Node.js 24+**（`>= 24.15.0`），启动后自动在本机回环地址 `127.0.0.1` 拉起本地服务，无需手动安装 Node。

1. **下载并校验 SHA-256**：
   从 [GitHub Releases](https://github.com/jailbreak07/leaf-agent/releases/latest)（或 [`install-skill.md`](./install-skill.md)）下载对应系统的安装包，并与 [`SHA256SUMS.txt`](https://github.com/jailbreak07/leaf-agent/releases/latest/download/SHA256SUMS.txt) 核对哈希：
   - **macOS（Apple Silicon，需 macOS 13.5+）**：`.dmg`
   - **Windows（x64）**：`-setup.exe`
   - **Linux（x64）**：`.deb`（Ubuntu / Debian 优先推荐）或 `.AppImage`

2. **首次打开未签名安装包的系统放行（仅需一次）**：
   - **macOS**：将 `Leaf Agent.app` 拖入 `/Applications`（应用程序）后：
     - 若提示**“无法验证开发者”**：打开「系统设置 → 隐私与安全性」，点击**「仍要打开」**。
     - 若提示**“已损坏，无法打开”**：在终端执行一次解除隔离属性后再双击启动：
       ```bash
       xattr -cr "/Applications/Leaf Agent.app"
       ```
   - **Windows**：若弹出 Microsoft Defender SmartScreen，点击**「更多信息（More info）」** → **「仍要运行（Run anyway）」**。
   - **Linux**：
     - `.deb`：`sudo apt install -y ./Leaf-Agent-*.deb`（替换为实际文件名，免 FUSE 2 依赖）。
     - `.AppImage`：先确认已装 FUSE 2（Ubuntu 24.04 执行 `sudo apt install -y libfuse2t64`；Ubuntu 22.04 执行 `sudo apt install -y libfuse2`），再执行 `chmod +x ./Leaf-Agent-*.AppImage && ./Leaf-Agent-*.AppImage`。

3. **完成图形化引导**：
   打开 **Leaf Agent**，确认默认工作目录，一键绑定本机已登录的 CLI 工具、本地 Ollama / LM Studio 模型或自有 API Key 即可开聊。

> **如何调用桌面端内置的 `leaf` 命令行？**  
> 桌面安装包不会篡改系统 `PATH`。无需另装全局 Node.js，直接用随包内置运行时即可执行 `doctor`、`setup`、`status`、`node`、`export` 等全部子命令：
> - **macOS**：
>   ```bash
>   "/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/node/bin/node" \
>     "/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin/leaf.mjs" doctor
>   ```
> - **Linux（`.deb`）**：
>   ```bash
>   "/usr/lib/Leaf Agent/resources/runtime/node/bin/node" \
>     "/usr/lib/Leaf Agent/resources/runtime/bin/leaf.mjs" doctor
>   ```
> - **Windows（PowerShell，当前用户安装；若为全机安装将 `$env:LOCALAPPDATA` 换为 `$env:ProgramFiles`）**：
>   ```powershell
>   & "$env:LOCALAPPDATA\Leaf Agent\resources\runtime\node\node.exe" `
>     "$env:LOCALAPPDATA\Leaf Agent\resources\runtime\bin\leaf.mjs" doctor
>   ```
>   （脚本或自动化集成可在以上命令末尾追加 `--json` 获取结构化输出。）

---

### 方式 B：终端 CLI（从源码构建运行，Node.js 24+）

从源码启动浏览器工作台需本机安装 Git、**Node.js `>= 24.15.0`** 与 **npm `>= 10.0.0`**（用 `node -v` 核验；切勿使用旧版发行版仓库自带的低版本 `apt install nodejs`，请通过 [nodejs.org](https://nodejs.org/)、`fnm`、`nvm`、Homebrew 或 `winget install OpenJS.NodeJS.LTS` 安装）。

#### 从源码克隆、构建并启动

```bash
git clone https://github.com/jailbreak07/leaf-agent.git
cd leaf-agent
npm ci
npm run build
node ./packages/cli/bin/leaf.mjs up
```

启动后在浏览器打开终端输出的地址（默认 `http://127.0.0.1:3140`），按网页向导完成初始化。如需指定端口，可在 `up` 时传 `--port 8080`。

> **关于 `leaf` 命令与 npm 发布状态**：`leaf-agent` 尚未发布至 `registry.npmjs.org`。当前可在仓库根目录直接运行 `node ./packages/cli/bin/leaf.mjs <子命令>`，或运行一次 `npm link` 将本地构建的 `leaf` 注册到 `PATH`（下文示例以 `leaf` 简写）。如果不想在本机安装 Node.js 24+，请直接使用上方「方式 A」从 [GitHub Releases](https://github.com/jailbreak07/leaf-agent/releases/latest) 下载桌面端安装包。

#### CLI 预配置（可选）

也可在启动前运行 `leaf setup`，随后运行 `leaf doctor`。选用 CLI 时，`auto` 会启用所有已登录的 CLI。

- **自动探测并授权所有已登录的本机 CLI（`claude`、`codex`、`agy`、`opencode`、`devin`、`kimi`、`pi`）**：
  ```bash
  node ./packages/cli/bin/leaf.mjs setup --runtime auto
  node ./packages/cli/bin/leaf.mjs doctor
  ```
- **仅绑定指定单一 CLI 与默认工作区**：
  ```bash
  leaf setup --runtime codex --workspace /path/to/project
  ```
- **配置自有 API Key（`openai | anthropic | gemini | custom`）**：
  为防止密钥残留在 Shell 历史或进程参数列表中，命令行**严禁**传明文 `--api-key`（会以退出码 `2` 拒绝）。请通过标准输入写入 `0600` 权限的 `<data-dir>/provider-keys.json`，或仅保存环境变量名引用：
  ```bash
  # 注：如曾使用 --omit=optional 安装依赖，纯 API 模式需补装 `@earendil-works/pi-ai` 和 `@earendil-works/pi-coding-agent`
  printf '%s' "$OPENAI_API_KEY" | leaf setup --runtime api --provider openai --model gpt-5 --api-key-stdin
  ```

  ```bash
  # 或仅记录环境变量名（密钥不落盘；须先导出环境变量再执行 leaf setup）：
  export ANTHROPIC_API_KEY='<your-api-key>'
  leaf setup --runtime api --provider anthropic --model claude-sonnet-4-5 --api-key-env ANTHROPIC_API_KEY
  ```

  ```bash
  # 自定义 OpenAI / Anthropic 兼容接口（--provider custom 必须同时传 --base-url 与 --model；使用 --api-key-env 时先导出变量）：
  export CUSTOM_KEY='<your-api-key>'
  leaf setup --runtime api --provider custom \
    --base-url https://api.example.com/v1 --model my-model-id --api-mode chat --api-key-env CUSTOM_KEY
  # 如需将密钥写入 0600 `<data-dir>/provider-keys.json`，也可改用管道：
  # printf '%s' "$CUSTOM_KEY" | leaf setup --runtime api --provider custom \
  #   --base-url https://api.example.com/v1 --model my-model-id --api-mode chat --api-key-stdin
  ```
  以上命令默认输出人类可读摘要；脚本或 CI 调用可追加 `--json`。
- **可选：只读扫描近期未收尾工作并交接进工作台**：
  `scan-work` 只读提取近期你在本地 CLI 中自己发出的追问与活跃 Git 分支摘要（该扫描不会读取任何 OAuth Token、`.env` 或 SSH 私钥）：
  ```bash
  leaf setup scan-work --days 14 --max-bytes 32768
  ```
- **可选：只读预览并导入本机 Claude Code / Codex 项目历史（`import-history`）**：
  默认只读预览可导入的项目历史；确认后通过 `--apply --project <dir>` 导入到正在运行的本地 Gateway（也可用 `--clear` 清理已导入历史）：
  ```bash
  # 默认只读预览（不写入任何数据）：
  leaf setup import-history --json

  # 导入指定项目的 Claude Code / Codex 历史（可重复传 --project，或追加 --source claude|codex）：
  leaf setup import-history --apply --project /path/to/project
  ```

---

## 2. 端口、数据目录与日志速查表

| 项目 | 桌面端应用 | 终端 CLI（`node ./packages/cli/bin/leaf.mjs up` / `leaf up`） |
| --- | --- | --- |
| **默认监听地址** | `127.0.0.1`（仅开启局域网配对并设置口令后监听 `0.0.0.0`） | `local` 模式默认 `127.0.0.1`（`--mode server` 默认 `0.0.0.0`） |
| **默认端口策略** | 优先复用上次端口；否则在 `17820..17829` 中挑选空闲端口，全占满时回退系统临时端口（`0`）。**不占用 `:3140`。** | 优先绑定 `3140`；单进程 `local`（`inline`）模式在未显式固定 `--port` / `LEAF_GATEWAY_PORT` 时自动按序探测 `3140..3150`（`3140` 被占时顺延至 `3141..3150`），全占满时回退系统临时端口（`0`）（`--mode server` / `--process-model multi` 固定绑定配置端口）。 |
| **macOS `<data-dir>`** | 默认 `~/.leaf`（若设置了绝对路径 `XDG_DATA_HOME` 且 `$XDG_DATA_HOME/leaf` 已存在或 `~/.leaf` 尚不存在，则为 `$XDG_DATA_HOME/leaf`） | 同左 |
| **Linux `<data-dir>`** | 若 `XDG_DATA_HOME` 为绝对路径则为 `$XDG_DATA_HOME/leaf`，否则 `~/.leaf` | 同左 |
| **Windows `<data-dir>`** | `%LOCALAPPDATA%\leaf` | `%LOCALAPPDATA%\leaf` |
| **`<data-dir>` 核心文件** | `state.db`、`traces/`、`settings.json`、`policy.json`、`provider-keys.json`（`0600`）、`logs/desktop-local-runtime.log` | `state.db`、`traces/`、`settings.json`、`policy.json`、`provider-keys.json`（`0600`） |

> **多实例隔离提示**：给 `leaf up`、`leaf doctor` 或 `leaf setup` 显式传入 `--data-dir <dir>` 时，CLI 会自动剥离当前 Shell 中残留的 `LEAF_*` 实例级套接字与路径变量，确保测试或新实例绝不串入日常主库。

---

## 3. 常见排障（代理、登录态与端口）

### A. 代理与网络连通性排障

Node 24 内置的 `fetch` 默认忽略环境变量代理。Leaf 在启动时（以及桌面端后台补齐登录 Shell 环境后）会自动读取代理变量并热切换 `undici` 全局代理分发器。

1. **代理变量优先级与 `ALL_PROXY` 回退规则**
   - **行为**：Leaf 内置 `fetch` 代理分发器优先读取协议对应的 `HTTPS_PROXY` / `HTTP_PROXY`（以及小写 `https_proxy` / `http_proxy`，POSIX 下小写优先）；若未设置对应协议变量，会自动回退使用 `ALL_PROXY` / `all_proxy` 作为 `http:` 与 `https:` 的后备代理（支持 `http://`、`https://`、`socks://`、`socks5://`）。
   - **排障**：若终端只设了 `ALL_PROXY` 但某个外部子 CLI 或网络探测依然超时（部分第三方 CLI 仅识别显式的 `HTTPS_PROXY` / `HTTP_PROXY`），请同时显式导出两个协议变量并拉长探测超时重试：
     ```bash
     export HTTPS_PROXY="http://127.0.0.1:7890"
     export HTTP_PROXY="http://127.0.0.1:7890"
     leaf doctor --timeout-ms 15000
     ```

2. **终端里能识别 CLI / 代理，但双击打开桌面端识别不到或连不上网**
   - **现象**：终端跑 `leaf doctor` 全绿，从 Finder / Dock / 开始菜单打开桌面端却提示找不到 CLI 或请求超时。
   - **原因**：图形界面启动的应用不会继承你在某个临时终端标签页里手动 `export` 的变量。桌面端 Sidecar 启动后会异步探测你的登录 Shell（`zsh`、`bash`、`fish`、`nu`、PowerShell `$PROFILE` 及 Windows 注册表 `Path`）并热更新 `PATH` 与代理配置。
   - **解决**：把 `PATH` 和 `HTTPS_PROXY` / `HTTP_PROXY` 写入登录 Shell 配置文件（macOS/Linux 写入 `~/.zprofile` 或 `~/.zshrc`，Windows 写入系统「用户环境变量」），重启桌面端；可在 `<data-dir>/logs/desktop-local-runtime.log` 中核对 `[leaf-desktop-sidecar] Background shell env recovery applied` 日志。

3. **开启全局代理后本机服务或 Ollama / LM Studio 是否会被误代理？**
   - **内置保护**：只要检测到代理生效，Leaf 会自动把 `127.0.0.1,localhost,::1` 合并进 `NO_PROXY` / `no_proxy`，确保本机 Gateway 探活、Ollama（`127.0.0.1:11434`）和 LM Studio（`127.0.0.1:1234`）直连回环网卡。若你使用了系统级 TUN 透明代理，请确认代理客户端未劫持 `127.0.0.1` 回环流量。

---

### B. CLI 登录与 `leaf doctor` 三态诊断

运行 `leaf doctor` 查看确定性体检结果（脚本解析可加 `--json`）：
- **退出码 `0`**：环境与至少一个模型运行时已配置就绪（JSON 模式为 `ready: true`）。
- **退出码 `1`**：尚有待处理项，按提示的 `Recommended actions`（JSON 模式为 `checks[]`、`fixes[]` 与 `runtimes.clis[]`）逐项处理。
- **退出码 `2`**：命令行参数拼写或取值有误。

> **`leaf doctor` 与真实推理连通性核验的区别**：`leaf doctor` 只做离线/回环配置与登录态体检，不会向远程 API 发送推理请求。若你配置了远程 API Key，请在服务启动后用 `leaf status --json` 获取实际 `gatewayUrl`，调用 `POST <gatewayUrl>/api/onboarding/verify-provider` 并附带 `"verifyInference":true`（例如 `curl -fsS -X POST "$GATEWAY_URL/api/onboarding/verify-provider" -H 'Content-Type: application/json' -d '{"providerKind":"openai","verifyInference":true}'`）发起一次最小化真实推理探测，拦截“能拉 `GET /v1/models` 但对话返回 `HTTP 403`”的密钥；日常使用中也可在任意助手回复旁点击 **「看轨迹」** 核对模型当轮实际收到的上下文。

每个已探测到的 CLI 会报告三种 `authStatus` 登录状态之一：

| `authStatus` | 含义 | 处理办法 |
| --- | --- | --- |
| `authenticated` | 已找到可执行文件且确认已登录 | 直接可用（`leaf setup --runtime auto`） |
| `unauthenticated` | 已找到可执行文件，但尚未登录 | 在终端亲自运行下方对应官方登录命令，完成后重跑 `leaf setup --runtime auto` |
| `unknown` | 已找到可执行文件，但默认探测窗口内未能确认登录/网络状态 | 检查网络或代理后拉长探测超时（范围 `50..15000` ms）重试：`leaf doctor --timeout-ms 15000` |

**各官方 CLI 登录命令**：
- Claude Code：`claude auth login`
- Codex：`codex login`
- Antigravity：`agy acp --login` *（注意是 `agy acp --login`，不是 `agy login`）*
- OpenCode：`opencode auth login`
- Devin：`devin auth login`
- Kimi Code：`kimi login`
- Pi CLI：`pi auth login <provider>`（例如 `pi auth login anthropic`）

**只装了配套 IDE、缺少独立 CLI（`ideDetected: true`, `found: false`）**：  
说明检测到了 IDE 客户端，但 `PATH` 中没有对应的命令行工具。按 `detectionNote` 提示安装独立 CLI 或将其目录加入登录 Shell `PATH`。

**macOS Homebrew `node@24` 说明**：  
`brew install node@24` 属于 keg-only 安装，**无需**执行 `brew link --overwrite --force` 强行覆盖系统 `node`——桌面端会自动扫描 `/opt/homebrew/opt/node@24/bin/node`、`/usr/local/opt/node@24/bin/node`、Volta、`fnm`、`nvm`、`mise` 与 `asdf`。如需在终端使用，将 `$(brew --prefix node@24)/bin` 加入 `~/.zshrc` 或执行 `fnm default 24` 即可。

---

### C. 端口冲突、健康检查与多实例并行

1. **桌面端明明开着，`curl http://127.0.0.1:3140/healthz` 却连不上**
   - **原因**：`:3140` 是终端 `leaf up` 的默认端口；桌面端使用 `17820..17829`（或系统临时端口），刻意避免与开发者的终端实例撞端口。
   - **解决**：执行 `leaf status`（脚本解析可加 `--json`，或查看 `<data-dir>/logs/desktop-local-runtime.log` 中的 `gateway.url`）获取当前实例真实监听地址。

2. **`leaf up --port <N>` 报 `EADDRINUSE` 端口占用**
   - **原因**：显式指定 `--port <N>`（或 `LEAF_GATEWAY_PORT=<N>`）会锁定该端口，除非同时设置 `LEAF_GATEWAY_PORT_AUTO=1`，否则不会自动顺延。
   - **解决**：
     - 去掉 `--port` 让 `leaf up` 自动在 `3140..3150` 挑选空闲端口，或传 `--port 0` 使用系统随机空闲端口；
     - 若需查看或停止当前数据目录对应的已运行服务：
       ```bash
       leaf status
       leaf stop
       ```

3. **与日常工作台并存启动一个完全隔离的新实例**
   - **终端 CLI**（需要零外联更新检查时可同时加上 `LEAF_NO_UPDATE_CHECK=1`）：
     ```bash
     LEAF_NO_UPDATE_CHECK=1 leaf up --data-dir /tmp/leaf-sandbox --port 0
     ```
   - **桌面端**：直接启动应用可执行文件本体（macOS 切勿用 `open`，否则会唤起已有窗口），并在环境变量中设置 `LEAF_ISOLATED_INSTANCE=1` 或独立的绝对路径 `LEAF_DATA_DIR`（如需关闭启动后自动更新检查可加 `LEAF_NO_UPDATE_CHECK=1`）。

---

## 4. 安全停服与干净卸载

需要停止后台服务或彻底清理本机 Leaf 数据与跨仓库 Git Worktree 时：

```bash
# 1. 默认只读预览清理清单（不删除任何文件或 Git 引用）
leaf uninstall --dry-run

# 如有额外仓库需一并扫描清理，可重复追加 --repo：
leaf uninstall --dry-run --repo /path/to/repo

# 2. 确认无误后自动停服并执行安全清理
leaf uninstall --apply
```

`leaf uninstall --apply` 的安全边界：
- 清理前会自动平滑停止仍在运行的本机 inline 服务。
- 清理 `<data-dir>`、托管工作树、已合并的 `leaf/*` 分支和已有的 `refs/leaf/archive/*` 归档引用，同时清理当前用户空闲的 `leaf-workers*` 和已失效的 `leaf-oar-ctrl-*` 临时目录。
- **默认保留有未提交改动或未合并提交的工作树。** 确认可以丢弃未合并的干净分支以及源仓库已消失的残留工作树后，再在预览和执行时都加上 `--force`。
- 加上 `--force` 后，Leaf 会先归档再移除 `<data-dir>/worktrees/` 直属目录下已停用、可核实且有未提交改动的 `leaf/*` 工作树。其他位置（包括自定义 `LEAF_WORKTREE_BASE_DIR` 和旧的 `.leaf-worktrees/`）有未提交改动的工作树会保留。归档不含 Git 忽略的文件和 `.env.local`、`*.pem` 等敏感文件，请单独备份。
- 卸载结果会列出本次在源仓库新建的归档引用。需要长期保留时，请在再次卸载或归档到期前，在源仓库执行 `git branch recovered <归档引用>`。
- 若只想清理仓库 Worktree 和临时目录、保留 `<data-dir>/state.db` 历史记录，追加 `--keep-data` 即可。
