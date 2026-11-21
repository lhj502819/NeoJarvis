# superagent-v2 设计：上下文机制 + 双车道 + 审批流

参照 [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) 的机制，分六期（P0~P6）依次实现。
每期独立可交付、可验收、单独 commit+push。

## 0. 硬约束与已定决策

- **运行时状态一律进 PostgreSQL（经 Java REST），不再写 JSON 文件。** 新增通用文档表 `jarvis_agent_docs`
  承接原 JSON 侧车与后续新状态（P0 落地并迁移存量）。`config/defaults/**` 是随代码发布的模板，保持文件；
  `data/persona/**` 用户配置在 P4 随配置系统一起迁移。
- **双车道**：行云卡片 = 现成 Mandate（存在即授权，免评估直 accept）；京ME群聊 = 澄清车道（模糊不建单）。
- **京ME私聊不进 Thread 体系**，保持现有对话流。
- **Thread ↔ Task 多对多**；京ME群 Thread 划分 v1 规则：显式派发那一刻开 Thread（触发消息+其引用/回复链），
  其余消息归"群杂流"走 Gate；handback 是误判安全网。
- **反问轮不建 task**；意图确立那轮的 create 才是接单。
- 不搬 dsh 的 Policy/Mandate/Eval 完整域模型，只借机制；watchdog 职责不变（运行中任务健康），数据拉取是 Source 的事。

## P0 — 数据库状态基建（本文档约束的落地）

**做什么**
1. Java：`jarvis_agent_docs` 表（user_id, kind, doc_key, data JSONB, 唯一(user_id,kind,doc_key)，id 自增保证插入序）
   + `AgentDocMapper` + `AgentDocService` + `AgentDocController`：
   `GET /api/docs/{kind}?prefix=&limit=`（按 id 倒序）/ `GET /api/docs/{kind}/{key}` / `PUT` upsert / `DELETE`。
2. TS：`shared/docs.ts`（docGet/docPut/docDelete/docList，走 server-client，X-Internal-User）。
3. 迁移存量侧车（导出 API 不变，内部换存储；首次读取时从旧 JSON 导入一次，成功后删旧文件）：
   - `task-origins.json` → kind=`task-origin`
   - `message-origins.json` → kind=`message-origin`
   - `jdsme-source-state.json`（游标）→ kind=`jdsme-cursor`
   - `data/timeline/*`（每消息时间线）→ kind=`timeline`，key=messageId
   - `comms.jsonl`（沟通日志）→ kind=`comms`，key=`<at>-<seq>` 追加
4. 单测改为注入内存实现（存储接口化），不再依赖临时目录文件。

**验收**：mvn compile + 启动建表；vitest 绿；curl 文档端点 put/get/list/delete 通；
重启后端后 setTaskOrigin/setMessageOrigin/timeline/comms 行为不变；旧 JSON 被清掉。

## P1 — 上下文瘦身（卡片三元组 + 读资源表 + read_context）

**做什么**
1. `jarvis/context-resources.ts`：读资源路由表 —— `task/<id>`、`task/<id>/reports`、`task/<id>/report/<n>`、
   `thread/<key>`、`message/<id>`、`artifact/<id>`、`trace/<id>`、`conversation`。统一分页：列表默认 20 上限 50，
   文本默认 4000 上限 8000 字符；**页面上每个 ID 都必须经此表可读**。
2. `read_context(resource, offset?, limit?)` 工具：Jarvis 全量版；小弟受限版（只能读自己任务相关对象，
   其余 redact——借 dsh `executor: true` + 读时校验）。
3. think() 卡片化：任务摘要 → `{id,title,state,preview(160字),chars,read}`（≤8 张）；对话 → 最近 5 轮全文 +
   更早 stub `{ts,role,preview(50字),read}`；钉住制品保持全文。
4. 预算单测：断言卡片/预览尺寸上限，防漂移。

**验收**：think() prompt 长度显著下降（[perf] 日志前后对比）；Jarvis 能按指针读回全文并答对细节；
全部测试绿；消息链路零变化。

## P2 — Thread + 订阅直通 + handback

**做什么**
1. 文档表上建 `thread` / `trigger` / `subscription` 三个 kind 的存储与 intake 流程
   （`jarvis/a2a/intake.ts` 或并入 orchestrator 分流）。
2. 京ME群 Thread 划分 v1：显式派发开 Thread；订阅 kind=`origin`。
3. 订阅直通：命中订阅的消息 → `deliverToWorker(taskId, trigger)` 直接进小弟会话，不进 brain；
   Router 只收 follow_up 通知（event-reply 通道照常在 web 聊天可见）。
4. worker `handback(reason)` 工具 → 消息回流重评估；已结束任务收到人的消息 → resume。
5. Trigger 幂等：同 msgId 只入一次、只投一次。

