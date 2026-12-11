import { DatabaseSync } from 'node:sqlite'
import { randomUUID, pbkdf2Sync, randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { encrypt, decrypt } from './crypto.js'

/**
 * 本地数据层(v0.4:Java+PG → Node+SQLite):
 * 用 node:sqlite 承接原 Java 数据服务(server/src,~13.6k 行)的全部 TS 消费契约,
 * server-client.ts 从 HTTP 转为进程内 dispatch —— 22 个消费文件、102 个调用点零改动。
 *
 * 契约保真(逐条对齐 Java 控制器/服务,证据标注在各 handler):
 *   - 错误消息保持 `server METHOD path -> 404 Not Found — …` 格式(调用方靠 /-> 404\b 判不存在)
 *   - id 生成同款:task/subtask/recipe=UUID前8hex、turn=前12、其余完整UUID、adhoc=adhoc-前8
 *   - 时间戳:多数 TEXT ISO;user_jarvis_messages.timestamp / artifacts.created_at=epoch millis
 *   - 密文兼容:api_key_enc/env_enc 走 shared/crypto.ts(AES-256-GCM),PG 旧密文原样可解
 *   - 文件落盘同路径:~/.jarvis/artifacts、~/.jarvis/chat-images(uri = file:// + 绝对路径)
 *   - 任务 summary 拼装、topics 提取/合并、50K 轨迹截断、各表上限(50 sessions/100 threads/
 *     20 adhoc topics/500 docs/100 artifacts)全部照搬 Java 服务语义
 *
 * 单写者纪律:只有本进程打开 ~/.jarvis/jarvis.db(WAL + busy_timeout);
 * jarvis-server.mjs / task-hud / Electron 均不直接触碰库文件(走 TS HTTP API)。
 */

// ─── 数据库(懒初始化:首次 dispatch 才打开,单测 import 不落盘) ───

const DB_PATH = process.env.JARVIS_DB_PATH || join(homedir(), '.jarvis', 'jarvis.db')
/** 文件落盘根(artifacts/chat-images;测试用 JARVIS_DATA_ROOT 隔离)。 */
const DATA_ROOT = process.env.JARVIS_DATA_ROOT || join(homedir(), '.jarvis')

let _db: DatabaseSync | null = null

export function getDb(): DatabaseSync {
  if (_db) return _db
  mkdirSync(dirname(DB_PATH), { recursive: true })
  const db = new DatabaseSync(DB_PATH)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec(SCHEMA_SQL)
  // 旧库补列(SQLite 无 ADD COLUMN IF NOT EXISTS,查表结构幂等加)
  const subCols = (db.prepare("PRAGMA table_info(jarvis_subtasks)").all() as Row[]).map(r => r.name)
  if (!subCols.includes('executor')) db.exec('ALTER TABLE jarvis_subtasks ADD COLUMN executor TEXT')

  // ── 实体模型 v2 补列(docs/entity-model.md)──
  // 一句话:Ticket(票) → WorkItem(=账本条目) → Execution(=本表一行,一个执行者)。
  // 这里只加键,不改行为;键从今天起就是"消息投递 / 结果回群 / 记忆溯源 / 经验聚合"的唯一依据。
  const taskCols = (db.prepare('PRAGMA table_info(jarvis_tasks)').all() as Row[]).map(r => r.name)
  const addTaskCol = (col: string, ddl: string, note: string) => {
    if (taskCols.includes(col)) return
    db.exec(`ALTER TABLE jarvis_tasks ADD COLUMN ${ddl}`)
    // SQLite 的 ALTER 不支持列注释,注释留在代码里(这是唯一可查的地方)
    console.log(`[store] jarvis_tasks += ${col} — ${note}`)
  }
  addTaskCol('work_item_id', 'work_item_id TEXT', '归属工作项:账本条目 id(WorkItem)')
  addTaskCol('ticket_key', 'ticket_key TEXT', '归属票据:jdsme:group:<id> / jdsme:dm:<erp> / xingyun:<cardId> / local:web / cron:<id>')
  addTaskCol('executor', 'executor TEXT', '执行载体:worker(内置小弟,进程内) | claude-code(cmux 终端会话)')
  addTaskCol('session_ref', 'session_ref TEXT', '会话句柄 JSON:worker={kind,sessionFile} / claude-code={kind,claudeSessionId,workspaceId,surfaceId,workdir}')
  addTaskCol('state', 'state TEXT', '执行生命周期:starting|running|done|failed|lost|cancelled(迁移期与 status 并存)')
  addTaskCol('workdir', 'workdir TEXT', '程序分配的任务工作空间(派单成功后绑定,不靠模型生成)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_jt_workitem ON jarvis_tasks(work_item_id)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_jt_ticket ON jarvis_tasks(ticket_key)')

  // 记忆消息:带上归属,才能按票溯源/聚合(文本里不塞 JSON,免得聊天区出现大括号)
  const msgCols = (db.prepare('PRAGMA table_info(user_jarvis_messages)').all() as Row[]).map(r => r.name)
  if (!msgCols.includes('ticket_key')) {
    db.exec('ALTER TABLE user_jarvis_messages ADD COLUMN ticket_key TEXT')
    console.log('[store] user_jarvis_messages += ticket_key — 这条记忆属于哪个票(永不清除)')
  }
  if (!msgCols.includes('meta')) {
    db.exec('ALTER TABLE user_jarvis_messages ADD COLUMN meta TEXT')
    console.log('[store] user_jarvis_messages += meta — JSON:taskId/subtaskId/kind/executor')
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_ujm_ticket ON user_jarvis_messages(ticket_key)')
  _db = db
  return db
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS jarvis_users (
  id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL, salt TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user', created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS jarvis_tasks (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'created', plan TEXT, result TEXT, error TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jarvis_tasks_user ON jarvis_tasks(user_id);
CREATE TABLE IF NOT EXISTS jarvis_subtasks (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL,
  assignee TEXT NOT NULL, domain TEXT, cwd TEXT, status TEXT NOT NULL DEFAULT 'pending',
  executor TEXT,
  progress TEXT, result TEXT, error TEXT, blocked_reason TEXT, depends_on TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, started_at TEXT,
  turn_count INTEGER, retry_count INTEGER, tokens_input INTEGER, tokens_output INTEGER,
  FOREIGN KEY (task_id) REFERENCES jarvis_tasks(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_jarvis_subtasks_task ON jarvis_subtasks(task_id);
CREATE TABLE IF NOT EXISTS jarvis_recipes (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL,
  system_prompt TEXT NOT NULL, tools TEXT NOT NULL, model TEXT NOT NULL DEFAULT 'sonnet',
  context TEXT NOT NULL DEFAULT '{}', persistent INTEGER NOT NULL DEFAULT 0, usage_count INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT 'jarvis', created_at TEXT NOT NULL, last_used_at TEXT,
  skills TEXT DEFAULT '[]', avatar TEXT
);
CREATE INDEX IF NOT EXISTS idx_jarvis_recipes_user ON jarvis_recipes(user_id);
CREATE TABLE IF NOT EXISTS jarvis_claude_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, session_id TEXT NOT NULL, recipe_id TEXT NOT NULL,
  domain TEXT, cwd TEXT, topics TEXT NOT NULL DEFAULT '[]', last_task_description TEXT NOT NULL,
  completed_at TEXT NOT NULL, task_count INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_jcs_user ON jarvis_claude_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_jcs_recipe ON jarvis_claude_sessions(user_id, recipe_id);
CREATE TABLE IF NOT EXISTS jarvis_state (
  user_id TEXT PRIMARY KEY, mood INTEGER NOT NULL DEFAULT 80, energy INTEGER NOT NULL DEFAULT 90,
  confidence INTEGER NOT NULL DEFAULT 70, tasks_completed_today INTEGER NOT NULL DEFAULT 0,
  messages_handled_today INTEGER NOT NULL DEFAULT 0, last_interaction_at TEXT,
  last_day_reset TEXT NOT NULL, familiarity INTEGER NOT NULL DEFAULT 50, trust_level INTEGER NOT NULL DEFAULT 45
);
CREATE TABLE IF NOT EXISTS user_jarvis_sessions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ujs_user ON user_jarvis_sessions(user_id);
CREATE TABLE IF NOT EXISTS user_jarvis_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, user_id TEXT NOT NULL,
  role TEXT NOT NULL, content TEXT NOT NULL, timestamp INTEGER NOT NULL,
  artifact_id TEXT, image_ids TEXT,
  FOREIGN KEY (session_id) REFERENCES user_jarvis_sessions(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_ujm_session ON user_jarvis_messages(session_id, "timestamp");
CREATE TABLE IF NOT EXISTS jarvis_artifacts (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, type TEXT NOT NULL, title TEXT NOT NULL,
  content TEXT, uri TEXT, language TEXT, created_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1, updated_at INTEGER, task_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_jarvis_artifacts_user ON jarvis_artifacts(user_id);
CREATE TABLE IF NOT EXISTS jarvis_agent_threads (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, participants TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jat_user ON jarvis_agent_threads(user_id);
CREATE TABLE IF NOT EXISTS jarvis_agent_messages (
  id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, sender TEXT NOT NULL, receiver TEXT NOT NULL,
  role TEXT NOT NULL, parts TEXT NOT NULL, "timestamp" TEXT NOT NULL, metadata TEXT,
  FOREIGN KEY (thread_id) REFERENCES jarvis_agent_threads(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_jam_thread ON jarvis_agent_messages(thread_id);
CREATE TABLE IF NOT EXISTS jarvis_user_credentials (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, label TEXT NOT NULL, tier TEXT NOT NULL DEFAULT 'standard',
  api_key_enc TEXT NOT NULL, base_url TEXT NOT NULL, model TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_juc_user ON jarvis_user_credentials(user_id);
CREATE TABLE IF NOT EXISTS jarvis_user_mcp_servers (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, transport TEXT NOT NULL,
  command TEXT, args_json TEXT, url TEXT, env_enc TEXT, description TEXT,
  enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_jum_name ON jarvis_user_mcp_servers(user_id, name);
CREATE TABLE IF NOT EXISTS jarvis_subtask_turns (
  id TEXT PRIMARY KEY, subtask_id TEXT NOT NULL, turn_index INTEGER NOT NULL, text TEXT NOT NULL,
  started_at TEXT NOT NULL, ended_at TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jst_subtask ON jarvis_subtask_turns(subtask_id, turn_index);
CREATE TABLE IF NOT EXISTS jarvis_adhoc_agents (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, domain TEXT NOT NULL, task_count INTEGER NOT NULL DEFAULT 0,
  last_task_description TEXT NOT NULL, cwd TEXT, topics TEXT NOT NULL DEFAULT '[]', last_session_id TEXT,
  promoted INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_jadhoc_user_domain ON jarvis_adhoc_agents(user_id, domain);
CREATE TABLE IF NOT EXISTS jarvis_chat_images (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, media_type TEXT NOT NULL,
  data TEXT, uri TEXT, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jci_user ON jarvis_chat_images(user_id);
CREATE TABLE IF NOT EXISTS jarvis_skill_prefs (
  user_id TEXT NOT NULL, skill_name TEXT NOT NULL, PRIMARY KEY (user_id, skill_name)
);
CREATE TABLE IF NOT EXISTS jarvis_mcp_prefs (
  user_id TEXT NOT NULL, mcp_name TEXT NOT NULL, PRIMARY KEY (user_id, mcp_name)
);
CREATE TABLE IF NOT EXISTS jarvis_tool_traces (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, scope TEXT NOT NULL, message_id INTEGER, subtask_id TEXT,
  turn_index INTEGER, call_index INTEGER NOT NULL, tool_call_id TEXT NOT NULL, tool_name TEXT NOT NULL,
  args TEXT, result TEXT, result_text TEXT, is_error INTEGER NOT NULL DEFAULT 0,
  bytes_original INTEGER, truncated INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL, ended_at TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tt_message ON jarvis_tool_traces(message_id) WHERE scope='jarvis';
CREATE INDEX IF NOT EXISTS idx_tt_subtask ON jarvis_tool_traces(subtask_id, turn_index, call_index) WHERE scope='subtask';
CREATE INDEX IF NOT EXISTS idx_tt_user_created ON jarvis_tool_traces(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS jarvis_agent_docs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, kind TEXT NOT NULL, doc_key TEXT NOT NULL,
  data TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (user_id, kind, doc_key)
);
CREATE INDEX IF NOT EXISTS idx_agent_docs_list ON jarvis_agent_docs(user_id, kind, id DESC);
`

// ─── 小工具 ───

const nowIso = (): string => new Date().toISOString()
const epoch = (): number => Date.now()
const uuid = (): string => randomUUID()
const shortId = (): string => randomUUID().replace(/-/g, '').slice(0, 8)
const turnId = (): string => randomUUID().replace(/-/g, '').slice(0, 12)

export class StoreError extends Error {
  constructor(readonly status: number, message: string) { super(message); this.name = 'StoreError' }
}
const nf = (msg = 'not found'): never => { throw new StoreError(404, msg) }
const bad = (msg: string): never => { throw new StoreError(400, msg) }
/** 行断言:不存在即 404(asserts 形式,调用后 row 收窄为非空)。 */
function present<T>(row: T | undefined | null, msg: string): asserts row is T {
  if (row === undefined || row === null) throw new StoreError(404, msg)
}

/** JSON 列安全解析(坏数据兜底为 fallback)。 */
function jparse<T>(text: string | null | undefined, fallback: T): T {
  if (text === null || text === undefined || text === '') return fallback
  try { return JSON.parse(text) as T } catch { return fallback }
}
/** NON_NULL 语义:null/undefined 不进对象;空串按 Java 的 blank→null 也省略。 */
function nn(v: unknown, keepEmpty = false): boolean {
  if (v === null || v === undefined) return false
  if (!keepEmpty && typeof v === 'string' && v === '') return false
  return true
}
function today(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// ─── 行 → camelCase 视图(逐表;NON_NULL) ───

// 数据映射层的行对象:任意值透传(SQLite 参数/JSON 视图),不做深类型约束
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>

function mapUser(r: Row, redacted = false): Row {
  const o: Row = { id: r.id, username: r.username, displayName: r.display_name, role: r.role, createdAt: r.created_at }
  if (!redacted) { o.passwordHash = r.password_hash; o.salt = r.salt }
  return o
}
function mapSubTask(r: Row): Row {
  const o: Row = {
    id: r.id, taskId: r.task_id, userId: r.user_id, name: r.name, description: r.description, assignee: r.assignee,
    status: r.status, turnCount: r.turn_count ?? 0, retryCount: r.retry_count ?? 0,
    tokensInput: r.tokens_input ?? 0, tokensOutput: r.tokens_output ?? 0,
    createdAt: r.created_at, updatedAt: r.updated_at,
  }
  if (nn(r.domain)) o.domain = r.domain
  if (nn(r.cwd)) o.cwd = r.cwd
  if (nn(r.progress)) o.progress = r.progress
  if (nn(r.result)) o.result = r.result
  if (nn(r.error)) o.error = r.error
  if (nn(r.blocked_reason)) o.blockedReason = r.blocked_reason
  if (nn(r.started_at)) o.startedAt = r.started_at
  if (nn(r.executor)) o.executor = r.executor
  const deps = jparse<string[] | null>(r.depends_on, null)
  if (deps) o.dependsOn = deps
  // agentType/agentName:assignee 命中 recipe → permanent + 名;否则 adhoc + 原值(TaskService)
  const rec = getDb().prepare('SELECT name FROM jarvis_recipes WHERE id = ?').get(r.assignee as string) as Row | undefined
  if (rec) { o.agentType = 'permanent'; o.agentName = rec.name } else { o.agentType = 'adhoc'; o.agentName = r.assignee }
  return o
}
function mapTask(r: Row, withSubtasks: boolean): Row {
  const o: Row = {
    id: r.id, name: r.name, description: r.description, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at,
  }
  if (withSubtasks) o.subtasks = listSubtasksOf(r.id as string)
  else o.subtasks = []
  if (nn(r.plan)) o.plan = r.plan
  if (nn(r.result)) o.result = r.result
  if (nn(r.error)) o.error = r.error
  // 实体模型 v2:执行归属与现场
  if (nn(r.work_item_id)) o.workItemId = r.work_item_id
  if (nn(r.ticket_key)) o.ticketKey = r.ticket_key
  if (nn(r.executor)) o.executor = r.executor
  if (nn(r.state)) o.state = r.state
  if (nn(r.workdir)) o.workdir = r.workdir
  if (nn(r.session_ref)) o.sessionRef = jparse<Record<string, unknown>>(r.session_ref as string, {})
  return o
}
function listSubtasksOf(taskId: string): Row[] {
  const rows = getDb().prepare('SELECT * FROM jarvis_subtasks WHERE task_id = ? ORDER BY created_at ASC').all(taskId) as Row[]
  return rows.map(mapSubTask)
}
function mapRecipe(r: Row): Row {
  return {
    id: r.id, name: r.name, description: r.description, systemPrompt: r.system_prompt,
    tools: jparse<string[]>(r.tools as string, []), skills: jparse<string[]>(r.skills as string, []),
    model: r.model, context: jparse<Record<string, unknown>>(r.context as string, {}),
    persistent: !!r.persistent, usageCount: r.usage_count, createdBy: r.created_by,
    createdAt: r.created_at, lastUsedAt: r.last_used_at ?? '', ...(nn(r.avatar) ? { avatar: r.avatar } : {}),
  }
}
function mapAdhoc(r: Row): Row {
  const o: Row = {
    id: r.id, userId: r.user_id, domain: r.domain, taskCount: r.task_count,
    lastTaskDescription: r.last_task_description, topics: jparse<string[]>(r.topics as string, []),
    promoted: !!r.promoted, createdAt: r.created_at, updatedAt: r.updated_at,
  }
  if (nn(r.cwd)) o.cwd = r.cwd
  if (nn(r.last_session_id)) o.lastSessionId = r.last_session_id
  return o
}
function mapSession(r: Row): Row {
  return {
    sessionId: r.session_id, recipeId: r.recipe_id, domain: r.domain ?? '', cwd: r.cwd ?? '',
    topics: jparse<string[]>(r.topics as string, []), lastTaskDescription: r.last_task_description,
    completedAt: r.completed_at, taskCount: r.task_count,
  }
}
function mapTurn(r: Row): Row {
  const o: Row = { id: r.id, subtaskId: r.subtask_id, turnIndex: r.turn_index, text: r.text, createdAt: r.created_at }
  if (nn(r.started_at)) o.startedAt = r.started_at
  if (nn(r.ended_at)) o.endedAt = r.ended_at
  return o
}
function mapMessageRow(r: Row): Row {
  const o: Row = { id: Number(r.id), role: r.role, content: r.content, timestamp: Number(r.timestamp) }
  if (nn(r.ticket_key)) o.ticketKey = r.ticket_key
  if (nn(r.meta)) o.meta = jparse<Record<string, unknown>>(r.meta as string, {})
  if (nn(r.image_ids)) o.imageIds = jparse<string[]>(r.image_ids as string, [])
  if (nn(r.artifact_id)) {
    const a = getDb().prepare('SELECT id, type, title FROM jarvis_artifacts WHERE id = ?').get(r.artifact_id as string) as Row | undefined
    if (a) o.artifact = { id: a.id, type: a.type, title: a.title }
  }
  return o
}
function mapAgentMessage(r: Row): Row {
  const o: Row = {
    id: r.id, from: r.sender, to: r.receiver, contextId: r.thread_id, role: r.role,
    parts: jparse<unknown[]>(r.parts as string, []), timestamp: r.timestamp,
  }
  if (nn(r.metadata)) o.metadata = jparse<Record<string, unknown>>(r.metadata as string, {})
  return o
}
function mapToolTrace(r: Row): Row {
  const o: Row = {
    id: r.id, userId: r.user_id, scope: r.scope, callIndex: r.call_index, toolName: r.tool_name,
    isError: !!r.is_error, truncated: !!r.truncated,
  }
  if (nn(r.message_id)) o.messageId = Number(r.message_id)
  if (nn(r.subtask_id)) o.subtaskId = r.subtask_id
  if (nn(r.turn_index)) o.turnIndex = Number(r.turn_index)
  if (nn(r.tool_call_id)) o.toolCallId = r.tool_call_id
  if (nn(r.args, true)) o.args = r.args
  if (nn(r.result, true)) o.result = r.result
  if (nn(r.result_text, true)) o.resultText = r.result_text
  if (nn(r.bytes_original)) o.bytesOriginal = Number(r.bytes_original)
  if (nn(r.started_at, true)) o.startedAt = r.started_at
  if (nn(r.ended_at, true)) o.endedAt = r.ended_at
  if (nn(r.created_at, true)) o.createdAt = r.created_at
  return o
}
function mapState(r: Row): Row {
  return {
    mood: r.mood, energy: r.energy, confidence: r.confidence,
    tasksCompletedToday: r.tasks_completed_today, messagesHandledToday: r.messages_handled_today,
    lastInteractionAt: r.last_interaction_at ?? '', lastDayReset: r.last_day_reset,
    familiarity: r.familiarity, trustLevel: r.trust_level,
  }
}
function stateDefaults(): Row {
  return {
    mood: 80, energy: 90, confidence: 70, tasks_completed_today: 0, messages_handled_today: 0,
    last_interaction_at: null, last_day_reset: today(), familiarity: 50, trust_level: 45,
  }
}

// ─── 关键词提取(与 a2a/history.ts extractKeywords 同源,Java SessionService 镜像版) ───

const STOP_WORDS = new Set(['的', '了', '和', '与', '是', '在', '对', '将', '把', '被', '用', '让',
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'for', 'is', 'on', 'that', 'this',
  '帮我', '调研', '查', '搜索', '分析', '总结', '对比', '一下', '什么', '哪些', '怎么'])

function isMostlyAscii(s: string): boolean {
  let ascii = 0
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) < 0x80) ascii++
  return ascii * 2 >= s.length
}
function isCjk(cp: number): boolean { return (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf) }
function cjkBigrams(s: string): string[] {
  const out: string[] = []
  let run = ''
  for (let i = 0; i < s.length; i++) {
    if (isCjk(s.charCodeAt(i))) run += s[i]
    else { for (let j = 0; j + 2 <= run.length; j++) out.push(run.slice(j, j + 2)); run = '' }
  }
  for (let j = 0; j + 2 <= run.length; j++) out.push(run.slice(j, j + 2))
  return out
}
function extractKeywords(text: string): string[] {
  const cleaned = text.toLowerCase().replace(/[，。！?、;:""''()[\]{}]/g, ' ')
  const out = new Set<string>()
  for (const token of cleaned.trim().split(/\s+/)) {
    if (!token) continue
    if (token.length >= 2 && !STOP_WORDS.has(token) && isMostlyAscii(token)) out.add(token)
    for (const bigram of cjkBigrams(token)) {
      if (!STOP_WORDS.has(bigram)) out.add(bigram)
      if (out.size >= 10) break
    }
    if (out.size >= 10) break
  }
  return [...out].slice(0, 10)
}

// ─── 文件落盘(路径/扩展名对齐 ArtifactStore/ChatImageStore) ───

const CODE_EXT: Record<string, string> = {
  typescript: 'ts', ts: 'ts', javascript: 'js', js: 'js', jsx: 'jsx', tsx: 'tsx', python: 'py', py: 'py',
  java: 'java', go: 'go', rust: 'rs', rs: 'rs', c: 'c', cpp: 'cpp', h: 'h', sh: 'sh', bash: 'sh',
  sql: 'sql', json: 'json', yaml: 'yaml', yml: 'yml', css: 'css', html: 'html', kotlin: 'kt', swift: 'swift',
}
function artifactExt(type: string, language?: string | null): string {
  if (type === 'markdown') return 'md'
  if (type === 'html') return 'html'
  if (type === 'mermaid') return 'mmd'
  if (type === 'code') return (language && CODE_EXT[language.toLowerCase()]) || 'txt'
  return 'txt'
}
function imageExt(mediaType: string): string {
  const m = mediaType.toLowerCase()
  if (m.includes('png')) return 'png'
  if (m.includes('jpeg') || m.includes('jpg')) return 'jpg'
  if (m.includes('gif')) return 'gif'
  if (m.includes('webp')) return 'webp'
  return 'bin'
}

// ─── 资源 handlers ───

function hUsersList(): Row[] {
  const rows = getDb().prepare('SELECT * FROM jarvis_users ORDER BY created_at ASC').all() as Row[]
  return rows.map(r => mapUser(r, true))
}
function hUsersCreate(body: Row): Row {
  const username = String(body.username ?? '')
  const password = String(body.password ?? '')
  if (!username.trim() || !password.trim()) bad('username 与 password 必填')
  const salt = randomBytes(16).toString('hex')
  const hash = pbkdf2Sync(password, Buffer.from(salt, 'utf8'), 210_000, 64, 'sha256').toString('hex')
  const cnt = (getDb().prepare('SELECT COUNT(*) AS c FROM jarvis_users').get() as Row).c as number
  const row: Row = {
    id: uuid(), username, display_name: String(body.displayName ?? username),
    password_hash: hash, salt, role: cnt === 0 ? 'admin' : 'user', created_at: nowIso(),
  }
  getDb().prepare('INSERT INTO jarvis_users (id, username, display_name, password_hash, salt, role, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(row.id, row.username, row.display_name, row.password_hash, row.salt, row.role, row.created_at)
  return mapUser(row)
}
function hUsersDelete(userId: string, id: string): Row {
  const row = getDb().prepare('SELECT * FROM jarvis_users WHERE id = ?').get(id) as Row | undefined
  present(row, '用户不存在')
  if (row.role === 'admin') bad('不能删除管理员')
  getDb().prepare('DELETE FROM jarvis_users WHERE id = ?').run(id)
  return { ok: true }
}

function credView(r: Row): Row {
  return {
    id: r.id, userId: r.user_id, label: r.label, tier: r.tier, baseUrl: r.base_url, model: r.model,
    isDefault: !!r.is_default, createdAt: r.created_at, updatedAt: r.updated_at,
  }
}
function hCredList(userId: string): Row[] {
  const rows = getDb().prepare('SELECT * FROM jarvis_user_credentials WHERE user_id = ? ORDER BY created_at ASC').all(userId) as Row[]
  return rows.map(credView)
}
function hCredResolved(userId: string, tier: string | null): Row {
  const pick = (where: string, params: any[]): Row | undefined =>
    (getDb().prepare(`SELECT * FROM jarvis_user_credentials WHERE user_id = ? AND ${where} ORDER BY is_default DESC, created_at ASC LIMIT 1`).get(userId, ...params) as Row | undefined)
  const candidates: Row[] = []
  if (tier) {
    const hit = pick('tier = ?', [tier])
    if (hit) candidates.push(hit)
  }
  const fallback = pick('1=1', [])
  if (fallback) candidates.push(fallback)
  for (const row of candidates) {
    try {
      return { apiKey: decrypt(String(row.api_key_enc)), baseUrl: row.base_url, model: row.model }
    } catch { /* 解密失败降级无凭证(与 Java 一致) */ }
  }
  throw nf('无可用凭证')
}
function hCredCreate(userId: string, body: Row): Row {
  for (const k of ['label', 'tier', 'apiKey', 'baseUrl', 'model']) {
    if (!String(body[k] ?? '').trim()) bad(`${k} 必填`)
  }
  const has = (getDb().prepare('SELECT COUNT(*) AS c FROM jarvis_user_credentials WHERE user_id = ?').get(userId) as Row).c as number
  const isDefault = body.isDefault === true || has === 0
  const row: Row = {
    id: uuid(), user_id: userId, label: body.label, tier: body.tier,
    api_key_enc: encrypt(String(body.apiKey)), base_url: body.baseUrl, model: body.model,
    is_default: isDefault ? 1 : 0, created_at: nowIso(), updated_at: nowIso(),
  }
  const tx = getDb()
  tx.prepare('INSERT INTO jarvis_user_credentials (id,user_id,label,tier,api_key_enc,base_url,model,is_default,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(row.id, row.user_id, row.label, row.tier, row.api_key_enc, row.base_url, row.model, row.is_default, row.created_at, row.updated_at)
  if (isDefault) tx.prepare('UPDATE jarvis_user_credentials SET is_default = 0 WHERE user_id = ? AND id != ?').run(userId, row.id)
  return credView(row)
}
function hCredUpdate(userId: string, id: string, body: Row): Row {
  const row = getDb().prepare('SELECT * FROM jarvis_user_credentials WHERE id = ? AND user_id = ?').get(id, userId) as Row | undefined
  present(row, '凭证不存在')
  const next = { ...row }
  if (body.label !== null && body.label !== undefined) next.label = body.label
  if (body.tier !== null && body.tier !== undefined) next.tier = body.tier
  if (body.apiKey) next.api_key_enc = encrypt(String(body.apiKey))   // null/空串=保留旧密文
  if (body.baseUrl !== null && body.baseUrl !== undefined) next.base_url = body.baseUrl
  if (body.model !== null && body.model !== undefined) next.model = body.model
  if (body.isDefault !== null && body.isDefault !== undefined) next.is_default = body.isDefault ? 1 : 0
  next.updated_at = nowIso()
  getDb().prepare('UPDATE jarvis_user_credentials SET label=?, tier=?, api_key_enc=?, base_url=?, model=?, is_default=?, updated_at=? WHERE id=?')
    .run(next.label, next.tier, next.api_key_enc, next.base_url, next.model, next.is_default, next.updated_at, id)
  if (next.is_default) getDb().prepare('UPDATE jarvis_user_credentials SET is_default = 0 WHERE user_id = ? AND id != ?').run(userId, id)
  return credView(next)
}
function hCredDelete(userId: string, id: string): Row {
  const row = getDb().prepare('SELECT * FROM jarvis_user_credentials WHERE id = ? AND user_id = ?').get(id, userId) as Row | undefined
  present(row, '凭证不存在')
  getDb().prepare('DELETE FROM jarvis_user_credentials WHERE id = ?').run(id)
  if (row.is_default) {
    const next = getDb().prepare('SELECT id FROM jarvis_user_credentials WHERE user_id = ? ORDER BY created_at ASC LIMIT 1').get(userId) as Row | undefined
    if (next) getDb().prepare('UPDATE jarvis_user_credentials SET is_default = 1 WHERE id = ?').run(next.id)
  }
  return { ok: true }
}

function mcpView(r: Row): Row {
  const o: Row = {
    id: r.id, userId: r.user_id, name: r.name, transport: r.transport,
    args: jparse<string[]>(r.args_json as string, undefined as unknown as string[]),
    envKeys: [] as string[], enabled: !!r.enabled, createdAt: r.created_at, updatedAt: r.updated_at,
  }
  if (nn(r.command)) o.command = r.command
  if (!Array.isArray(o.args)) delete o.args
  if (nn(r.url)) o.url = r.url
  if (nn(r.description)) o.description = r.description
  if (nn(r.env_enc, true)) {
    try { o.envKeys = Object.keys(JSON.parse(decrypt(String(r.env_enc))) as Record<string, string>) } catch { o.envKeys = [] }
  }
  return o
}
function hMcpList(userId: string): Row[] {
  const rows = getDb().prepare('SELECT * FROM jarvis_user_mcp_servers WHERE user_id = ? ORDER BY created_at ASC').all(userId) as Row[]
  return rows.map(mcpView)
}
function hMcpResolved(userId: string): Row[] {
  const rows = getDb().prepare('SELECT * FROM jarvis_user_mcp_servers WHERE user_id = ? AND enabled = 1 ORDER BY created_at ASC').all(userId) as Row[]
  const out: Row[] = []
  for (const r of rows) {
    let env: Record<string, string> = {}
    if (nn(r.env_enc, true)) {
      try { env = JSON.parse(decrypt(String(r.env_enc))) as Record<string, string> } catch { continue }   // 解密失败跳过
    }
    const o: Row = { name: r.name, transport: r.transport, env }
    if (nn(r.command)) o.command = r.command
    const args = jparse<string[] | null>(r.args_json as string, null)
    if (args) o.args = args
    if (nn(r.url)) o.url = r.url
    if (nn(r.description)) o.description = r.description
    out.push(o)
  }
  return out
}
function hMcpCreate(userId: string, body: Row): Row {
  const name = String(body.name ?? '')
  const transport = String(body.transport ?? '')
  if (!name.trim() || !transport) bad('name 与 transport 必填')
  if (transport === 'stdio' && !String(body.command ?? '').trim()) bad('stdio 类型必须提供 command')
  if ((transport === 'sse' || transport === 'http') && !String(body.url ?? '').trim()) bad(`${transport} 类型必须提供 url`)
  const envEnc = body.env && typeof body.env === 'object' && Object.keys(body.env as object).length > 0
    ? encrypt(JSON.stringify(body.env)) : null
  const row: Row = {
    id: uuid(), user_id: userId, name, transport,
    command: body.command ?? null, args_json: Array.isArray(body.args) ? JSON.stringify(body.args) : null,
    url: body.url ?? null, env_enc: envEnc, description: body.description ?? null,
    enabled: 1, created_at: nowIso(), updated_at: nowIso(),
  }
  getDb().prepare('INSERT INTO jarvis_user_mcp_servers (id,user_id,name,transport,command,args_json,url,env_enc,description,enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,1,?,?)')
    .run(row.id, row.user_id, row.name, row.transport, row.command, row.args_json, row.url, row.env_enc, row.description, row.created_at, row.updated_at)
  return mcpView(row)
}
function hMcpUpdate(userId: string, name: string, body: Row): Row {
  const row = getDb().prepare('SELECT * FROM jarvis_user_mcp_servers WHERE user_id = ? AND name = ?').get(userId, name) as Row | undefined
  present(row, 'MCP server 不存在')
  const next: Row = { ...row }
  for (const k of ['command', 'url', 'description'] as const) {
    if (body[k] !== null && body[k] !== undefined) next[k] = body[k]
  }
  if (body.transport !== null && body.transport !== undefined) next.transport = body.transport
  if (body.enabled !== null && body.enabled !== undefined) next.enabled = body.enabled ? 1 : 0
  if (body.args !== undefined) next.args_json = Array.isArray(body.args) ? JSON.stringify(body.args) : null   // 传了就整体替换
  if (body.env !== undefined) next.env_enc = (body.env && Object.keys(body.env as object).length > 0) ? encrypt(JSON.stringify(body.env)) : null
  next.updated_at = nowIso()
  getDb().prepare('UPDATE jarvis_user_mcp_servers SET transport=?, command=?, args_json=?, url=?, env_enc=?, description=?, enabled=?, updated_at=? WHERE id=?')
    .run(next.transport, next.command, next.args_json, next.url, next.env_enc, next.description, next.enabled, next.updated_at, row.id)
  return mcpView(next)
}
function hMcpDelete(userId: string, name: string): Row {
  const res = getDb().prepare('DELETE FROM jarvis_user_mcp_servers WHERE user_id = ? AND name = ?').run(userId, name)
  if (Number(res.changes) === 0) nf('MCP server 不存在')
  return { ok: true }
}

function hRecipeList(userId: string): Row[] {
  const rows = getDb().prepare('SELECT * FROM jarvis_recipes WHERE user_id = ? ORDER BY created_at ASC').all(userId) as Row[]
  return rows.map(mapRecipe)
}
function hRecipeByIds(query: URLSearchParams): Row[] {
  const ids = (query.get('ids') ?? '').split(',').map(s => s.trim()).filter(Boolean)
  if (ids.length === 0) return []
  const out: Row[] = []
  for (const id of ids) {
    const r = getDb().prepare('SELECT * FROM jarvis_recipes WHERE id = ?').get(id) as Row | undefined
    if (r) out.push(mapRecipe(r))
  }
  return out
}
function hRecipeCreate(userId: string, body: Row): Row {
  for (const k of ['name', 'description', 'systemPrompt']) {
    if (!String(body[k] ?? '').trim()) bad(`${k} 必填`)
  }
  if (!Array.isArray(body.tools)) bad('tools 必填')
  const row: Row = {
    id: shortId(), user_id: userId, name: body.name, description: body.description,
    system_prompt: body.systemPrompt, tools: JSON.stringify(body.tools),
    skills: JSON.stringify(Array.isArray(body.skills) ? body.skills : []),
    model: String(body.model ?? 'sonnet'), context: JSON.stringify(body.context ?? {}),
    persistent: body.persistent === true ? 1 : 0, usage_count: 0,
    created_by: String(body.createdBy ?? 'jarvis'), created_at: nowIso(), last_used_at: null,
    avatar: body.avatar ?? null,
  }
  getDb().prepare('INSERT INTO jarvis_recipes (id,user_id,name,description,system_prompt,tools,skills,model,context,persistent,usage_count,created_by,created_at,last_used_at,avatar) VALUES (?,?,?,?,?,?,?,?,?,?,0,?,?,NULL,?)')
    .run(row.id, row.user_id, row.name, row.description, row.system_prompt, row.tools, row.skills, row.model, row.context, row.persistent, row.created_by, row.created_at, row.avatar)
  const saved = getDb().prepare('SELECT * FROM jarvis_recipes WHERE id = ?').get(row.id) as Row
  return mapRecipe(saved)
}
function hRecipeSubtasks(userId: string, recipeId: string): Row[] {
  const rows = getDb().prepare('SELECT * FROM jarvis_subtasks WHERE user_id = ? AND assignee = ? ORDER BY created_at DESC LIMIT 50').all(userId, recipeId) as Row[]
  return rows.map(r => ({
    id: r.id, taskId: r.task_id, name: r.name, description: r.description, status: r.status,
    ...(nn(r.domain) ? { domain: r.domain } : {}),
    ...(nn(r.turn_count) ? { turnCount: Number(r.turn_count) } : {}),
    createdAt: r.created_at,
  }))
}

function hAdhocUpsert(userId: string, body: Row): Row {
  const domain = String(body.domain ?? '')
  const taskDescription = String(body.taskDescription ?? '')
  if (!domain.trim() || !taskDescription.trim()) bad('domain 与 taskDescription 必填')
  const db = getDb()
  const existing = db.prepare('SELECT * FROM jarvis_adhoc_agents WHERE user_id = ? AND domain = ?').get(userId, domain) as Row | undefined
  if (!existing) {
    const row: Row = {
      id: `adhoc-${shortId()}`, user_id: userId, domain, task_count: 1,
      last_task_description: taskDescription, cwd: body.cwd ?? null,
      topics: JSON.stringify(Array.isArray(body.topics) ? body.topics : []),
      last_session_id: null, promoted: 0, created_at: nowIso(), updated_at: nowIso(),
    }
    row.last_session_id = (typeof body.sessionId === 'string' && body.sessionId && !body.sessionId.startsWith('auto-')) ? body.sessionId : null
    db.prepare('INSERT INTO jarvis_adhoc_agents (id,user_id,domain,task_count,last_task_description,cwd,topics,last_session_id,promoted,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,0,?,?)')
      .run(row.id, row.user_id, row.domain, row.task_count, row.last_task_description, row.cwd, row.topics, row.last_session_id, row.created_at, row.updated_at)
    return mapAdhoc(db.prepare('SELECT * FROM jarvis_adhoc_agents WHERE id = ?').get(row.id) as Row)
  }
  // 已存在且 promoted=1 → no-op(不计数不合并)
  if (existing.promoted) return mapAdhoc(existing)
  const oldTopics = jparse<string[]>(existing.topics as string, [])
  const newTopics = Array.isArray(body.topics) ? (body.topics as string[]) : []
  const merged: string[] = []
  for (const t of [...oldTopics, ...newTopics]) if (!merged.includes(t)) merged.push(t)
  const sessionId = (typeof body.sessionId === 'string' && body.sessionId && !body.sessionId.startsWith('auto-')) ? body.sessionId : null
  db.prepare('UPDATE jarvis_adhoc_agents SET task_count = task_count + 1, last_task_description = ?, topics = ?, last_session_id = ?, updated_at = ? WHERE id = ?')
    .run(taskDescription, JSON.stringify(merged.slice(0, 20)), sessionId, nowIso(), existing.id)
  return mapAdhoc(db.prepare('SELECT * FROM jarvis_adhoc_agents WHERE id = ?').get(existing.id) as Row)
}

// ─── sessions(执行会话登记簿) ───

function hSessionRecord(userId: string, body: Row): { status: number } {
  const sessionId = String(body.sessionId ?? '')
  const recipeId = String(body.recipeId ?? '')
  if (!sessionId.trim() || !recipeId.trim()) bad('sessionId 与 recipeId 必填')
  const description = String(body.description ?? '')
  const domain = String(body.domain ?? '')
  const cwd = String(body.cwd ?? '')
  const keywords = extractKeywords(description)
  const completedAt = nowIso()
  const db = getDb()
  const existing = db.prepare('SELECT * FROM jarvis_claude_sessions WHERE user_id = ? AND session_id = ?').get(userId, sessionId) as Row | undefined
  if (existing) {
    const oldTopics = jparse<string[]>(existing.topics as string, [])
    const merged: string[] = []
    for (const t of [...oldTopics, ...keywords]) if (!merged.includes(t)) merged.push(t)   // 无 cap(Java 同)
    const fill = (oldVal: unknown, newVal: string): string => (oldVal && String(oldVal) !== '' ? String(oldVal) : newVal)
    db.prepare('UPDATE jarvis_claude_sessions SET topics = ?, last_task_description = ?, completed_at = ?, task_count = task_count + 1, domain = ?, cwd = ? WHERE id = ?')
      .run(JSON.stringify(merged), description, completedAt, fill(existing.domain, domain), fill(existing.cwd, cwd), existing.id)
  } else {
    db.prepare('INSERT INTO jarvis_claude_sessions (user_id, session_id, recipe_id, domain, cwd, topics, last_task_description, completed_at, task_count) VALUES (?,?,?,?,?,?,?,?,1)')
      .run(userId, sessionId, recipeId, domain, cwd, JSON.stringify(keywords), description, completedAt)
    // 上限 50:超出删最老(completed_at ASC)
    const cnt = (db.prepare('SELECT COUNT(*) AS c FROM jarvis_claude_sessions WHERE user_id = ?').get(userId) as Row).c as number
    if (cnt > 50) {
      const oldest = db.prepare('SELECT id FROM jarvis_claude_sessions WHERE user_id = ? ORDER BY completed_at ASC LIMIT ?').all(userId, cnt - 50) as Row[]
      for (const o of oldest) db.prepare('DELETE FROM jarvis_claude_sessions WHERE id = ?').run(o.id)
    }
  }
  return { status: 204 }
}
function sessRows(userId: string, where: string, param?: string): Row[] {
  const rows = (param !== undefined
    ? getDb().prepare(`SELECT * FROM jarvis_claude_sessions WHERE user_id = ? AND ${where} = ? ORDER BY completed_at DESC`).all(userId, param)
    : getDb().prepare(`SELECT * FROM jarvis_claude_sessions WHERE user_id = ? ORDER BY completed_at DESC`).all(userId)) as Row[]
  return rows.map(mapSession)
}

// ─── tasks / subtasks ───

function summariseTasks(tasks: Row[]): string {
  if (tasks.length === 0) return '当前没有任何任务。'
  const blocks: string[] = []
  for (const t of tasks) {
    if (['completed', 'failed', 'cancelled'].includes(String(t.status))) continue
    const lines = [`[${t.status}] ${t.name} (id: ${t.id})`]
    if (nn(t.description, true)) lines.push(`  ${t.description}`)
    for (const st of (t.subtasks as Row[]) ?? []) {
      let line = `  - ${st.name} [${st.status}]`
      if (st.status === 'running' || st.status === 'input-required') line += ` (subtaskId: ${st.id})`
      if (nn(st.progress, true)) line += ` ${st.progress}`
      lines.push(line)
    }
    blocks.push(lines.join('\n'))
  }
  return blocks.length > 0 ? blocks.join('\n\n') : '当前没有活跃任务。'
}
function hTasksList(userId: string, query: URLSearchParams): Row {
  const since = query.get('since')
  const rows = (since
    ? getDb().prepare('SELECT * FROM jarvis_tasks WHERE user_id = ? AND updated_at > ? ORDER BY updated_at DESC').all(userId, since)
    : getDb().prepare('SELECT * FROM jarvis_tasks WHERE user_id = ? ORDER BY created_at DESC').all(userId)) as Row[]
  const tasks = rows.map(r => mapTask(r, true))
  return { summary: summariseTasks(tasks), tasks }
}
function hTaskCreate(userId: string, body: Row): Row {
  if (!String(body.name ?? '').trim() || !String(body.description ?? '').trim()) bad('name 与 description 必填')
  const stateOf = (v: unknown) => (v === 'running' || v === 'done' || v === 'failed' || v === 'lost' || v === 'cancelled' || v === 'starting') ? String(v) : 'starting'
  const row: Row = {
    id: shortId(), user_id: userId, name: body.name, description: body.description, status: 'created',
    // 实体模型 v2:创建时就带上归属,后续所有投递/回群/溯源都靠这两个键
    work_item_id: body.workItemId ?? null,
    ticket_key: body.ticketKey ?? null,
    executor: body.executor ?? null,
    state: stateOf(body.state),
    created_at: nowIso(), updated_at: nowIso(),
  }
  getDb().prepare('INSERT INTO jarvis_tasks (id,user_id,name,description,status,work_item_id,ticket_key,executor,state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(row.id, row.user_id, row.name, row.description, row.status, row.work_item_id, row.ticket_key, row.executor, row.state, row.created_at, row.updated_at)
  return mapTask(row, true)
}
function getTaskRow(userId: string, taskId: string): Row {
  const row = getDb().prepare('SELECT * FROM jarvis_tasks WHERE id = ? AND user_id = ?').get(taskId, userId) as Row | undefined
  present(row, '任务不存在')
  return row
}
function hTaskDetail(userId: string, taskId: string): Row {
  const row = getTaskRow(userId, taskId)
  const task = mapTask(row, true)
  const turnsBySubtask: Record<string, Row[]> = {}
  const messagesBySubtask: Record<string, Row[]> = {}
  for (const st of task.subtasks as Row[]) {
    const turns = getDb().prepare('SELECT * FROM jarvis_subtask_turns WHERE subtask_id = ? ORDER BY turn_index ASC').all(st.id) as Row[]
    turnsBySubtask[st.id as string] = turns.map(mapTurn)
    messagesBySubtask[st.id as string] = []
  }
  const artifacts = getDb().prepare('SELECT id, type, title, language, version, created_at FROM jarvis_artifacts WHERE task_id = ? AND user_id = ? ORDER BY created_at ASC').all(taskId, userId) as Row[]
  return {
    task,
    turnsBySubtask,
    messagesBySubtask,
    conversation: null,
    artifacts: artifacts.map(a => {
      const o: Row = { id: a.id, type: a.type, title: a.title, version: a.version, createdAt: Number(a.created_at) }
      if (nn(a.language)) o.language = a.language
      return o
    }),
  }
}
function hTaskUpdate(userId: string, taskId: string, body: Row): Row {
  const row = getTaskRow(userId, taskId)
  const next = { ...row }
  for (const k of ['status', 'plan', 'result', 'error'] as const) {
    if (body[k] !== null && body[k] !== undefined) next[k] = body[k]
  }
  // 实体模型 v2 可更新字段(上传 camelCase)
  for (const [jsKey, col] of [['workItemId', 'work_item_id'], ['ticketKey', 'ticket_key'], ['executor', 'executor'], ['state', 'state'], ['workdir', 'workdir']] as const) {
    if (body[jsKey] !== null && body[jsKey] !== undefined) next[col] = body[jsKey]
  }
  if (body.sessionRef !== null && body.sessionRef !== undefined) {
    next.session_ref = typeof body.sessionRef === 'string' ? body.sessionRef : JSON.stringify(body.sessionRef)
  }
  next.updated_at = nowIso()
  getDb().prepare('UPDATE jarvis_tasks SET status=?, plan=?, result=?, error=?, work_item_id=?, ticket_key=?, executor=?, state=?, workdir=?, session_ref=?, updated_at=? WHERE id=?')
    .run(next.status ?? null, next.plan ?? null, next.result ?? null, next.error ?? null,
      next.work_item_id ?? null, next.ticket_key ?? null, next.executor ?? null, next.state ?? null, next.workdir ?? null, next.session_ref ?? null,
      next.updated_at, taskId)
  return mapTask(next, true)
}
function hSubtaskCreate(userId: string, taskId: string, body: Row): Row {
  getTaskRow(userId, taskId)   // 404 任务不存在
  for (const k of ['name', 'description', 'assignee']) {
    if (!String(body[k] ?? '').trim()) bad(`${k} 必填`)
  }
  const row: Row = {
    id: shortId(), task_id: taskId, user_id: userId, name: body.name, description: body.description,
    assignee: body.assignee, domain: body.domain ?? null, cwd: body.cwd ?? null, status: 'pending',
    executor: body.executor ?? null,
    depends_on: Array.isArray(body.dependsOn) ? JSON.stringify(body.dependsOn) : null,
    created_at: nowIso(), updated_at: nowIso(),
  }
  getDb().prepare('INSERT INTO jarvis_subtasks (id,task_id,user_id,name,description,assignee,domain,cwd,status,executor,depends_on,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(row.id, row.task_id, row.user_id, row.name, row.description, row.assignee, row.domain, row.cwd, row.status, row.executor, row.depends_on, row.created_at, row.updated_at)
  getDb().prepare('UPDATE jarvis_tasks SET updated_at = ? WHERE id = ?').run(nowIso(), taskId)
  return mapSubTask(getDb().prepare('SELECT * FROM jarvis_subtasks WHERE id = ?').get(row.id) as Row)
}
function getSubtaskRow(userId: string, subtaskId: string): Row {
  const row = getDb().prepare('SELECT * FROM jarvis_subtasks WHERE id = ? AND user_id = ?').get(subtaskId, userId) as Row | undefined
  present(row, '子任务不存在')
  return row
}
function hSubtaskUpdate(userId: string, subtaskId: string, body: Row): Row {
  const row = getSubtaskRow(userId, subtaskId)
  const next = { ...row }
  for (const k of ['status', 'progress', 'result', 'error', 'blocked_reason'] as const) {
    const src = k === 'blocked_reason' ? body.blockedReason : body[k]
    if (src !== null && src !== undefined) next[k] = src
  }
  next.updated_at = nowIso()
  getDb().prepare('UPDATE jarvis_subtasks SET status=?, progress=?, result=?, error=?, blocked_reason=?, updated_at=? WHERE id=?')
    .run(next.status ?? null, next.progress ?? null, next.result ?? null, next.error ?? null, next.blocked_reason ?? null, next.updated_at, subtaskId)
  getDb().prepare('UPDATE jarvis_tasks SET updated_at = ? WHERE id = ?').run(nowIso(), row.task_id as string)
  return mapSubTask(getDb().prepare('SELECT * FROM jarvis_subtasks WHERE id = ?').get(subtaskId) as Row)
}
function hSubtaskFullHistory(userId: string, subtaskId: string): Row {
  const st = getDb().prepare('SELECT * FROM jarvis_subtasks WHERE id = ? AND user_id = ?').get(subtaskId, userId) as Row | undefined
  present(st, `subtask not found: ${subtaskId}`)
  const turns = (getDb().prepare('SELECT * FROM jarvis_subtask_turns WHERE subtask_id = ? ORDER BY turn_index ASC').all(subtaskId) as Row[]).map(mapTurn)
  const traces = (getDb().prepare("SELECT * FROM jarvis_tool_traces WHERE scope = 'subtask' AND subtask_id = ? ORDER BY turn_index ASC, call_index ASC").all(subtaskId) as Row[])
    .map(r => ({
      turnIndex: nn(r.turn_index) ? Number(r.turn_index) : null,
      callIndex: Number(r.call_index),
      toolName: r.tool_name,
      args: r.args ?? '',
      resultText: nn(r.result_text, true) ? r.result_text : null,
      isError: !!r.is_error,
      truncated: !!r.truncated,
    }))
  const direct = getDb().prepare('SELECT * FROM jarvis_agent_messages WHERE thread_id = ?').all(subtaskId) as Row[]
  const parent = getDb().prepare('SELECT * FROM jarvis_agent_messages WHERE thread_id = ?').all(st.task_id as string) as Row[]
  const related = parent.filter(m => m.sender === subtaskId || m.receiver === subtaskId)
  const comms = [...direct, ...related].map(mapAgentMessage)
    .sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)))
  return { subtaskId, taskId: st.task_id, description: st.description, turns, toolTraces: traces, comms }
}

// ─── conversation / chat-images ───

function latestUserSession(userId: string, createIfNeeded = false): Row | null {
  const db = getDb()
  let s = db.prepare('SELECT * FROM user_jarvis_sessions WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1').get(userId) as Row | undefined
  if (!s && createIfNeeded) {
    s = { id: uuid(), user_id: userId, created_at: nowIso(), updated_at: nowIso() }
    db.prepare('INSERT INTO user_jarvis_sessions (id, user_id, created_at, updated_at) VALUES (?,?,?,?)').run(s.id, s.user_id, s.created_at, s.updated_at)
  }
  return s ?? null
}
function hConversationList(userId: string): Row[] {
  const s = latestUserSession(userId)
  if (!s) return []
  const rows = getDb().prepare('SELECT * FROM user_jarvis_messages WHERE session_id = ? ORDER BY timestamp DESC LIMIT 500').all(s.id) as Row[]
  return rows.map(mapMessageRow).reverse()
}
function hConversationAdd(userId: string, body: Row): Row {
  const role = String(body.role ?? '')
  if (role !== 'user' && role !== 'jarvis') bad('role 必须是 user 或 jarvis')
  const s = latestUserSession(userId, true)!
  const imageIds = Array.isArray(body.imageIds) ? JSON.stringify(body.imageIds) : null
  // 归属:票据 + 派生信息(JSON)。回溯时能按票聚合,也能直接指向执行单
  const meta = body.meta === null || body.meta === undefined
    ? null
    : (typeof body.meta === 'string' ? body.meta : JSON.stringify(body.meta))
  const info = getDb().prepare('INSERT INTO user_jarvis_messages (session_id, user_id, role, content, timestamp, artifact_id, image_ids, ticket_key, meta) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(s.id, userId, role, String(body.content ?? ''), epoch(), body.artifactId ?? null, imageIds, body.ticketKey ?? null, meta)
  getDb().prepare('UPDATE user_jarvis_sessions SET updated_at = ? WHERE id = ?').run(nowIso(), s.id)
  return { id: Number(info.lastInsertRowid) }
}
function hConversationReset(userId: string): Row {
  const db = getDb()
  db.exec('BEGIN')
  try {
    db.prepare('DELETE FROM jarvis_subtask_turns WHERE subtask_id IN (SELECT id FROM jarvis_subtasks WHERE user_id = ?)').run(userId)
    db.prepare('DELETE FROM jarvis_tasks WHERE user_id = ?').run(userId)                       // 级联 subtasks
    db.prepare('DELETE FROM jarvis_agent_threads WHERE user_id = ?').run(userId)               // 级联 messages
    db.prepare('DELETE FROM jarvis_tool_traces WHERE user_id = ?').run(userId)
    db.prepare('DELETE FROM jarvis_chat_images WHERE user_id = ?').run(userId)                 // 磁盘文件不删(Java 同)
    db.prepare('DELETE FROM jarvis_claude_sessions WHERE user_id = ?').run(userId)
    db.prepare('DELETE FROM jarvis_state WHERE user_id = ?').run(userId)
    db.prepare('DELETE FROM user_jarvis_sessions WHERE user_id = ?').run(userId)               // 级联 messages
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
  return { ok: true }
}
function hChatImagesCreate(userId: string, body: Row): Row {
  const images = body.images
  if (!Array.isArray(images) || images.length === 0) bad('images 必填')
  const dir = join(DATA_ROOT, 'chat-images', userId)
  mkdirSync(dir, { recursive: true })
  const ids: string[] = []
  for (const img of images as Array<{ mediaType: string; data: string }>) {
    const id = uuid()
    const ext = imageExt(String(img.mediaType ?? ''))
    const path = join(dir, `${id}.${ext}`)
    writeFileSync(path, Buffer.from(String(img.data ?? ''), 'base64'))
    getDb().prepare('INSERT INTO jarvis_chat_images (id, user_id, media_type, data, uri, created_at) VALUES (?,?,?,NULL,?,?)')
      .run(id, userId, String(img.mediaType ?? 'application/octet-stream'), `file://${path}`, epoch())
    ids.push(id)
  }
  return { ids }
}
/** 给 conversation.getChatImage 用(替代原 HTTP 二进制取图);404 → null。 */
export function getChatImageBytes(userId: string, id: string): { bytes: Buffer; mediaType: string } | null {
  const row = getDb().prepare('SELECT * FROM jarvis_chat_images WHERE id = ? AND user_id = ?').get(id, userId) as Row | undefined
  if (!row) return null
  if (nn(row.uri)) {
    const path = String(row.uri).slice('file://'.length)
    if (existsSync(path)) return { bytes: readFileSync(path), mediaType: String(row.media_type) }
  }
  if (nn(row.data, true)) return { bytes: Buffer.from(String(row.data), 'base64'), mediaType: String(row.media_type) }
  return null
}

// ─── tool traces ───

function hTraceCreate(userId: string, body: Row): Row {
  const id = uuid()
  let args = body.args === undefined || body.args === null ? null : String(body.args)
  let resultText = body.resultText === undefined || body.resultText === null ? null : String(body.resultText)
  let bytesOriginal: number | null = null
  let truncated = 0
  if (resultText && resultText.length > 50_000) {           // 50K 截断(ToolTraceService)
    bytesOriginal = resultText.length
    truncated = 1
    resultText = resultText.slice(0, 50_000) + `\n\n[...截断,原始 ${bytesOriginal} 字符]`
  }
  if (args && args.length > 200_000) {
    args = JSON.stringify({ __truncated: true, original_len: args.length })
  }
  getDb().prepare('INSERT INTO jarvis_tool_traces (id,user_id,scope,message_id,subtask_id,turn_index,call_index,tool_call_id,tool_name,args,result,result_text,is_error,bytes_original,truncated,started_at,ended_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, userId, String(body.scope ?? 'jarvis'), body.messageId ?? null, body.subtaskId ?? null,
      body.turnIndex ?? null, Number(body.callIndex ?? 0), String(body.toolCallId ?? ''), String(body.toolName ?? ''),
      args, body.result === undefined || body.result === null ? null : String(body.result), resultText,
      body.isError ? 1 : 0, bytesOriginal, truncated,
      String(body.startedAt ?? nowIso()), body.endedAt ? String(body.endedAt) : null, nowIso())
  return { id }
}
function hTraceGet(userId: string, id: string): Row {
  const row = getDb().prepare('SELECT * FROM jarvis_tool_traces WHERE id = ? AND user_id = ?').get(id, userId) as Row | undefined
  present(row, `tool trace not found: ${id}`)
  return mapToolTrace(row)
}

// ─── artifacts ───

function hArtifactsList(userId: string, query: URLSearchParams): Row {
  const type = query.get('type')
  const q = query.get('q')
  const limitRaw = Number(query.get('limit'))
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 100) : 50
  const offset = Math.max(Number(query.get('offset')) || 0, 0)
  const where: string[] = ['user_id = ?']
  const params: any[] = [userId]
  if (type) { where.push('type = ?'); params.push(type) }
  if (q) { where.push('(title LIKE ? OR content LIKE ?)'); params.push(`%${q}%`, `%${q}%`) }
  const w = where.join(' AND ')
  const total = (getDb().prepare(`SELECT COUNT(*) AS c FROM jarvis_artifacts WHERE ${w}`).get(...params) as Row).c as number
  const rows = getDb().prepare(`SELECT * FROM jarvis_artifacts WHERE ${w} ORDER BY COALESCE(updated_at, created_at) DESC LIMIT ? OFFSET ?`).all(...params, limit, offset) as Row[]
  const items = rows.map(r => {
    const o: Row = { id: r.id, type: r.type, title: r.title, version: r.version, createdAt: Number(r.created_at) }
    if (nn(r.language)) o.language = r.language
    if (nn(r.updated_at)) o.updatedAt = Number(r.updated_at)
    return o
  })
  return { total, items }
}
function artifactDetail(r: Row): Row {
  const o: Row = { code: 0, id: r.id, type: r.type, title: r.title, version: r.version }
  if (nn(r.content, true)) o.content = r.content
  else if (nn(r.uri, true)) o.uri = r.uri
  if (nn(r.language, true)) o.language = r.language
  return o
}
function hArtifactCreate(userId: string, body: Row): Row {
  for (const k of ['type', 'title', 'content']) {
    if (!String(body[k] ?? '').trim()) bad(`${k} 必填`)
  }
  const id = uuid()
  const dir = join(DATA_ROOT, 'artifacts', userId)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `${id}.${artifactExt(String(body.type), body.language as string | undefined)}`)
  writeFileSync(path, String(body.content), 'utf-8')
  getDb().prepare('INSERT INTO jarvis_artifacts (id, user_id, type, title, content, uri, language, created_at, version, updated_at, task_id) VALUES (?,?,?,?,NULL,?,?,?,1,NULL,?)')
    .run(id, userId, body.type, body.title, `file://${path}`, body.language ?? null, epoch(), body.taskId ?? null)
  return { id }
}
function hArtifactGet(userId: string, id: string): Row {
  const row = getDb().prepare('SELECT * FROM jarvis_artifacts WHERE id = ? AND user_id = ?').get(id, userId) as Row | undefined
  if (!row) { throw new StoreError(404, JSON.stringify({ code: 404, message: '制品不存在' })) }
  return artifactDetail(row)
}
function hArtifactUpdate(userId: string, id: string, body: Row): Row {
  const row = getDb().prepare('SELECT * FROM jarvis_artifacts WHERE id = ? AND user_id = ?').get(id, userId) as Row | undefined
  if (!row) { throw new StoreError(404, JSON.stringify({ code: 404, message: '制品不存在' })) }
  const dir = join(DATA_ROOT, 'artifacts', userId)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `${id}.${artifactExt(String(row.type), row.language as string | undefined)}`)
  writeFileSync(path, String(body.content ?? ''), 'utf-8')   // 原地覆盖(id 不变 path 不变)
  const title = body.title !== null && body.title !== undefined ? body.title : row.title
  const version = Number(row.version) + 1
  const updatedAt = epoch()
  getDb().prepare('UPDATE jarvis_artifacts SET title=?, uri=?, content=NULL, version=?, updated_at=? WHERE id=?')
    .run(title, `file://${path}`, version, updatedAt, id)
  return artifactDetail(getDb().prepare('SELECT * FROM jarvis_artifacts WHERE id = ?').get(id) as Row)
}

// ─── state ───

function hStateGet(userId: string): Row {
  const db = getDb()
  let row = db.prepare('SELECT * FROM jarvis_state WHERE user_id = ?').get(userId) as Row | undefined
  if (!row) row = stateDefaults()
  else if (row.last_day_reset !== today()) {
    // 跨天重置:只读不落库(StateService 同)
    const merged = { ...row, energy: Math.min(95, Number(row.energy) + 30), tasks_completed_today: 0, messages_handled_today: 0 }
    return mapState(merged)
  }
  return mapState(row)
}
function hStatePatch(userId: string, body: Row): Row {
  const db = getDb()
  const row = (db.prepare('SELECT * FROM jarvis_state WHERE user_id = ?').get(userId) as Row | undefined) ?? stateDefaults()
  const next: Row = { ...row }
  for (const k of ['mood', 'energy', 'confidence', 'tasks_completed_today', 'messages_handled_today', 'familiarity', 'trust_level'] as const) {
    const src = body[k] ?? body[k.replace(/_([a-z])/g, (_, c) => c.toUpperCase())]
    if (src !== null && src !== undefined) next[k] = Number(src)
  }
  const lia = body.lastInteractionAt ?? body.last_interaction_at
  if (lia !== null && lia !== undefined) next.last_interaction_at = String(lia)
  const ldr = body.lastDayReset ?? body.last_day_reset
  if (ldr !== null && ldr !== undefined) next.last_day_reset = String(ldr)
  db.prepare('INSERT INTO jarvis_state (user_id,mood,energy,confidence,tasks_completed_today,messages_handled_today,last_interaction_at,last_day_reset,familiarity,trust_level) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET mood=excluded.mood, energy=excluded.energy, confidence=excluded.confidence, tasks_completed_today=excluded.tasks_completed_today, messages_handled_today=excluded.messages_handled_today, last_interaction_at=excluded.last_interaction_at, last_day_reset=excluded.last_day_reset, familiarity=excluded.familiarity, trust_level=excluded.trust_level')
    .run(userId, next.mood, next.energy, next.confidence, next.tasks_completed_today, next.messages_handled_today, next.last_interaction_at, next.last_day_reset, next.familiarity, next.trust_level)
  return mapState(next)
}

// ─── docs(通用文档表,P0+) ───

function hDocsPut(userId: string, kind: string, key: string, body: Row): Row {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(kind)) bad('kind 命名非法')
  if (!key || key.length > 191) bad('key 非法')
  if (body.data === undefined) bad('data 必填(JSON 主体)')
  const data = JSON.stringify(body.data)
  getDb().prepare('INSERT INTO jarvis_agent_docs (user_id, kind, doc_key, data, created_at, updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(user_id, kind, doc_key) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at')
    .run(userId, kind, key, data, nowIso(), nowIso())
  return { ok: true }
}
function hDocsGet(userId: string, kind: string, key: string): unknown {
  const row = getDb().prepare('SELECT data FROM jarvis_agent_docs WHERE user_id = ? AND kind = ? AND doc_key = ?').get(userId, kind, key) as Row | undefined
  present(row, 'doc 不存在')
  return JSON.parse(String(row.data))
}
function hDocsDelete(userId: string, kind: string, key: string): Row {
  const res = getDb().prepare('DELETE FROM jarvis_agent_docs WHERE user_id = ? AND kind = ? AND doc_key = ?').run(userId, kind, key)
  return { ok: Number(res.changes) > 0 }
}
function hDocsList(userId: string, kind: string, query: URLSearchParams): Row {
  const prefix = query.get('prefix') ?? ''
  const limitRaw = Number(query.get('limit'))
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 500) : 200
  const rows = getDb().prepare('SELECT doc_key, data FROM jarvis_agent_docs WHERE user_id = ? AND kind = ? AND doc_key LIKE ? ORDER BY id DESC LIMIT ?')
    .all(userId, kind, `${prefix}%`, limit) as Row[]
  return { items: rows.map(r => ({ key: r.doc_key, data: JSON.parse(String(r.data)) })) }
}

// ─── agent threads / messages(A2A 沟通) ───

function threadLog(thread: Row): Row {
  const messages = (getDb().prepare('SELECT * FROM jarvis_agent_messages WHERE thread_id = ? ORDER BY "timestamp" ASC').all(thread.id) as Row[]).map(mapAgentMessage)
  return {
    contextId: thread.id, participants: jparse<string[]>(thread.participants as string, []),
    messages, createdAt: thread.created_at, updatedAt: thread.updated_at,
  }
}
function hAgentMsgCreate(userId: string, body: Row): Row {
  const contextId = String(body.contextId ?? '')
  if (!contextId) bad('contextId 必填')
  const db = getDb()
  let thread = db.prepare('SELECT * FROM jarvis_agent_threads WHERE id = ?').get(contextId) as Row | undefined
  const from = String(body.from ?? '')
  const to = String(body.to ?? '')
  if (!thread) {
    const participants = from && to !== '*' ? [from] : from ? [from] : []
    if (to !== '*') { if (!participants.includes(to) && to) participants.push(to) }
    db.prepare('INSERT INTO jarvis_agent_threads (id, user_id, participants, created_at, updated_at) VALUES (?,?,?,?,?)')
      .run(contextId, userId, JSON.stringify(participants), String(body.timestamp ?? nowIso()), String(body.timestamp ?? nowIso()))
  } else {
    const participants = jparse<string[]>(thread.participants as string, [])
    let changed = false
    for (const p of [from, to]) {
      if (p && p !== '*' && !participants.includes(p)) { participants.push(p); changed = true }
    }
    if (changed) db.prepare('UPDATE jarvis_agent_threads SET participants = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(participants), String(body.timestamp ?? nowIso()), contextId)
    else db.prepare('UPDATE jarvis_agent_threads SET updated_at = ? WHERE id = ?').run(String(body.timestamp ?? nowIso()), contextId)
  }
  db.prepare('INSERT INTO jarvis_agent_messages (id, thread_id, sender, receiver, role, parts, "timestamp", metadata) VALUES (?,?,?,?,?,?,?,?)')
    .run(String(body.id ?? uuid()), contextId, from, to, String(body.role ?? 'agent'),
      JSON.stringify(Array.isArray(body.parts) ? body.parts : []), String(body.timestamp ?? nowIso()),
      body.metadata === undefined || body.metadata === null ? null : JSON.stringify(body.metadata))
  // 全局线程上限 100:超出删最老(级联 messages)
  const cnt = (db.prepare('SELECT COUNT(*) AS c FROM jarvis_agent_threads').get() as Row).c as number
  if (cnt > 100) {
    const oldest = db.prepare('SELECT id FROM jarvis_agent_threads ORDER BY updated_at ASC LIMIT ?').all(cnt - 100) as Row[]
    for (const o of oldest) db.prepare('DELETE FROM jarvis_agent_threads WHERE id = ?').run(o.id)
  }
  return { ok: true }
}
function hThreadGet(_userId: string, contextId: string): Row {
  const thread = getDb().prepare('SELECT * FROM jarvis_agent_threads WHERE id = ?').get(contextId) as Row | undefined
  present(thread, '会话不存在')
  return threadLog(thread)
}
function hThreadsByParticipant(participant: string): Row[] {
  const threads = getDb().prepare("SELECT * FROM jarvis_agent_threads WHERE participants LIKE ? ORDER BY updated_at DESC").all(`%"${participant}"%`) as Row[]
  return threads.map(threadLog)
}
function hThreadMessages(_userId: string, contextId: string, query: URLSearchParams): Row[] {
  const limitRaw = Number(query.get('limit'))
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 20
  const rows = getDb().prepare('SELECT * FROM jarvis_agent_messages WHERE thread_id = ? ORDER BY "timestamp" DESC LIMIT ?').all(contextId, limit) as Row[]
  return rows.map(mapAgentMessage).reverse()
}
function hThreadsRecent(): Row[] {
  const threads = getDb().prepare('SELECT * FROM jarvis_agent_threads ORDER BY updated_at DESC LIMIT 100').all() as Row[]
  return threads.map(t => ({
    contextId: t.id, participants: jparse<string[]>(t.participants as string, []),
    messages: [], createdAt: t.created_at, updatedAt: t.updated_at,
  }))
}

// ─── 分发路由(路径形态与 Java 控制器一致) ───

export interface DispatchResult { status: number; body?: unknown }

export function dispatch(userId: string, method: string, rawPath: string, body?: unknown): DispatchResult {
  const url = new URL(rawPath, 'http://local')
  const seg = url.pathname.split('/').filter(Boolean).map(s => { try { return decodeURIComponent(s) } catch { return s } })
  const q = url.searchParams
  const b = (body ?? {}) as Row
  const ok = (data?: unknown): DispatchResult => ({ status: 200, ...(data === undefined ? {} : { body: data }) })

  // /api/internal/users
  if (seg[0] === 'api' && seg[1] === 'internal' && seg[2] === 'users') {
    if (seg.length === 3) {
      if (method === 'GET') return ok(hUsersList())
      if (method === 'POST') return ok(hUsersCreate(b))
    }
    if (seg.length === 4 && seg[3] === 'by-username' && method === 'GET') {
      const row = getDb().prepare('SELECT * FROM jarvis_users WHERE username = ?').get(q.get('username') ?? '') as Row | undefined
      present(row, '用户不存在')
      return ok(mapUser(row))
    }
    if (seg.length === 4) {
      if (method === 'GET') {
        const row = getDb().prepare('SELECT * FROM jarvis_users WHERE id = ?').get(seg[3]) as Row | undefined
        present(row, '用户不存在')
        return ok(mapUser(row))
      }
      if (method === 'DELETE') return ok(hUsersDelete(userId, seg[3]))
    }
  }

  // /api/credentials
  if (seg[0] === 'api' && seg[1] === 'credentials') {
    if (seg.length === 2) {
      if (method === 'GET') return ok(hCredList(userId))
      if (method === 'POST') return ok(hCredCreate(userId, b))
    }
    if (seg.length === 3 && seg[2] === 'resolved' && method === 'GET') return ok(hCredResolved(userId, q.get('tier')))
    if (seg.length === 3) {
      if (method === 'PUT') return ok(hCredUpdate(userId, seg[2], b))
      if (method === 'DELETE') return ok(hCredDelete(userId, seg[2]))
    }
  }

  // /api/mcp-servers
  if (seg[0] === 'api' && seg[1] === 'mcp-servers') {
    if (seg.length === 2) {
      if (method === 'GET') return ok(hMcpList(userId))
      if (method === 'POST') return ok(hMcpCreate(userId, b))
    }
    if (seg.length === 3 && seg[2] === 'resolved' && method === 'GET') return ok(hMcpResolved(userId))
    if (seg.length === 3) {
      if (method === 'PUT') return ok(hMcpUpdate(userId, seg[2], b))
      if (method === 'DELETE') return ok(hMcpDelete(userId, seg[2]))
    }
  }

  // /api/recipes + /api/recipe/{id}
  if (seg[0] === 'api' && seg[1] === 'recipes') {
    if (seg.length === 2 && method === 'GET') return ok(hRecipeList(userId))
    if (seg.length === 3 && seg[2] === 'by-ids' && method === 'GET') return ok(hRecipeByIds(q))
    if (seg.length === 2 && method === 'POST') return ok(hRecipeCreate(userId, b))
  }
  if (seg[0] === 'api' && seg[1] === 'recipe' && seg.length >= 3) {
    const id = seg[2]
    if (seg.length === 3 && method === 'DELETE') {
      getDb().prepare('DELETE FROM jarvis_recipes WHERE id = ? AND user_id = ?').run(id, userId)
      return ok({ ok: true })
    }
    if (seg.length === 4 && seg[3] === 'increment-usage' && method === 'POST') {
      getDb().prepare('UPDATE jarvis_recipes SET usage_count = usage_count + 1, last_used_at = ? WHERE id = ? AND user_id = ?').run(nowIso(), id, userId)
      return ok({ ok: true })
    }
    if (seg.length === 4 && seg[3] === 'promote' && method === 'POST') {
      getDb().prepare('UPDATE jarvis_recipes SET persistent = 1 WHERE id = ? AND user_id = ?').run(id, userId)
      return ok({ ok: true })
    }
    if (seg.length === 4 && seg[3] === 'subtasks' && method === 'GET') return ok(hRecipeSubtasks(userId, id))
  }

  // /api/adhoc
  if (seg[0] === 'api' && seg[1] === 'adhoc') {
    if (seg.length === 2 && method === 'GET') {
      const rows = getDb().prepare('SELECT * FROM jarvis_adhoc_agents WHERE user_id = ? AND promoted = 0 ORDER BY task_count DESC').all(userId) as Row[]
      return ok(rows.map(mapAdhoc))
    }
    if (seg.length === 2 && method === 'POST') return ok(hAdhocUpsert(userId, b))
    if (seg.length === 3 && method === 'GET') {
      const row = getDb().prepare('SELECT * FROM jarvis_adhoc_agents WHERE user_id = ? AND domain = ?').get(userId, seg[2]) as Row | undefined
      present(row, 'adhoc agent 不存在')
      return ok(mapAdhoc(row))
    }
    if (seg.length === 4 && seg[3] === 'promoted' && method === 'POST') {
      getDb().prepare('UPDATE jarvis_adhoc_agents SET promoted = 1 WHERE user_id = ? AND domain = ?').run(userId, seg[2])
      return ok({ ok: true })
    }
  }

  // /api/sessions + /api/history
  if (seg[0] === 'api' && seg[1] === 'sessions') {
    if (seg.length === 2 && method === 'POST') return hSessionRecord(userId, b)
    if (seg.length === 3 && seg[2] === 'match' && method === 'GET') return ok(sessRows(userId, 'recipe_id', q.get('recipeId') ?? ''))
    if (seg.length === 3 && seg[2] === 'by-domain' && method === 'GET') return ok(sessRows(userId, 'domain', q.get('domain') ?? ''))
  }
  if (seg[0] === 'api' && seg[1] === 'history' && seg.length === 2 && method === 'GET') return ok(sessRows(userId, '__all__'))

  // /api/tasks + /api/task + /api/subtask
  if (seg[0] === 'api' && seg[1] === 'tasks') {
    if (seg.length === 2 && method === 'GET') return ok(hTasksList(userId, q))
    if (seg.length === 2 && method === 'POST') return ok(hTaskCreate(userId, b))
    if (seg.length === 3 && seg[2] === 'cleanup-stale' && method === 'POST') {
      const db = getDb()
      // claude-code 执行单是外部进程(cmx 终端),进程重启它还在跑 ——
      // 不能连父任务一起取消,否则迟到的真回报无处可落。
      db.prepare(
        "UPDATE jarvis_tasks SET status = 'cancelled', error = '进程重启，任务自动取消', updated_at = ? " +
        "WHERE user_id = ? AND status IN ('executing','planning') " +
        "AND id NOT IN (SELECT task_id FROM jarvis_subtasks WHERE user_id = ? AND status = 'running' AND executor = 'claude-code')",
      ).run(nowIso(), userId, userId)
      db.prepare("UPDATE jarvis_subtasks SET status = 'cancelled', updated_at = ? WHERE user_id = ? AND status IN ('running','pending') AND (executor IS NULL OR executor != 'claude-code')").run(nowIso(), userId)
      return ok({ ok: true })
    }
  }
  if (seg[0] === 'api' && seg[1] === 'task' && seg.length >= 3) {
    const taskId = seg[2]
    if (seg.length === 3) {
      if (method === 'GET') return ok(hTaskDetail(userId, taskId))
      if (method === 'PATCH') return ok(hTaskUpdate(userId, taskId, b))
    }
    if (seg.length === 4 && seg[3] === 'subtasks' && method === 'POST') return ok(hSubtaskCreate(userId, taskId, b))
  }
  if (seg[0] === 'api' && seg[1] === 'subtask' && seg.length >= 3) {
    const subtaskId = seg[2]
    if (seg.length === 3 && method === 'GET') {
      // 按 id 直查(执行回报兜底;桥接为进程内可信调用,不按 user 隔离)
      const row = getDb().prepare('SELECT * FROM jarvis_subtasks WHERE id = ?').get(subtaskId) as Row | undefined
      present(row, '子任务不存在')
      return ok(mapSubTask(row))
    }
    if (seg.length === 3 && method === 'PATCH') return ok(hSubtaskUpdate(userId, subtaskId, b))
    if (seg.length === 4 && seg[3] === 'started' && method === 'PATCH') {
      getDb().prepare('UPDATE jarvis_subtasks SET started_at = ? WHERE id = ?').run(String(b.startedAt ?? ''), subtaskId)
      return ok({ ok: true })
    }
    if (seg.length === 4 && seg[3] === 'turns') {
      if (method === 'POST') {
        getDb().prepare('INSERT INTO jarvis_subtask_turns (id, subtask_id, turn_index, text, started_at, ended_at, created_at) VALUES (?,?,?,?,?,?,?)')
          .run(turnId(), subtaskId, Number(b.turnIndex ?? 0), String(b.text ?? ''), String(b.startedAt ?? nowIso()), b.endedAt ? String(b.endedAt) : null, nowIso())
        return ok({ ok: true })
      }
      if (method === 'GET') {
        const rows = getDb().prepare('SELECT * FROM jarvis_subtask_turns WHERE subtask_id = ? ORDER BY turn_index ASC').all(subtaskId) as Row[]
        return ok(rows.map(mapTurn))
      }
    }
    if (seg.length === 4 && seg[3] === 'meta' && method === 'PATCH') {
      getDb().prepare('UPDATE jarvis_subtasks SET turn_count = ?, retry_count = ?, tokens_input = ?, tokens_output = ? WHERE id = ?')
        .run(Number(b.turnCount ?? 0), Number(b.retryCount ?? 0), Number(b.tokensInput ?? 0), Number(b.tokensOutput ?? 0), subtaskId)
      return ok({ ok: true })
    }
    if (seg.length === 4 && seg[3] === 'full-history' && method === 'GET') return ok(hSubtaskFullHistory(userId, subtaskId))
  }

  // /api/conversation + /api/chat-images
  if (seg[0] === 'api' && seg[1] === 'conversation') {
    if (seg.length === 2 && method === 'GET') return ok(hConversationList(userId))
    if (seg.length === 2 && method === 'POST') {   // 双消息变体(Java ConversationController,TS 未用,保持兼容)
      hConversationAdd(userId, { role: 'user', content: b.userMessage })
      hConversationAdd(userId, { role: 'jarvis', content: b.jarvisResponse })
      return ok({ ok: true })
    }
    if (seg.length === 3 && seg[2] === 'messages' && method === 'POST') return ok(hConversationAdd(userId, b))
    if (seg.length === 3 && seg[2] === 'reset' && method === 'POST') return ok(hConversationReset(userId))
  }
  if (seg[0] === 'api' && seg[1] === 'chat-images' && seg.length === 2 && method === 'POST') return ok(hChatImagesCreate(userId, b))

  // /api/tool-traces + /api/message/{id}/tool-traces
  if (seg[0] === 'api' && seg[1] === 'tool-traces') {
    if (seg.length === 2 && method === 'POST') return ok(hTraceCreate(userId, b))
    if (seg.length === 3 && method === 'GET') return ok(hTraceGet(userId, seg[2]))
  }
  if (seg[0] === 'api' && seg[1] === 'message' && seg.length === 4 && seg[3] === 'tool-traces' && method === 'GET') {
    const rows = getDb().prepare("SELECT * FROM jarvis_tool_traces WHERE scope = 'jarvis' AND message_id = ? AND user_id = ? ORDER BY call_index ASC").all(Number(seg[2]), userId) as Row[]
    return ok(rows.map(mapToolTrace))
  }

  // /api/artifacts + /api/artifact/{id}
  if (seg[0] === 'api' && seg[1] === 'artifacts') {
    if (seg.length === 2 && method === 'GET') return ok(hArtifactsList(userId, q))
    if (seg.length === 2 && method === 'POST') return ok(hArtifactCreate(userId, b))
  }
  if (seg[0] === 'api' && seg[1] === 'artifact' && seg.length === 3) {
    if (method === 'GET') return ok(hArtifactGet(userId, seg[2]))
    if (method === 'PATCH') return ok(hArtifactUpdate(userId, seg[2], b))
  }

  // /api/state
  if (seg[0] === 'api' && seg[1] === 'state' && seg.length === 2) {
    if (method === 'GET') return ok(hStateGet(userId))
    if (method === 'PATCH') return ok(hStatePatch(userId, b))
  }

  // /api/skills prefs + /api/mcp prefs(启禁黑名单:有行=禁用;toggle 幂等 upsert/delete)
  if (seg[0] === 'api' && seg[1] === 'skills' && seg.length === 3 && seg[2] === 'prefs' && method === 'GET') {
    const rows = getDb().prepare('SELECT skill_name FROM jarvis_skill_prefs WHERE user_id = ?').all(userId) as Row[]
    return ok({ disabled: rows.map(r => r.skill_name) })
  }
  if (seg[0] === 'api' && seg[1] === 'skills' && seg.length === 4 && seg[3] === 'toggle' && method === 'POST') {
    if (b.enabled) getDb().prepare('DELETE FROM jarvis_skill_prefs WHERE user_id = ? AND skill_name = ?').run(userId, seg[2])
    else getDb().prepare('INSERT INTO jarvis_skill_prefs (user_id, skill_name) VALUES (?, ?) ON CONFLICT(user_id, skill_name) DO NOTHING').run(userId, seg[2])
    return ok({ ok: true })
  }
  if (seg[0] === 'api' && seg[1] === 'mcp' && seg.length === 3 && seg[2] === 'prefs' && method === 'GET') {
    const rows = getDb().prepare('SELECT mcp_name FROM jarvis_mcp_prefs WHERE user_id = ?').all(userId) as Row[]
    return ok({ code: 0, disabled: rows.map(r => r.mcp_name) })
  }
  if (seg[0] === 'api' && seg[1] === 'mcp' && seg.length === 4 && seg[3] === 'toggle' && method === 'POST') {
    if (b.enabled) getDb().prepare('DELETE FROM jarvis_mcp_prefs WHERE user_id = ? AND mcp_name = ?').run(userId, seg[2])
    else getDb().prepare('INSERT INTO jarvis_mcp_prefs (user_id, mcp_name) VALUES (?, ?) ON CONFLICT(user_id, mcp_name) DO NOTHING').run(userId, seg[2])
    return ok({ ok: true })
  }

  // /api/docs/{kind}[/{key}]
  if (seg[0] === 'api' && seg[1] === 'docs' && seg.length >= 3) {
    const kind = seg[2]
    if (seg.length === 3 && method === 'GET') return ok(hDocsList(userId, kind, q))
    if (seg.length === 4) {
      if (method === 'PUT') return ok(hDocsPut(userId, kind, seg[3], b))
      if (method === 'GET') return ok(hDocsGet(userId, kind, seg[3]))
      if (method === 'DELETE') return ok(hDocsDelete(userId, kind, seg[3]))
    }
  }

  // /api/agent-threads + /api/agent-messages
  if (seg[0] === 'api' && seg[1] === 'agent-threads') {
    if (seg.length === 2 && method === 'GET') {
      const participant = q.get('participant')
      return ok(participant ? hThreadsByParticipant(participant) : hThreadsRecent())
    }
    if (seg.length === 3 && method === 'GET') return ok(hThreadGet(userId, seg[2]))
    if (seg.length === 4 && seg[3] === 'messages' && method === 'GET') return ok(hThreadMessages(userId, seg[2], q))
  }
  if (seg[0] === 'api' && seg[1] === 'agent-messages' && seg.length === 2 && method === 'POST') return ok(hAgentMsgCreate(userId, b))

  throw nf(`no route: ${method} ${url.pathname}`)
}
