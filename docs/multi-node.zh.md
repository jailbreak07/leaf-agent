# 多机协同节点：配对、`leaf node connect` 与远程执行指南

**[English](./multi-node.en.md)** · **简体中文** · [返回 README](../README.md) · [快速上手与排障](./quickstart.zh.md)

通过局域网或加密组网（如 Tailscale / WireGuard），你可以把多台 macOS、Linux 或 Windows 电脑接入同一个 Leaf Agent 主控工作台，实现跨机器并发派活与隔离 Worktree 远程执行。

---

## 1. 架构与安全模型

Leaf Agent 遵循 **`1 台物理机 = 1 个执行节点（Execution Node）`** 的极简拓扑：

```text
主机 / 控制面（电脑 A）                               子执行节点（电脑 B）
┌──────────────────────────────────────┐             ┌──────────────────────────────────────────┐
│ Leaf Gateway (HTTP + /ws/node + CAS) │ ◄── WS(S) ──│ leaf node connect (--mode remote-cas)    │
│ Kernel + SQLite (state.db)           │ ◄── HTTPS ──│ Ed25519 LeafSig (0600 节点身份文件)       │
│ Web Console / 桌面端工作台            │             │ 本机已登录 CLI / 本地模型                 │
└──────────────────────────────────────┘             └──────────────────────────────────────────┘
```

- **子节点纯出站长连接**：子节点主动向主机的 `/ws/node` 与内容寻址存储（CAS）接口发起出站连接，子节点无需开放任何入站端口或配置 SSH 免密登录。
- **Ed25519 `LeafSig` 签名认证**：配对时子节点在本地生成 **Ed25519** 密钥对，仅用一次性配对码向主机注册公钥（`POST /api/nodes/pair/exchange`），私钥以严格 `0600` 权限落盘于 `<data-dir>/remote-node-identity.json`（拒绝软链接、硬链接与非属主读写），永不离开子节点本机。
- **零共享盘代码与产物同步（`remote-cas`）**：无需挂载 NFS/SMB 共享目录，Git 工作树、未提交补丁及 `deliverables/<issueId>/` 交付物通过 SHA-256 去重 CAS 块自动同步与校验。

---

## 2. 三步接入第二台电脑

### 第一步：在主机（电脑 A）开启带认证的局域网接入

默认情况下 Leaf 仅绑定 `127.0.0.1` 回环地址。接入其他设备前，需在主机启用认证并放开局域网/组网监听：

- **方式 A — 桌面端 / Web 控制台可视化开启**：
  1. 打开 **「设置 → 节点与工具 → 多机节点 → 管理」**；
  2. 设置局域网访问口令（**至少 16 位字符**）并点击 **「开启局域网配对」**；
  3. 按提示重启应用。配置会持久化写入 `<data-dir>` 下的 `desktop-lan-bind.json` 与 `desktop-lan-auth-passphrase`，重启后自动监听 `0.0.0.0` 并强制启用口令鉴权。
  *（在主机终端也可通过 `leaf settings lan` 查看当前网络暴露状态，或用 `leaf settings lan off` 一键关闭局域网监听。）*

- **方式 B — 无头服务器命令行（`leaf up --mode server`）**：
  ```bash
  export LEAF_AUTH_PASSPHRASE="请替换为至少16位字符的高强度访问口令"
  export LEAF_REQUIRE_AUTH=1
  leaf up --mode server --host 0.0.0.0 --port 3140
  ```

---

### 第二步：在主机（电脑 A）签发一次性配对码

- **界面签发**：在主机 **「设置 → 节点与工具 → 多机节点 → 管理」** 点击 **「配对新设备（生成配对码）」**。界面会自动识别本机私有局域网 IP（`192.168.x.x` / `10.x.x.x` / `172.16..31.x.x`）或 Tailscale/CGNAT 组网地址（`100.64.0.0/10`），拦截误导性的 `127.0.0.1` 地址，并展示实时倒计时。
- **命令行签发**：
  ```bash
  # 在主机本机运行会自动识别当前 Gateway 地址与已保存的局域网口令：
  leaf node pair-code --label "my-macbook"

  # 或显式指定地址、有效期（毫秒）与 JSON 输出：
  leaf node pair-code --url http://192.168.1.20:3140 --label "my-macbook" --ttl-ms 600000 --json
  ```

