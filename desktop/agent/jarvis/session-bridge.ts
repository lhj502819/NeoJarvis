import { randomUUID } from 'node:crypto'
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  bindLedgerSession, getLedgerTask,
  type LedgerSessionBinding, type LedgerTask,
} from './ledger.js'
import { findClaudeSessionByTask } from './claude-session-store.js'
import { listTasks } from '../task/manager.js'
import {
  claudeTranscriptPath, findLiveWorkspace, listClaudeCodeSessions,
  reopenWorkspaceWithResume, sendToStoredSession,
} from '../runtime/cmux-executor.js'
import { sendJdMe } from '../events/sources/jdsme.js'
import { broadcast } from './sse.js'
import type { ChatImage } from '../shared/types.js'

/**
 * 群 ↔ 已有 Claude Code 会话的透传桥(docs: 关联会话)。
 *
 * 和「派活给小弟」完全解耦:没有任务、子任务、轮次、groupNote、report_execution。
 *   进来:群消息 → **立即** paste 进绑定终端(带来源/追踪号),不等会话空闲
 *         —— Claude Code 自己在跑回合时会把收到的消息排队,不需要我们在外面拦。
 *   出去:尾随该会话 transcript,每条 stop_reason=end_turn 的助手文本**原样**发回来源群。
 *
 * 同一会话的多次投递不串行阻塞:消息到就投,回复按 transcript 顺序逐条回群。
 */

export interface BoundDeliveryMeta {
  /** 来源群(手动投递时为空 —— 回复留在终端,不回群) */
  chatId?: string
  chatName?: string
  senderLabel?: string
  images?: ChatImage[]
}

export interface BoundDeliveryResult {
  ok: boolean
  queued?: boolean
  error?: string
}

interface BoundJob {
  userId: string
  ledgerId: string
  ledgerTitle: string
  text: string
  chatId?: string
  chatName?: string
  senderLabel?: string
  images?: ChatImage[]
  ref: string
}

interface ReplyMirror {
  userId: string
  ledgerId: string
  transcript: string
  chatId: string
  chatName?: string
  sessionId: string
  workdir?: string
  timer: NodeJS.Timeout
  idleTimer?: NodeJS.Timeout
  offset: number
  buffer: string
  /** 已转发过的 transcript 条目 uuid,防止重读/重建文件时重复发群 */
  seen: Set<string>
  busy: boolean
}

const mirrors = new Map<string, ReplyMirror>()

const mirrorKey = (userId: string, ledgerId: string) => `${userId}:${ledgerId}`
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const IDLE_REVIEW_MS = 30 * 60 * 1000

/** 投递一条消息到绑定会话:立即 paste,不等会话空闲;群消息的回复由镜像循环回群。 */
export async function deliverToBoundSession(
  userId: string,
  ledgerId: string,
  text: string,
  meta: BoundDeliveryMeta = {},
): Promise<BoundDeliveryResult> {
  const body = String(text ?? '').trim()
  if (!body) return { ok: false, error: '消息为空' }
  const ledger = await getLedgerTask(userId, ledgerId)
  if (!ledger) return { ok: false, error: '账本任务不存在' }
  if (!ledger.bindings?.session?.sessionId) return { ok: false, error: '还没关联 Claude Code 会话' }
  const transcript = claudeTranscriptPath(ledger.bindings.session.sessionId)
  if (!transcript) return { ok: false, error: '找不到这个会话的 transcript(可能会话已失效)' }

  const job: BoundJob = {
    userId, ledgerId, ledgerTitle: ledger.title, text: body,
    ...(meta.chatId ? { chatId: meta.chatId } : {}),
    ...(meta.chatName ? { chatName: meta.chatName } : {}),
    ...(meta.senderLabel ? { senderLabel: meta.senderLabel } : {}),
    ...(meta.images?.length ? { images: meta.images } : {}),
    ref: randomUUID().slice(0, 8),
  }
  // 群消息:先挂上回复镜像(从当前文件末尾开始),再把消息投进去。
  // 先挂再投,保证这一条的 end_turn 一定能被看到。
  if (job.chatId) {
    ensureMirror(userId, ledgerId, transcript, job.chatId, job.chatName, {
      sessionId: ledger.bindings.session.sessionId,
      ...(ledger.bindings.session.workdir ? { workdir: ledger.bindings.session.workdir } : {}),
    })
  }

  const prompt = await buildPrompt(job)
  const terminal = await resolveTerminal(ledger, prompt)
  if (!terminal) {
    await notifyFailure(job, '终端已关闭且无法用原会话恢复(缺工作目录或会话记录)')
    return { ok: false, error: '终端不可用' }
  }
  // 句柄可能变了(重开/找回),回写绑定
  if (terminal.session.workspaceId !== ledger.bindings?.session?.workspaceId
    || terminal.session.surfaceId !== ledger.bindings?.session?.surfaceId) {
    await bindLedgerSession(userId, ledger.id, terminal.session).catch(() => {})
  }

  if (!terminal.startedWithPrompt) {
    const pasted = await pasteWithRetry(terminal.handle, prompt)
    if (!pasted) {
      await notifyFailure(job, '终端没有接住消息(窗口可能刚关闭)')
      return { ok: false, error: '终端没有接住消息' }
    }
  }

  broadcast('progress', `↩️ 消息已投进会话「${terminal.session.name || ledger.bindings.session.sessionId.slice(0, 8)}」${job.chatId ? ',回复会自动回群' : ',回复留在终端'}`, userId)
  console.log(`[bridge] 已投递 ledger=${ledgerId} chat=${job.chatId ?? '-'} ref=${job.ref} len=${body.length}`)
  return { ok: true }
}

