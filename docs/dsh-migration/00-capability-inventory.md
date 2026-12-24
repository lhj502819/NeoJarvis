# Jarvis → DSH 迁移：核心能力盘点

> 2026-12-24 · 盘点稿。目标是先回答「Jarvis 有什么、哪些是核心、DSH 已经有什么」，
> 还不是最终插件方案。

## 0. 一句话

**Jarvis 的核心不是某个提示词或调度的 LLM loop，而是一条「把一个来源的一件事，从进入到办完」的账本式工作流**：

```
来源（网页 / 京ME / 行云 / 定时）
        ↓ Ticket（这件事从哪来，永远指向同一个来源）
        ↓ WorkItem = 一条账本（这件事本身，长期存在）
        ↓ Execution = 一次执行（一个执行者 / 一个会话，可多次）
        ↓ 结果回源 + 复盘记忆
        ↓ 下一次同一来源的追问直接接上
```

围着这条主线，还有长期记忆、团队成长、主动巡检、外部接入四块。LLM loop、会话、工具框架、定时、技能、MCP、权限这些 DSH 已经有，**不需要搬实现**。

## 1. 全景：能力域与核心度

| # | 能力域 | Jarvis 里的形态 | 核心度 | DSH 现状 | 迁移判断 |
|---|---|---|---|---|---|
| 1 | **管理型主脑** | Jarvis 的人设、岗位纪律、工具面（只能管理、不能亲手执行）、上下文装配、对话编排 | ★★★ | Agent preset + prompt + tools 已具备 | 改成 agent preset，不搬 `brain.ts` / `llm.ts` |
| 2 | **任务委派（Execution）** | `create_task` → 子任务、依赖、多执行器、进度、重试、续跑、打断 | ★★★ | subagent / agent-team / workflow / 会话续跑 | 复用 DSH，只包一层「账本执行记录」 |
| 3 | **任务账本（Ticket / WorkItem）** | 来源票号、账本条目、8 个状态、认领、产物、待办、备注、群/会话绑定 | ★★★ | 无同类；`dsh-agent-team` 只是单个会话树内的任务板 | **新建插件（核心迁移对象）** |
| 4 | **结果回源 / 直通** | `ticketKey` 永存；按票据找唯一活跃执行；群追问直接送原会话；结束必汇报 | ★★★ | `session_send_message` 能发，但没有票据路由 | 和账本插件一起做 |
| 5 | **长期记忆** | 全局规则 + 仓库知识；按 cwd 注入；执行后自动复盘 | ★★★ | 只有会话历史和会话搜索；没有 know-how 记忆库 | **新建插件** |
| 6 | **团队成长（已决定不迁）** | Agent Recipe、临时工按 domain 聚合、≥3 次推荐转正、研发分身配置 | 不迁 | agent-preset / skill 可承载角色；无用量统计和晋升 | **不做**：Recipe / adhoc / 转正 / 团队统计都不要；角色能力用 DSH agent preset 库承载 |
| 7 | **主动运行** | Watchdog 巡检、定时任务、每日晨报、转正巡检、主动消息频控/免打扰 | ★★ | schedule 已有；watchdog、频控没有 | schedule 复用；Watchdog 做小插件 |
| 8 | **外部接入** | 京ME 私聊/群、行云需求卡、JoyDoc、MCP 桥 | ★★（现在的真实入口） | 没有京ME / 行云 connector；有 webhook / MCP 底座 | 独立 connector 插件 |
| 9 | **安全边界** | 唯一主人；非主人只能对话（代码层硬闸 + 审计）；身份由宿主判定 | ★★★ | permissions / approvals / remote-access 有，但不懂「京ME 里的主人」 | 复用 DSH 机制 + 在 IM 入口补身份与闸门 |
| 10 | **制品库** | 保存 / 搜索 / 钉住 / 原地改 / 预览，带版本 | ★ | 有文件交付和预览，没有「制品库」 | 可后做，先复用文件 + DSH 预览 |
| 11 | **技能 / MCP / 配置** | skills hub、MCP hub、凭据、提示词/人设/定时/源配置页 | ★★ | skills、MCP、settings、credentials 全有 | 直接复用 |
| 12 | **可观测 / UI** | 执行监控、timeline、工具轨迹、任务/账本/团队/记忆页 | ★★ | 通用 trajectory / stats / subagent UI 有 | 账本/记忆/团队视图跟各自插件走 |
| 13 | **账号 / 多用户 / Auth** | JWT、注册、邀请码、admin、按 userId 隔离 | ★ | DSH Desktop 是单用户本机 | **倾向不迁**（待确认） |

