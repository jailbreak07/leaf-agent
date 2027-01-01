# 任务执行专题 · 7 家 CLI 驱动、受控 `oar-pi`、沙盒与多机节点（L1）

返回 [项目全景地图](../PROJECT.md) · 本页覆盖：`E1` `root + worker` 派工 · `E2` 7 家 CLI 能力矩阵 · `E3` 受控 `oar-pi` vs 远端单轮 API · `E4` 工作树/沙盒/进程树 · `E5` 多机 CAS 节点

---

## E1 扁平 `root + worker` 拓扑与派工契约

内核角色校验（[actors/upsert.ts](../packages/kernel/src/protocol/handlers/actors/upsert.ts)）锁死全系统仅存在两种执行角色：**`root`**（拥有用户沟通权、子助手编排权与结果验收权）与 **`worker`**（异步执行调研、编码、验证或制作交付物）。普通助手通过 `ctx post --to parent` 回报。只有本单当前的 `lead` 还能用 `ctx issue say <id> --to user` 直接回复本单，并用 `ctx issue set <id> --replace-body` 更新本单正文。

- **协作 CLI `ctx` 14 个核心动词**（[oss-boundary.ts](../packages/cli/src/ctx/oss-boundary.ts)）：只读检视 `show`、`status`、`ps`、`log`、`search`；消息与工单 `post`、`inbox`、`wait`、`issue`、`note`、`compact`、`cancel`；主控编排 `delegate`、`actor`（另含 1 个可选运维调试动词 `sql`）。
- **派工与执行主链路**：[delegate-command.ts](../packages/cli/src/ctx/commands/work/delegate-command.ts) 解析工作目录、可选托管工作树与模型参数并创建 `worker` → [harness-turn-goal.ts](../packages/runner/src/harness-turn-goal.ts) 聚合收件箱批次 → [harness-turn-runner.ts](../packages/runner/src/harness-turn-runner.ts) 选择 CLI 或 API 路径执行回合。

---

## E2 7 家本机编程 CLI 能力矩阵与非执行发现源

全部 7 家现役本机编程 CLI 均经 [provider-descriptors.ts](../packages/platform/src/provider-descriptors.ts) 声明元数据、由 [cli-auth-parser.ts](../packages/node/src/scan/local-probes/cli-auth-parser.ts) 只读探测登录态，并通过 [oar-drivers.ts](../packages/harness/src/oar/oar-drivers.ts)（对接 `@botiverse/oar`）与 [open-session.ts](../packages/harness/src/oar/external-bridge/open-session.ts) 驱动：

| 运行时 ID | 底层协议 / 驱动 | 登录探测命令 | Fork | Steer | 原生沙盒 | 关键隔离机制与协议约束（[session-options.ts](../packages/harness/src/oar/external-bridge/session-options.ts)） |
| --- | --- | --- | --- | --- | --- | --- |
| `claude` | `oar-claude`（持久 `stream-json`） | `claude auth status --json` | 支持 | `native` | 靠 `--permission-mode` / `execd` | `read_only` 切白名单只读工具或 `plan` 模式；多账号同步隔离 `.claude/.credentials.json`。 |
| `codex` | `oar-codex`（持久 `app-server`） | `codex login status` | 支持 | `native` | 支持（三档） | `workspace-write` 下挂载 `ctx` 套接字时自动放行本地 Unix socket 与可写根，防 seccomp 误拦 `AF_UNIX`；支持历史会话入库。 |
| `agy` | `oar-agy`（ACP；默认内建驱动） | `agy models`（禁自更新） | 不支持 | `prompt_concurrent` | 靠 `execd` | [agy-home-policy.ts](../packages/harness/src/spawner/agy-home-policy.ts) 单向复制 3 个 OAuth 文件至 `<dataDir>/agy-homes/` 并写入 `<=10` 行内置冲突覆盖规则；**硬拦截 `mcpServerCredentials`**（防明文落入 agy 本地 SQLite）。 |
| `opencode` | `oar-opencode`（ACP） | `opencode auth list` | 支持 | `prompt_concurrent` | 靠 `execd` | 按账号隔离 `OPENCODE_CONFIG_DIR`，设置 `attribution: 'nested'`。 |
| `devin` | `oar-devin`（ACP） | `devin auth status` | 不支持 | `prompt_concurrent` | 靠 `execd` | **强制注入 `--process-model in-process`**，防止子任务逃逸到宿主机共享守护进程；沙盒下按需复制 `credentials.toml`。 |
| `kimi` | `oar-kimi`（ACP，`kimi` / `kimi-code`） | `kimi provider list --json` | 不支持 | `prompt_concurrent` | 靠 `execd` | 独立隔离 `KIMI_CODE_HOME`，拦截 `mcpServerCredentials`。 |
| `pi` | `oar-pi`（独立 RPC 子进程） | `pi --list-models` | 不支持 | `native` | 靠 `execd` | 既支持用户本机外置 `pi` CLI，也作为下方 E3 内置受控 API 执行底座。 |