/** 开启(或更新)某账本会话的回复镜像:transcript 新出现的每条 end_turn 助手文本 → 发回群。 */
function ensureMirror(
  userId: string,
  ledgerId: string,
  transcript: string,
  chatId: string,
  chatName: string | undefined,
  session: { sessionId: string; workdir?: string },
): void {
  const key = mirrorKey(userId, ledgerId)
  const existing = mirrors.get(key)
  if (existing) {
    // 群/会话可能换过:跟随最新一次群投递的目标
    existing.chatId = chatId
    if (chatName) existing.chatName = chatName
    existing.transcript = transcript
    existing.sessionId = session.sessionId
    existing.workdir = session.workdir
    return
  }
  let offset = 0
  try { offset = statSync(transcript).size } catch { /* 新文件,从 0 开始 */ }
  const mirror: ReplyMirror = {
    userId, ledgerId, transcript, chatId,
    ...(chatName ? { chatName } : {}),
    sessionId: session.sessionId,
    ...(session.workdir ? { workdir: session.workdir } : {}),
    offset,
    buffer: '',
    seen: new Set(),
    busy: false,
    timer: setInterval(() => { void mirrorTick(mirror) }, 1000),
  }
  mirrors.set(key, mirror)
  resetIdleReview(mirror)
  console.log(`[bridge] 回复镜像已开启 ledger=${ledgerId} chat=${chatId}`)
}

/** 会话静默 30 分钟 → 把这段对话交给复盘队列(水位保证不重复审)。 */
function resetIdleReview(m: ReplyMirror): void {
  if (m.idleTimer) clearTimeout(m.idleTimer)
  m.idleTimer = setTimeout(() => {
    const { userId, sessionId, workdir } = m
    if (!workdir) return
    void import('./memory-review.js')
      .then(mod => mod.enqueueSessionReview(userId, sessionId, workdir))
      .catch(() => {})
  }, IDLE_REVIEW_MS)
}

function stopMirror(key: string): void {
  const m = mirrors.get(key)
  if (!m) return
  clearInterval(m.timer)
  if (m.idleTimer) clearTimeout(m.idleTimer)
  mirrors.delete(key)
  console.log(`[bridge] 回复镜像已停止 ledger=${m.ledgerId}`)
}