---

### 第三步：在子节点（电脑 B）自检、配对并保持在线

> 若电脑 B 只装了 Leaf 桌面端（未装全局 `leaf` CLI），既可直接在桌面端 **「设置 → 节点与工具 → 多机节点 → 管理 → 作为子节点加入另一台电脑」** 填入主机地址与配对码，也可按 [快速上手指南 §1](./quickstart.zh.md#1-选择你的启动方式) 调用应用安装目录内置的 `leaf.mjs`。

1. **在电脑 B 发现并配置受支持的本地运行时**：
   ```bash
   # 仅检查 CLI 与本地模型就绪状态并写入 0600 <data-dir>/node-capabilities.json（不读取任何密钥内容）
   leaf node scan --write

   # 生成并应用节点默认模型运行时策略（自动同步至 settings.json）
   leaf node setup --apply

   # 核验节点运行时就绪状态（退出码 0 表示就绪；配对前 localNode=stopped cloud=disabled 属正常状态，无需在子节点启动 leaf up）
   leaf node doctor
   ```

2. **用一次性配对码完成配对（`leaf node pair`）**：
   ```bash
   leaf node pair --url http://192.168.1.20:3140 --code "<一次性配对码>" --label "my-macbook"

   # 或从 0600 文件读取配对码（避免留在 Shell 历史中）：
   leaf node pair --url http://192.168.1.20:3140 --code-file ./pair-code.txt --label "my-macbook"
   ```
   成功后会在电脑 B 生成 `0600` 权限的 `<data-dir>/remote-node-identity.json`（包含 `nodeId`、`credentialId`、`wsUrl` 与 Ed25519 密钥对）。其中 `--label` 是便于识别的设备显示标签，而 `nodeId` 默认取子节点主机名（也可在配对时传 `--node-id <id>` 显式指定）。

3. **启动执行节点长连接（`leaf node connect`）**：
   只要已存在配对好的 `remote-node-identity.json`，直接运行 `leaf node connect` 即可自动进入 `--mode remote-cas` 并连接主机：
   ```bash
   leaf node connect
   ```

   常用可选参数示例：
   ```bash
   # 显式声明各运行时并发槽位、自定义能力标签与 SIGTERM 优雅排空窗口（默认 15000ms）：
   leaf node connect \
     --agent codex:2 \
     --agent claude:2 \
     --capability gpu-cuda \
     --capability docker-builder \
     --drain-ms 15000
   ```
   - **断线重连与 `<2s` 能力热同步**：网络抖动或主机重启时，`leaf node connect` 会按指数退避自动重连（仅在凭据被吊销 `credential_revoked` 时快速退出），并实时监听 `<data-dir>/node-capabilities.json`，新增 CLI 或能力变更会在 2 秒内热推送至主机。
   - **与电脑 B 桌面端安全共存（SQLite 独占锁自动让位）**：如果电脑 B 同时开着 Leaf 桌面端，在同一 `<data-dir>` 下运行 `leaf node connect` 不会发生“双端互踢重连风暴”——CLI 进程会通过崩溃自释放的 SQLite 独占锁（`node-<hash>.cli.lock`）优先接管连接，桌面端后台 Sidecar 自动让出连接槽位并在界面展示接管状态。

---

## 3. 跨设备派发任务与能力路由

### 自动开启调度策略（`runtimePolicy.nodeDispatch`）

- 纯单机使用时，`runtimePolicy.nodeDispatch.mode` 默认保持未开启（`"off"`），避免任何额外调度等待开销。
- 一旦开启局域网配对或完成首个远程节点配对（且操作者未在 `policy.json` 中手动锁死其他值），主机自动将 `runtimePolicy.nodeDispatch.mode` 切换为 `"canary"`。
- 可在主机通过 `leaf policy` 查看或调整调度模式（**注意**：`leaf policy set` 需要先启动本机 Leaf 服务——桌面端或 `leaf up`——使 `kernel.sock` 处于运行状态，离线执行会返回退出码 `1`）：
  ```bash
  leaf policy get --json
  leaf policy set runtimePolicy.nodeDispatch.mode '"canary"'
  ```

### 按节点 ID / 标签（`--node`）或能力标签（`--cap`）定向派活

在主机派发后台 Worker 时（或在主聊天中交代把任务派到指定配对电脑），可通过 `--node` 指定目标节点，或通过 `--cap` 按硬件/系统标签匹配在线节点。`--node <target>` 会优先精确匹配 `nodeId`；在 `main` / `v0.1.7+` 中未命中时会回退匹配唯一对应的已配对设备标签（`--label`）（在 `v0.1.6` 发行版或多台设备同名标签冲突时，请先用 `leaf node list` 查看精确 `nodeId` 后传入）：

```bash
# 定向派发到指定节点（可填精确 nodeId 或唯一的 --label 设备标签），并通过 CAS 自动同步隔离 Git Worktree：
leaf ctx delegate codex "在 macOS 上跑通文件系统集成测试并提交修复" \
  --issue I101 --node my-macbook --worktree

# 按能力标签自动路由到具备对应标签的在线节点（支持逗号分隔或重复传 --cap）：
leaf ctx delegate claude "验证 CUDA 算子编译与吞吐基准" \
  --issue I102 --cap gpu-cuda,docker-builder
```

---

## 4. 节点管理与自检退出码速查

### 主机侧管理命令

```bash
# 查看所有已配对节点的在线状态、凭据状态、系统架构与版本号
leaf node list
leaf node list --json

# 吊销指定节点凭据（立即断开其活跃 WebSocket 连接，并取消该节点上的在途任务）
leaf node revoke <nodeId> --reason "设备退役重装"
```

### 子节点 `leaf node doctor` 退出码对照表

与顶层 `leaf doctor`（退出码 `0` / `1` / `2`）不同，`leaf node doctor` 提供面向守护进程编排的细粒度退出码：

```bash
# 默认零付费模型调用：
leaf node doctor --json

# 显式发起一次真实推理冒烟校验（可指定超时毫秒数）：
leaf node doctor --verify-inference --timeout-ms 15000 --json
```

| 退出码 | 状态常量 | 含义与处理动作 |
| --- | --- | --- |
| `0` | `OK` | 节点默认运行时已配置就绪（未加 `--verify-inference` 时为 `configured_unverified`） |
| `2` | *（参数错误）* | 未知选项或缺少必填参数值 |
| `10` | `USER_ACTION_REQUIRED` | 尚未应用节点默认运行时策略或 `planId` 已过期 — 执行 `leaf node setup --apply` |
| `11` | `NO_SUPPORTED_RUNTIME` | 本机未发现受支持的编程 CLI 或本地模型服务 |
| `12` | `AUTH_OR_CONFIG_REQUIRED` | 已找到 CLI 但尚未登录 — 使用对应官方 CLI 登录后重跑 `leaf node setup --apply` |
| `13` | `RUNTIME_UNAVAILABLE` | 已配置的运行时不可达，或 `--verify-inference` 推理自检失败 |
| `14` | `VERIFY_TIMEOUT` | `--verify-inference` 超过 `--timeout-ms` 时限 |
| `20` | `INTERNAL_ERROR` | 本地策略存储文件损坏或未预期内部错误 |

---

## 5. 多机常见故障排查

- **连接报 `signature_mismatch` 或 `clock_skew`**：  
  `LeafSig` 握手包含防重放时间戳校验。请开启主机与子节点的系统自动对时（NTP），确保两机时钟一致。
- **连接报 `credential_revoked`**：  
  该节点凭据已在主机侧吊销。在主机重新运行 `leaf node pair-code`，并在子节点执行 `leaf node pair --url <主机地址> --code <新配对码>` 重新写入身份文件即可。
- **报 `Insecure --code-file` / `Insecure --private-key-file`（如 `mode 0644`）**：  
  所有密钥/配对码文件及 `remote-node-identity.json` 均强制校验非软硬链接与严格属主权限，执行 `chmod 600 <文件路径>` 即可修复。
- **执行 `leaf node list` 或 `leaf node pair-code` 返回 `HTTP 401`**：  
  开启局域网口令认证后，若在非主机默认 `<data-dir>` 环境调用管理命令，请传入 `--passphrase <口令>`（或设置环境变量 `LEAF_AUTH_PASSPHRASE`）。
- **带 `--cap` 的远程任务报 `remote_cas_capability_config_missing`**：  
  目标子节点尚未生成 `<data-dir>/node-capabilities.json`，在该子节点执行一次 `leaf node scan --write` 即可自动热加载生效。
