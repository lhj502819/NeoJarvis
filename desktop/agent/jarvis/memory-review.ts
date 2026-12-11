import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { docGet, docPut } from '../shared/docs.js'
import { redactSecrets } from '../shared/redact.js'
import { claudeTranscriptPath } from '../runtime/cmux-executor.js'
import { rawLlmCall } from './llm.js'
import { findClaudeSessionByTask } from './claude-session-store.js'
import { getTask, listTasks } from '../task/manager.js'
import {
  readGlobalMemory, readRepoMemory, resolveRepoKey, writeGlobalMemory, writeRepoMemory,
  type MemoryEntry, type MemoryType,
} from './memory-store.js'

/**
 * 执行复盘:读 Claude Code 会话文件 + git 现场 → LLM 产出记忆操作 → 落盘。
 * 本文件先实现可单测的纯函数;I/O 与定时器在后续任务补。
 */

export interface MemoryOp {
  op: 'add' | 'merge' | 'replace' | 'skip'
  type?: MemoryType
  text?: string
  date?: string
  commit?: string
  /** 1-based 行号(merge/replace) */
  line?: number
  reason?: string
}

const TYPES = new Set<MemoryType>(['知识', '坑', '规则'])
const MAX_TEXT = 200

function cleanText(raw: unknown): string {
  return String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT)
}

export function applyOps(
  entries: MemoryEntry[],
  ops: MemoryOp[],
  today: string,
): { entries: MemoryEntry[]; added: number; updated: number; skipped: number } {
  const next = [...entries]
  let added = 0
  let updated = 0
  let skipped = 0
  for (const op of ops) {
    if (!op || typeof op !== 'object') continue
    if (op.op === 'skip') { skipped++; continue }
    if (op.op === 'add') {
      if (!op.type || !TYPES.has(op.type)) continue
      const text = cleanText(op.text)
      if (!text) continue
      next.push({
        type: op.type, text,
        date: /^\d{4}-\d{2}-\d{2}$/.test(String(op.date ?? '')) ? String(op.date) : today,
        ...(op.commit && /^[0-9a-f]{4,40}$/i.test(op.commit) ? { commit: op.commit } : {}),
      })
      added++
      continue
    }
    if (op.op === 'merge' || op.op === 'replace') {
      const idx = Number(op.line) - 1
      if (!Number.isInteger(idx) || idx < 0 || idx >= next.length) continue
      const text = cleanText(op.text)
      if (!text) continue
      next[idx] = { ...next[idx], text, date: today }
      updated++
    }
  }
  return { entries: next, added, updated, skipped }
}

export function parseReviewJson(raw: string): { repoOps: MemoryOp[]; globalOps: MemoryOp[] } | null {
  const text = String(raw ?? '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const obj = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>
    return {
      repoOps: Array.isArray(obj.repoOps) ? obj.repoOps as MemoryOp[] : [],
      globalOps: Array.isArray(obj.globalOps) ? obj.globalOps as MemoryOp[] : [],
    }
  } catch {
    return null
  }
}

function textBlocks(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b): b is { type?: string; text?: string } => !!b && typeof b === 'object')
    .filter(b => b.type === 'text' && typeof b.text === 'string')
    .map(b => b.text as string)
    .join('\n')
}

function toolUses(content: unknown): Array<{ name: string; input: string }> {
  if (!Array.isArray(content)) return []
  return content
    .filter((b): b is { type?: string; name?: string; input?: unknown } => !!b && typeof b === 'object')
    .filter(b => b.type === 'tool_use' && !!b.name)
    .map(b => ({ name: String(b.name), input: JSON.stringify(b.input ?? {}).slice(0, 300) }))
}

function toolErrors(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  return content
    .filter((b): b is { type?: string; is_error?: boolean; content?: unknown } => !!b && typeof b === 'object')
    .filter(b => b.type === 'tool_result' && b.is_error === true)
    .map(b => textBlocks(b.content) || JSON.stringify(b.content ?? '').slice(0, 300))
    .filter(Boolean)
}

