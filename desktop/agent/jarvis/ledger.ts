import { randomUUID } from 'node:crypto'
import { docGet, docList, docPut } from '../shared/docs.js'

/**
 * 任务账本(P1,task-hud 内核收编):
 * 通用任务模型 —— 行云卡/本地临时/京ME 口头任务统一入账,先记账后派发。
 *
 * 存储:文档表(kind='ledger-task',一任务一文档,认领/产物/待办/备注内嵌)——
 * 个人账本量级(几十~几百条),跨任务聚合(待办汇总/状态计数)TS 侧过滤足够;
 * 量级上来再迁正式表。
 *
 * 纪律做进代码(不靠提示词):
 *   - done / shelved / ready_for_release 仅 Sir(actor='agent' 直接拒绝)
 *   - Agent 可改:in_progress / waiting_user / ready_for_integration / verifying
 *   - 记账 ≠ 派发:addLedgerTask 只入账,派发走 ledger.dispatch(P2)/create_task
 *   - claim 一次执行一条;新认领自动结束旧认领(写入权与认领结束解耦,照搬 HUD)
 *   - 上线待办幂等:idempotencyKey 相同的重复登记不产生第二条
 */

export const LEDGER_DOC_KIND = 'ledger-task'

export type LedgerSource = 'local' | 'xingyun' | 'jdsme'
export type LedgerStatus =
  | 'todo' | 'in_progress' | 'waiting_user'
  | 'ready_for_integration' | 'verifying' | 'ready_for_release'
  | 'done' | 'shelved'
export type LedgerPriority = 'high' | 'medium' | 'low'

/** 状态展示名(HUD 原样,看板列序也按这个排)。 */
export const LEDGER_STATUS_LABEL: Record<LedgerStatus, string> = {
  todo: '待启动',
  in_progress: '执行中',
  waiting_user: '待我处理',
  ready_for_integration: '待联调',
  verifying: '待验证',
  ready_for_release: '待上线',
  done: '已完成',
  shelved: '搁置',
}

/** 看板泳道列序(done/shelved 也在看板上,排最后)。 */
export const LEDGER_BOARD_ORDER: LedgerStatus[] = [
  'todo', 'in_progress', 'waiting_user', 'ready_for_integration', 'verifying', 'ready_for_release', 'done', 'shelved',
]

/** Agent(模型工具调用)允许设置的状态;其余仅 Sir。 */
const AGENT_ALLOWED_STATUSES = new Set<LedgerStatus>(['in_progress', 'waiting_user', 'ready_for_integration', 'verifying'])

export interface LedgerClaim {
  claimId: string
  platform: 'jarvis' | 'codex' | 'claudecode' | 'cursor' | 'joycode' | string
  agentName: string
  workdir?: string
  branch?: string
  /** 平台侧执行单 id:jarvis 平台=执行单 task id(Codex 等外部平台留空/自填) */
  jarvisTaskId?: string
  startedAt: string
  endedAt?: string
}

export interface LedgerArtifact {
  id: string
  kind: 'link' | 'file'
  name: string
  url?: string
  filePath?: string
  description?: string
  createdAt: string
}

export interface LedgerTodo {
  id: string
  content: string
  category?: string
  dueDate?: string
  completed: boolean
  completionNote?: string
  idempotencyKey?: string
  createdAt: string
}

export interface LedgerNote {
  id: string
  content: string
  author: 'jarvis' | 'sir'
  createdAt: string
}

export interface LedgerTask {
  id: string
  source: LedgerSource
  externalRef?: string
  title: string
  description?: string
  prd?: string
  priority: LedgerPriority
  status: LedgerStatus
  branch?: string
  workdir?: string
  claims: LedgerClaim[]
  artifacts: LedgerArtifact[]
  todos: LedgerTodo[]
  notes: LedgerNote[]
  createdAt: string
  updatedAt: string
}

const now = () => new Date().toISOString()
const shortId = () => randomUUID().slice(0, 8)

// ── 存取 ──

async function putTask(userId: string, task: LedgerTask): Promise<void> {
  task.updatedAt = now()
  await docPut(userId, LEDGER_DOC_KIND, task.id, task)
}

export async function getLedgerTask(userId: string, taskId: string): Promise<LedgerTask | null> {
  return docGet<LedgerTask>(userId, LEDGER_DOC_KIND, taskId)
}

