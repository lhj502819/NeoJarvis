# 实体模型：Ticket / WorkItem / Execution

> 目标：让「一件事」从进来到办完，在系统里始终是**同一个身份**，从而支撑四件事——
> 消息投递目标唯一、结果能回到来源、记忆可溯源、经验可按票聚合。
>
> 状态：**已实现（第一阶段 + 第二阶段）**。表结构补列、路由单目标、WorkItem 复用、票据跳转、Pi 会话落盘均已落地，见 §9 实施记录。

## 0. 这份文档要解决的四个真实故障

| # | 故障 | 真实表现（有日志） |
|---|---|---|
| A | 投递目标不唯一 | 群消息 `for` 循环投给所有在跑任务；该续原会话时新开了一单 |
| B | 结果回不到来源 | 续单丢了来源登记，结果只进网页；失败时群里一条都没收到 |
| C | 记忆无法溯源 | 多任务并发时对话流是混的，分不清哪条属于哪件事 |
| D | 经验无法聚合 | 票号（ticketKey）汇报完被删，没有键能「按群/按卡」查历史 |

四个故障的共同根因：**缺少一个贯穿全生命周期的稳定键**。

## 1. 四层定义

```
Ticket（票据 / 线索）
   └── WorkItem（工作项 = 一件事）
          └── Execution（执行 = 一个执行者 / 一个会话）
```

### Ticket

外部业务线索。**长期存在，永不删除。**

| 字段 | 说明 |
|---|---|
| `key` | `jdsme:group:<chatId>` / `jdsme:dm:<erp>` / `xingyun:<cardId>` / `local:web` / `cron:<taskId>` |
| `kind` | group / dm / card / web / cron |
| `chatId` / `chatName` | 群号与群名（web/cron 为空） |

**合成 Ticket**：网页对话、定时任务、看板手建这些没有外部载体的活，统一给一个合成票号
（`local:web` / `cron:<id>` / `local:board`）。规则一句话：**凡是 WorkItem，必有 Ticket。**

### WorkItem

一件要办的事。**WorkItem 就是账本条目本身**（不新建实体表），看板展示的就是它，经验沉淀也挂在它身上。

| 字段 | 说明 |
|---|---|
| `id` | 账本条目 id（`local:<short>` / `xingyun:<cardId>`，沿用现有） |
| `ticketKey` | 归属票据（当前 1:1） |
| `ticket` | 票据可读信息：`kind` / `chatId` / `chatName` / `cardUrl` / `cardCode` |
| `title` / `description` | 事由 |
| `status` | 待启动 / 执行中 / 待我处理 / 待联调 / 待验证 / 待上线 / 已完成 / 搁置 |
| `domain` | 能力领域（经验可按领域再聚合一层） |
| `primaryExecutionId` | 当前（或最近一次）执行 |

**WorkItem 完成后保留**，作为「这个票最近一件事」——下一条消息能直接接上（用户决策：A 方案）。

### Execution

一次执行 = **一个执行者 = 一个会话**。

| 字段 | 说明 |
|---|---|
| `id` | 主键（沿用现 taskId，避免大面积改 id） |
| `workItemId` | 归属工作项 |
| `ticketKey` | 冗余存一份，永不清（来源登记被清也能回群） |
| `executor` | `worker`（内置小弟） / `claude-code`（cmux 终端） |
| `state` | starting / running / done / failed / lost / cancelled |
| `ref` | 会话句柄，两种形态统一放这里（见 §5） |
| `result` / `error` | 产出与失败原因 |

**一个 WorkItem 同时最多一个活跃 Execution；一次失败/结束后再派就是新 Execution。**

## 2. 不变式

1. Ticket 1 — 1 WorkItem（当前阶段，见 §8 明确不做多对多）
2. WorkItem 1 — 0..N Execution，但**同一时刻最多 1 个活跃**
3. Execution 1 — 1 会话（一个执行者）
4. **每条记忆消息必带 `ticketKey`**
5. **票号永不清除**（现有 `clearTaskOrigin` 在汇报后删除票号的做法要改）

## 3. 与旧概念对照（迁移时按这张表理解）