/** 读 transcript 新增内容,把每条正常结束的助手回复原样发回群。 */
async function mirrorTick(m: ReplyMirror): Promise<void> {
  if (m.busy) return
  m.busy = true
  try {
    let size = 0
    try { size = statSync(m.transcript).size } catch { stopMirror(mirrorKey(m.userId, m.ledgerId)); return }
    if (size < m.offset) { m.offset = 0; m.buffer = '' }   // 文件被重建
    if (size === m.offset) return
    resetIdleReview(m)   // 会话有新动静 → 静默计时重新开始
    const length = Math.min(size - m.offset, 8 * 1024 * 1024)
    const chunk = Buffer.alloc(length)
    const fd = openSync(m.transcript, 'r')
    try { readSync(fd, chunk, 0, length, m.offset) } finally { closeSync(fd) }
    m.offset += length
    m.buffer += chunk.toString('utf8')
    const lines = m.buffer.split('\n')
    m.buffer = lines.pop() ?? ''

    for (const line of lines) {
      if (!line.trim().startsWith('{')) continue
      let entry: Record<string, any>
      try { entry = JSON.parse(line) } catch { continue }
      if (entry.isSidechain === true) continue          // 子 agent 的旁路消息不算
      if (entry.type !== 'assistant') continue
      const message = (entry.message ?? {}) as Record<string, any>
      if (message.stop_reason !== 'end_turn') continue
      const reply = textOf(message.content).trim()
      if (!reply) continue
      const id = String(entry.uuid ?? '') || `${m.offset}:${reply.length}`
      if (m.seen.has(id)) continue
      m.seen.add(id)
      if (m.seen.size > 500) {
        const oldest = m.seen.values().next().value
        if (oldest !== undefined) m.seen.delete(oldest)
      }
      await sendReply(m, reply)
    }
  } finally {
    m.busy = false
  }
}

