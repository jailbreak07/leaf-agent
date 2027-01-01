# 工作台专题 · 产品表面、左栏投影、交付物桥与消息通道（L1）

返回 [项目全景地图](../PROJECT.md) · 本页覆盖：`P1` 界面路由 · `P2` 三路回复协议 · `P3` 左栏待处理投影 · `P4` 交付物与 `leafBridge` · `P5` 搜索/导入/导出 · `P6` 飞书与钉钉

---

## P1 工作台全部路由与核心交互表面

`apps/console` 是浏览器与 Tauri 桌面端共用的唯一前端（React 19 + Vite + Tailwind v4，界面语言为简体中文）。URL 路由由 [app-route.ts](../apps/console/src/core/state/app-route.ts) 统一解析，顶层骨架由 [App.tsx](../apps/console/src/app/App.tsx) 与 [WorkbenchShell.tsx](../apps/console/src/features/workbench/WorkbenchShell.tsx) 装配：

| 表面 / 路由 | 真实交互职责与关键细节 | 核心源码入口 |
| --- | --- | --- |
| `/`、`/issue/:id` | 主工作台（三栏 / 四栏 / Dominant / 窄屏 `CompactPane` 自适应）：左栏 `InboxRail` 仅浮出待拍板与未读交付；中栏 `IssueDetailPane` 展示本单已派后台任务数和在途耗时，点击可查各任务状态与耗时。单内另有代码变更 `IssueCodeDiffPanel` 与可展开交付物面板 `ArtifactsPane`；右栏 `ChatPane` 承接主对话或本单跟进（发送图片经 [precompress-image.ts](../apps/console/src/data/precompress-image.ts) 预压缩后直走原生多模态通道）。 | [WorkbenchShell.tsx](../apps/console/src/features/workbench/WorkbenchShell.tsx) · [IssueDetailPane.tsx](../apps/console/src/features/issue/IssueDetailPane.tsx) |
| **主动推进与独立探索** | 主对话顶部 [AutopilotPanel.tsx](../apps/console/src/features/workbench/AutopilotPanel.tsx)（对接 `GET/POST /api/autopilot`）：① **日常模式**（做完即停）；② **主动推进**（`once` 单轮推进完自动回日常，或 `2h` / `8h` / `24h` / `continuous` 清空已有待办）；③ 独立可选开关 **「待办清空后探索新活」**（`allowDiscovery`，默认关闭，非 `once` 档位下可单独开启）。 | [AutopilotControl.tsx](../apps/console/src/features/workbench/AutopilotControl.tsx) · [autopilot.ts](../packages/gateway/src/routes/autopilot.ts) |
| `/chat`、`/conversations` | `/chat` 为居中独立主对话；`/conversations` 与 `/conversations/:actorId` 用于按需展开后台子助手（`worker`）的原始分支对话与关联工单，日常无需巡检。 | [ConversationsPage.tsx](../apps/console/src/features/conversations/ConversationsPage.tsx) |
| `/board`、`/artifacts`、`/resources` | 工单状态看板（`KanbanBoard`）、独立交付物全库预览（`ArtifactsLibraryPage`）与工作区文件资源视图（`ResourcesPane`）。 | [KanbanBoard.tsx](../apps/console/src/features/monitor/KanbanBoard.tsx) · [ArtifactsLibraryPage.tsx](../apps/console/src/features/artifacts/ArtifactsLibraryPage.tsx) |
| `/settings`（7 大分区） | 由 [use-settings-toc.ts](../apps/console/src/features/settings/use-settings-toc.ts) 组织：**模型与凭据**（含 Compact 触发阈值，默认 `300,000` token）、**消息通道**（飞书/钉钉）、**记忆与并发**（置顶笔记、定时器、CLI 并发池与重登）、**额度与花费**、**外观**（现有 `estuary`/`linen`/`slate`/`iris` 4 套皮肤 + 亮/暗/跟随系统 + 三档字号）、**节点与工具**（多机配对、工具重扫、会话导入）、**通知与数据**（`.md` 导出、JSON 备份还原、诊断包、更新检查）。 | [SettingsPage.tsx](../apps/console/src/features/settings/SettingsPage.tsx) · [skin-storage.ts](../apps/console/src/features/settings/skin-storage.ts) |
| `/traces`（**纯后台排障**） | 从助手单条回复右上角「看轨迹」跳入 [traces.ts](../packages/gateway/src/routes/traces.ts)，按回合核对完整请求 `Input`（系统提示、前序轮次、工具调用与原生会话 JSONL）和相邻回合文本 Diff；支持自动抹除隐私字段的离线导出。**仅限系统设计者排障，不作普通用户功能宣传。** | [traces.ts](../packages/gateway/src/routes/traces.ts) · [traces-flow.ts](../packages/gateway/src/routes/traces-flow.ts) |

---

## P2 主对话、工单详情与独立报告页的三路回复协议

主对话输入与工单内回复严格极简分流，不在主对话输入框暗改路由（[ChatPane.tsx](../apps/console/src/features/chat/ChatPane.tsx)）：