## 2. 核心能力逐项清单

### 2.1 管理型主脑（Jarvis 本体）

- **人设 + 岗位纪律**：整套 system prompt（`desktop/agent/config/defaults/system-prompt.md`）——「你是任务管理者，要动手的活都是小弟的」。
- **结构性不能执行**：Jarvis 的 LLM 调用直接 `excludeTools: ['bash', 'edit', 'write']`（`jarvis/llm.ts`），保留 `read` 只读和 MCP。这是工具面硬约束，不是提示词自觉。
- **上下文装配**（`jarvis/brain.ts` 的 `think()`）：
  - 进行中任务卡 + 账本摘要 + 团队成员/待转正提示
  - 可用技能目录、长期记忆（global + 按 cwd 召回 repo）
  - 最近 8 条对话全文 + 更早对话的 stub
  - 最近工具调用轨迹、钉住的制品、运行环境/唯一主人身份
  - 两个内置纪律 skill：`message-router`、`authority-boundary`
- **对话编排**（`jarvis/orchestrator.ts`）：按 userId 的状态机 `idle → buffering → thinking`；消息合并（1.5s 窗口 / 快速 100ms / 最长 5s / 最多 10 条）；`thinking` 时新消息进 buffer 并可 abort 重想；`enqueueBackgroundMessage` 让事件来源的后台处理不打断当前对话；处理断线重连。
- **事件流**：SSE 广播 `thinking / delta / progress / response / artifact / subtask / watchdog` 等；时间线（`timeline-store.ts`）、工具轨迹（`tool_traces` + `tool-trace-context.ts`）、message trace（`message-trace.ts` 的 stages/counters/outcomes）。
- **上下文卡片化**（`jarvis/context-resources.ts`）：prompt 里只放卡片（预览 + 长度 + 读指针），详情由 `read_context` 按 `task/<id>`、`message/<id>`、`conversation` 等指针按需展开。
- **图片消息**：base64 校验、落盘、`/api/chat-image/:id` 取回、传给模型。
- **状态系统**（`jarvis/state.ts`）：mood / energy / confidence / familiarity / trust，每日重置，注入 prompt 只做语气微调。
- **31 个管理工具**（`jarvis/tools.ts`）：可归纳为 — 上下文（read_context）、任务（create_task / cancel_task / get_task / list_tasks / add_task / send_message / interrupt_agent / schedule_task）、账本（list_ledger_tasks / get_ledger_task / update_ledger_task / add_ledger_artifact / ledger_todo / sync_xingyun）、团队（list_team / get_team_stats / promote_agent / list_agent_history / get_agent_profile / update_agent_profile）、记忆（memory）、MCP（add/list/remove_mcp_server）、制品（search_artifacts / pin_artifact / update_artifact / render_preview）、外发（send_jdme / send_joydoc）。

### 2.2 任务委派：Task / SubTask / Execution

- 一个主任务（现在语义上就是一个 Execution）可有多个子任务；子任务有 `assignee`、`domain`、`cwd`、`repo`、`skills`、`dependsOn`、`resumeSubtaskId`、`executor`。
- **依赖调度**：无依赖的并行、依赖全部完成后才能跑（`task/scheduler.ts`）。
- **两种执行器**：
  - worker：内置小弟，Pi Agent Session（默认）或 Claude Agent SDK（`shared/agent-runtime.ts` 选择；`runtime/claude-worker.ts`）
  - `claude-code`：cmux 里的真实 Claude Code 终端会话（`runtime/cmux-executor.ts`）；任务完成靠外部 MCP `report_execution` 回报，不读终端输出
- **运行控制**：`cancel_task`、`send_message`（运行中投递/纠偏）、`interrupt_agent`、按 `resumeSubtaskId` 带着上次执行上下文续派。
- **过程记录**：回合（subtask_turns）、工具轨迹、耗时、token、重试次数；重试（MAX_RETRIES=2）；外部终端的 claim/report 接口（`/api/execution/claim|report`）。
- **结算与汇报**（`jarvis/action-dispatcher.ts`）：子任务全进终态后聚合结果；有任一成功则任务 completed；`finalizeAndReport` 必落库并主动汇报，LLM 汇报失败会退回原始结果。
- **恢复**：进程重启后恢复中断任务、补汇报（`recoverInterruptedTasks` 等）。
- **Watchdog**（`jarvis/watchdog.ts`）：巡检 running 子任务，命中 zombie / idle / overtime / repeat_fail 时只报告不自动处置；阈值可配。
- **A2A / 小弟协作**：A2A server（外部调用入口）+ 进程内 bus；`a2a/agent-comms.ts` 给小弟的工具：`read_context`、`joydoc_create`、`handback`（不属于自己的群追问退回 Jarvis）、`message_jarvis`、`message_peer`、`check_inbox`、`list_peers`。
- **外部执行 MCP 桥**：`desktop/agent/mcp/jarvis-server.mjs` 暴露 `message_jarvis` / `check_jarvis_reply` / `ask_jarvis` / `report_execution` / `claim_execution` 给 Claude Code 终端。