**验收**：群里同任务后续消息不再触发 brain think（日志验证）；handback 后重新路由正确；
私聊行为与 P1 完全一致。

## P3 — 评估窗口 + 结构化 Decision（车道B 大脑）

**做什么**
1. `threadWindow`：候选评估上下文 = Thread 前 5 条 + 触发消息前后各 5 条（400字/邻位1200字，
   `omitted_before/after` 计数）+ related_tasks 卡（≤8）。
2. 评估专用 prompt（改造 message-router 内置 skill）：输出结构化 Decision `{accept|attach|ignore, intent_evidence}`。
3. **反问轮不建 task** 硬规则进 prompt 与代码双重约束；连续消息即自然澄清，最后一条才接单。

**验收**：模糊群聊消息不建任务、少 token；意图确立后才建；决策带证据可追溯。

## P4 — Source 可配置 + Gate 标准化

**做什么**
1. Source kind/instance 模型：kind 声明 configSchema，instance 存文档表（kind=`source-instance`）；
   jdsme.json 配置迁入。
2. ConfigPage"事件源"分区按 schema 渲染表单（启停/监听范围/准入格）。
3. Gate 统一输出 `{strength: explicit|inferred|filtered, basis, reason}`；
   准入表（每来源：仅显式/视为候选/忽略）进配置。
4. `data/persona/**` 用户配置迁文档表（kind=`persona-config`）。

**验收**：页面改京ME白名单/准入策略即时生效；Gate 输出可观测（日志/审计）。

## P5 — 行云 Source + Policy 版本化 + 审批队列（双车道合流）

**做什么**
1. `events/sources/xingyun.ts`：复用 task-hud 通道拉行云需求（卡片创建/评论/状态流转 = Trigger；
   卡片线程 = Thread）。卡片关闭 → 绑定任务自动收尾。
2. 行云卡片 = Mandate：`basis=xingyun_card`，免评估直 accept；同卡片事件幂等归一 Ticket。
3. Policy 版本化：规则哈希 `policyVersion`；Mandate 记录依据（版本/规则/来源）。
4. 审批队列：accept mode 分 `auto | approval | observe`（全局/每 Source 两层粒度）；
   approval → PendingApproval（kind=`approval`）→ 审批卡 UI + 京ME推送 + 超时策略；
   批准 → 原子建任务（Mandate.basis=审批记录ID）；拒绝 → 记录理由可审计。

**验收**：行云建卡→自动派单；需审批的走队列，批准后派单；卡片关闭→任务结束；审批记录可审计。

## P6 — 收尾

worker 读边界 redact 补全（跨任务/决策不可见）；`conversation` 资源化打磨；预算监控进 CI；
（可选）watchdog 会话化；（可选）推测执行（静默复现修复）。

## 里程碑纪律

- 每期：实现 → vitest + tsc（不接管道）→ 手工冒烟 → commit+push。P2/P3 动消息链路，回退点必须干净。
- 每期验收不过不进下一期。

---

## 实施记录(2026-11-08)

| 期 | 提交 | 内容 | 状态 |
|---|---|---|---|
| P0 | 52179fa | jarvis_agent_docs 通用文档表 + TS docs 客户端;task-origin/message-origin/jdsme游标/timeline/comms 全部迁 DB | ✅ |
| P1 | 5a70576 | 读资源表 + read_context 工具(Jarvis 全量/小弟受限) + think() 卡片化(任务/对话/技能目录);prompt 27612→11802 字符(-57%) | ✅ |
| P2 | 83fb3bf | Thread/Trigger/Subscription + 京ME群订阅直通 + handback 防乒乓 + Trigger 幂等 | ✅ |
| P3 | 10bf01c | 评估窗口(线程最近消息+omitted计数) + 接单门槛(三事实/反问轮不建任务) | ✅ |
| P4 | 13e301d | persona 配置迁 DB(写入库读缓存) + Source kind/instance 注册表 + Gate 结构化判定(explicit/candidates/ignore) + ConfigPage 事件源分区 | ✅ |
| P5 | 745046f | 行云需求源(车道A:卡片=Mandate) + 审批队列(approval/auto)+ Policy 版本 + 卡片关闭自动收尾 | ✅ |
| P6 | (本次) | skillCatalogLines 预算函数化 + 预算单测;实施记录 | ✅ |

### 验证记录(2026-11-08 浏览器+API 实测)