| 用户操作入口 | 网关与内核写入链路 | 关键语义不变量 |
| --- | --- | --- |
| **主对话直接发言** | [POST /api/say](../packages/gateway/src/routes/feed-and-overview.ts) → 投递 `root`（`user_message`） | 留在主对话回复时由 `root` 判断如何推进或调整对应工单；正文提及单号不会静默消解该工单的 `needs_reply`。 |
| **工单详情页内回复** | [POST /api/issues/:id/say](../packages/gateway/src/routes/issues-verbs/verbs.ts) → [inbox-issue-routing.ts](../packages/kernel/src/protocol/handlers/context-inbox/inbox-issue-routing.ts) | 请求携带点击发送瞬间界面可见的 `seenRequestSeqs`，精准消解对应待拍板项（防发送途中新到达的问题被一并误消）；**包括 `done` / `cancelled` 在内的任意已结工单一律允许随时回复，提交即原子重开回 `doing` 并唤醒处理（严禁设 `409` 阻断）**。 |
| **独立交付物页回复** | [page-reply.ts](../packages/gateway/src/routes/deliverables-page/page-reply.ts) | 校验交付物归属工单后写入 `issue_say`（同样支持已结单自动重开）；仅无工单归属时回退主对话。 |

工单和交付物页的追问默认直达本单持久会话。用户可从对话栏顶部切到主控，`route: "root"` 只对本次发送生效。用户和本单会话之间每条消息都在同一事务里给主控留一份 `next` 副本，既不唤醒主控，也不重复结算待答请求。

候选样稿按 `producedByActorId` 找到原作者。选定方案时，`POST /api/issues/:id/lead` 把该会话设为本单的 `lead`，其余候选收起。显式换人时，新会话收到前任、最近一次压缩记录、已有交付物和用户原话引用。原会话无法恢复时，内核清除绑定并把追问交回主控。三种变动都在本单对话中显示分隔行。

对应验证：[issue-session-routing.test.ts](../packages/gateway/test/issue-session-routing.test.ts) · [issue-sessions.test.tsx](../apps/console/test/features/issue-sessions.test.tsx) · [closed-issue-atomic-reply-reopen.test.ts](../packages/gateway/test/closed-issue-atomic-reply-reopen.test.ts) · [console-api-contract.md](console-api-contract.md)

---

## P3 左栏「待处理」状态机与顺手关单保留未读

左栏 [InboxRail.tsx](../apps/console/src/features/workbench/InboxRail.tsx) 的数据并非简单按工单 `status` 过滤，而是由服务端 [predicates.ts](../packages/store/src/owner-rail/predicates.ts) 与 [projection.ts](../packages/store/src/owner-rail/projection.ts) 结合**面向用户的真实已送达消息、待答请求（`owner_requests`）与用户已读水位（`owner_issue_state`）**统一投影，经 `/api/sync/stream` 推送到前端 [sync-engine.ts](../apps/console/src/data/sync-engine.ts)：

1. **待拍板（`needs_reply`）**：存在已到投递时间的未决 `owner_requests`（由 `ctx issue say <Ixxxx> --to user --needs-reply` 产生）。仅点开阅读不会消解待拍板，必须用户实际回复覆盖该请求或显式 `resolve`。
2. **待看（`unread` / `closedUnread`）**：有发给 `user` 的新进展或交付物尚未阅读。**顺手关单保待看准则**：助手发完无需回复的交付结果后可立即 `ctx issue close` 关单；只要用户还未点开阅读该交付，工单依旧保留在左栏「待处理 · 待看」，读完后才沉入「近期处理」（用户也可手动标回未读 `closedManualUnread`）。
3. **后台静默结单零污染**：纯内部工程/测试清扫单从头到尾未 `--to user` 曝光的，关单后不会进入用户左栏「待处理」或「近期处理」。

对应验证：[owner-rail-and-issue-projections.test.ts](../packages/gateway/test/owner-rail-and-issue-projections.test.ts) · [owner-rail-projection-sync.test.tsx](../apps/console/test/features/owner-rail-projection-sync.test.tsx)

---

## P4 交付物沙盒、`window.leafBridge` 与划词批注

常规结论与拍板直接在工单内用纯文字完成；仅当确需独立视图（如界面视觉原型、重交互数据台或超长归档文档）时，交付物文件才统一写入运行期注入的 `<persistentWorkDir>/deliverables/<Ixxxx>/`（严禁写进代码仓或 `/tmp`），在工单正文或评论中以独占一行的 `![[deliverables/<Ixxxx>/<slug>.html|标题]]` 挂载后，由 [deliverables-sync.ts](../packages/kernel/src/store/deliverables-sync.ts) 登记版本与曝光关系。

