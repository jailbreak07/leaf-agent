# Console 与 Gateway 同步契约

`console-sync.schema.json` 使用 JSON Schema Draft 2020-12。安装仓库根目录和 `apps/console` 的锁定依赖后，在 `apps/console` 运行 `npx vitest run test/l2/contract-fixtures.test.ts`。L2 从根目录加载 Ajv 8，校验四份夹具以及隔离 Gateway 返回的 `GET /api/bootstrap` 和 `GET /api/sync?since=0`。遇到未声明字段时，测试会报告对象路径和字段名。

## 夹具

- `fixtures/bootstrap.sample.json` 包含角色、工单及依赖、交付物、回执、最近消息和界面偏好。
- `fixtures/sync-actions.sample.json` 用 `SyncSample` 包装四类实体的增删、重复与乱序动作、写入回应和 HTTP 410、SSE 重置样例。
- `fixtures/live-events.sample.json` 覆盖六种实时事件及空闲状态。
- `fixtures/expired-tool-record.json` 给出工具记录过期后的占位响应。

## 协议核对表

| 编号 | 契约项 | 关键约束 |
| --- | --- | --- |
| P0-1 | `SyncAction` | `entityType` 限于 `issue`、`issueDep`、`actor`、`message`。`op` 限于 `upsert`、`delete`。内部事件以 `entityId` 带 `internal:` 前缀、`payload` 为 `null` 的消息删除动作推进游标。 |
| P0-2 | `BootstrapResponse` | 首屏包含角色、工单摘要、依赖和最近消息。工单摘要使用驼峰字段名，`bodyPreview` 最多 80 个字符。首屏消息含 `seq`，增量消息可省略。定时器页面单独请求 `/api/timers`。 |
| P0-3 | `SyncResponse`、`ResetError`、`SseResetEvent` | 首屏和增量都返回 `epoch` 和 `dbEpoch`。游标失效时，增量请求返回 HTTP 410 和 `reset_required`。 |
| P0-4 | `MutationResponse` | 写入后返回 `seq`，相关同步动作可回传请求的 `clientMutationId`。 |
| P0-5 | `WireReceipt` | 消息和工单摘要的回执可随同步动作更新。尚未唤醒或读取时可省略 `wokenAt`、`readAt`。 |
| P1-1 | `LiveEvent` | `event: live` 不推进同步游标。 |
| 兼容 | `ExpiredToolRecord` | `GET /api/record/toolN` 在记录过期后返回 HTTP 200 和 `expired: true`。 |
