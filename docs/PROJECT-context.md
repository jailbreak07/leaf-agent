# 控制面与上下文专题 · 单写者状态、纯追加组装、Compact 与检索（L1）

返回 [项目全景地图](../PROJECT.md) · 本页覆盖：`C1` `state.db` 表簇 · `C2` 收件箱攒批与租约 · `C3` 冻结前缀与纯追加控制面 · `C4` Compact 交接 · `C5` 本地混合检索与休眠向量 · `C6` `32K` 引用展开与地图挂载

---

## C1 单写者 `state.db` 四大表簇与读写分界

所有持久化控制状态统一存放在单写者 SQLite `state.db`（WAL 模式，表结构定义于 [schema.ts](../packages/kernel/src/store/schema.ts)），搭配本地 CAS 文件目录：

| 表簇 | 核心数据表 | 职责与读写边界 |
| --- | --- | --- |
| **控制面主表** | `actors`、`idle_worker_archives`、`issues`、`issue_deps`、`owner_requests`、`owner_issue_state`、`issue_close_events`、`inbox`、`messages_meta`、`message_issue_refs`、`view_entries`、`actor_waits`、`actor_issues`、`deliverables*` | 记录 `root`/`worker` 身份、工单生命周期、待拍板请求、执行者消费进度（`inbox.drained_at`）与用户阅读进度（`owner_issue_state`）、当前会话上下文视图（`view_entries`）及交付物版本。 |
| **调度与幂等租约** | `turn_attempts`、`turn_attempt_inbox`、`turn_attempt_takes`、`boundary_batches`、`release_turn_outcomes`、`soon_batches`、`soon_load`、`engine_health`、`worktree_leases` | 支撑回合租约领取、崩溃恢复、自适应 `soon` 攒批、引擎熔断与托管 Git 工作树租约。 |
| **检索与诊断轨迹** | `issues_fts_v2`、`inbox_fts_v2`、`messages_meta_fts_v2`、`deliverables_fts_v3`、`search_edges`、`search_temporal`、休眠态 `context_embeddings`、`trace_index`、`trace_context_refs`、`trace_annotations` | 4 张 FTS5 全文虚表 + 确定性图边/时间边 + 休眠向量表 + `/traces` 回合输入输出索引与诊断标注。 |
| **计费与多机节点** | `api_spend`、`provider_spend_accounting`、`actor_spend_tombstones`、`nodes`、`node_pairing_tokens`、`node_credentials` | 记录按步/按回合 Token 与金额结算，以及远端节点配对凭据与心跳状态。 |

工单的 `assignee_id` 记录协调责任人，`lead_actor_id` 指向可空的本单会话。每次切换或解除绑定都会递增 `lead_epoch`，并在 `issue_session_events` 记录交接。内核通过 [issue-sessions.ts](../packages/kernel/src/protocol/handlers/issue-sessions.ts) 核对当前绑定、角色和回合，阻止前任的迟到输出改写正文或发给用户。

`ctx delegate` 支持 `Worker <-> Issue` 真 `M:N` 绑定：可为工单指定 `--lead`（直接推进，单个热会话可同时领衔多张工单）、`--candidate`（并行试稿）或 `--ephemeral`（一次性验证），也支持通过 `--assign` 将额外工单分派给已有热会话，或通过 `ctx issue merge` 合并重复工单。`actor_issue_sessions` 保存角色。前两者完成回合后空闲，保留原生会话标识和上下文视图，验证助手完成即退出。主控用 `ctx issue set <id> --lead <actorId|none>` 选定候选、交接（含未答原话原子移交）或解除绑定。

**读写铁律**：状态变更只能经 [packages/kernel](../packages/kernel) 协议处理器串行提交；只读投影与搜索查询走 [packages/store](../packages/store)；不直连数据库的受限子进程通过 [context-read.ts](../packages/kernel/src/protocol/context-read.ts) 只读代理查询，调用者身份由传输层绑定。

---

## C2 收件箱投递、自适应攒批与原子边界提交

一条消息从入库到消费经历三步闭环：
1. **入库与唤醒判定**：[inbox-post.ts](../packages/kernel/src/protocol/handlers/context-inbox/inbox-post.ts) 校验幂等键、收件人与工单绑定；[inbox-scheduling-and-wakeup.ts](../packages/kernel/src/protocol/handlers/context-inbox/inbox-scheduling-and-wakeup.ts) 按紧急度决定唤醒策略：
   - `--read now`：立即唤醒空闲目标（`root -> worker` 的 `--read interrupt` 可直接抢占运行中回合）；
   - `--return-read soon`（`worker -> root` 默认）：进入自适应攒批（2–16 条消息或 2–25 分钟窗口，默认 8 条 / 0 人在途静默 15 分钟兜底放行，波次收尾或高优消息提前排空），大幅压低多路并发时的主控唤醒税；
   - `--read next`：被动排队至下一次回合顺带读取（严禁对其挂 `ctx wait`，否则子助手一空闲会立即触发唤醒）。
