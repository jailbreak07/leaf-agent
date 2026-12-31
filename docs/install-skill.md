# Leaf Agent 安装指南

**[English](./install-skill.en.md)** · **简体中文**

工作台默认只监听本机回环地址（`127.0.0.1`），对话、工单、索引和产物保存在本机 SQLite 数据库（`<data-dir>/state.db`）与本地磁盘。任务执行时，你选择的 CLI、模型和工具会按各自机制向对应的模型服务商发送提示词与任务上下文。


## 安装前准备

### 开箱即用

- 覆盖 macOS (Apple Silicon `arm64` `.dmg`)、Windows (`x64` `-setup.exe`) 与 Linux (`x64` `.AppImage` / `.deb`)。
- **主推复用本机已登录 CLI 订阅**，支持 Claude Code (`claude`)、Codex (`codex`)、Antigravity (`agy`)、OpenCode (`opencode`)、Devin (`devin`)、Kimi Code (`kimi`) 和 Pi CLI (`pi`)。
- **同时支持自带 API Key 与本地离线模型**：支持接入 OpenAI、Anthropic、Google Gemini 及任意 OpenAI / Anthropic 兼容接口，也可接入本地离线模型（Ollama、LM Studio）。
- **常规用量提示**：并行推进多任务会增加对应模型后端的调用频次，请留意各自 CLI 订阅或 API 提供商的官方用量与限流规则。
- 自动探测通过 CLI 命令和环境设置检查登录状态。运行单账号 Antigravity 任务时，Leaf 默认把本机已有的登录文件单向复制到 `<data-dir>/agy-homes/` 下各助手的独立配置目录。多账号模式可从各账号指定的本机目录复制配置和凭据，并将刷新的凭据写回对应目录。Leaf 不会把这些凭据上传到 Leaf 服务器。
- 自有 API Key 可保存在本机数据目录，也可只引用环境变量名。

### 运行环境与权限

- 桌面端内置 Node.js 24+，启动应用无需另装 Node 或 Rust。
- 桌面端安装包暂未配置商业代码签名与 Apple 公证，首次打开需按系统放行一次；放行完成后即可直接双击启动，日常使用全程图形化引导。
- macOS 安装包目前仅提供 Apple Silicon (arm64) 版本，要求 macOS 13.5 或更高版本。
- Leaf 按任务的访问模式调用本机已安装的 CLI。本地默认与你本机 CLI 权限完全对齐（`full_access`），任务可在当前系统用户的权限范围内读写文件、执行命令；默认不额外启用内核沙箱或审批，不屏蔽 `.env`，也不会统一关闭 CLI 中已启用的 MCP 服务。并行改代码时可按需创建隔离分支（Worktree），建议配合 Git 备份管理代码变更（注：隔离分支用于分开管理改动，不构成主机级访问隔离）。
- 桌面端打开工作台后默认自动访问 `https://github.com/jailbreak07/leaf-agent/releases/latest/download/latest.json` 检查更新（检查失败时静默保持当前版本运行）；也可在启动前设置 `LEAF_NO_UPDATE_CHECK=1` 彻底关闭检查。
- 桌面端默认急停快捷键如下。
  - **macOS**：`Cmd+Shift+Escape`
  - **Windows**：`Ctrl+Alt+Shift+Escape`（刻意避开系统任务管理器 `Ctrl+Shift+Esc`）
  - **Linux**：`Ctrl+Shift+Escape`


## 桌面端安装与校验

