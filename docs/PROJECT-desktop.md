# 启动与验证专题 · 启动拓扑、Tauri 桌面壳、打包链路与测试棘轮（L1）

返回 [项目全景地图](../PROJECT.md) · 本页覆盖：`D1` `leaf` 命令与三套启动路径 · `D2` Tauri 桌面壳 · `D3` 构建与打包 · `D4` 内置 Skills · `D5` 测试引擎、`env -i` 隔离与 8 项架构棘轮

---

## D1 双 CLI 入口与三套启动拓扑

源码运行要求 `Git`、`Node.js >= 24.15.0`、`npm >= 10.0.0`（桌面原生与 `leaf-proc` 编译另需 `Rust >= 1.85`）。运维 CLI [leaf.ts](../packages/cli/src/leaf.ts)（二进制名 `leaf` / `leaf-agent`）共提供 **14 个子命令**：`up`、`open`、`run`（支持 `leaf "<任务>"` 直提与 `--follow` / `--until-reply`）、`export`、`import`、`status`、`stop`、`uninstall`（默认 `--dry-run`，自动软归档脏工作树）、`doctor`、`setup`、`node`、`policy`、`settings`、`ctx`。

`leaf up` 进入 [up.ts](../packages/cli/src/up.ts)（`startLeafStack`），经 [config/load.ts](../packages/cli/src/config/load.ts) 解析后走三套进程拓扑之一：

| 运行拓扑 | 触发条件与代码入口 | 进程结构与就绪握手 |
| --- | --- | --- |
| **`inline` 同进程内联** | 本地模式且 Runner 数 `<= 1` 的默认路径（[local-inline/boot.ts](../packages/cli/src/local-inline/boot.ts)） | 单一 Node 进程内依次拉起 Kernel 与 Gateway，冷启动最快、内存开销最低，Runner 在后台就绪后接管回合。 |
| **`multi` 多进程监督** | 多 Runner、自托管或显式指定 `--process-model multi`（[supervisor.ts](../packages/cli/src/supervisor.ts)） | 监督进程先等 Kernel Socket 就绪，再并行拉起独立 Gateway 与多个 Runner 子进程并持续做健康探活。容器部署见 [self-hosting.md](self-hosting.md) 与 [compose.yaml](../compose.yaml)。 |
| **Tauri 桌面内嵌运行时** | 桌面应用默认本地模式（[local_runtime.rs](../apps/desktop/src-tauri/src/local_runtime.rs)） | Rust 壳先展示静态启动页 [boot/index.html](../apps/desktop/boot/index.html)，后台拉起内置 Node 24 运行 `desktop-runtime.mjs`（主线程跑 `inline` 栈，独立 Worker 线程跑 `ipc-transport.ts`），收到匹配当前启动序号的 `leaf.ready` 后无缝切入 Console。 |

---

## D2 Tauri v2 原生桌面壳与系统级能力

桌面壳（[apps/desktop](../apps/desktop/README.md)）不另写第二套业务 UI，专注承载原生系统能力：
- **19 个 Tauri 原生命令**（[src-tauri/src/lib.rs](../apps/desktop/src-tauri/src/lib.rs)）：覆盖暂停/急停/升级排空、本机 CLI 扫描、运行时故障恢复、原生文件夹选择与文件保存对话框、系统通知、窗口聚焦与 Deep Link。 Console 经 [invoke-bridge.ts](../apps/console/src/data/desktop/invoke-bridge.ts) 调用，浏览器模式下自动优雅降级。
- **三平台全局急停热键**（[tray_and_hotkeys.rs](../apps/desktop/src-tauri/src/tray_and_hotkeys.rs)）：macOS `Cmd+Shift+Escape`、Windows `Ctrl+Alt+Shift+Escape`、Linux `Ctrl+Shift+Escape`。即使主窗口已关闭退驻托盘，按下热键仍可立即协调停止本地与已配对远端节点的在途执行，并由 [orphan_cleanup.rs](../apps/desktop/src-tauri/src/local_runtime/orphan_cleanup.rs) 与 `crates/leaf-proc` 清理残留进程。
- **更新检查与多开隔离测试**：默认向 GitHub Releases `latest.json` 检查更新（缓存 6 小时，`LEAF_NO_UPDATE_CHECK=1` 可完全关闭）；设置 `LEAF_ISOLATED_INSTANCE=1` 可在临时数据目录下关闭单实例锁、全局热键与远端重连，供本机自动化端到端实测。

---

## D3 构建、分发打包与 GitHub Actions 触发纪律

1. **Web 与 Node 运行时构建**：`npm run build` 依次调用 [build-console.mjs](../scripts/build-console.mjs) 与 [build-dist.mjs](../scripts/build-dist.mjs)，[check-dist.mjs](../scripts/check-dist.mjs) 校验分发包完整性与许可证清单（当前版本 `0.1.6` 通过 GitHub Releases 分发桌面安装包，暂未发布至 npmjs）。
2. **桌面端侧车装配**：[bundle-sidecar.mjs](../apps/desktop/scripts/bundle-sidecar.mjs) 与 [stage-local-runtime.mjs](../apps/desktop/scripts/stage-local-runtime.mjs) 将编译后的 Console 静态资源、CLI 运行时、内置 `@botiverse/oar` / Pi 依赖、发布白名单内的 `skills/` 以及 `leaf-proc` 原生二进制装配进 Tauri 资源目录。
3. **公开仓 CI 零空转纪律**：[.github/workflows/](../.github/workflows/desktop-cross-platform.yml) 仅在外部 `pull_request`、推送 `v*` 发版 Tag（自动构建 macOS / Windows / Linux 安装包与 `latest.json`）及手动 `workflow_dispatch` 时触发；日常向 `main` 推送代码不触发全量云端构建，也不启用 `.github/dependabot.yml`。