function clip(text: string, max: number): string {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max)}…` : t
}

/** transcript 原文 → 可放进 prompt 的事实包(只留指令、结论、工具调用、工具报错)。 */
export function compactTranscript(raw: string, maxChars = 30_000): string {
  const out: string[] = []
  for (const line of String(raw ?? '').split('\n')) {
    if (!line.trim().startsWith('{')) continue
    let entry: Record<string, any>
    try { entry = JSON.parse(line) } catch { continue }
    if (entry.isSidechain === true) continue
    const message = (entry.message ?? {}) as Record<string, any>
    const content = message.content ?? entry.content
    if (entry.type === 'user' || message.role === 'user') {
      const text = textBlocks(content)
      if (text) out.push(`[Sir/用户] ${clip(text, 800)}`)
      for (const err of toolErrors(content)) out.push(`[工具报错] ${clip(err, 800)}`)
    } else if (entry.type === 'assistant') {
      const text = textBlocks(message.content)
      if (text) out.push(`[助手] ${clip(text, 800)}`)
      for (const tool of toolUses(message.content)) out.push(`[工具] ${tool.name}: ${tool.input}`)
    }
  }
  const joined = out.join('\n')
  return joined.length > maxChars ? joined.slice(-maxChars) : joined
}

// ── 复盘执行 ──

const execFileAsync = promisify(execFile)
export const WATERMARK_KIND = 'memory-watermark'
const MAX_SEGMENT_BYTES = 2 * 1024 * 1024

const REVIEW_SYSTEM = `你是 Jarvis 的记忆整理员。只输出 JSON,不要解释。
从「事实包」中提炼两类长期记忆:
1) 这个仓库以后用得上的知识与坑:怎么 build/test/deploy、环境依赖、目录入口、真实踩过的报错与修法。
2) Sir 的纠正/偏好(全局规则):一条一句,祈使句。
纪律:
- 只写事实能支撑的结论;执行者的自述不算证据。
- 不写闲聊、一次性事实、代码/git 已能查到的东西、密钥。
- 每条 ≤ 200 字。与现有条目重复的用 skip,相近的用 merge。
- 最多新增 6 条。`

export function buildReviewPrompt(input: {
  facts: string
  git: string
  repoLabel: string
  repoEntries: MemoryEntry[]
  globalEntries: MemoryEntry[]
}): string {
  const numbered = (entries: MemoryEntry[]) => entries.length
    ? entries.map((e, i) => `${i + 1}. [${e.type}] ${e.text}（${e.date}）`).join('\n')
    : '(空)'
  return [
    '## 事实包（会话摘录 + git 现场）',
    input.facts || '(无)',
    input.git ? `\n## git 现场\n${input.git}` : '',
    `\n## 仓库现有记忆（${input.repoLabel}，按行编号）`,
    numbered(input.repoEntries),
    '\n## 全局现有记忆（按行编号）',
    numbered(input.globalEntries),
    '\n## 输出要求',
    '只输出 JSON：{"repoOps":[...],"globalOps":[...]}。',
    'op 只能是 add / merge / replace / skip。',
    'merge / replace 用 line 指定 1-based 行号。',
    'add 必须给 type（知识|坑|规则）和 text；text ≤ 200 字；date 默认今天；commit 可选（短 hash）。',
    '事实不足时用 skip，不要编。最多新增 6 条。',
  ].join('\n')
}

export async function readTranscriptSegment(
  path: string,
  offset: number,
  maxBytes = MAX_SEGMENT_BYTES,
): Promise<{ raw: string; nextOffset: number } | null> {
  try {
    const size = statSync(path).size
    let start = Math.max(0, offset)
    if (size <= start) return { raw: '', nextOffset: size }
    if (size - start > maxBytes) start = size - maxBytes
    const length = size - start
    const buffer = Buffer.alloc(length)
    const fd = openSync(path, 'r')
    try { readSync(fd, buffer, 0, length, start) } finally { closeSync(fd) }
    return { raw: buffer.toString('utf8'), nextOffset: size }
  } catch {
    return null
  }
}

