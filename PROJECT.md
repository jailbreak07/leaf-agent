# Leaf Agent 项目全景地图（L0）

Leaf Agent 让你不再围着几十条会话（Session）打转，只关注事情本身。核心产品主张只有三条：
1. **不用看 Session，只关注事情本身**：按「一件事一张工单」推进，后台繁琐的多路调度与分支切换全部收起；左栏只把**需要你拍板的选择**和**尚未阅读的新交付**主动推到眼前，办妥看完即归档，任何已结工单随时回复追问都会自动重开续办。
2. **Context 管理效率更高**：长周期任务通过高质量压缩交接（Compact）守住关键前提、否决原因与未决事项；过往所有对话原话、工单讨论与交付物全量建立本地索引，跨天回来随时找得到。
3. **更简单优雅、学习成本更低**：不用先学复杂的编排参数或命令行，装好直接复用本机已登录的编程 CLI、自有 API Key 或本地模型；常规结论与取舍直接用人话讲透，对着工单回复、代码变更（Diff）或按需生成的视觉/数据页划词即可引用追问。

**严格的前后台边界**：右上角「看轨迹」与 `/traces` 页面仅供系统设计者和贡献者排障时查验某次回复背后的完整请求上下文与原生会话记录，**绝不作为面向普通用户的产品卖点写进对外首页、README 核心主张或默认宣传截图中**。

---

## 1. 产品完整组成（2 Apps + 11 Packages + 1 Rust Crate）

仓库 Git 纳管的现役单元共 **14 个**（磁盘若残留未入 Git 追踪的 `apps/browser-extension` 编译目录，全仓零引用，**非现役组件**）：

| 产品表面 | 真实组成与代码落点 |
| --- | --- |
| **Web 工作台**（[apps/console](apps/console)） | 浏览器与桌面端共用同一 React 19 应用（当前界面为简体中文）：含三栏/四栏主工作台（`/`、`/issue/:id`）、独立主对话与后台助手分支会话（`/chat`、`/conversations`）、沙盒 HTML/Markdown 报告阅读器与划词批注栏、`Ctrl+K` 纯粹全局搜索、日常模式 / 主动推进（单次·2h·8h·24h·持续）与独立探索开关、冷启动向导与历史会话导入、看板/交付物库/资源页（`/board`、`/artifacts`、`/resources`）及 7 分区设置页（`/settings`）。 |
| **原生桌面壳**（[apps/desktop](apps/desktop) + [crates/leaf-proc](crates/leaf-proc)） | Tauri v2 外壳拉起内置 Node 24 LTS 本地内联运行时（`inline` 模式）与独立 IPC Worker 线程；提供 19 个原生系统命令、托盘驻留、三端全局急停热键（macOS `Cmd+Shift+Esc` / Win `Ctrl+Alt+Shift+Esc` / Linux `Ctrl+Shift+Esc`）、GitHub Releases 更新检查，并由 Rust `leaf-proc`（POSIX 进程组 / Windows Job Objects）回收子进程树防孤儿泄漏。 |
| **多机节点与 IM 通道** | 局域网/VPN 节点（[packages/node](packages/node)）主动发起 `WS /ws/node` 连接，按 SHA-256 内容寻址（CAS）同步工作区文件并分发执行；网关白名单内置飞书（[packages/adapter-feishu](packages/adapter-feishu)）与钉钉（[packages/adapter-dingtalk](packages/adapter-dingtalk)）双通道，按配置启用配对与收发。 |
| **双 CLI 入口与内置技能** | 运维 CLI `leaf` / `leaf-agent`（14 个子命令：启停、诊断、向导、节点、备份/Markdown 导出与直提任务）；Agent 协作 CLI `ctx`（[packages/cli/src/ctx/oss-boundary.ts](packages/cli/src/ctx/oss-boundary.ts)，14 个核心动词，另含 `ctx eval` Code Mode）；随包发布 5 个按需读取的内置 [skills](skills/)（`trace-xray` 移入可选目录 `skills/.optional/`）。 |

---

## 2. 代码真实能力账本与防误判边界

修改产品文案、文档、界面或派发跨模块任务前，以以下源码真值为准：