### 2.3 任务账本：Ticket / WorkItem / Execution（最独特的一块）

设计见 `docs/entity-model.md`；实现在 `jarvis/ledger.ts` + `jarvis/routes/ledger.ts`。

- **Ticket（来源）**：`jdsme:group:<chatId>`、`jdsme:dm:<erp>`、`xingyun:<cardId>`、`local:web`、`cron:<taskId>` 等；**长期存在、永不清除**。凡 WorkItem 必有 Ticket。
- **WorkItem（账本条目 = 一件事）**：文档表 `kind='ledger-task'`；字段有标题/描述、状态、domain、ticket、`primaryExecutionId`、workdir、claims、artifacts、todos、notes。
- **Execution（执行）**：沿用 `jarvis_tasks` 表（重命名语义为 Execution），带 `work_item_id / ticket_key / executor / session_ref / state`。
- **不变式**：Ticket 1:1 WorkItem；WorkItem 1:0..N Execution 但同一时刻最多一个活跃；Execution 1:1 会话；每条记忆消息必带 ticketKey。
- **状态机**：`todo 待启动` → `in_progress 执行中` → `waiting_user 待我处理` → `ready_for_integration 待联调` → `verifying 待验证` → `ready_for_release 待上线` → `done 已完成` / `shelved 搁置`。
  - **Agent 只能设**：in_progress / waiting_user / ready_for_integration / verifying；
  - **只有 Sir 能设**：done / shelved / ready_for_release（`updateLedgerTask` 里硬拒，不是提示词）。
- **认领历史**：claim 记录平台、agentName、workdir、branch、jarvisTaskId、subtaskId、claudeSessionId、起止时间；新认领自动结束旧认领。
- **产物 / 待办 / 备注**：`addLedgerArtifact`（link/file）、`ledger_todo`（带 idempotencyKey 幂等）、notes；上线待办列表。
- **绑定**：群 ↔ 账本任务 ↔ Claude Code 会话（`bindings.group`、`bindings.session`）；群消息可直投那条会话。
- **手动派发**：看板/API 可直接 `POST /api/ledger/:taskId/dispatch`，`dispatchLedgerTaskDirect` 建执行单并挂到账本。
- **来源同步**：行云卡入账 / 状态回写、京ME 口头任务入账；来源字段 `local | xingyun | jdsme`。
- **看板 UI**：`web/src/pages/dashboard/LedgerPage.tsx`（泳道、详情、产物、待办、绑定、跳回终端）。

### 2.4 结果回源与直通

- **账本绑定优先**：群里一条消息 → 先看是否绑定了账本与 Claude Code 会话 → 有则直接投该会话；不经过 Jarvis。
- **订阅直通**：没有账本绑定时，按 `threadKey` 找订阅任务，**只选唯一目标**（优先有在跑执行的）；`deliverToTask` → 运行中则注入消息，否则用 `continueViaClaudeSession` 续原会话；失败才回落到 Jarvis。
- **Trigger 幂等**：`recordTrigger` 按消息 id 去重（`a2a/threads.ts`）。
- **结果回群**：`EventWriter` 把最终回复写回京ME；来源标注 `message-origin`；`ticketKey` 永存，来源登记被清也能找回群。
- **汇报闭环**：完成/失败都主动汇报（网页气泡 + 来源群）；失败有兜底话术；进程重启后恢复补报。

### 2.5 长期记忆

实现在 `jarvis/memory-store.ts`、`memory-review.ts`。