2. **租约调度**：[coordinator.ts](../packages/kernel/src/scheduler/turn-scheduler/coordinator.ts) 分配回合租约，[timers.ts](../packages/kernel/src/scheduler/timers.ts) 与 [wait-tracker.ts](../packages/kernel/src/scheduler/wait-tracker.ts) 驱动定点自提醒与子助手崩溃/挂起兜底唤醒，[runner-loop.ts](../packages/runner/src/runner-loop.ts) 拉起实际执行。
3. **原子边界结算**：回合结束或步骤检查点统一调 [commit.ts](../packages/kernel/src/protocol/handlers/boundary/commit.ts)（`execBoundaryCommit`），在同一事务内原子写入出站消息、上下文视图条目、计费开销并标记本轮目标收件箱序号 `drained_at`。

---

## C3 冻结第 0 位系统头与纯追加控制面

回合提示词在 [prompt-assembly.ts](../packages/runner/src/harness-turn-settlement/prompt-assembly.ts)（`buildHarnessTurnPrompts`）组装，严格执行**只追加、不撤回、不中途改写 `system` 头**的前缀缓存友好契约：

| 阶段 | 组装内容与精确预算 | 跨执行壳关键差异 |
| --- | --- | --- |
| **新会话首轮 / Compact 后首轮** | [prompt-builder.ts](../packages/runner/src/prompt-builder.ts) 生成第 0 位静态 `<leaf-system-context>`（精简版 `root`/`worker` 角色模板 + 运行身份/写范围/交付目录 + `<user-profile>` 上限 **2,000 token** + 作用域置顶 `<memory>` 上限 **50 条 / 16,000 字符** + 按角色过滤的 `<skills>` 索引），绝不含当前时间戳等易变字符；随后追加 `<compact-handoff>`（若有）、完整 `<world>` 基线帧与本批收件箱消息 `<ch:...>`。 | [prefix-cache-freeze.test.ts](../test/ratchets/prefix-cache-freeze.test.ts) 棘轮机检锁死跨轮系统头字节 100% 一致。 |
| **会话续接回合** | [world-snapshot.ts](../packages/runner/src/world-snapshot.ts) 对比 `messages_meta` 中上一次已投递的共享快照，由 [world-delta.ts](../packages/runner/src/world-delta.ts) 生成尾部增量 `<world-delta>`（`<workers>` 按 `id` 增量 upsert / `<remove>`，其余变动区段整段替换，无变化则跳过，全空则发 `<world />`）。 | **外部 CLI 会话**最多每 **`BASELINE_INTERVAL = 12` 轮**强制刷新一次完整 `<world>` 基线（防止外部 CLI 内部滑动淘汰早期轮次丢失基准），且在捕获外部 CLI 原生压缩事件（`nativeCompaction`）后重注系统头与完整 `<world>`；**持久化受控 `oar-pi`（`controlledPi`）**完整保留历史，不按 12 轮重置，中途置顶记忆增删通过 [api-memory.ts](../packages/runner/src/api-memory.ts) 追加 `<memory-delta>`，待下次 Compact 才折入新系统头。 |
| **回合内普通工具步** | **零状态注入**。仅在满足 [step-inbox-drain.ts](../packages/runner/src/step-inbox-drain.ts) 条件有新到达抢占/紧急收件时才在工具边界排空新消息。 | 保证单回合数十步工具调用期间前缀连续命中缓存。 |

对进行中的工单，主控的 `<world>` 在 `<doing>` 上标出 `lead`，并保留该会话和未归档候选（即便空闲超过 30 分钟或已有 6 个近期助手仍可见）；热 `worker` 同样按 **2,000 token** 预算获得自身 `<world>` 与 `<active_peers>` 协作视图。`<world>` 与信封均隐藏原始 `ctx%` 数值，共享的用户背景与记忆按原有作用域加载，主控私有记忆不随交接转移。

对应验证：[api-pi-turn.test.ts](../packages/runner/test/api-pi-turn.test.ts) · [prefix-cache-freeze.test.ts](../test/ratchets/prefix-cache-freeze.test.ts)

---

## C4 Compact 上下文压缩交接与水位线提示