**已实战验证**:
- P0:文档表 CRUD(curl 全套/404);jdsme 游标真实落 DB;timeline/comms 从 DB 还原;settings 跨重启持久化
- P1:prompt 27612→11802(-57%,分区日志);read_context 实战 6 类资源(conversation/message/tasks/task/trace ×2)
- P2/P3:历史京ME消息种 origin 后徽章渲染+标注剥离(浏览器实测);行云空卡正确反问不建任务(P3 纪律)
- P4:ConfigPage 事件源分区渲染(两源卡+审批队列)与 UI 保存链路(UI→PUT→文档表);settings 端点
- P5:审批队列 UI(徽章/批准/驳回/最近已处理)→批准即派工(后台 think 日志+聊天流气泡)
  —— 行云来源徽章"云" chip + 回复"已回 行云卡"(channel 字段)
- 用户隔离:测试用户与主人的审批/消息桶互不可见

**待用户配合的真实链路**(单测已覆盖逻辑,缺真实外部事件):
- P2 直通全链:京ME群在任务执行中真人发消息(日志应出 `[events] 群消息直通`)
- P5 行云实战:配置 sprintId 后真实卡片→审批→执行→卡片关闭收尾;审批京ME推送(需 ownerErp)

### 遗留与说明
- **agent-profile(研发分身)仍文件存储**:该模块把配置物化成 skill 目录供 Pi SDK 加载,
  文件是其运行接口而非单纯存储;迁移=源头入库+物化落盘双写,牵动用户自建模块,待与作者对齐后单独做。
- watchdog 会话化 / 推测执行(静默复现修复) / 行云卡片评论同步 / Thread 细化聚类:设计文档标注的可选项,未排期。
- **JoySpace 出口已接**(ef924f0/3b6ab9d):one-ai-native 自带 /chat/me/joyspace/create(markdown→在线文档+成员分享),
  Jarvis(send_joydoc,建完可即发京ME)与小弟(joydoc_create,链接写汇报)双工具落地;
  **MCP→Pi 桥接为基建待办**(buildUserMcpServers 是迁移降级实现返回空数组,MCP 工具运行时不存在;
  接 GitHub/Slack 等外部 MCP 时须先补此桥接)
- **MCP↔Pi 桥接已补齐**(基建,验证期):`mcp-stdio.ts`(JSON-RPC over stdio,
  initialize/tools/list/tools/call,spawn error 处理,进程级共享池+10min 空闲回收)+
  `buildUserMcpServers` 实装(三来源同名 DB 覆盖 hub,黑名单过滤,降级只丢自身)。
  **设计取舍:每 server 一个发现式代理工具**(不传 tool=列清单)而非直通映射——
  13 个 server 直通会注入 100+ 工具 schema(每请求 ~15k token 常驻)。
  实测:stdio 型 5 个代理激活(context7 对真实服务完成发现调用);**sse/http 型待批次二**
  (~/.claude.json 里 japi-api-docs/one_knowledge 等 JD 网关 majority)。
- **运行面板已上线**(41146cd,原型 diagram/jarvis-runtime-panel/):工作台"运行"入口。
  消息处理流水(mtrace 文档表,300 条滚动,7 采集点)+ 详情(处理链/上下文组装条形/机制命中 ✓—)+
  队列/审批/事件源心跳(计数器)/记忆构成。web 消息同链;采集永不阻塞主流程。
- **双运行时已上线**(f4d8aad7):AgentRuntime 中立契约(RuntimeTool JSON Schema +
  onDelta/onEvent 语义对齐),llm.rawLlmCall 按 settings.runtime / env JARVIS_RUNTIME
  分发 pi|claude。claude.ts:query() + createSdkMcpServer(Zod 转换)+ stream_event 映射 +
  settingSources=[] 隔离;冒烟实测网关+工具往返 11.2s。
  **Phase B 已完成**(f37d3960):小弟会话 dispatchToAgent 按 runtime 分发,
  claude-worker.ts 同契约(progress/轨迹/回合/写文件/重试/abort),跟进消息
  收件箱+resume 续跑(不中断在跑 query);skill 软链 workDir/.claude/skills。
  实战坑:平台二进制需显式装(legacy-peer-deps 跳过 optional dep)、
  PATH 旧 CLI 版本握手不匹配、cwd 不存在报误导性 failed to launch(先 mkdir)。
- **【待办】队列面板**(Dashboard 侧栏,MonitorPanel 同级):①运行中任务 + 排队的后台消息(orchestrator 暴露 GET /api/queue);②待审批前 3 条(复用 /api/approvals);③事件源心跳(上次轮询/游标/放行与过滤计数,记 source-instance 或 health 文档)。用户已确认要做,排在功能验证之后。
- 行云轮询默认关闭(enabled+sprintId 需在配置页→事件源里开启);审批模式默认 approval。

## 任务账本(task ledger)—— task-hud 内核收编(2026-11-21 定稿)

**定位**:搬 task-hud 的「通用任务账本 + 派发模型」内核,行云降级为来源适配器之一。
jarvis 缺口:①口头任务无着落点(接单门槛不满足只反问,任务即丢);②记账与派发耦合(create_task 即派,没有"记下来稍后干")。

