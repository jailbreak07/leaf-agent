---
name: trace-xray
description: 按证据复盘 Leaf Agent 的 Context 与执行轨迹，并写入可核验的诊断标注。
---

# Context 与轨迹解剖

这是一项按需审计技能。先读真实轨迹，再下结论。不要凭模型常识、摘要或界面猜测病灶。

## 诊断闭环

1. **拉取原文**
   - 开启 Gateway 鉴权时，本机回环请求 `/api/traces/*` 需附带 `X-Leaf-Root-Token: $LEAF_ROOT_TOKEN`（严禁打印或写入日志）。
   - 从本地 `GET /api/traces/overview`（可按 `issueId`/`actorId`/`cursor`/`limit` 过滤）找到目标工单、Actor 与消息。
   - 用 `GET /api/traces/actors/:actorId?full=1`（或 `?summary=0`，默认 20 条、上限 50 条；未带该参数时默认仅返回摘要头 `TraceTurnHeader[]`，不含 `manifest`、`memories.excluded`、`embeds[].stats`）或 `GET /api/traces/turns/:messageId` 读取完整 `TurnContextManifest`。
   - 同时读取对应的上游 `inbox` 原话、派单者原文和工具步骤。记录每条证据的 `message_id`、步骤序号或 CAS 引用。
2. **逐项核对**
   - 转述丢约束。上游原话有明确要求，实收 `embeds`、`historyAndTools` 或系统提示词没有对应内容。
   - 作用域误挡。`memories.excluded`（CLI 续跑回合同时核对 `inheritedMemories.excluded`）的精确原因与当前 Actor scope 不一致，或应注入记忆被预算错误排除。
   - 引用未展开或截断。`embeds[].stats` 显示解析失败、预算截断，或发出原文和展开后实收不一致。
   - 无效窗口肥胖。重复历史、工具输出或系统块占用窗口，且能在原文中指出重复来源和字符量。
3. **写入标注**
   - 只有在原文出现可复核证据时才标注。没有证据就写“未发现实锤”，不要凑标签。
   - 写入前可用 `GET /api/traces/annotations?messageId=<id>` 检查已有标注；调用 `POST /api/traces/annotations`，提交 `actor_id`、`message_id`、`section`、`severity`、`tag`、`summary` 与 `evidence_refs`（可选 `issue_id`，仅当该回合的 `turn.issueIds` 包含该工单时传入；非工单绑定回合须省略或传 `null`，否则会返回 `INVALID_PARAMS: Issue does not belong to this turn`；省略/`null` 时单工单回合会自动回填、其余存 `null`）。
   - `section` 只能使用 `system`、`memory`、`handoff`、`world`、`embed`、`history`、`thinking`、`tool` 或 `turn`。
   - `severity` 只能使用 `risk`、`warn` 或 `info`。`created_by` 使用 `trace-xray`。
4. **返回审阅入口**
   - 返回 `/traces?issue=<issue-id>`，让用户沿着标注展开原文核验。
   - 说明已核对的回合、证据引用、结论和仍缺少的输入。不要把推测写成因果关系。

## 证据记录格式

- `evidence_refs` 使用稳定引用，例如 `message:<id>#request:1:memory:excluded:2`、`message:<id>#request:1:embed:3`、`message:<id>#request:1:step:4`。
- 摘要只描述看到的事实。原文需要用户判断时保留短引文并附引用位置。
- 诊断跨 Actor 时，分别核对父 Actor 的派单原话与子 Actor 的实收输入，不能只看父级摘要。
- `published` 导出适合分享。因果判断优先使用本地完整轨迹，避免脱敏过程隐藏证据。

## 安全与边界

- 不访问生产数据库、正式 Socket、凭据目录或外部网络。
- 不修改系统提示词、唤醒规则、状态机或回合数据。只读轨迹并写结构化标注。
- 第三方 CLI 的内部请求若没有 Leaf 事件或 CAS 记录，明确写“不可见”，不要虚构请求内容。
- 标注前检查是否已有同一 `message_id`、`section`、`tag` 和证据引用，避免重复标记。