- 两本库：`global.md`（Sir 的规矩/偏好，每次思考都带）+ `repos/<repoKey>.md`（仓库的 build/test/deploy、坑）。
- `memory` 工具：查看 / 新增 / 修改 / 删除；`scope=global | repo`（repo 必须给 workdir）。
- 关键词法/环境：按 cwd 召回当前账本/任务涉及的仓库记忆（`recallForCwd`）并注入 prompt。
- **执行后自动复盘**：读 Claude Code transcript + git 现场 → LLM 产出 add/merge/replace/skip 操作 → 落盘（watermark 防重复）；有任务完成、执行会话安静等触发器。
- 纪律：只记稳定事实，一句话 ≤200 字；不记闲聊/一次性信息/密钥；执行者自述不算事实。
- 限额与裁剪：`REPO_LIMIT` / `GLOBAL_LIMIT`，带日期、短 commit 指针。

### 2.6 团队成长

实现在 `team/registry.ts`、`team/factory.ts`、`team/promoter.ts`、`jarvis/agent-profile.ts`。

- **Agent Recipe**：角色（名字 / 描述 / systemPrompt / 工具 / domain / skills / persistent / 使用统计）。
- **临时工（adhoc）**：没有对应 Recipe 时按 `domain` 聚合；`promote_agent` 把临时工转正；**必须 Sir 确认**，≥3 次只是推荐线。
- **统计**：`get_team_stats`、`list_agent_history`、`get_agent_profile`。
- **研发分身 dev-avatar**：结构化 personal profile（业务模块、仓库、触发词、角色、边界、红线、流程、禁忌），注入 Jarvis prompt，并物化成执行者约束 / skill；`update_agent_profile` 可对话式修改。
- **技能物化**：`materializeAgentSkill` 等把 profile 与 skills 写到执行者可见的位置。

### 2.7 主动运行

- **定时任务**（`jarvis/schedule.ts`）：daily / weekly + HH:mm + 一句话指令，最多 30 条；到点发 `scheduled_task` 事件 → 完整 `think()`；内置「每日晨报」`morning_report`、内置「转正巡检」。
- **Watchdog**：zombie / idle / overtime / repeat_fail，默认只报告。
- **主动消息**（`jarvis/proactive.ts`）：落库成 Jarvis 消息 + SSE 广播；免打扰时段（默认 23–08）+ 每小时条数上限；`force` 可绕过。
- **事件队列**：后台事件排队执行，不打断当前对话。
- **恢复与兜底**：重启后恢复中断任务、补汇报；失败必落库并保底汇报。

### 2.8 外部接入

- **京ME**（`events/sources/jdsme*.ts`）：
  - 私聊全进；群聊三种准入：`explicit`（仅 @机器人）/ `candidates`（群内讨论做候选）/ `ignore`；群白名单；图片下载；
  - 群消息去重、线程窗口、订阅直通、Owner 身份比较（ERP）、回复送回原聊天；`send_jdme` 主动发；
  - 传图、`send_joydoc` 建 JoySpace 文档。
- **行云**（`events/sources/xingyun*.ts`）：
  - 用本机 task-hud 的 cookie 轮询迭代卡片；新卡片 → 审批队列（默认）或自动派工；卡片关闭 → 收尾；`sync_xingyun` 手动同步；
  - 建需求卡对应的京ME 群 / 群映射；审批 API `/api/approvals`。
- **JoyDoc**：`joydoc_create`（小弟）/ `send_joydoc`（Jarvis）；`joydoc-auto` 自动钩子。
- **MCP 桥**：见 2.2 的外部执行工具。
- **A2A**：`a2a/bus.ts`、`a2a/client.ts`、`a2a/threads.ts`；external A2A server 也接 `think()`。

### 2.9 安全边界

- **唯一主人**：`security-guard.ts` 的 `ownerOnly` 硬闸。身份只认**代码注入的来源标注**（`isOwner`）；网页/本机 = 主人；京ME 比对该用户的 owner ERP。
- 非主人 → 只能读/对话；所有改状态、外发工具拒绝并写 `security-audit`；router 也不允许非主人直通 Claude Code 会话。
- **凭据隔离**：用户自配凭据时从环境删除平台 `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_DEFAULT_*`；凭据加密存储。
- **脱敏**：喂给 LLM / 记忆前 `redactSecrets()`；聊天原文保留供回看；回复不复述 token。
- **权威纪律 skill**：`authority-boundary`。

### 2.10 横切与周边