### 数据模型(PG,勿写 JSON)
- **tasks**:id / source('xingyun'|'local'|'jdsme'|…,来源是字段不是分表)/ external_ref(行云 cardId)/ title / description / priority / status / branch / workdir / created_at / updated_at。本地临时任务 id 前缀 `local:`,行云任务 external_ref=cardId。
- **claims**:task_id / claim_id / platform('jarvis'|'codex'|'claudecode'|…)/ agent_name / workdir / branch / started_at / ended_at。一次执行一条;**写入权与认领结束解耦**(照搬 HUD:认领结束后仍可用 claim_id 补记,作废仅发生在重认领/解绑)。
- **artifacts / release_todos / notes**:task_id 关联;待办含 category / due_date / **idempotency_key**(防 hook 重试重复)。

### 状态机(HUD 原样,纪律做进代码而非提示词)
`todo → in_progress → ready_for_integration → verifying → ready_for_release → done`;`waiting_user`(任意阶段,联动反问);`shelved`(出口,仅 Sir)。
**代码层硬约束**:done / shelved 只接受用户操作,模型工具调用直接拒绝;Agent 收尾最高 ready_for_integration / verifying。

### 记账 ≠ 派发(核心纪律)
`add_task` 只入账(todo);`ledger.dispatch(taskId)` 统一派发入口 → 建执行单 → dispatchToAgent → claim。
触发方式:看板 ⚡ / 对话"开始干" / 京ME 里说一声 / (可选)晨报自动派高优。
**接单门槛新增第四出路**:意图确立但不急于现在干 → 先记账不派发,看板等 Sir 挑时机。

### 派发闭环(执行层是 jarvis 已有资产,HUD 从来没有)
dispatch → claim(platform='jarvis',agent_name=`Jarvis·<会话名>`)→ 执行(**ticketKey 接力复用**:`xingyun:<cardId>` 即账本外键,无需改)→ 收尾回写:
completed → ready_for_integration;反问/handback → waiting_user;产物登记(add_task_artifact);上线待办提取(add_release_todo);**永不自动 done**。
jarvis 的 create_task(执行单)与账本任务是两个层次:执行单.claim → 账本任务,不合并。

### 来源适配器
- **行云**:迭代同步(sync_current_iteration 语义:我创建/处理/负责 的未完成并集,只读不回写)+ 卡事件 upsert;接口细节抄 task-hud `xingyun-client.mjs`。
- **对话**:think 工具 `add_task`;**京ME**:群里"帮我把X办了/记个任务";**看板**:web 任务管理页(类 HUD 泳道);**外部 CLI**:jarvis-server.mjs 加账本工具,Codex/Claude Code 经 MCP 认领同一账本(jarvis 小弟只是众多 agent 之一)。

### 阶段
P1 账本内核(表+工具+对话记账路径+think 账本摘要卡)→ P2 派发闭环(dispatch 统一入口+回写自动化+waiting_user 联动)→ P3 行云适配器+外部 CLI 兼容 → P4 看板页+HUD sqlite 一次性导入+上报服务端(可选)。
原型:diagram/jarvis-task-ledger/(集成架构 + 任务管理页)。

## 数据层切换:Java+PG → Node+SQLite(v0.4,2026-11-21)

**动机**:单用户单写者,JVM+PG 常驻太重(四进程栈砍成 TS 单进程);PG 独占能力(pgvector/LISTEN-NOTIFY)零使用。

**做法**:契约保真移植 —— `shared/store.ts`(node:sqlite)承接 Java 全部 TS 消费契约(38+ 端点/14 组资源),
`shared/server-client.ts` 改进程内分发,**102 个调用点零改动**;错误消息保持 `-> 404` 格式(isNotFound 判空契约)。
id 格式/summary 拼装/topics 提取/50K 轨迹截断/各表上限/排序全部逐条对齐 Java 服务(迁移证据见 Java 控制器)。

- 密文兼容:api_key_enc/env_enc(AES-256-GCM)与 Java CryptoUtil 逐字节兼容,PG 旧密文原样可解
- 文件落盘同路径:~/.jarvis/artifacts、~/.jarvis/chat-images(uri=file://)
- 一次性迁移:desktop/scripts/migrate-pg-to-sqlite.mts(psql row_to_json → SQLite),4,978 行/20 表全量迁入
- 单写者纪律:只有 TS 进程开 ~/.jarvis/jarvis.db(WAL);外部 CLI/task-hud/Electron 走 HTTP 不碰库文件
- 验证:20 个 store 契约测试 + 全量 293/293;凭证解密/对话史/游标/定时任务经新栈实测
- **回滚开关**:设 JARVIS_SERVER_URL 即切回 Java HTTP(server/ 代码冻结保留);PG 由 brew services 停止