---

## D4 内置与工作区 Skills 发现规则

[prompt-builder.ts](../packages/runner/src/prompt-builder.ts) 按优先级扫描显式配置、`LEAF_SKILLS_DIR`、工作区与主控目录下的 `skills/`、`.skills/`、`.leaf/skills/` 及随包内置目录，在 `<skills>` 中仅注入**名称、简介与文件路径**，正文由模型按需读取：

| 类别 | 包含技能 | 关键可见性与维护红线 |
| --- | --- | --- |
| **随包发布（5 个）** | [compact](../skills/compact/SKILL.md) · [discovery](../skills/discovery/SKILL.md) · [issue](../skills/issue/SKILL.md) · [settings](../skills/settings/SKILL.md) · [skill-creator](../skills/skill-creator/SKILL.md) | `discovery`、`settings`、`skill-creator` **仅对 `root` 可见**（`worker` 仅见 `compact`、`issue`）；`discovery/examples.md` 在打包时排除；**`skills/skill-creator/` 必须原封不动保持 Anthropic 官方原版（含附属 `scripts/`、`eval-viewer/`、`assets/`、`references/` 等），严禁删减压缩或改写**。 |
| **可选运维（3 个）** | [host-ops](../skills/.optional/host-ops/SKILL.md) · [git-worktree-merge](../skills/.optional/git-worktree-merge/SKILL.md) · [trace-xray](../skills/.optional/trace-xray/SKILL.md) | 位于 `skills/.optional/`，`package.json#files` 显式排除，不随公开安装包分发，按需通过 `LEAF_SKILLS_DIR` 启用（均仅对 `root` 可见）。 |

---

## D5 测试引擎分工、`env -i` 隔离铁律与 8 项架构棘轮

### 1. 两套测试运行器切勿混用
- **所有后端包、打包与架构测试**：统一使用 **`node scripts/run-tests.mjs <test-files>`**（或 `npm run test:core` / `npm run test:harness` / `npm test`）。底层驱动 Node 24 原生 `node:test` + `--conditions=@leaf/source` 直接运行 TS 源码，自带 TAP 完整性校验、5 秒句柄泄漏守卫与宿主环境变量自动清洗。
- **仅 `apps/console` 使用 Vitest**：执行 `npm --prefix apps/console test`（仓库根目录 `vitest.config.ts` 的 `include` 为空数组 `[]`，**在根目录裸跑 `npx vitest run` 不会执行任何后端单测**）。
- **桌面装配与 Rust 单测**：执行 `npm --prefix apps/desktop test` 与 `npm run test:rust`。

### 2. `env -i` 正式环境隔离铁律（[test-guard.ts](../packages/platform/src/test-guard.ts)）
运行中的宿主环境会向子进程注入 `LEAF_CTX_STATE_DB`、`LEAF_CTX_DATA_DIR`、`LEAF_CTX_PROXY_SOCK`、`LEAF_EXECD_SOCK` 等变量。`scripts/run-tests.mjs` 已自动调用 `scrubLiveLeafEnv` 清洗，且 `test-guard.ts` 检测到测试或非正式安装路径触碰运行中的正式数据目录与系统套接字时会直接阻断（`LEAF_PROD_GUARD_BLOCKED`）。**任何不经 `run-tests.mjs` 直接启动的复现脚本、裸 `node --test` 或临时 `leaf up` / Kernel / Gateway 进程，必须使用 `env -i` 并将 `LEAF_STATE_DB`、`LEAF_DATA_DIR`、`LEAF_TRACES_DIR`、`LEAF_ATTACHMENTS_DIR`、`LEAF_UPLOADS_DIR`、`LEAF_KERNEL_SOCK`、`TMPDIR` 全部指向独立 `mktemp -d /tmp/leaf-xxx.XXXXXX` 临时目录。**

### 3. 提交前必过的 8 项架构棘轮与开源洁净标准
运行 **`npm run check:arch`**（[run-ratchets.mjs](../scripts/run-ratchets.mjs)）一次性校验 [test/ratchets/](../test/ratchets/) 全部门禁：
1. `packages/*` 实际导入与 `package.json` 单向无环 DAG 一致；
2. 跨层架构边界与 Console 模块分层零违规；
3. Gateway 全部 **129 条**路由与 [console-api-contract.md](console-api-contract.md) 双向零漂移；
4. `critical-contracts.json` 核心技能与提示契约未被静默削薄；
5. `prefix-cache-freeze` 第 0 位系统提示词零时间戳、跨轮字节完全一致；
6. 零孤儿测试文件，外加 `800-LOC` 非阻塞模块内聚提示（允许职责单一的高内聚长模块，不机械拆碎文件）。

**公开仓卫生红线**：源码、测试（禁止带内部单号前缀的文件名）、注释、文档与提交信息（统一署名 `Leaf Agent <noreply@leafagent.app>`）严禁出现宿主机名、私有路径、真实账号或内部单号；单测构造脱敏拦截用假密钥前缀**必须用运行时字符串拼接**，防止写出连续密钥前缀字面量触发 GitHub Secret Scanning Push Protection 拒推。