- **制品库**（`jarvis/routes/dashboard.ts` 的 artifacts、`shared/artifact-content.ts`）：保存、搜索、pin、update（版本 +1）、预览面板；保存到 `~/.jarvis/artifacts/<userId>/`。
- **技能**：`skills-hub.ts` 从 `~/.claude/skills`、`~/.codex/skills` 同步；按用户 skill 偏好；按任务挂 skill。
- **MCP 配置**：`mcp-hub.ts`、`shared/user-mcp.ts`；对话式增删 MCP。
- **配置**：`persona.ts` + routes/config：persona、system prompt 覆盖、settings、schedules、sources、agent-profile、凭据。
- **可观测**：`timeline-store.ts`、`message-trace.ts`、`tool_trace`、`tool-trace-context.ts`、执行监控 UI、Dashboard 各页。
- **账号/多用户**：`auth/` 注册登录、JWT、邀请码、admin、按 userId 隔离（DSH 本地单用户，倾向不迁）。
- **桌面端**：Electron 壳（加载 web、外链 opener、制品读取 IPC）；不是能力核心。

## 3. 和 DSH 的对照（初步）

### 3.1 可以直接复用 DSH 的

| Jarvis 里的 | DSH 对应 |
|---|---|
| LLM loop、流式、compaction、会话持久化、会话恢复、模型选择 | DSH core（agent-loop / session / compaction / agent-default-model） |
| Message buffer、聊天界面、SSE 推送 | Session controller + Web UI + queue |
| 派生子代理 / 子任务 / fork | `dsh-subagent`、`dsh-tool-subagent`、`dsh-tool-subagent-control`、`dsh-subagent-fork-in-process` 等 |
| 子任务共享任务板（DAG、认领） | `dsh-agent-team` + `dsh-tool-agent-team`（**但仅限单会话树，不是账本**） |
| workflow 编排 | `dsh-tool-workflow` / `dsh-workflow-ptc` |
| 定时任务 | `dsh-schedule` + `dsh-tool-schedule`（rrule，支持新会话） |
| 向其它会话发消息 | `dsh-tool-session-control`（可选） |
| 技能 / MCP / 模型配置 / 凭据 / 设置 UI | `dsh-skill-*`、`dsh-mcp-*`、`dsh-credentials-local`、settings 系列 |
| 权限 / 审批 / 沙箱 | `dsh-permission-presets`、`dsh-user-approval`、`dsh-sandbox-*`、`dsh-api-remote-access` |
| 终端、文件、搜索、web、jobs、workspace | `dsh-tool-terminal`、`dsh-tool-fs`、`dsh-tool-web`、`dsh-tool-jobs`、`dsh-workspace` 等 |
| 交付物 / 预览 / 改动 | `dsh-tool-present`、`dsh-client-ui-sidebar-documentpreview`、`dsh-workspace-changes` |
| 会话检索、trajectory、stats | `dsh-session-query-sqlite` / `dsh-tool-session-query`、`dsh-client-ui-trajectory` 等 |

**结论：真正需要从 Jarvis 迁的，是「领域语义 + 领域数据 + 外部适配」，不是基础设施。**

### 3.2 需要新建插件/适配器的

| 候选插件 | 覆盖 Jarvis 的什么 | 备注 |
|---|---|---|
| `jarvis-ledger` | Ticket / WorkItem / Execution、状态机、claim、产物、待办、绑定、票据路由 | **第一优先**；DSH `agent-team` 的任务板属于单个会话树，不等于跨会话的账本 |
| `jarvis-memory` | 全局/仓库两本记忆、memory 工具、按 cwd 召回注入、自动复盘 | 存储可用 DSH storage domain / sqlite；注入用 system prompt context |
| ~~`jarvis-team`~~（已取消） | Recipe、adhoc、转正、团队统计 | **不做**；角色分工改用 DSH 的 agent preset 库（静态配置） |
| `jarvis-ops`（可后置） | Watchdog、每日晨报、主动消息频控、恢复补报 | schedule 直接复用 DSH 的；watchdog 定时检查 host 状态另做 |
| `jarvis-jdme` / `jarvis-xingyun` | 京ME 收发、行云需求卡 / 审批 / 群映射 | 两个 connector；是否能基于 DSH 通用 IM / webhook 要再看 |
| `jarvis-artifacts`（可选） | 制品库、pin / update / preview | 第一版可用普通文件 + `present` 替代 |
| `jarvis-preset` | Jarvis 人设 + 岗位纪律 + 工具面 | 这是 agent preset，不是运行时插件；用 DSH preset 组合能力 |

### 3.3 不应迁移的（用 DSH 现成的）