| 旧概念 | 新归属 | 处理 |
|---|---|---|
| `jarvis_tasks` | **Execution** | 复用表，补 `work_item_id` / `ticket_key` / `executor` / `session_ref` / `state` 五列（含注释），不换表名 |
| `jarvis_subtasks` | Execution 的内部步骤 | **逻辑上废弃**：一个 Execution 只派一个子任务。表先留着承接轨迹/回合，不再允许一次派多个 |
| `ledger-task` 文档 | **WorkItem（就是它）** | 不迁表；在文档 data 里补 `ticketKey` + `ticket` 可读信息（见 §7） |
| `task-origin` 文档 | Execution.ticketKey | 改为写入 `jarvis_tasks.ticket_key`，**不再删除** |
| `subscription` 文档 | Ticket 级路由 | 改为按 `ticket_key` 查活跃 WorkItem，任务结束**不解绑** |

## 4. 路由规则（消息进来怎么走）

```
群/私聊消息
  └─ 取 ticketKey
       └─ 找该票的 WorkItem
            ├─ 有活跃 Execution → 直接投给它（唯一目标）
            ├─ 有 WorkItem 但无活跃 Execution → 续它（投活着的会话 / resume 重开）
            └─ 无 WorkItem → 交 Jarvis 判断（新事 or 旧事追问）
```

**关键：任何一步都只有一个候选目标**，不再 `for` 循环广播。
旧 WorkItem 仍在跑时收到无关新问题，直接进那个会话；执行者识别为无关后可 `handback` 退回。

## 5. 会话与续跑（两种 Execution 统一）

| | worker（内置小弟） | claude-code |
|---|---|---|
| 会话标识 | Pi 会话文件路径 | `claudeSessionId` |
| 现状 | `SessionManager.inMemory` —— **进程退出即丢** | 已有落盘（claude-session-store） |
| 改造 | 换 `SessionManager.create/open`，文件路径落盘 | 无需改造 |
| 投递 | `bus.send` → steer（立即插入） | `cmux paste`（当前回合结束后读到） |
| 进程重启后 | 可 resume（文件还在） | 终端可能仍活着，直接投递 |

**统一句柄**（Execution.ref）：

```ts
type ExecutionRef =
  | { kind: 'worker';        sessionFile: string }
  | { kind: 'claude-code';   claudeSessionId: string; workspaceId?: string; surfaceId?: string; workdir?: string }
```

`resumeExecution(id)` 由 Execution 层按 kind 分派；上层只问「能不能投递 / 能不能续」。

## 6. 状态机

```
Execution:  starting → running → done | failed | lost | cancelled
                │                    │
                └→ failed（没起来）   └→ 同 WorkItem 可再起新 Execution

WorkItem:   待启动 → 执行中 → 待验证/待上线 → 已完成
                        └→ 待我处理（等 Sir）
```

- `lost`：进程重启后终端已不存在、也无回报（启动对账写入）
- WorkItem 的「已完成/搁置」只有 Sir 能设（沿用现有纪律）

## 7. 表结构（目标态）

**WorkItem 不新建表** —— 账本条目（文档表 `kind='ledger-task'`）就是 WorkItem，只在它的 data 里补票据信息：

```jsonc
{
  "id": "local:8f362be4",
  "title": "…",
  "ticketKey": "jdsme:group:10236904239",     // 新增：归哪个票
  "ticket": {                                  // 新增：可读信息，账本上直接渲染/跳转
    "kind": "group",                           //   group | dm | card | web | cron
    "chatId": "10236904239",
    "chatName": "群 10236904239",
    "cardCode": "R2026111307226",              // 行云卡才有
    "cardUrl": "https://xingyun.jd.com/…"      // 行云卡才有
  }
}
```

**执行（复用 `jarvis_tasks`，补列 + 注释）**

```sql
-- 执行单 = 一次执行 = 一个执行者（原 jarvis_tasks）
ALTER TABLE jarvis_tasks ADD COLUMN work_item_id TEXT;   -- 归属工作项：账本条目 id（WorkItem）
ALTER TABLE jarvis_tasks ADD COLUMN ticket_key   TEXT;   -- 归属票据：jdsme:group:<id> / xingyun:<cardId> / local:web …
ALTER TABLE jarvis_tasks ADD COLUMN executor     TEXT;   -- 执行载体：worker(内置小弟) | claude-code(终端会话)
ALTER TABLE jarvis_tasks ADD COLUMN session_ref  TEXT;   -- 会话句柄 JSON（ExecutionRef，见 §5），用于投递/续跑
ALTER TABLE jarvis_tasks ADD COLUMN state        TEXT;   -- 生命周期：starting|running|done|failed|lost|cancelled（迁移期与 status 并存）
CREATE INDEX idx_jt_workitem ON jarvis_tasks(work_item_id);
CREATE INDEX idx_jt_ticket   ON jarvis_tasks(ticket_key);
```

**记忆消息带上归属**

