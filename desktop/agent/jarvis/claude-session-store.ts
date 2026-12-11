import { docDelete, docGet, docList, docPut } from '../shared/docs.js'
import { sendToExternalSession, sendToStoredSession, findLiveWorkspace, type CmuxWorkspaceHandle } from '../runtime/cmux-executor.js'

/**
 * Claude Code 会话登记(不碰表结构,走通用文档表 kind='claude-session',key=subtaskId)。
 *
 * 为什么要落盘:会话身份原来只存在内存登记里(pendingExternal),进程一重启就没了,
 * 任务一结束也查不到 —— Sir 在群里接着追问时,Jarvis 只能新开一个终端,原会话上下文全丢。
 *
 * 存下来的东西:CC 会话 id(--resume 用)、cmux workspace/surface UUID(跳转/投递用)、
 * 工作目录、任务归属。任务结束后**不删除**,留着续会话和跳转。
 */
const DOC_KIND = 'claude-session'

export interface ClaudeSessionBinding {
  subtaskId: string
  taskId: string
  userId: string
  /** Claude Code 会话 id:--resume 接回原上下文 */
  sessionId: string
  workspaceRef?: string
  workspaceId?: string
  surfaceRef?: string
  surfaceId?: string
  /** 执行目录(resume 时用它 --cwd) */
  workdir?: string
  /** 会话标题(cmx workspace 名用) */
  name?: string
  /** 写入时间(saveClaudeSession 自动填) */
  updatedAt?: string
}

export async function saveClaudeSession(binding: ClaudeSessionBinding): Promise<void> {
  await docPut(binding.userId, DOC_KIND, binding.subtaskId, { ...binding, updatedAt: new Date().toISOString() })
    .catch(err => console.log(`[cmux] 会话登记写入失败(不阻塞): ${err instanceof Error ? err.message : String(err)}`))
}

export async function getClaudeSession(userId: string, subtaskId: string): Promise<ClaudeSessionBinding | null> {
  try {
    return await docGet<ClaudeSessionBinding>(userId, DOC_KIND, subtaskId)
  } catch {
    return null
  }
}

/**
 * 按执行单(task)找它最近一次 Claude Code 会话登记。
 * 群追问时用:任务已经结束、没有在跑的子任务,但会话还开着 —— 应该续而不是新开。
 */
export async function findClaudeSessionByTask(userId: string, taskId: string): Promise<ClaudeSessionBinding | null> {
  try {
    const items = await docList<ClaudeSessionBinding>(userId, DOC_KIND, '', 500)
    const hits = items.map(i => i.data).filter(b => b.taskId === taskId && b.sessionId)
    if (hits.length === 0) return null
    return hits.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))[0]
  } catch {
    return null
  }
}

/**
 * 按**会话 id**找它还活着的终端(而不是按某条登记里的 workspace)。
 *
 * 同一个 Claude Code 会话可能被多次派单登记到不同 workspace:旧登记里的 workspace 早死了,
 * 但会话本身还开在另一个终端里。这时再 --resume 会撞"会话被占用"秒退,
 * 必须先把所有登记里同 sessionId 的 workspace 都探一遍。
 */
export async function findLiveWorkspaceForSession(userId: string, sessionId: string): Promise<CmuxWorkspaceHandle | null> {
  const id = String(sessionId ?? '').trim()
  if (!id) return null
  try {
    const items = await docList<ClaudeSessionBinding>(userId, DOC_KIND, '', 500)
    const seen = new Set<string>()
    for (const b of items.map(i => i.data).filter(x => x.sessionId === id)) {
      if (!b.workspaceId || seen.has(b.workspaceId)) continue
      seen.add(b.workspaceId)
      const live = await findLiveWorkspace(b.workspaceId).catch(() => null)
      if (live) return live
    }
  } catch { /* 读不到当没有 */ }
  return null
}

/**
 * 把一句话投给某个 Claude Code 执行单(群追问直通 / send_message 共用):
 * 会话还在跑 → 走内存登记 paste;任务已结束但终端窗口还开着 → 走落盘登记 paste。
 * 两样都不成返回 false(调用方提示用 resumeSubtaskId 续会话)。
 *
 * 放在这个模块而不是 action-dispatcher:后者的依赖链会拉到 brain/orchestrator,
 * 被群直通这种轻路径引用会拖出一堆无关初始化。
 */
export async function deliverToClaudeSession(userId: string, subtaskId: string, text: string): Promise<boolean> {
  if (await sendToExternalSession(subtaskId, text)) return true
  const binding = await getClaudeSession(userId, subtaskId)
  if (!binding) return false
  if (await sendToStoredSession(binding, text)) return true
  // 登记里的窗口没了,但同一个会话可能还开在别的终端(同一 session 被多次派单登记过)
  const live = await findLiveWorkspaceForSession(userId, binding.sessionId)
  return live ? sendToStoredSession(live, text) : false
}

/** 账本「关联会话」的固定登记键(不随执行轮次变化)。 */
export function boundSessionKey(ledgerTaskId: string): string {
  return `bound:${ledgerTaskId}`
}

/** 清除一条会话登记(解绑账本关联时用;终端本身不动)。 */
export async function clearClaudeSession(userId: string, subtaskId: string): Promise<void> {
  await docDelete(userId, DOC_KIND, subtaskId).catch(() => {})
}