- **隔离沙盒与宿主注入**：[ArtifactViewer.tsx](../apps/console/src/features/artifacts/ArtifactViewer.tsx) 与网关 [deliverable-view.ts](../packages/gateway/src/routes/deliverable-view.ts) 在 `sandbox="allow-scripts allow-downloads"`、`referrerPolicy="no-referrer"` 及受限 CSP 的 iframe 中渲染 HTML，自动注入 `@layer leaf-base` 主题变量与 `window.leafBridge` 脚本（作者页面严禁手写 `<base>` 或 `data-leaf-artifact-*` 保留属性）。
- **`window.leafBridge` 真实用户手势门禁**：宿主桥 [frame-bridge.ts](../apps/console/src/core/security/frame-bridge.ts) 与 [runtime-interactions.ts](../packages/platform/src/artifact-bridge/runtime-interactions.ts) 提供 `setDraft`、`appendDraft`、`toggleDraftItem`、`getDraftItems`/`onDraftSync`、`getPageState`/`setPageState`（上限 32 KiB）、`copyText`、`openLink`、`openRef` 及声明式 `data-leaf-choice` / `data-leaf-tabs`。**所有写草稿、复制和外链动作强制要求 iframe 处于焦点且具备真实用户点击/按键手势（`navigator.userActivation`）**，从机制上杜绝页面加载自动篡改用户输入框。全仓已拔除自定义 `leaf-decision` / `meta.decision` JSON 决策协议。
- **跨格式划词批注攒批**：[ArtifactAnnotationRail.tsx](../apps/console/src/ui/artifact/ArtifactAnnotationRail.tsx) 在 HTML、Markdown 与代码 Diff 上提供统一的纯文本/行选区持久高亮与侧边轻栏攒批，可将多处批注一次性打包进回复草稿。

对应验证：[artifact-inject.test.tsx](../apps/console/test/features/w4/artifact-inject.test.tsx) · [deliverables-page-reply.test.ts](../packages/gateway/test/deliverables-page-reply.test.ts) · 编写规范见 [skills/issue/references/artifacts.md](../skills/issue/references/artifacts.md)

---

## P5 `Ctrl+K` 全局搜索、冷启动向导、会话导入与数据导出

- **`Ctrl+K` 纯粹全局搜索**：[CommandPalette.tsx](../apps/console/src/features/settings/CommandPalette.tsx) 对接 `/api/search`，完整覆盖全部活跃/已结工单、交付物正文锚点、对话历史与快捷跳转，底部不塞易误触的直发消息栏。
- **冷启动向导与两类历史扫描的区别**：
  1. [ColdStartOnboardingWizard.tsx](../apps/console/src/features/settings/onboarding/ColdStartOnboardingWizard.tsx) 一页完成工作区目录选择、本机已登录 CLI 自动探测、Ollama/LM Studio 本地模型发现或 API Key 1-token 真实推理连通校验（`/api/onboarding/verify-provider`）。
  2. **正式入库历史会话导入**（[cli-history-import.ts](../packages/node/src/scan/cli-history-import.ts) + [desktop-imports.ts](../packages/gateway/src/routes/onboarding/desktop-imports.ts)）**仅支持 `claude` 与 `codex` 两家**，只读导入所选项目的会话片段为惰性检索记录，不篡改源 CLI 会话文件。
  3. **本机工作区只读盘点**（`leaf setup scan-work` / [Discovery.tsx](../apps/console/src/features/settings/Discovery.tsx)）则在用户显式授权下只读扫描 8 类工具（Claude / Codex / Cursor / Antigravity / OpenCode / Kimi / Pi / Gemini）近期提问与 Git 仓库摘要。
- **可读导出与完整备份**：[workspace-history.ts](../packages/gateway/src/routes/workspace-history.ts) 区分面向人类阅读/分享的脱敏 Markdown 导出（`leaf export --markdown`）与可完整恢复的 JSON 工作区备份。

---

## P6 飞书与钉钉内置消息通道

网关严格锁定 [packages/gateway/package.json](../packages/gateway/package.json) `builtinChannels` 白名单（`@leaf/adapter-feishu`、`@leaf/adapter-dingtalk`），拒绝加载任意外部插件路径；本地默认关闭，通过设置页或环境变量启用，由 [channel-manager](../packages/gateway/src/channel-manager/implementation.ts) 管理生命周期、配对与热启停：

- **飞书（[packages/adapter-feishu](../packages/adapter-feishu/src/index.ts)）**：支持设备配对、WebSocket 长连 + Webhook + 轮询回补（`poll-runner.ts`），支持收发文本、Markdown、交互卡片、图片/文件附件下载及引用消息关联原工单问题。
- **钉钉（[packages/adapter-dingtalk](../packages/adapter-dingtalk/src/index.ts)）**：支持二维码/设备配对，基于 Stream 长连（`stream-client.ts`）与 OpenAPI 客户端完成 Markdown 切片投递、交付物链接格式化与入站媒体下载。
- **出站可靠投递**：由 [delivery-cycle.ts](../packages/gateway/src/outbound-dispatcher/delivery-cycle.ts) 按配对身份与实际送达时序分发，迟到的移动端旧回复受 `seenRequestSeqs` 保护不会误消电脑端新挂起的问题。

对应验证：[sync-and-issue-routing.test.ts](../packages/adapter-feishu/test/sync-and-issue-routing.test.ts) · [stream-and-adapter.test.ts](../packages/adapter-dingtalk/test/stream-and-adapter.test.ts)