export async function listLedgerTasks(userId: string, filter?: { status?: LedgerStatus; source?: LedgerSource; includeClosed?: boolean }): Promise<LedgerTask[]> {
  const items = await docList<LedgerTask>(userId, LEDGER_DOC_KIND, '', 500)
  let tasks = items.map(i => i.data)
  if (filter?.status) tasks = tasks.filter(t => t.status === filter.status)
  if (filter?.source) tasks = tasks.filter(t => t.source === filter.source)
  if (!filter?.includeClosed) tasks = tasks.filter(t => t.status !== 'done' && t.status !== 'shelved')
  return tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

// ── 记账(add ≠ dispatch:只入账,绝不触发派发)──

export interface AddLedgerTaskInput {
  source?: LedgerSource
  externalRef?: string
  title: string
  description?: string
  prd?: string
  priority?: LedgerPriority
}

export async function addLedgerTask(userId: string, input: AddLedgerTaskInput): Promise<LedgerTask> {
  const source = input.source ?? 'local'
  const ref = input.externalRef?.trim()
  // 行云/京ME 来的任务按来源身份入账:同一张卡重复同步=更新,不重复建条
  const id = ref ? `${source}:${ref}` : `${source}:${shortId()}`
  const existing = await getLedgerTask(userId, id)
  if (existing) {
    existing.title = input.title || existing.title
    if (input.description !== undefined) existing.description = input.description
    if (input.prd !== undefined) existing.prd = input.prd
    if (input.priority) existing.priority = input.priority
    await putTask(userId, existing)
    return existing
  }
  const task: LedgerTask = {
    id,
    source,
    ...(ref ? { externalRef: ref } : {}),
    title: input.title,
    ...(input.description ? { description: input.description } : {}),
    ...(input.prd ? { prd: input.prd } : {}),
    priority: input.priority ?? 'medium',
    status: 'todo',
    claims: [],
    artifacts: [],
    todos: [],
    notes: [],
    createdAt: now(),
    updatedAt: now(),
  }
  await putTask(userId, task)
  return task
}

// ── 状态更新(纪律硬门禁)──

export interface UpdateLedgerTaskPatch {
  status?: LedgerStatus
  priority?: LedgerPriority
  branch?: string
  workdir?: string
  title?: string
  description?: string
}

export class LedgerForbidden extends Error {
  constructor(msg: string) { super(msg); this.name = 'LedgerForbidden' }
}

export async function updateLedgerTask(
  userId: string,
  taskId: string,
  patch: UpdateLedgerTaskPatch,
  opts: { actor: 'user' | 'agent'; note?: string },
): Promise<LedgerTask> {
  const task = await getLedgerTask(userId, taskId)
  if (!task) throw new Error(`账本任务 ${taskId} 不存在`)
  if (patch.status) {
    // done/shelved 仅 Sir(与授权边界同构:上线确认永远留给 Sir)
    if (opts.actor === 'agent' && !AGENT_ALLOWED_STATUSES.has(patch.status)) {
      throw new LedgerForbidden(
        `状态「${LEDGER_STATUS_LABEL[patch.status]}」仅 Sir 可设置(Agent 侧已拒绝)。你需要请 Sir 在看板或对话里亲自确认。`)
    }
    task.status = patch.status
    if (opts.note) task.notes.push({ id: `note-${shortId()}`, content: opts.note, author: opts.actor === 'agent' ? 'jarvis' : 'sir', createdAt: now() })
  }
  if (patch.priority) task.priority = patch.priority
  if (patch.branch !== undefined) task.branch = patch.branch || undefined
  if (patch.workdir !== undefined) task.workdir = patch.workdir || undefined
  if (patch.title) task.title = patch.title
  if (patch.description !== undefined) task.description = patch.description
  await putTask(userId, task)
  return task
}

// ── 认领(claim:一次执行一条)──

export interface ClaimLedgerInput {
  platform: LedgerClaim['platform']
  agentName: string
  workdir?: string
  branch?: string
  jarvisTaskId?: string
}

export async function claimLedgerTask(userId: string, taskId: string, input: ClaimLedgerInput): Promise<{ task: LedgerTask; claim: LedgerClaim }> {
  const task = await getLedgerTask(userId, taskId)
  if (!task) throw new Error(`账本任务 ${taskId} 不存在`)
  // 新认领自动结束旧认领(旧会话作废;写入权与认领结束解耦,补记仍可用旧 claimId)
  for (const c of task.claims) if (!c.endedAt) c.endedAt = now()
  const claim: LedgerClaim = {
    claimId: `claim-${shortId()}`,
    platform: input.platform,
    agentName: input.agentName,
    ...(input.workdir ? { workdir: input.workdir } : {}),
    ...(input.branch ? { branch: input.branch } : {}),
    ...(input.jarvisTaskId ? { jarvisTaskId: input.jarvisTaskId } : {}),
    startedAt: now(),
  }
  task.claims.push(claim)
  if (input.branch) task.branch = input.branch
  if (input.workdir) task.workdir = input.workdir
  if (task.status === 'todo' || task.status === 'waiting_user' || task.status === 'shelved') task.status = 'in_progress'
  await putTask(userId, task)
  return { task, claim }
}

/** 结束本次认领(交棒展示事实,不作废写入权);可选顺带推进状态。 */
export async function endLedgerClaim(userId: string, taskId: string, claimId: string, status?: LedgerStatus): Promise<LedgerTask> {
  const task = await getLedgerTask(userId, taskId)
  if (!task) throw new Error(`账本任务 ${taskId} 不存在`)
  const claim = task.claims.find(c => c.claimId === claimId)
  if (claim && !claim.endedAt) claim.endedAt = now()
  if (status) {
    if (!AGENT_ALLOWED_STATUSES.has(status)) throw new LedgerForbidden(`状态「${LEDGER_STATUS_LABEL[status]}」仅 Sir 可设置`)
    task.status = status
  }
  await putTask(userId, task)
  return task
}

/** 当前活跃 claim(看板"当前执行");没有则 null。 */
export function activeClaim(task: LedgerTask): LedgerClaim | null {
  return task.claims.filter(c => !c.endedAt).at(-1) ?? null
}

// ── 产物 / 上线待办 / 备注 ──

export async function addLedgerArtifact(userId: string, taskId: string, input: Omit<LedgerArtifact, 'id' | 'createdAt'>): Promise<LedgerArtifact> {
  const task = await getLedgerTask(userId, taskId)
  if (!task) throw new Error(`账本任务 ${taskId} 不存在`)
  const artifact: LedgerArtifact = { ...input, id: `art-${shortId()}`, createdAt: now() }
  task.artifacts.push(artifact)
  await putTask(userId, task)
  return artifact
}

export async function addLedgerTodo(userId: string, taskId: string, input: { content: string; category?: string; dueDate?: string; idempotencyKey?: string }): Promise<{ todo: LedgerTodo; deduped: boolean }> {
  const task = await getLedgerTask(userId, taskId)
  if (!task) throw new Error(`账本任务 ${taskId} 不存在`)
  const key = input.idempotencyKey?.trim()
  if (key) {
    const hit = task.todos.find(t => t.idempotencyKey === key)
    if (hit) return { todo: hit, deduped: true }   // hook 重试/重复登记:幂等返回已有条
  }
  const todo: LedgerTodo = {
    id: `todo-${shortId()}`,
    content: input.content,
    ...(input.category ? { category: input.category } : {}),
    ...(input.dueDate ? { dueDate: input.dueDate } : {}),
    completed: false,
    ...(key ? { idempotencyKey: key } : {}),
    createdAt: now(),
  }
  task.todos.push(todo)
  await putTask(userId, task)
  return { todo, deduped: false }
}

export async function completeLedgerTodo(userId: string, taskId: string, todoId: string, completed: boolean, completionNote?: string): Promise<LedgerTask> {
  const task = await getLedgerTask(userId, taskId)
  if (!task) throw new Error(`账本任务 ${taskId} 不存在`)
  const todo = task.todos.find(t => t.id === todoId)
  if (!todo) throw new Error(`上线待办 ${todoId} 不存在`)
  todo.completed = completed
  if (completionNote) todo.completionNote = completionNote
  await putTask(userId, task)
  return task
}

export async function listReleaseTodos(userId: string, opts?: { completed?: boolean }): Promise<Array<{ task: Pick<LedgerTask, 'id' | 'title' | 'status'>; todo: LedgerTodo }>> {
  const tasks = await listLedgerTasks(userId, { includeClosed: true })
  const out: Array<{ task: Pick<LedgerTask, 'id' | 'title' | 'status'>; todo: LedgerTodo }> = []
  for (const task of tasks) {
    for (const todo of task.todos) {
      if (opts?.completed !== undefined && todo.completed !== opts.completed) continue
      out.push({ task: { id: task.id, title: task.title, status: task.status }, todo })
    }
  }
  return out.sort((a, b) => (a.todo.dueDate ?? '9999').localeCompare(b.todo.dueDate ?? '9999'))
}

export async function addLedgerNote(userId: string, taskId: string, content: string, author: LedgerNote['author'] = 'jarvis'): Promise<LedgerTask> {
  const task = await getLedgerTask(userId, taskId)
  if (!task) throw new Error(`账本任务 ${taskId} 不存在`)
  task.notes.push({ id: `note-${shortId()}`, content, author, createdAt: now() })
  await putTask(userId, task)
  return task
}

// ── 上下文卡(think 注入)与看板摘要 ──

export function ledgerCardLine(t: LedgerTask): string {
  const claim = activeClaim(t)
  const bits = [
    `[${LEDGER_STATUS_LABEL[t.status]}]`,
    `${t.id} ${t.title}`,
    t.priority !== 'medium' ? `(${t.priority === 'high' ? '高' : '低'}优)` : '',
    claim ? `▸${claim.agentName}` : '',
  ].filter(Boolean)
  return `- ${bits.join(' ')}`
}

/** 纯函数:think 注入的账本摘要(活动任务卡,预算封顶)。空账本返回空串。 */
export function formatLedgerSummary(tasks: LedgerTask[], maxItems = 10): string {
  const open = tasks.filter(t => t.status !== 'done' && t.status !== 'shelved')
  if (open.length === 0) return ''
  const lines = open.slice(0, maxItems).map(ledgerCardLine)
  const tail = open.length > maxItems ? `\n(共 ${open.length} 条活动任务仅显示 ${maxItems};完整列表 read_context 'ledger')` : `\n(任务详情 read_context 'ledger/<id>';记账 add_task,派发须经 Sir 触发)`
  return `### 任务账本(行云/本地/京ME 来的活;记账 ≠ 派发)\n${lines.join('\n')}${tail}`
}

export async function ledgerSummarySection(userId: string): Promise<string> {
  try {
    const tasks = await listLedgerTasks(userId, { includeClosed: false })
    return formatLedgerSummary(tasks)
  } catch {
    return ''   // 账本拉不到不阻塞 think
  }
}

/** 看板聚合计数(web 任务管理页用)。 */
export function ledgerBoardCounts(tasks: LedgerTask[]): Record<LedgerStatus, number> {
  const counts = Object.fromEntries(LEDGER_BOARD_ORDER.map(s => [s, 0])) as Record<LedgerStatus, number>
  for (const t of tasks) counts[t.status]++
  return counts
}

// ── 派发闭环(P2):执行单结算 → 账本回写 ──

/**
 * 执行单收尾回写(finalizeAndReport 调用,永不抛错):
 *   - 找到 claim.jarvisTaskId 挂接的账本任务,结束本次认领
 *   - completed → 待联调(仅从 执行中/待我处理 推进,不高位回退);failed → 保持执行中 + 备注
 *   - 永不自动 done —— 上线确认留给 Sir
 */
export async function ledgerWriteback(userId: string, jarvisTaskId: string, finalStatus: 'completed' | 'failed'): Promise<void> {
  try {
    const tasks = await listLedgerTasks(userId, { includeClosed: true })
    for (const task of tasks) {
      const claim = task.claims.find(c => c.jarvisTaskId === jarvisTaskId)
      if (!claim) continue
      if (!claim.endedAt) claim.endedAt = now()
      if (finalStatus === 'completed' && (task.status === 'in_progress' || task.status === 'waiting_user')) {
        task.status = 'ready_for_integration'
        task.notes.push({ id: `note-${shortId()}`, content: `执行单 ${jarvisTaskId.slice(0, 8)} 完成 → 待联调(上线确认留给 Sir)`, author: 'jarvis', createdAt: now() })
      } else if (finalStatus === 'failed') {
        task.notes.push({ id: `note-${shortId()}`, content: `执行单 ${jarvisTaskId.slice(0, 8)} 失败/中断,保持执行中,待重新派发`, author: 'jarvis', createdAt: now() })
      }
      await putTask(userId, task)
    }
  } catch (err) {
    // 账本回写失败绝不影响汇报主流程
    console.log(`[ledger] 收尾回写失败(不阻塞): ${err instanceof Error ? err.message : String(err)}`)
  }
}