- **水位线触发**：续接回合根据设置页 `compactAtTokens`（默认 `300,000`，可配范围 `4,000–2,000,000`）在内部达到三档阈值时各注入一次无数字定性 `<sys kind="compact_hint">` 提醒（普通 / `urgency="high"` / `urgency="urgent"`，引导在自然断点从容交接，不在提示词中暴露原始 token/百分比数字）。
- **结构化交接**：执行者按 [skills/compact/SKILL.md](../skills/compact/SKILL.md) 调用 `ctx compact`（[context.ts](../packages/cli/src/ctx/commands/context.ts) → 内核 [handlers/context.ts](../packages/kernel/src/protocol/handlers/context.ts)），将**目标与红线、已淘汰死路（`SUPERSEDED — DO NOT FOLLOW` 与 `Why-Not`）、已核实锚点、在途任务及下一步**连同必须原样保留的关键原话条目（`keep`）落成新视图边界；下轮由 [compact-handoff.ts](../packages/runner/src/compact-handoff.ts) 装配为 `<compact-handoff>` 并紧接全新 `<world>` 实时快照。

对应验证：[compact-handoff-manifest.test.ts](../packages/runner/test/compact-handoff-manifest.test.ts)

---

## C5 本地混合检索与休眠向量底座

`ctx search` 与工作台 `Ctrl+K` 共享同一套检索底座：
1. **实时双写索引**：[search-index-writer.ts](../packages/kernel/src/store/search-index-writer.ts) 在写入工单、收件箱、消息与交付物时同步更新 4 张 SQLite FTS5 虚表及 [graph.ts](../packages/kernel/src/store/search-index/graph.ts) 引用关系边与时间边；工作区源码文件则走 [rg-search.ts](../packages/store/src/rg-search.ts)。
2. **默认线上排序（零外部请求）**：[fusion.ts](../packages/store/src/gateway-search/fusion.ts) 执行 **FTS5 词项召回 + BM25F 字段加权 + 确定性图关系与时间衰减重排**。命中摘要用于快速定位，核实精确上下文时再用 `ctx show <id>` 回读原始记录。
3. **休眠态 `context_embeddings`（严禁误删）**：
   - 写入侧 [context-embeddings-indexer.ts](../packages/kernel/src/store/context-embeddings-indexer.ts)（单写者增量 384 维 Int8 量化索引器）受 `LEAF_EMBEDDING_INDEXER_ENABLED` 门控，默认不运行；
   - 查询侧 [context-embeddings.ts](../packages/store/src/context-embeddings.ts) 与 [async-executor.ts](../packages/store/src/gateway-search/async-executor.ts)（内存紧凑 Int8 矩阵点积 + 400ms 超时无损回退文本路径）受 **`LEAF_SEARCH_DENSE_ENABLED=1`** 门控，且强制要求独立 **`LEAF_EMBEDDING_API_KEY`**（绝不静默借用主对话 `OPENAI_API_KEY` / `GEMINI_API_KEY`）。

对应验证：[search-ranking-and-graph.test.ts](../packages/store/test/search-ranking-and-graph.test.ts)

---

## C6 `32,000` Token 引用展开与 `PROJECT.md` 零税率挂载

- **一手原话直引（`![[...]]`）**：派工与交接优先用 `![[inbox:actor:seq]]`、`![[noteN#L1-L20]]` 直引原话，替代人工转述失真。本地与远端派发共用唯一展开器 [packages/store/src/embed.ts](../packages/store/src/embed.ts)（跳过代码块，单回合总展开预算硬顶 **`EMBED_MAX_TOKENS = 32_000`** 估算 token，自动去重、防环，并由 [embed-resolver.ts](../packages/store/src/embed-resolver.ts) 校验收件人作用域可见性）。
- **`PROJECT.md` 按需挂载三原则**（实测 Codex CLI 与内置 `oar-pi` 首轮自动读取 `PROJECT.md` 均为 **0 次**，无常驻 Token 税）：
  1. **同仓局部任务**：派工 brief 直接写明目标与对应 L1 节号（如“先读 `docs/PROJECT-workbench.md` 的 P3–P4”），子助手只读一节（约 2K–3K tokens）即可直达源码；
  2. **跨模块/产品/README/官网任务**：让子助手先读根目录 `PROJECT.md`（L0 全景，约 3K tokens），彻底对齐产品主张、前后台红线与真实能力账本后再动手；
  3. **跨目录或远端 `remote-cas` 节点**：远端节点无宿主机本地文件系统路径与本地 `ctx` 套接字（见 [inbox-payload-routing.ts](../packages/node/src/node-turn-routing/inbox-payload-routing.ts)），若目标工作区不含本仓库检出，须在派发侧通过可见 `![[note...]]` 切片或随 brief 传入所需段落。