**两项高频边界**：
1. **`Cursor` 绝非执行 CLI**：`provider-descriptors.ts` 明确标记 `kind: 'desktop_app'`，仅在 `history-takeover` 盘点时只读扫描 `~/.cursor/projects` 提问摘要与 `.cursorrules`；本地执行与远端路由（[runtime-resolution.ts](../packages/cli/src/remote-cas-turn-executor/runtime-resolution.ts)）均直接拦截拒绝。`gemini` 仅保留旧描述符兼容，不在 7 家扫描与内建 OAR 绑定之列。
2. **原生仓库规则零重复注入**：`codex`/`opencode`/`agy` 原生读取工作区 `AGENTS.md`，`claude` 原生读取 `CLAUDE.md`，并原样继承开发者登录 Shell 环境（`XDG_*`、`CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`CARGO_*` 等）；Leaf 的 `<leaf-system-context>` 绝不二次读取拼接仓库规则文件。

---

## E3 本地受控 `oar-pi` 代理链 vs 远端单轮无工具 API

- **本地 API Key 与离线模型（100% 统一走受控 `oar-pi`）**：设置页配置的官方三槽（OpenAI / Anthropic / Gemini）、兼容预设（DeepSeek / DashScope / 智谱 / Moonshot / 火山引擎 / Custom BaseURL）以及本地 Ollama / LM Studio，统一由 [provider-turn.ts](../packages/runner/src/provider-turn.ts) 转入 [api-pi-turn.ts](../packages/runner/src/api-pi-turn.ts)（`runBundledPiTurn`）：
  1. **宿主受控代理**：[controlled-provider-proxy.ts](../packages/runner/src/controlled-provider-proxy.ts) 在本地临时 Unix socket（Windows 为回环端口）启动代理，统一承接多 Key `429` 自动轮换（[key-pool.ts](../packages/runner/src/pi-core/key-pool.ts)）、SSRF 地址校验、按步费用实时落库（`spendItems`）以及 `/traces` 原始请求体捕获；
  2. **零密钥泄露子进程环境**：`execd` 在隔离租赁目录生成 `0600` 临时 `.leaf-pi/{models,settings,auth}.json`，子进程只拿到指向宿主受控代理的本轮临时凭据，不接触真实供应商 API Key；
  3. **内置 Pi RPC 循环**：[bundled-pi.ts](../packages/harness/src/oar/bundled-pi.ts) 拉起内置 `@earendil-works/pi-coding-agent`（强制 `projectTrusted: false`、`allowProjectPackageInstall: false`），无外部 `execd` 时自动拉起 [bundled-pi-execd.ts](../packages/runner/src/bundled-pi-execd.ts)。
- **远端节点 API 驱动（刻意保留单轮无工具）**：
  [remote-api-runtime-driver.ts](../packages/cli/src/remote-api-runtime-driver.ts) 仅执行单次 `provider.generate`（`tools: []`、无会话续接，模型返回工具调用即报错）。多步工具回合始终归属桌面/主机侧 Runner 结算。

对应验证：[api-pi-turn.test.ts](../packages/runner/test/api-pi-turn.test.ts)

---

## E4 Git 工作树隔离、OS 沙盒与进程树回收的三层分界

| 隔离维度 | 真实控制点 | 行为边界 |
| --- | --- | --- |
| **Git 分支与文件树隔离** | [provision.ts](../packages/cli/src/ctx/worktree-lifecycle/provision.ts) · [git-create.ts](../packages/execd/src/worktree/git-create.ts) · [cleanup.ts](../packages/cli/src/ctx/worktree-lifecycle/cleanup.ts) | 所有托管工作树统一建在 `<dataDir>`（或显式 `LEAF_WORKTREE_BASE_DIR`）下，基于目标仓**已提交 `HEAD`** 切出独立分支（未提交脏改动不会自动带入），严禁在用户仓库旁私建 `.leaf-worktrees`。 |
| **文件系统与网络沙盒** | [sandbox/driver.ts](../packages/execd/src/sandbox/driver.ts) · [write-scope/evaluator.ts](../packages/platform/src/write-scope/evaluator.ts) | 任务可选 `read_only` / `workspace_write` / `full_access`，**本地默认 `full_access`**；显式设置 `LEAF_SANDBOX_MODE=strict` 时启用 OS 级严格沙盒（Linux `bwrap` / macOS Seatbelt，缺后端时 fail-closed 拒绝裸跑）。 |
| **控制面操作权限** | [worker-proxy-policy.ts](../packages/execd/src/capability/worker-proxy-policy.ts) · [ctx-proxy.ts](../packages/execd/src/capability/ctx-proxy.ts) | 子助手经受控代理访问 `ctx`，按自身身份与回合租约拦截越权操作（如禁止向 `user` 发待拍板请求或篡改他人持有的主单）。 |
| **子进程树无残留回收** | [crates/leaf-proc/src/lib.rs](../crates/leaf-proc/src/lib.rs) | 回合结束、超时或触发全局急停时，通过 POSIX 进程组信号与 Windows Job Objects 连根回收孙代进程树。 |

对应验证：[ctx-worktree-scope-and-binding.test.ts](../packages/cli/test/ctx-worktree-scope-and-binding.test.ts) · [worker-ctx-proxy-and-ro.test.ts](../packages/execd/test/worker-ctx-proxy-and-ro.test.ts) · 安全白皮书 [.github/SECURITY.md](../.github/SECURITY.md)

---

## E5 多机节点 `WS /ws/node` 与 CAS 工作区同步

配对与使用指南见 [multi-node.zh.md](multi-node.zh.md)。多机执行无需在子节点暴露公网入站端口：
1. **出站长连与鉴权**：子节点执行 `leaf node setup` / `leaf node up` 后主动连向主机 `WS /ws/node`（配对口令换取节点凭据，`LeafSig` 签名鉴权）。
2. **CAS 增量同步**：派发前由 [remote-cas-prep.ts](../packages/node/src/turn-runtime/dispatch/remote-cas-prep.ts)、[git-sync.ts](../packages/node/src/git-sync.ts) 与 [remote-cas-workspace.ts](../packages/node/src/remote-cas-workspace.ts) 按 SHA-256 差量同步工作区文件并展开可见引用。
3. **租约围栏与回执**：[execute-dispatch.ts](../packages/node/src/turn-runtime/dispatch/execute-dispatch.ts) 与 [fencing-and-queries.ts](../packages/node/src/turn-runtime/leases/fencing-and-queries.ts) 通过租约代次（fencing）防止断线重连后旧执行结果覆盖新状态；远端生成的交付物按协议同步回主机交付目录。

对应验证：[remote-cas-dispatch-and-routing.test.ts](../packages/gateway/test/remote-cas-dispatch-and-routing.test.ts) · [remote-cas-reconnect-ack.test.ts](../packages/gateway/test/remote-cas-reconnect-ack.test.ts) · [remote-cas-sync-and-deliverables.test.ts](../packages/cli/test/remote-cas-sync-and-deliverables.test.ts)