async function sendReply(m: ReplyMirror, reply: string): Promise<void> {
  try {
    const ok = await sendJdMe('group', m.chatId, reply)
    if (ok) {
      resetIdleReview(m)
      broadcast('progress', `↩️ 会话回复已原样发回群「${m.chatName ?? m.chatId}」`, m.userId)
      console.log(`[bridge] 回复已回群 chat=${m.chatId} len=${reply.length}`)
    } else {
      console.log('[bridge] 回复发不出去:京ME 事件源未启用')
    }
  } catch (err) {
    console.log(`[bridge] 发群失败: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * 群已绑到账本、但还没绑会话时:自动收养该 workItem 下最近一次执行用过的会话。
 * 第一条群消息触发的 CC 任务建好后,后续群消息就能直接走透传桥,而不是旧订阅链路。
 */
export async function adoptSessionForLedger(userId: string, ledger: LedgerTask): Promise<boolean> {
  if (ledger.bindings?.session?.sessionId) return true
  try {
    const tasks = await listTasks(userId).catch(() => [])
    const candidates = tasks
      .filter(t => t.workItemId === ledger.id)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    for (const task of candidates) {
      const binding = await findClaudeSessionByTask(userId, task.id).catch(() => null)
      if (!binding?.sessionId) continue
      await bindLedgerSession(userId, ledger.id, {
        sessionId: binding.sessionId,
        ...(binding.workspaceId ? { workspaceId: binding.workspaceId } : {}),
        ...(binding.workspaceRef ? { workspaceRef: binding.workspaceRef } : {}),
        ...(binding.surfaceId ? { surfaceId: binding.surfaceId } : {}),
        ...(binding.surfaceRef ? { surfaceRef: binding.surfaceRef } : {}),
        ...(binding.workdir ? { workdir: binding.workdir } : {}),
        ...(binding.name ? { name: binding.name } : {}),
      })
      console.log(`[bridge] 群绑定的账本 ${ledger.id} 自动收养会话 ${binding.sessionId.slice(0, 8)}(task ${task.id})`)
      return true
    }
    // 没有会话登记(旧单):从最近一次认领里取现场
    const claim = [...ledger.claims].reverse().find(c => c.claudeSessionId)
    if (claim?.claudeSessionId) {
      await bindLedgerSession(userId, ledger.id, {
        sessionId: claim.claudeSessionId,
        ...(claim.workspaceId ? { workspaceId: claim.workspaceId } : {}),
        ...(claim.workspaceRef ? { workspaceRef: claim.workspaceRef } : {}),
        ...(claim.surfaceId ? { surfaceId: claim.surfaceId } : {}),
        ...(claim.surfaceRef ? { surfaceRef: claim.surfaceRef } : {}),
        ...(claim.workdir ? { workdir: claim.workdir } : {}),
        name: ledger.title,
      })
      console.log(`[bridge] 群绑定的账本 ${ledger.id} 从认领收养会话 ${claim.claudeSessionId.slice(0, 8)}`)
      return true
    }
  } catch (err) {
    console.log(`[bridge] 收养会话失败(不阻塞): ${err instanceof Error ? err.message : String(err)}`)
  }
  return false
}

/** 解绑 / 换会话时停掉回复镜像(不再把旧会话的回复发到群里)。 */
export function cancelBoundSession(userId: string, ledgerId: string): void {
  const key = mirrorKey(userId, ledgerId)
  if (mirrors.has(key)) {
    stopMirror(key)
    broadcast('progress', `↩️ 已解绑会话,停止转发回复(账本 ${ledgerId})`, userId)
  }
}

interface ResolvedTerminal {
  handle: { workspaceId: string; workspaceRef: string; surfaceId: string; surfaceRef: string }
  session: Omit<LedgerSessionBinding, 'boundAt'>
  /** 终端是重开的:提示词已作为 --resume 首条消息传入,不需要再 paste */
  startedWithPrompt: boolean
}

async function resolveTerminal(ledger: LedgerTask, prompt: string): Promise<ResolvedTerminal | null> {
  const session = ledger.bindings?.session
  if (!session?.sessionId) return null

  // 1. 绑定里记的终端还活着
  if (session.workspaceId) {
    const live = await findLiveWorkspace(session.workspaceId)
    if (live) {
      return { handle: live, session: stripBoundAt(session), startedWithPrompt: false }
    }
  }

  // 2. 终端句柄失效/缺失:在 cmux 里按会话 id 重新找(可能换过窗口)
  const listed = await listClaudeCodeSessions().catch(() => ({ sessions: [] as Awaited<ReturnType<typeof listClaudeCodeSessions>>['sessions'] }))
  const hit = listed.sessions.find(s => s.sessionId === session.sessionId)
  if (hit) {
    return {
      handle: {
        workspaceId: hit.workspaceId, workspaceRef: hit.workspaceRef,
        surfaceId: hit.surfaceId, surfaceRef: hit.surfaceRef,
      },
      session: {
        ...stripBoundAt(session),
        workspaceId: hit.workspaceId, workspaceRef: hit.workspaceRef,
        surfaceId: hit.surfaceId, surfaceRef: hit.surfaceRef,
        ...(hit.cwd ? { workdir: hit.cwd } : {}),
        ...(hit.title ? { name: hit.title } : {}),
      },
      startedWithPrompt: false,
    }
  }

  // 3. 终端关了:用原会话 --resume 重开,消息作为首条 prompt 传入(避免 paste 落进 shell)
  const workdir = session.workdir
  if (!workdir || !claudeTranscriptPath(session.sessionId)) return null
  const handle = await reopenWorkspaceWithResume({
    name: ledger.title,
    cwd: workdir,
    sessionId: session.sessionId,
    tag: ledger.id.replace(/[^A-Za-z0-9]/g, '').slice(-4),
    prompt,
  })
  if (!handle) return null
  return {
    handle,
    session: {
      ...stripBoundAt(session),
      workspaceId: handle.workspaceId, workspaceRef: handle.workspaceRef,
      surfaceId: handle.surfaceId, surfaceRef: handle.surfaceRef,
    },
    startedWithPrompt: true,
  }
}

function stripBoundAt(session: LedgerSessionBinding): Omit<LedgerSessionBinding, 'boundAt'> {
  const { boundAt: _boundAt, ...rest } = session
  return rest
}

async function buildPrompt(job: BoundJob): Promise<string> {
  const header = job.chatId
    ? `【京ME群「${job.chatName ?? job.chatId}」${job.senderLabel ? ` · ${job.senderLabel}` : ''}】`
    : '【Sir 手动投递】'
  let imagesNote = ''
  if (job.images?.length) {
    const dir = join(homedir(), '.jarvis', 'bound-images', job.ledgerId.replace(/[^A-Za-z0-9._-]/g, '_'))
    await mkdir(dir, { recursive: true })
    const paths: string[] = []
    for (let i = 0; i < job.images.length; i++) {
      const img = job.images[i]
      const ext = img.mediaType === 'image/jpeg' ? 'jpg' : img.mediaType === 'image/gif' ? 'gif' : img.mediaType === 'image/webp' ? 'webp' : 'png'
      const path = join(dir, `${Date.now()}-${i}.${ext}`)
      try {
        await writeFile(path, Buffer.from(img.data, 'base64'))
        paths.push(path)
      } catch { /* 单张失败不影响文字投递 */ }
    }
    if (paths.length) imagesNote = `\n\n[消息附带图片已保存到本地]\n${paths.map(p => `- ${p}`).join('\n')}`
  }
  return [
    header,
    job.text,
    imagesNote,
    '',
    `(直接回复即可:系统会把本轮最终回复${job.chatId ? '原样转回群里' : '留在终端里'},不需要调用 report_execution。)`,
  ].join('\n').trim()
}

async function pasteWithRetry(
  handle: { workspaceId: string; workspaceRef: string; surfaceId: string; surfaceRef: string },
  text: string,
): Promise<boolean> {
  for (let attempt = 0; attempt < 6; attempt++) {
    if (await sendToStoredSession(handle, text)) return true
    await sleep(800)
    const live = await findLiveWorkspace(handle.workspaceId).catch(() => null)
    if (live) handle = live
  }
  return false
}

/** 最后一条真人/助手消息(跳过 sidechain / system / 半行)。保留给单测与排查用。 */
export function lastConversationEntry(path: string): Record<string, any> | null {
  const lines = readTailLines(path)
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const entry = JSON.parse(lines[i])
      if (entry.isSidechain === true) continue
      if (entry.type === 'assistant' || entry.type === 'user') return entry
    } catch { /* 半行 */ }
  }
  return null
}

/** 读 transcript 尾部若干行(只看最后一条会话消息,不读整文件)。 */
function readTailLines(path: string, maxBytes = 256 * 1024): string[] {
  try {
    const size = statSync(path).size
    const length = Math.min(size, maxBytes)
    if (length <= 0) return []
    const buffer = Buffer.alloc(length)
    const fd = openSync(path, 'r')
    try { readSync(fd, buffer, 0, length, size - length) } finally { closeSync(fd) }
    return buffer.toString('utf8').split('\n').filter(line => line.trim().startsWith('{'))
  } catch {
    return []
  }
}

/**
 * 纯函数:扫一段 transcript 行,找「本轮」的最终回复。
 * 先认包含追踪号(或正文片段)的 user 消息,再取其后第一条 stop_reason=end_turn 的 assistant 文本。
 * 导出供单测覆盖(= 不依赖真实文件/定时器)。
 */
export function scanTurnLines(
  lines: string[],
  ref: string,
  snippet: string,
  sawPrompt: boolean,
): { sawPrompt: boolean; reply: string | null } {
  let seen = sawPrompt
  for (const line of lines) {
    if (!line.trim().startsWith('{')) continue
    let entry: Record<string, any>
    try { entry = JSON.parse(line) } catch { continue }
    if (entry.isSidechain === true) continue          // 子 agent 的旁路消息不算
    const message = (entry.message ?? {}) as Record<string, any>
    const content = message.content ?? entry.content
    if (!seen) {
      if ((entry.type === 'user' || message.role === 'user')
        && (textOf(content).includes(`追踪号:${ref}`) || (snippet.length >= 8 && textOf(content).includes(snippet)))) {
        seen = true
      }
      continue
    }
    if (entry.type === 'assistant' && message.stop_reason === 'end_turn') {
      const reply = textOf(message.content).trim()
      if (reply) return { sawPrompt: true, reply }
    }
  }
  return { sawPrompt: seen, reply: null }
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is { type?: string; text?: string } => !!block && typeof block === 'object')
    .filter(block => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text as string)
    .join('\n')
}

async function notifyFailure(job: BoundJob, reason: string): Promise<void> {
  const text = `【投递失败】「${job.ledgerTitle}」的消息没能送进会话:${reason}`
  console.log(`[bridge] ${text} ref=${job.ref}`)
  broadcast('progress', `⚠️ ${text}`, job.userId)
  if (!job.chatId) return
  try { await sendJdMe('group', job.chatId, text) } catch { /* 发不出去只留网页 */ }
}