1. 打开 [GitHub Releases](https://github.com/jailbreak07/leaf-agent/releases/latest)，按系统和处理器选择预构建安装包：macOS Apple Silicon 选 `.dmg`，Windows x64 选 `-setup.exe`，Linux x64 选 `.deb` 或 `.AppImage`。复制该版本附件的实际链接，保留文件名。
2. 从**同一个版本**下载 [`SHA256SUMS.txt`](https://github.com/jailbreak07/leaf-agent/releases/latest/download/SHA256SUMS.txt)。
   - **命令行确定性下载与校验（无需 `gh` / `jq` / Node，推荐 AI CLI 默认使用）**：先读取 [`latest.json`](https://github.com/jailbreak07/leaf-agent/releases/latest/download/latest.json) 解析当前平台的精确附件链接，再从**同一版本标签目录**拉取安装包和 `SHA256SUMS.txt` 并立即校验：
     - **macOS / Linux（Bash / zsh）**：
       ```bash
       # macOS Apple Silicon 保持 macos-arm64；Linux x64 改为 linux-x64-deb（Ubuntu/Debian 推荐）或 linux-x64-appimage
       PLATFORM="macos-arm64"
       curl -fsSLO "https://github.com/jailbreak07/leaf-agent/releases/latest/download/latest.json"
       URL="$(awk -v p="\"$PLATFORM\"" '$0 ~ p {found=1} found && /"url"[[:space:]]*:/ {sub(/^.*"url"[[:space:]]*:[[:space:]]*"/, ""); sub(/".*$/, ""); print; exit}' latest.json)"
       test -n "$URL" || { echo "Failed to resolve installer URL for $PLATFORM" >&2; exit 1; }
       FILE="${URL##*/}"
       curl -fsSLO "$URL"
       curl -fsSLO "${URL%/*}/SHA256SUMS.txt"
       # macOS 校验：
       grep -F "  $FILE" SHA256SUMS.txt | shasum -a 256 -c -
       # Linux 校验（二选一）：
       # grep -F "  $FILE" SHA256SUMS.txt | sha256sum -c -
       ```
     - **Windows（PowerShell 5.1+）**：
       ```powershell
       [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
       $latest = Invoke-RestMethod -Uri "https://github.com/jailbreak07/leaf-agent/releases/latest/download/latest.json"
       $url = $latest.platforms.'windows-x64'.url
       if (-not $url) { throw "Failed to resolve windows-x64 installer URL from latest.json" }
       $file = Split-Path -Leaf $url
       $baseUrl = $url.Substring(0, $url.LastIndexOf('/'))
       Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $file
       Invoke-WebRequest -UseBasicParsing -Uri "$baseUrl/SHA256SUMS.txt" -OutFile "SHA256SUMS.txt"
       $entry = Get-Content -LiteralPath "SHA256SUMS.txt" | Where-Object { $_ -like "*  $file" } | Select-Object -First 1
       if (-not $entry) { throw "Missing SHA256SUMS.txt entry for $file" }
       $expected = ($entry -split '\s+')[0].ToLowerInvariant()
       $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLowerInvariant()
       if ($expected -ne $actual) { throw "SHA-256 mismatch for ${file}: expected $expected, got $actual" }
       "OK: $file ($actual)"
       ```
   - **可选：通过已登录的 GitHub CLI (`gh`) 下载**（仅当本机已安装并完成 `gh auth login` 时可用）：
     ```bash
     # 查看最新可用版本与附件列表
     gh release view --repo jailbreak07/leaf-agent
     # 下载对应系统安装包与 SHA256SUMS.txt（按系统替换后缀，如 *.dmg / *-setup.exe / *.deb / *.AppImage）
     gh release download --repo jailbreak07/leaf-agent --pattern 'SHA256SUMS.txt' --pattern '*.dmg'
     ```
3. 手动下载时，在下载目录中运行适合本机的命令，把 `FILE` 换成安装包文件名，按文件名核对清单中对应的完整 SHA-256。找不到对应行、校验不符、下载失败或来源不明时立即停止，报告错误。校验通过后再安装。
   - macOS 用 `shasum -a 256 "FILE"`
   - Linux 用 `sha256sum "FILE"`
   - Windows PowerShell 用 `Get-FileHash -Algorithm SHA256 -LiteralPath "FILE"`

### 首次放行与启动（未签名安装包）

首次系统放行完成后，直接双击打开 **Leaf Agent**，按窗口内图形化引导即可开聊，日常使用无需敲命令行：

- **macOS**：把 `Leaf Agent.app` 拖进「应用程序」后，按弹窗类型处理一次即可：
  1. **提示“无法验证开发者”**：在「系统设置 → 隐私与安全性」点击「仍要打开」（旧版 macOS 也可在「应用程序」中右键点击 `Leaf Agent.app` → 选择「打开」）；
  2. **提示“已损坏，无法打开”**：系统设置通常不会提供「仍要打开」，请在终端执行一次解除隔离属性：`xattr -cr "/Applications/Leaf Agent.app"`，然后直接双击打开。
- **Windows**：运行从 GitHub Releases 下载的 Windows `*-setup.exe` 安装程序；若弹出 SmartScreen，点「更多信息 (More info)」→「仍要运行 (Run anyway)」。
- **Linux**：Ubuntu / Debian **推荐优先安装 `.deb`**，直接执行 `sudo apt install -y ./Leaf-Agent-*.deb`（替换为实际下载的文件名）；如使用 `.AppImage`，赋可执行权限（`chmod +x ./Leaf-Agent-*.AppImage`）后启动（缺少 FUSE 2 时见下方排错说明）。


## 自托管或从源码运行

在有 Git 的机器上克隆公开仓库，再按使用方式选一条路径：

```bash
git clone https://github.com/jailbreak07/leaf-agent.git
cd leaf-agent
```

**Docker Compose** 需要设置登录口令。在仓库根目录运行以下命令，在编辑器里将 `LEAF_AUTH_PASSPHRASE` 设为随机长口令，保存后启动。

```bash
cp .env.example .env
chmod 600 .env
vi .env
docker compose up -d
curl -fsS http://127.0.0.1:3140/healthz
```

端口、HTTPS、备份及 Linux 单进程部署见[自托管指南](./self-hosting.md)。

**从源码快速启动本地浏览器工作台（Node.js `>= 24.15.0` 与 npm `>= 10.0.0`，无需 Rust）**：在仓库根目录执行以下命令，按终端提示打开浏览器工作台（默认 `http://127.0.0.1:3140`）。

```bash
npm ci
npm run build
node ./packages/cli/bin/leaf.mjs up
```

**从源码本地构建原生桌面端（可选，需 Rust / Tauri v2）**：上方 `npm run build` 仅构建 Node 运行时与浏览器工作台；如需本地编译或打包原生桌面端（`apps/desktop`），请先安装 Rust 工具链与系统 Tauri v2 依赖，再按 [`apps/desktop/README.md`](../apps/desktop/README.md) 与 [`.github/CONTRIBUTING.md`](../.github/CONTRIBUTING.md) 在 `apps/desktop` 运行 `cargo tauri dev` 或 `cargo tauri build --no-sign`。

## 给 AI Agent 的安装指引

按用户选择的安装方式执行。桌面端使用同一版本的安装包和校验清单，先核对哈希再启动。任何一步失败都要报告实际错误和退出码。

### 桌面端内置 Node.js 24

- 安装桌面端或运行下方随包提供的 CLI 时，无需检查或安装系统 Node.js。
- 仅在需要使用外部 Node 的命令行或构建环境中检查 `node -v`，版本须 `>= 24.15.0`。若缺失或低于 `24.15.0`，先征得用户同意再用对应平台官方方式安装（macOS 用 Homebrew / fnm / nvm，Windows 用 `winget install OpenJS.NodeJS.LTS` 或 fnm，Linux 用 fnm / nvm / NodeSource，切勿使用发行版自带的 `apt install nodejs`，其版本低于 `24.15.0`），装完重新执行 `node -v` 确认。
- macOS 特别注意：`brew install node` 会直接链接到 Homebrew `bin`；如果使用固定版本 `brew install node@24`，它是 **keg-only** 的，无需使用 `--overwrite --force` 覆盖用户全局 `node`，桌面端会自动扫描 `/opt/homebrew/opt/node@24/bin/node` 与 `/usr/local/opt/node@24/bin/node`（如需终端也使用可把 `$(brew --prefix node@24)/bin` 加入 `~/.zshrc` 或使用 `fnm install 24 && fnm default 24`）。
- 若内置 Node 不可用，桌面端会自动扫描 PATH、`/opt/homebrew/opt/node@24/bin/node`、`/usr/local/opt/node@24/bin/node`、Volta、fnm、nvm、mise 与 asdf，并挑选可用的 Node.js `>= 24.15.0`。

### 模型绑定：桌面引导（默认）或 CLI 预配置（可选）

- 默认推荐直接启动桌面端，由图形化引导自动识别本机已登录 CLI 或填入 API Key。
- 若用户希望在终端提前配好模型：安装包**不会自动修改系统 `PATH`**，可直接调用安装目录内置的 CLI（已全局安装时直接用 `leaf`）：
  - macOS：`"/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/node/bin/node" "/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin/leaf.mjs"`
  - Linux (.deb)：`"/usr/lib/Leaf Agent/resources/runtime/node/bin/node" "/usr/lib/Leaf Agent/resources/runtime/bin/leaf.mjs"`
  - Linux (.AppImage)：在空目录中运行已校验并赋予执行权限的 `"/绝对路径/Leaf-Agent.AppImage" --appimage-extract`（替换为实际文件路径），然后用 `"./squashfs-root/usr/lib/Leaf Agent/resources/runtime/node/bin/node" "./squashfs-root/usr/lib/Leaf Agent/resources/runtime/bin/leaf.mjs"` 替代下文的 `leaf`。如目录名不同，用 `find ./squashfs-root -path '*/resources/runtime/bin/leaf.mjs'` 确认实际路径。
  - Windows（PowerShell）：`& "$env:LOCALAPPDATA\Leaf Agent\resources\runtime\node\node.exe" "$env:LOCALAPPDATA\Leaf Agent\resources\runtime\bin\leaf.mjs"`（全局安装时将两处 `$env:LOCALAPPDATA` 改为 `$env:ProgramFiles`）
- 运行 `leaf setup --runtime auto --json` 自动探测并绑定已有工具。`--runtime` 支持 `auto | claude | codex | agy | opencode | devin | kimi | pi | api`。随后运行只读体检 `leaf doctor --json`。
  - 退出码 `0` 表示 `ready: true`。若退出码为 `1`，查看 `checks[]`、`fixes[]` 与 `runtimes` 逐项处理。退出码 `2` 表示命令或参数有误。
  - 已安装 CLI 的 `authStatus` 为 `unknown` 时，登录状态尚未确认。检查网络后可用 `leaf doctor --timeout-ms 15000 --json` 重试。
  - 若为 `unauthenticated`，请让用户亲自执行对应的登录命令（`claude auth login`、`codex login`、`agy acp --login`、`opencode auth login`、`devin auth login`、`kimi login`、`pi auth login <provider>` 如 `pi auth login anthropic`），或改配 API Key 后重检。
- 配置自有 API Key 时，**禁止**在命令行传明文 `--api-key`（退出码 `2`）。
  - 用管道写入密钥（默认保存到 `<data-dir>/provider-keys.json`，macOS 和 Linux 权限为 `0600`，Windows 使用用户目录隔离；可从 `leaf doctor --json` 的 `providerKeysPath` 查看实际路径）：
    - macOS / Linux（Bash / zsh）：`printf '%s' "$API_KEY" | leaf setup --runtime api --provider openai --api-key-stdin --json`
    - Windows（PowerShell 5.1+，将 `leaf` 替换为上方内置 Node 与 `leaf.mjs` 命令）：`$env:API_KEY | & "$env:LOCALAPPDATA\Leaf Agent\resources\runtime\node\node.exe" "$env:LOCALAPPDATA\Leaf Agent\resources\runtime\bin\leaf.mjs" setup --runtime api --provider openai --api-key-stdin --json`
  - 只保存环境变量名时，请**先导出对应环境变量再执行 `leaf setup`**（Windows PowerShell 将 `leaf` 替换为上方内置 CLI 命令）：
    ```bash
    export OPENAI_API_KEY='<your-api-key>'
    leaf setup --runtime api --provider openai --api-key-env OPENAI_API_KEY --json
    ```
  - `--provider` 支持 `openai | anthropic | gemini | custom`。使用 `--provider custom` 时必须同时指定 `--base-url <url>` 和 `--model <id>`，按需补充 `--api-mode chat|responses|anthropic`；使用 `--api-key-env` 时同样须先导出对应变量：
    ```bash
    export CUSTOM_KEY='<your-api-key>'
    leaf setup --runtime api --provider custom --base-url https://api.example.com/v1 --model <id> --api-key-env CUSTOM_KEY --json
    ```
- 安装助手应让用户自行登录。安装过程中，助手不得手动读取、复制或解析第三方凭据（`~/.claude/.credentials.json`、`~/.codex/auth.json`、`~/.config/opencode/`、Cookie、Keychain、`.env`、SSH 私钥）。不得静默修改用户既有工具配置。

### 启动与连通性验证（注意桌面端动态端口与真实模型核验）

务必先完成应用启动并确认本地服务与模型真实连通，再执行下方可选的冷启动工作接续或建单步骤：

1. **启动应用并验证本地服务就绪（可编程核验）**：
   - **桌面端应用（默认）**：启动 Leaf Agent（macOS `open "/Applications/Leaf Agent.app"`、Windows 开始菜单、Linux 应用菜单或 `.AppImage`）。桌面端会优先复用上次保存的本地端口，否则在 `17820..17829` 优先区间中挑选空闲的 `127.0.0.1` 端口，若全部被占用则自动回退到系统分配的临时空闲端口（`--port 0`），**不会固定占用 `:3140`**——请勿对桌面端硬跑 `curl 127.0.0.1:3140`。
   - 用上方对应平台的内置 CLI（或全局 `leaf`）执行 `leaf status --json` 等待并核验运行态：确认返回 `state: "running"`、`gatewayHealthy: true`、`kernelReachable: true`，并从中读取实际的动态 `gatewayUrl`（例如 `http://127.0.0.1:17820`）与 `dataDir`。
   - **终端独立模式（可选）**：仅当用户手动执行 `leaf up` 时，默认监听 `http://127.0.0.1:3140`，此时除 `leaf status --json` 外，也可用 `curl -fsS http://127.0.0.1:3140/healthz` 确认返回含 `"ok":true`。
2. **核验真实模型连通性（切勿仅凭 `leaf doctor --json` 或无推理探测误报远程 API 可用）**：
   - `leaf doctor --json` 是离线/回环被动体检：它只验证运行时配置是否完整、本机 CLI 登录状态以及本机 Ollama / LM Studio，**不会向远程 API 发送推理请求**——即使 API Key 错误或远程 Base URL 不可达，`leaf doctor --json` 仍可能返回 `ready: true`。
   - **主推确定性连通与推理探测**：若配置了自有 API Key 或自定义远程接口（`--runtime api`），请用上一步 `leaf status --json` 返回的 `gatewayUrl` 调用本机 Gateway 的 `POST <gatewayUrl>/api/onboarding/verify-provider` 并**显式带上 `"verifyInference":true`**（无需在命令行重传密钥，Gateway 会自动读取已保存的 `<data-dir>/provider-keys.json`；使用 `--api-key-env` 时传入对应 `apiKeyEnv`）。仅不带 `verifyInference` 时接口只校验模型列表（如 `GET /v1/models`）；加上 `"verifyInference":true` 会发起一次最小化 1-token 真实推理探测，能直接拦截“可拉模型列表但对话请求返回 `HTTP 403`”的密钥。确认返回 `"ok":true` 与 `"providerOk":true` 后再向用户汇报模型连通：
     - **macOS / Linux（Bash / zsh）**：
       ```bash
       # 将 GATEWAY_URL 替换为 `leaf status --json` 返回的 gatewayUrl；
       # providerKind 可为 openai / anthropic / gemini / custom（custom 须同时附带 baseUrl 与 model；其他服务商可按需补充 "model":"<id>"）
       curl -fsS -X POST "$GATEWAY_URL/api/onboarding/verify-provider" \
         -H 'Content-Type: application/json' \
         -d '{"providerKind":"openai","verifyInference":true}'
       ```
     - **Windows（PowerShell 5.1+）**：
       ```powershell
       # 将 $gatewayUrl 替换为 `leaf status --json` 返回的 gatewayUrl
       $body = '{"providerKind":"openai","verifyInference":true}'
       Invoke-RestMethod -Method Post -Uri "$gatewayUrl/api/onboarding/verify-provider" -ContentType 'application/json' -Body $body
       ```
   - **可选端到端首轮对话验证（按版本探测 `--until-reply`）**：较旧发行版（如 `v0.1.6`）的 `leaf run` 尚未提供 `--until-reply`，**切勿**对从 `/releases/latest` 下载的二进制无条件传入 `--until-reply`（会以退出码 `2` 报错）。如需额外验证终端首轮对话，先检查帮助输出再调用：
     ```bash
     if leaf run --help 2>&1 | grep -q -- '--until-reply'; then
       leaf run "请只回复 OK" --follow --until-reply --timeout-ms 30000 --json
     else
       echo "当前已安装版本不支持 leaf run --until-reply；请以上方 POST /api/onboarding/verify-provider (verifyInference: true) 结果为准，或在工作台发送一条测试消息。"
     fi
     ```
     任何探测失败必须如实报告实际错误，不得声称已就绪。

### 冷启动工作接续：征得同意后梳理近期未收尾事项（可选）

应用已启动且模型真实连通后，不要把空工作台丢给用户，可通过内置 CLI `setup scan-work`（与桌面端首次启动引导共用同一本地扫描核心）帮用户把近期正在推进的事整理并交接进 Leaf Agent：

1. **先明确征求用户同意（未同意绝不扫描）**：
   - 告知用户将要只读扫描的内容：仅抽取近 7–14 天内本地三方 CLI（Claude Code / Codex / Cursor / Antigravity / OpenCode / Kimi Code / Pi CLI / Gemini）里**用户本人发出的提问与追问**（跳过助手长输出、子 Agent 链与工具日志，自动脱敏密钥并严格限额字节数），以及对应活跃 Git 项目的分支、脏工作区摘要、近 3 条 commit 标题和 `CLAUDE.md` / `AGENTS.md` / `.cursorrules` 摘要；**绝不触碰**任何 OAuth Token、Cookie、Keychain、`.env` 或 SSH 私钥，也不会执行仓库内的 `git` hook / `fsmonitor` / filter / GPG 签名程序。
2. **用上方安装目录内置 CLI（或全局 `leaf`）执行确定性只读扫描**：
   - **macOS / Linux（Bash / zsh）**：
     ```bash
     # 示例（macOS；Linux 替换为上方对应的内置 Node 与 leaf.mjs 命令，已全局安装则直接用 leaf）：
     "/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/node/bin/node" "/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin/leaf.mjs" \
       setup scan-work --days 14 --max-bytes 32768 --json
     ```
   - **Windows（PowerShell 5.1+）**：
     ```powershell
     & "$env:LOCALAPPDATA\Leaf Agent\resources\runtime\node\node.exe" "$env:LOCALAPPDATA\Leaf Agent\resources\runtime\bin\leaf.mjs" `
       setup scan-work --days 14 --max-bytes 32768 --json
     ```
   - 默认覆盖全部上述三方 CLI 来源；如需限定特定来源可追加 `--sources claude,codex,cursor`（可重复传入），如需指定特定项目目录可追加 `--roots <dir>`（可重复传入），需要更紧凑摘要可调小 `--days 7` 或 `--max-bytes 16384`。
   - **可选：只读预览并导入已有 Claude Code / Codex 项目历史（`leaf setup import-history`）**：如果用户希望把过往 Claude Code 或 Codex 的项目会话作为可检索背景导入已运行的 Leaf 工作台（与上面梳理近期待办的 `scan-work` 互补），先不带 `--apply` 运行只读预览，征得用户确认后再导入指定项目：
     ```bash
     # 默认只读预览可导入的 Claude Code / Codex 项目历史（不写入任何数据）：
     leaf setup import-history --json

     # 确认项目路径后导入到正在运行的本地 Gateway（可重复传 --project，可用 --source claude 或 --source codex 过滤）：
     leaf setup import-history --apply --project /path/to/repo --json

     # 如需移除此前导入的 CLI 历史：
     leaf setup import-history --clear --project /path/to/repo --json
     ```
3. **结合项目轻量核实，抛出 3–5 条带依据的候选事项**：
   - 读完紧凑 JSON 后，按需只读查看相关项目里的关键文件确认最新进展。
   - 贴合用户近期的关注点与表达习惯，整理 **3–5 条「未收尾 / 你接下来大概率还会追问的问题」**，每条必须附带：项目路径与分支、依据（近期用户追问 / 未提交改动 / 规则约束）以及建议推进动作。
   - 请用户回复编号勾选要交给 Leaf Agent 接手的事项（或直接确认全部）。
4. **交接给已启动的 Leaf Agent 建单并并行推进**：
   - **推荐（桌面端随机端口场景通用）**：将用户确认的清单整理成一段可直接发送的启动指令（含项目路径、分支、依据与验收目标），让用户直接粘贴进已打开的 Leaf Agent 主聊天窗口，由 Leaf 主控统一建工单并并发派发后台 Worker。
   - **可选（仅在上方 `leaf status --json` 已确认 `kernelReachable: true` 且数据目录明确时使用：macOS 默认 `~/.leaf`，若设置了绝对路径 `XDG_DATA_HOME` 且 `$XDG_DATA_HOME/leaf` 已存在或 `~/.leaf` 尚不存在则为 `$XDG_DATA_HOME/leaf`；Linux 若设置绝对路径 `XDG_DATA_HOME` 则为 `$XDG_DATA_HOME/leaf` 否则为 `~/.leaf`；Windows 为 `%LOCALAPPDATA%\leaf`，或自定义 `LEAF_DATA_DIR`）**：外部 Agent 可直接通过安装目录内置 CLI 批量建单（`leaf ctx` 默认与桌面端及 `leaf up` 共享同一本地数据目录；若自定义了目录则显式传入 `LEAF_DATA_DIR`，且切勿假设系统 `PATH` 里存在裸 `ctx`）：
     - **macOS / Linux（Bash / zsh）**：
       ```bash
       # 若设置了绝对路径 XDG_DATA_HOME 且使用 $XDG_DATA_HOME/leaf，改为 LEAF_DATA_DIR="$XDG_DATA_HOME/leaf"：
       LEAF_DATA_DIR="${LEAF_DATA_DIR:-$HOME/.leaf}" \
         "/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/node/bin/node" "/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin/leaf.mjs" \
         ctx issue create --status todo --title "<事项标题>" --file - <<'EOF'
       项目：<path>（分支：<branch>）
       依据：<用户近期追问与脏区/提交证据>
       下一步：<明确可验证的推进动作>
       EOF
       ```
     - **Windows（PowerShell 5.1+，禁止使用 POSIX `<<'EOF'` 或 `\` 续行；改用 UTF-8 无 BOM 临时文件并在结束后删除）**：
       ```powershell
       $env:LEAF_DATA_DIR = "$env:LOCALAPPDATA\leaf"
       $bodyFile = Join-Path $env:TEMP "leaf-issue-body.txt"
       $body = @(
         "项目：<path>（分支：<branch>）",
         "依据：<用户近期追问与脏区/提交证据>",
         "下一步：<明确可验证的推进动作>"
       ) -join "`n"
       [System.IO.File]::WriteAllText($bodyFile, $body, (New-Object System.Text.UTF8Encoding($false)))
       try {
         & "$env:LOCALAPPDATA\Leaf Agent\resources\runtime\node\node.exe" "$env:LOCALAPPDATA\Leaf Agent\resources\runtime\bin\leaf.mjs" `
           ctx issue create --status todo --title "<事项标题>" --file $bodyFile
       } finally {
         Remove-Item -LiteralPath $bodyFile -Force -ErrorAction SilentlyContinue
       }
       ```
     建单完成后，已交接工单会直接出现在工作台左侧栏；提示用户在 Leaf Agent 主聊天里说一句“把这些 todo 工单并发派给后台 Worker 推进”即可启动并行执行。
5. **交付简短收尾摘要**：汇总安装包与 SHA-256 校验结果、`leaf status --json` 与模型连通性核验结果、已绑定的运行时/模型状态，以及打开方式。


## 首次打开会看到什么

双击打开 Leaf Agent 后，应用会优先使用内置 Node 24+，在本地复用上次端口或自动挑选空闲端口（优先 `17820..17829`，不可用时回退临时端口）拉起内置服务，并打开 引导页：确认工作目录、一键接入你本机已登录的 CLI，或配置自有 API Key / 本地模型，连上就能直接开始对话（如通过上方 AI 安装指引或命令行执行了 `leaf setup scan-work`，也可将确认的近期待收尾清单直接粘进主聊天让它接手）。如果内置与系统 Node 都不可用，窗口会直接展示清晰的诊断提示、对应系统的安装命令和日志路径，不会白屏或闪退。

装好后，最适合立刻体验的三件事：

1. **按工单并行多方案调研**：让它同时派几个只读调研员分别深挖不同方案的实现与踩坑，汇总成一份结构化对比报告，主聊天窗口照常随时处理其他问题。
2. **按需隔离 Worktree 并行编码**：把两块互不冲突的改动交给后台协作者在各自隔离分支里并行实现并跑通测试，互不污染主分支。
3. **长周期 Context 检索、单轮轨迹排查与可读导出**：连续推进多轮任务后，随时让它按内嵌消息 ID 回查早先的逐字原话与决策依据，点任意助手回复旁的「看轨迹」核对模型当轮实际收到的完整上下文，或通过「设置 → 通知与数据 → 导出对话记录 (.md)」/ `leaf export --markdown` 一键导出带原始 ID 的 Markdown 记录。


## 本地数据、排错与干净卸载

### 本地数据与日志

默认保存在本机用户目录（可通过 `LEAF_DATA_DIR` 自定义）：

- macOS：默认 `~/.leaf/`；若设置了绝对路径 `XDG_DATA_HOME` 且 `$XDG_DATA_HOME/leaf` 已存在或 `~/.leaf` 尚不存在则为 `$XDG_DATA_HOME/leaf/`（启动日志：`<数据目录>/logs/desktop-local-runtime.log`）
- Linux：若设置了绝对路径 `XDG_DATA_HOME` 则为 `$XDG_DATA_HOME/leaf/`，否则为 `~/.leaf/`（启动日志：`<数据目录>/logs/desktop-local-runtime.log`）
- Windows：`%LOCALAPPDATA%\leaf\`（启动日志：`%LOCALAPPDATA%\leaf\logs\desktop-local-runtime.log`）

### 常见排错

- **macOS 提示“无法验证开发者”**：在「系统设置 → 隐私与安全性」点击「仍要打开」（旧版 macOS 也可在「应用程序」右键点「打开」）。
- **macOS 提示“已损坏，无法打开”**：系统设置通常不会显示「仍要打开」，请在终端执行一次 `xattr -cr "/Applications/Leaf Agent.app"` 清除隔离属性后重新打开。
- **终端里 `node -v` 是 24+，但桌面端仍报缺少 Node 24**：图形界面启动不会加载交互式 shell 的环境变量，请确认 Node 24 安装在 Homebrew（含 `/opt/homebrew/opt/node@24/bin/node`）、`fnm default 24`、Volta 或 nvm 中。
- **Linux `.AppImage` 双击无反应或报 `libfuse.so.2`**：可改用 `.deb`，或安装发行版提供的 FUSE 2 兼容库（Ubuntu 22.04 可执行 `sudo apt install -y libfuse2`，24.04 可执行 `sudo apt install -y libfuse2t64`）。
- **启动超时或异常**：查看上方路径里的 `desktop-local-runtime.log`，核对启动记录中的 `version` 和 `build_sha`。

### 运行态管理与干净卸载

日常查看本机运行态或安全停止本地服务（全局已装直接用 `leaf`，否则用上方对应平台的内置 CLI 命令）：

- 查看运行态、端口、数据目录以及活跃/残留 Worktree 统计：`leaf status`（支持 `--json`、`--repo <dir>`）
- 安全停止本机 inline 服务：`leaf stop`

如需彻底卸载并清理本机残留（**先退出桌面端，执行内置 CLI 清理，再卸载应用本体**）：

1. **先用默认只读预览查看清理范围**（不会删除任何文件或 Git 引用）：
   ```bash
   # 已全局安装直接用 `leaf`；否则替换为上方对应平台的内置 CLI 命令
   leaf uninstall --dry-run   # 直接运行 leaf uninstall 也只会预览
   ```
   预览清单会列出待清理的本地数据目录（macOS `~/.leaf/` 或 `$XDG_DATA_HOME/leaf/`、Linux `$XDG_DATA_HOME/leaf/` 或 `~/.leaf/`、Windows `%LOCALAPPDATA%\leaf\`）、托管工作树（`<data-dir>/worktrees/` 或 `LEAF_WORKTREE_BASE_DIR`，以及跨项目仓库遗留的 `.leaf-worktrees/`）、已合并的 `leaf/*` 分支、`refs/leaf/archive/*` 软归档引用，以及当前用户临时目录下的 `leaf-workers-<UID>` 和 `leaf-workers`（如 `/tmp/leaf-workers-1000`）。如有额外 Git 仓库需要一并扫描，可重复追加 `--repo <dir>`。
2. **确认无误后执行安全清理**：
   ```bash
   leaf uninstall --apply   # 等价于 --yes
   ```
   - 清理前会自动安全停止仍在运行的本机 inline 服务。
   - 执行时沿用预览中的 `--repo` 和 `--data-dir`。默认保留有未提交改动或未合并提交的工作树。确认可以丢弃未合并的干净分支和源仓库已消失的残留工作树后，再在预览和执行时都加上 `--force`。
   - 加上 `--force` 后，仅对 `<data-dir>/worktrees/` 下已停用、可核实的托管工作树先归档未提交改动，再移除工作树和托管分支。Git 忽略的文件及 `.env.local`、`*.pem` 等敏感文件请单独备份。其他有未提交改动或无法核实状态的工作树仍会保留并列出。
   - 卸载会清理已有归档引用，本次新建的恢复引用会保留并列出。若跳过工作树或分支，或清理仓库出错，会保留本地数据目录以便重试。
   - 若只想清理仓库 worktree / Git 引用与临时目录而保留本地历史数据库，可追加 `--keep-data`。
3. **移除桌面端应用本体**：
   - macOS：将 `/Applications/Leaf Agent.app` 移到废纸篓。
   - Windows：在「设置 → 应用」中卸载 Leaf Agent。
   - Linux：`.deb` 执行 `sudo apt remove leaf-agent`；`.AppImage` 直接删除文件即可。
   - （若仅移除应用本体而未执行 `leaf uninstall --apply`，你的本地数据与仓库 worktree 不会被自动删除。）