```sql
ALTER TABLE user_jarvis_messages ADD COLUMN ticket_key TEXT;  -- 归属票据（永不清）
ALTER TABLE user_jarvis_messages ADD COLUMN meta       TEXT;  -- JSON: taskId / subtaskId / kind / executor
CREATE INDEX idx_ujm_ticket ON user_jarvis_messages(ticket_key);
```

**为什么 `ticket_key` 单独一列而不是塞进 `meta`**：它要参与聚合查询（按票沉淀经验），JSON 抽字段做 group by 又慢又不直观。

## 7.5 账本上的票据展示与跳转

账本卡片/详情要能直接看出「这活儿从哪来」并一键跳过去。**task-hud 已经做过，照搬即可**：

| 票据类型 | 展示 | 跳转 |
|---|---|---|
| 行云卡 | 卡号 + 图标 | `<a href={cardUrl} target="_blank">` 打开行云卡片（task-hud `TaskCard.tsx:86`） |
| 京ME 群 | 群名 | `timline://chat/?topin=<chatId>&type=2` 调起京ME 打开该群（task-hud `TaskCard.tsx:80`） |
| 京ME 私聊 | 对方 ERP | 同上，`topin` 传 erp |
| 网页 / 定时 | 不显示 | — |

实现要点：
- 票据信息在**创建 WorkItem 时写入**（来自 `task-origin`），之后不再依赖来源登记（它会被清）
- 前端只读账本 data，不需要额外接口

## 8. 明确不做（本阶段）

| 不做 | 原因 |
|---|---|
| 一个 Ticket 下多个 WorkItem 并行 | 先做 1:1；多对多会把路由变回「多个候选要猜」，正是当前混乱的来源 |
| 一个 WorkItem 多个 Execution 并行（主/辅执行者） | 数据显示仅 12% 任务需要「文字+HTML」双产出，且全是生活类任务；宁可串行多花几分钟 |
| `dependsOn` 多步编排 | 历史使用次数 **0** |
| 删除 `jarvis_subtasks` 表 | 轨迹/回合仍挂在它上面；先逻辑上禁多派，之后再并 |

## 9. 迁移分三步（每步可独立上线、可回滚）

**第一步：加键，不改行为**
- `jarvis_tasks` 补五列（`work_item_id` / `ticket_key` / `executor` / `session_ref` / `state`）；`user_jarvis_messages` 补 `ticket_key` / `meta`
- 派单时写入 `ticket_key` / `work_item_id`（= 账本条目 id）；账本 data 里补 `ticketKey` + `ticket` 可读信息
- 消息写入时带 `ticket_key` + `meta`
- 票号不再删除（`clearTaskOrigin` 停用，改由 `jarvis_tasks.ticket_key` 承接）

**第二步：改路由**
- 群消息不再广播，按 §4 选唯一目标（订阅存储仍是 `${threadKey}:${taskId}`，但**同一票据只保留最新一条**）
- 续单复用原 WorkItem，只新建 Execution
- 续单复用原 WorkItem（原账本条目），只新建 Execution

**实施记录（2026-11-24）**
- `jarvis_tasks` 已补 5 列（work_item_id / ticket_key / executor / session_ref / state），带迁移注释
- `user_jarvis_messages` 已补 ticket_key / meta，全部记忆写入点（直通、进展、汇报、未回群、网页、回复）均带票号
- 账本条目已带 ticketKey + ticket（群/卡片），前端卡片与详情可跳转（京ME `timline://`，行云 `cardUrl`）
- 群消息路由已改为单目标；同票多订阅会收敛为最新一条
- 派单限制为一单一个子任务；续单复用同一 WorkItem
- Pi 会话从 `inMemory` 改为落盘（`~/.jarvis/pi-sessions`），worker 也支持按会话文件续跑

**第三步：收紧执行**
- 派单只允许一个子任务（多子任务的调用直接拒绝并提示拆成两次）
- 启动对账、失联判定、回群兜底全部按新键工作
- 账本卡片加票据图标与跳转（§7.5），数据从账本 data 读

## 10. 验收（对应 §0 的四个故障）

| 故障 | 验收方式 |
|---|---|
| A | 同一票下派两次单（第二次是续），发一条群消息——日志只有一次投递、目标唯一 |
| B | 续单完成后，群里收到结果；把来源登记手工删掉再跑一次，仍能回群 |
| C | 并发两个任务，对话流里每条都带 `ticket_key`，能按票筛出来 |
| D | 按 `ticket_key` 聚合，能列出这张票下所有 Execution 的结论 |