- 自己写 LLM loop / Pi / Claude SDK runtime 桥（DSH 已有 agent loop + 多种 subagent backend）
- 自己的 SSE、会话存储、消息队列、SQLite store 层、`/api` 路由壳
- 自己的 MCP hub / skills hub / 模型配置 / 凭据管理
- A2A server/bus（除非还有外部 A2A 调用方要兼容）
- Electron 壳 / web 全套页面（只在需要账本、记忆、团队视图时写 DSH Web 插件）
- 多用户注册 / 邀请码 / admin（DSH 本地单用户——待确认）

## 4. 迁移时值得保留的 5 条「Jarvis 硬约束」

1. **先记账，再派单；账本 ≠ 执行单**：同一件事失败重派是新 Execution，不新开 WorkItem。
2. **同一个 Ticket 只有一个目标**：别再做「for 循环投给所有任务」；消息按 ticket → 唯一 WorkItem → 唯一活跃 Execution 路由。
3. **Manager 不执行**：Jarvis 的 preset 工具面直接不给 bash/edit/write，靠组合而不是提示词。
4. **身份由宿主判定，非主人只能对话**：代码层闸门 + 审计；不要靠模型自己看「 Sir 说」。
5. **上下文卡片化 + 结果必回源**：卡片/`read_context` 控制上下文；`ticketKey` 永存；完成/失败都要落库并汇报，LLM 汇报失败要有兜底。

## 5. 待确认的问题

1. **第一版是否必须保留京ME + 行云入口？** 如果没有它们，迁到 DSH 后日常入口只剩网页/桌面。
2. **账本要不要独立于 DSH Agent Teams 任务板？** 我的倾向：是。Agent Teams 是「一个会话树里这次的协作」，账本是「跨天、跨会话的一件事」。
3. ~~**团队成长（Recipe / adhoc / 转正）是否保留原语义？**~~ **已确认不做**；角色能力改用 DSH 的 agent preset 库。
4. **cmux 的 Claude Code 终端执行器是否保留？** DSH 有 `dsh-subagent-claude-code` 和 persistent terminal，是否能取代它需要验证。
5. **制品库 / 制品预览是否要迁？** 还是第一版用普通文件 + `deliverables`。
6. **多用户账号体系是否放弃？** 还是 DSH 里还要跑多人（比如京ME 同事）。
7. **旧账本/记忆数据是否要导入？** 如果需要，要单独迁移 schema 和 ticket 映射。

## 6. 现实与文档的两处出入（顺带记录）

- `README.md` 写有「商品域/知识库等上下文可按 cwd 注入」，但当前代码里没搜到对应实现；实际有的是 `recallForCwd` 的仓库长期记忆。
- `CLAUDE.md` 还写着旧架构（Java 8080 + MySQL）；实际数据层已是进程内 `node:sqlite`（`server/` 仅为回滚保留）。迁移前应以代码 + `README.md` 为准，并考虑更新 `CLAUDE.md`。

---

### 证据索引（主要源码位置）

- 主脑 / 上下文装配：`desktop/agent/jarvis/brain.ts`、`prompt.ts`、`llm.ts`、`orchestrator.ts`、`context-resources.ts`
- 工具面：`desktop/agent/jarvis/tools.ts`
- 账本 / 实体模型：`desktop/agent/jarvis/ledger.ts`、`docs/entity-model.md`
- 派单 / 执行 / 汇报：`desktop/agent/jarvis/action-dispatcher.ts`、`desktop/agent/task/{manager,scheduler}.ts`、`desktop/agent/runtime/*`
- 事件 / 外部接入：`desktop/agent/events/router.ts`、`desktop/agent/events/sources/*`
- 记忆：`desktop/agent/jarvis/memory-store.ts`、`memory-review.ts`
- 团队：`desktop/agent/team/*`、`desktop/agent/jarvis/agent-profile.ts`
- 安全：`desktop/agent/jarvis/security-guard.ts`
- 主动运行：`desktop/agent/jarvis/{watchdog,proactive,schedule}.ts`
- 数据表：`desktop/agent/shared/store.ts`（20 张业务表，含 `jarvis_*` / `user_jarvis_*`，另有文档表 `jarvis_agent_docs`）
- 账本 API / UI：`desktop/agent/jarvis/routes/ledger.ts`、`web/src/pages/dashboard/LedgerPage.tsx`
- 设计文档：`docs/superagent-design-v2.md`、`docs/entity-model.md`

## 7. 决策记录

- **2026-12-24 — 团队成长不做**。取消 Recipe / 临时工按 domain 聚类 / 用量统计 / 自动推荐转正 / 团队页。不同能力的执行者改用 DSH 的 **agent preset 库**静态声明，通过 subagent 的 `agent_preset` 选择。
