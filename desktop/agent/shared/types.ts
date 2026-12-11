// ─── Task Types ───

export type TaskStatus =
  | 'created'
  | 'planning'
  | 'confirming'
  | 'executing'
  | 'blocked'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type SubTaskStatus =
  | 'pending'
  | 'running'
  | 'input-required'
  | 'completed'
  | 'failed'
  | 'cancelled'

export interface Task {
  id: string
  name: string
  description: string
  status: TaskStatus
  plan?: string
  // ── 实体模型 v2(docs/entity-model.md):Execution 的归属与现场 ──
  /** 归属工作项 = 账本条目 id;续单复用同一个 workItemId */
  workItemId?: string
  /** 归属票据:jdsme:group:<id> / xingyun:<cardId> / local:web / cron:<id>(永不清除) */
  ticketKey?: string
  /** 执行载体 */
  executor?: 'worker' | 'claude-code'
  /** 程序分配的任务工作空间(不靠模型生成;派单成功后绑定到任务上) */
  workdir?: string
  /** 执行生命周期(与 status 并存,迁移期) */
  state?: 'starting' | 'running' | 'done' | 'failed' | 'lost' | 'cancelled'
  /** 会话句柄:worker={kind,sessionFile} / claude-code={kind,claudeSessionId,workspaceId,surfaceId,workdir} */
  sessionRef?: Record<string, unknown>
  subtasks: SubTask[]
  result?: string
  error?: string
  createdAt: string
  updatedAt: string
}

export interface SubTask {
  id: string
  taskId: string
  userId?: string
  name: string
  description: string
  assignee: string
  /** 语义领域标签（聚类主键）——如「技术调研」「差旅出行」「jarvis开发」。专家按此维度沉淀。 */
  domain?: string
  /** 门牌号辅料——仅开发/改代码类任务需要，标明去哪个仓库干活。 */
  cwd?: string
  /** 执行载体:worker=内置小弟(默认,进程内);claude-code=cmux 终端 Claude Code(外部会话,report_execution 回报) */
  executor?: 'worker' | 'claude-code'
  status: SubTaskStatus
  progress?: string
  result?: string
  error?: string
  blockedReason?: string
  dependsOn?: string[]
  startedAt?: string
  turnCount?: number
  retryCount?: number
  tokensInput?: number
  tokensOutput?: number
  createdAt: string
  updatedAt: string
  /** 'permanent' = 正式团队成员(recipe), 'adhoc' = 临时工 */
  agentType?: 'permanent' | 'adhoc'
  /** 可读的 agent 名 */
  agentName?: string
}

export interface SubTaskTurn {
  id: string
  subtaskId: string
  turnIndex: number
  text: string
  startedAt: string
  endedAt?: string
  createdAt: string
}

export interface SubtaskMessage {
  id: string
  from: string
  to: string
  role: string
  parts: Array<{ kind: string; text?: string }>
  timestamp: string
}

export interface TaskDetail {
  task: Task
  turnsBySubtask: Record<string, SubTaskTurn[]>
  messagesBySubtask: Record<string, SubtaskMessage[]>
  conversation: {
    contextId: string
    participants: string[]
    messages: SubtaskMessage[]
  } | null
  artifacts?: Array<{ id: string; type: string; title: string; language?: string; version: number; createdAt: number }>
}

// ─── Agent Recipe Types ───

export interface AgentRecipe {
  id: string
  name: string
  description: string
  systemPrompt: string
  tools: string[]
  skills: string[]
  model: string
  context: Record<string, unknown>
  persistent: boolean
  usageCount: number
  createdBy: 'builtin' | 'jarvis'
  createdAt: string
  lastUsedAt: string
  /** 拟人化头像:单个 emoji(如 🔍),缺省由前端兜底渲染首字符。字段兼容以后换真实图 URL。 */
  avatar?: string
}

export interface AdhocAgent {
  id: string
  userId: string
  domain: string
  taskCount: number
  lastTaskDescription: string
  cwd?: string
  topics: string[]
  lastSessionId?: string
  promoted: boolean
  createdAt: string
  updatedAt: string
}

// ─── Message Types ───

export interface JarvisMessage {
  id: string
  role: 'user' | 'jarvis' | 'system'
  content: string
  taskRef?: string
  timestamp: string
}

// ─── Intent Types ───

export type IntentType =
  | 'new_task'
  | 'query_progress'
  | 'provide_input'
  | 'cancel_task'
  | 'adjust_task'
  | 'confirm'
  | 'casual_chat'

export interface Intent {
  type: IntentType
  taskId?: string
  detail?: string
}

// ─── Chat Image (用户发给 Jarvis 的图片) ───

export interface ChatImage {
  mediaType: string   // image/png | image/jpeg | image/webp | image/gif
  data: string        // base64(不含 data URL 前缀)
}