async function collectGitFacts(cwd: string, sinceIso: string): Promise<string> {
  const out: string[] = []
  try {
    const branch = (await execFileAsync('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 5000 })).stdout.trim()
    if (branch) out.push(`分支: ${branch}`)
  } catch {
    return ''
  }
  try {
    const log = (await execFileAsync('git', ['-C', cwd, 'log', `--since=${sinceIso}`, '--pretty=format:%h %s', '-n', '20'], { timeout: 5000 })).stdout.trim()
    if (log) out.push(`本段提交:\n${log}`)
  } catch { /* 忽略 */ }
  try {
    const stat = (await execFileAsync('git', ['-C', cwd, 'diff', '--stat'], { timeout: 5000 })).stdout.trim()
    if (stat) out.push(`未提交改动:\n${stat.slice(0, 800)}`)
  } catch { /* 忽略 */ }
  return out.join('\n')
}

async function reviewSession(userId: string, sessionId: string, cwd: string, sinceIso: string): Promise<void> {
  const path = claudeTranscriptPath(sessionId)
  if (!path) return
  const wmKey = `session:${sessionId}`
  const wm = await docGet<{ offset: number; reviewedAt?: string }>(userId, WATERMARK_KIND, wmKey).catch(() => null)
  const segment = await readTranscriptSegment(path, wm?.offset ?? 0)
  if (!segment || !segment.raw.trim()) return
  const repo = await resolveRepoKey(cwd)
  if (!repo) return

  const repoMem = await readRepoMemory(userId, repo.repoKey)
  const roots = repoMem.roots.includes(repo.root) ? repoMem.roots : [...repoMem.roots, repo.root].slice(-3)
  const globalEntries = await readGlobalMemory(userId)
  const prompt = buildReviewPrompt({
    facts: redactSecrets(compactTranscript(segment.raw)),
    git: await collectGitFacts(cwd, wm?.reviewedAt || sinceIso),
    repoLabel: repo.label,
    repoEntries: repoMem.entries,
    globalEntries,
  })
  const answer = await rawLlmCall(userId, REVIEW_SYSTEM, prompt)
  const parsed = parseReviewJson(answer)
  if (!parsed) {
    console.log(`[memory] 复盘输出无法解析,水位不前移(session=${sessionId.slice(0, 8)})`)
    return
  }
  const today = new Date().toISOString().slice(0, 10)
  const repoResult = applyOps(repoMem.entries, parsed.repoOps, today)
  const globalResult = applyOps(globalEntries, parsed.globalOps, today)
  await writeRepoMemory(userId, repo.repoKey, { label: repo.label, roots, entries: repoResult.entries })
  await writeGlobalMemory(userId, globalResult.entries)
  await docPut(userId, WATERMARK_KIND, wmKey, { offset: segment.nextOffset, reviewedAt: new Date().toISOString() })
  console.log(`[memory] 复盘完成 repo=${repo.repoKey} +${repoResult.added}~${repoResult.updated} 全局 +${globalResult.added}~${globalResult.updated}`)
}

const pending = new Map<string, Promise<void>>()
let chain: Promise<void> = Promise.resolve()

function enqueue(key: string, fn: () => Promise<void>): void {
  if (pending.has(key)) return
  const task = chain
    .then(fn)
    .catch(err => console.log(`[memory] 复盘失败(不阻塞): ${err instanceof Error ? err.message : String(err)}`))
    .finally(() => { pending.delete(key) })
  pending.set(key, task)
  chain = task
}

async function reviewTask(userId: string, taskId: string): Promise<void> {
  const task = await getTask(userId, taskId)
  if (!task) return
  const sinceIso = task.createdAt || new Date(Date.now() - 86400_000).toISOString()
  for (const st of task.subtasks.slice(0, 3)) {
    const binding = await findClaudeSessionByTask(userId, st.id).catch(() => null)
    if (!binding?.sessionId) continue
    await reviewSession(userId, binding.sessionId, binding.workdir || st.cwd || '', sinceIso)
  }
}

export async function enqueueExecutionReview(userId: string, taskId: string): Promise<void> {
  enqueue(`exec:${taskId}`, () => reviewTask(userId, taskId))
}

export async function enqueueSessionReview(
  userId: string,
  sessionId: string,
  cwd: string,
  sinceIso?: string,
): Promise<void> {
  enqueue(`session:${sessionId}`, () => reviewSession(
    userId, sessionId, cwd, sinceIso || new Date(Date.now() - 86400_000).toISOString(),
  ))
}

export async function enqueueLedgerReview(userId: string, ledgerId: string): Promise<void> {
  enqueue(`ledger:${ledgerId}`, async () => {
    const tasks = await listTasks(userId).catch(() => [])
    for (const t of tasks.filter(t => t.workItemId === ledgerId).slice(0, 5)) {
      await reviewTask(userId, t.id)
    }
  })
}