| 能力状态 | 代码已验证的真实行为与硬边界 |
| --- | --- |
| **已接通闭环** | 工单一事一议、左栏待拍板/待看投影、顺手关单保留未读、任意已结单回复自动重开、HTML/Markdown 交付物沙盒预览、`window.leafBridge` 点选写草稿、纯文本/代码行划词高亮攒批批注、图片上传预压缩直走原生多模态、`Ctrl+K` 全局检索、Compact 交接、离线 `.md` 导出与 JSON 工作区备份还原。 |
| **7 家执行 CLI 与发现边界** | 通过 `@botiverse/oar` 驱动 **7 家现役本机编程 CLI**：`claude`、`codex`、`agy`、`opencode`、`devin`、`kimi`、`pi`（各自 Fork/Steer/隔离深度不同，见 [E2](docs/PROJECT-execution.md#e2-7-家本机编程-cli-能力矩阵与非执行发现源)）。**`Cursor`（`desktop_app`）仅参与只读工作区发现，执行与远端调度层硬拒绝**；`gemini` 仅留历史兼容描述符。正式写入 `state.db` 的历史会话导入**仅支持 `claude` 与 `codex` 两家**（区别于 `scan-work` 只读盘点 8 家工具近期提问）。 |
| **本地受控 `oar-pi` vs 远端单轮 API** | 本地配置的自有 API Key（OpenAI / Anthropic / Gemini / 兼容接口）与本地离线模型（Ollama / LM Studio）**100% 统一走内置受控 `oar-pi` 多步工具循环**（经本地受控代理承接多 Key 429 轮换、SSRF 防护、按步计费与原始请求记录，旧直连循环已退役）。**唯独远端节点的 [remote-api-runtime-driver.ts](packages/cli/src/remote-api-runtime-driver.ts) 刻意保持单次 `provider.generate` 无工具调用**，两者不可混为一谈。 |
| **工作树隔离 vs OS 沙盒** | `--worktree` 仅在 `<dataDir>` 托管目录内隔离 Git 分支编辑（严禁在用户代码仓旁私建隐藏目录），不等于进程级沙盒。本地任务默认权限为 `full_access`；仅在显式配置 `LEAF_SANDBOX_MODE=strict` 时由 `execd` 启用 Linux `bwrap` / macOS Seatbelt 默认拒绝沙盒。 |
| **默认本地检索 vs 休眠向量底座** | 线上默认检索 100% 走零外部依赖的本地 **SQLite FTS5 + BM25F + 图关系/时间重排**。`context_embeddings`（384 维 Int8 量化表、增量索引器与内存矩阵召回）已完整入仓，但受 `LEAF_EMBEDDING_INDEXER_ENABLED` 与 `LEAF_SEARCH_DENSE_ENABLED=1` + 独立 `LEAF_EMBEDDING_API_KEY` 双门控**默认休眠**；属于明确保留的未来灰度底座，**严禁当作废弃死债删除**。 |
| **交互桥门禁与外观红线** | `window.leafBridge` 所有写草稿、复制和打开外链动作强制校验**真实用户手势（`navigator.userActivation`）与 iframe 焦点**，并已彻底废除自定义 `leaf-decision` JSON 协议。Console 源码现有 `estuary`、`linen`、`slate`、`iris` **4 套**皮肤，仅作现有设置项，不限制官网与新版视觉语言。 |

---

## 3. 底层分层（Layer 0–4 DAG）与核心不变量

11 个 `packages/*` 由 [workspace-dag.test.ts](test/ratchets/workspace-dag.test.ts) 静态锁死单向无环依赖：
- **Layer 0 零依赖底座**：`platform`（跨端契约、Provider 描述符、`artifact-bridge`、安全与路径策略、`test-guard`）。
- **Layer 1 存储只读与驱动门面**：`store`（只读 SQLite 投影、FTS5/图/休眠向量检索、`embed` 32K 引用展开、导出、`trace-ro`）；`harness`（7 家 OAR CLI 驱动、`agy` 隔离 HOME、`ProcessEnvelope` + `crates/leaf-proc`）。
- **Layer 2 控制面、节点与执行沙盒**：`kernel`（**唯一单写者** SQLite `state.db`、工单/收件箱/待答请求/租约/定时器调度）；`node`（本机工具探测、多机 `WS /ws/node` 与 CAS 同步）；`execd`（托管 Git Worktree、`bwrap`/Seatbelt 沙盒、`ctx` 能力代理、受控 `.leaf-pi` 装配）。
- **Layer 3 网关与回合引擎**：`gateway`（130 条双向契约锁定的 HTTP/SSE/WS 路由、交付物沙盒页、`/traces`、Console 静态托管）；`runner`（冻结系统头、`<world>`/`<world-delta>` 纯追加组装、`oar-pi` 受控代理、回合执行与原子结算）。
- **Layer 4 通道插件与顶层 CLI**：`adapter-feishu`、`adapter-dingtalk`（仅依赖 `platform` + `gateway`）；`cli`（聚合 `leaf` 与 `ctx`）。

**贯穿全仓的四条硬不变量**：
1. **扁平 `root + worker` 拓扑**：主控 `root` 负责协调。多轮工单支持 `Worker <-> Issue` 真 `M:N` 绑定（`--lead` / `--assign` 复用热会话，重复单可用 `ctx issue merge` 合并）：当前领衔的 `worker` 保留原会话，直接接收本单追问、更新正文并答复用户；主控收到被动副本，左栏仍只展示工单。详见[工单内的回复与交接](docs/PROJECT-workbench.md#p2-主对话工单详情与独立报告页的三路回复协议)。
2. **冻结前缀与纯追加控制面**：`compact` 前第 0 位 `<leaf-system-context>` 跨轮字节完全一致（无时间戳抖动）；新会话落一次 `<world>` 基线，续接回合仅在尾部追加 `<world-delta>`（外部 CLI 会话最多每 **12 轮**刷新一次基线防丢旧轮，持久化 `controlledPi` 会话不按 12 轮重置并以 `<memory-delta>` 追加新置顶记忆），普通工具步之间零状态注入。
3. **零重复注入与零税率地图**：外部 CLI 原生自动读取仓库 `AGENTS.md` / `CLAUDE.md`，Leaf 绝不二次拼接。本全景地图刻意命名为 **`PROJECT.md`**（外部 CLI 与内置 `oar-pi` 默认自动加载均为 **0 Token**），仅按需读取匹配章节。
4. **正式环境隔离与开源洁净**：任何手跑脚本或测试严禁触碰运行中的正式数据目录与系统套接字（必须走 `scripts/run-tests.mjs` 或 `env -i` 独立临时目录）；入仓代码、单测、文档与提交记录严禁出现宿主机名、私有路径、内部工单号或连续字面量假密钥前缀。

---

## 4. 按任务渐进深读路由（L0 → L1 专题 → L2 源码）

先按手头问题打开对应 L1 专题的指定小节，再顺着节内锚点进入源码与对应测试，无需通读全套文档：

| 手头任务或排查问题 | L1 按需深读专题 | 第一处源码锚点（L2） |
| --- | --- | --- |
| 界面路由、左栏待看/待答规则、顺手关单与已结单重开 | [工作台专题 P1–P3](docs/PROJECT-workbench.md#p1-工作台全部路由与核心交互表面) | [owner-rail/projection.ts](packages/store/src/owner-rail/projection.ts) |
| HTML/MD 交付物、`leafBridge` 手势写草稿、划词批注、`Ctrl+K`、历史导入、飞书/钉钉 | [工作台专题 P4–P6](docs/PROJECT-workbench.md#p4-交付物沙盒windowleafbridge-与划词批注) | [frame-bridge.ts](apps/console/src/core/security/frame-bridge.ts) |
| `state.db` 表簇、收件箱攒批与租约唤醒、冻结提示词、`<world-delta>`、Compact | [控制面与上下文 C1–C4](docs/PROJECT-context.md#c1-单写者-statedb-四大表簇与读写分界) | [prompt-assembly.ts](packages/runner/src/harness-turn-settlement/prompt-assembly.ts) |
| 本地 FTS5/BM25F/图检索、休眠 `context_embeddings`、`32K` `![[...]]` 引用与跨目录派工挂载 | [控制面与上下文 C5–C6](docs/PROJECT-context.md#c5-本地混合检索与休眠向量底座) | [embed.ts](packages/store/src/embed.ts) |
| 7 家 CLI 协议与隔离差异、`oar-pi` 受控代理链、工作树/沙盒权限、多机 CAS 节点 | [任务执行专题 E1–E5](docs/PROJECT-execution.md#e1-扁平-root--worker-拓扑与派工契约) | [oar-drivers.ts](packages/harness/src/oar/oar-drivers.ts) |
| `leaf up` 启动路径、Tauri 桌面壳冷启动、构建打包、测试运行器（`run-tests` vs `vitest`）与 8 项架构棘轮 | [启动与验证专题 D1–D5](docs/PROJECT-desktop.md#d1-双-cli-入口与三套启动拓扑) | [up.ts](packages/cli/src/up.ts) |
