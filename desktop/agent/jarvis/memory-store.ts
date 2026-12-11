/**
 * 长期记忆库(文件):一个用户两个库 —— 全局规则 + 按仓库的项目知识/坑。
 * 格式刻意保持人可读可改:一行一条 `- [类型] 结论（日期 · commit）`。
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { homedir } from 'node:os'

const execFileAsync = promisify(execFile)

export type MemoryType = '知识' | '坑' | '规则'

export interface MemoryEntry {
  type: MemoryType
  text: string
  /** YYYY-MM-DD */
  date: string
  /** 短 commit(可选,最小出处) */
  commit?: string
}

export const REPO_LIMIT = 40
export const GLOBAL_LIMIT = 30

const ENTRY_RE = /^- \[(知识|坑|规则)\] (.+)（(\d{4}-\d{2}-\d{2})(?: · ([0-9a-f]{4,40}))?）$/

/** 远端/目录 → 稳定的仓库键:host/org/repo(小写)、无协议无 .git。 */
export function normalizeRepoKey(input: string): string {
  let s = String(input ?? '').trim().toLowerCase()
  if (!s) return ''
  s = s.replace(/^[a-z+]+:\/\//, '')        // https:// git://
  s = s.replace(/^git@([^:]+):/, '$1/')     // git@host:org/repo
  s = s.replace(/\.git$/, '')
  s = s.replace(/^\/+/, '')
  s = s.replace(/[^a-z0-9._/-]+/g, '-')
  s = s.replace(/\/+/g, '/')
  s = s.replace(/^-+|-+$/g, '')
  return s.slice(0, 80)
}

export function parseMemoryMarkdown(raw: string): {
  label: string
  roots: string[]
  entries: MemoryEntry[]
} {
  const label = raw.match(/^# (.+)$/m)?.[1]?.trim() ?? ''
  const roots = (raw.match(/^<!-- roots: (.+) -->$/m)?.[1] ?? '')
    .split(',').map(s => s.trim()).filter(Boolean)
  const entries: MemoryEntry[] = []
  for (const line of raw.split('\n')) {
    const m = ENTRY_RE.exec(line.trim())
    if (!m) continue
    entries.push({
      type: m[1] as MemoryType,
      text: m[2].trim(),
      date: m[3],
      ...(m[4] ? { commit: m[4] } : {}),
    })
  }
  return { label, roots, entries }
}

export function renderMemoryMarkdown(label: string, roots: string[], entries: MemoryEntry[]): string {
  const head = [`# ${label || 'memory'}`, ...(roots.length ? [`<!-- roots: ${roots.join(',')} -->`] : [])]
  const lines = entries.map(e => `- [${e.type}] ${e.text}（${e.date}${e.commit ? ` · ${e.commit}` : ''}）`)
  return [...head, '', ...lines, ''].join('\n')
}

/** 去重 + 限流:规则优先保留,其余按日期新→旧。保持原相对顺序。 */
export function capEntries(entries: MemoryEntry[], limit: number): MemoryEntry[] {
  const seen = new Set<string>()
  const uniq: MemoryEntry[] = []
  for (const e of entries) {
    const text = String(e.text ?? '').replace(/\s+/g, ' ').trim()
    if (!text || seen.has(text)) continue
    seen.add(text)
    uniq.push({ ...e, text })
  }
  if (uniq.length <= limit) return uniq
  const keep = new Set<number>()
  for (let i = uniq.length - 1; i >= 0 && keep.size < limit; i--) {
    if (uniq[i].type === '规则') keep.add(i)
  }
  for (let i = uniq.length - 1; i >= 0 && keep.size < limit; i--) {
    if (!keep.has(i)) keep.add(i)
  }
  return uniq.filter((_, i) => keep.has(i))
}

/** 预算内格式化;放不下时优先保留较新的条目(从尾部往前装)。 */
export function formatEntriesBudget(entries: MemoryEntry[], budget: number): string {
  const lines = entries.map(e => `- [${e.type}] ${e.text}（${e.date}）`)
  const kept: string[] = []
  let used = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    if (used + lines[i].length + 1 > budget) break
    kept.unshift(lines[i])
    used += lines[i].length + 1
  }
  return kept.join('\n')
}

// ── 文件读写 ──

export function memoryRoot(userId: string): string {
  const base = process.env.JARVIS_MEMORY_DIR || join(homedir(), '.jarvis', 'memory')
  return join(base, userId)
}

const globalPath = (userId: string) => join(memoryRoot(userId), 'global.md')

/** repoKey 来自 git 远端(可能被构造),落盘前按目录段消毒,禁止逃逸。 */
function safeRepoRel(repoKey: string): string {
  return String(repoKey)
    .split('/')
    .map(seg => seg.replace(/[^A-Za-z0-9._-]/g, '_'))
    .filter(seg => seg && seg !== '.' && seg !== '..')
    .join('/') || 'repo'
}

const repoPath = (userId: string, repoKey: string) => join(memoryRoot(userId), 'repos', `${safeRepoRel(repoKey)}.md`)

async function writeAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, content, 'utf8')
  await rename(tmp, path)
}

export async function readRepoMemory(
  userId: string,
  repoKey: string,
): Promise<{ label: string; roots: string[]; entries: MemoryEntry[] }> {
  try {
    return parseMemoryMarkdown(await readFile(repoPath(userId, repoKey), 'utf8'))
  } catch {
    return { label: '', roots: [], entries: [] }
  }
}

export async function writeRepoMemory(
  userId: string,
  repoKey: string,
  file: { label: string; roots: string[]; entries: MemoryEntry[] },
): Promise<void> {
  const entries = capEntries(file.entries, REPO_LIMIT)
  await writeAtomic(repoPath(userId, repoKey), renderMemoryMarkdown(file.label, file.roots, entries))
}

export async function readGlobalMemory(userId: string): Promise<MemoryEntry[]> {
  try {
    return parseMemoryMarkdown(await readFile(globalPath(userId), 'utf8')).entries
  } catch {
    return []
  }
}

export async function writeGlobalMemory(userId: string, entries: MemoryEntry[]): Promise<void> {
  await writeAtomic(globalPath(userId), renderMemoryMarkdown('global', [], capEntries(entries, GLOBAL_LIMIT)))
}

/** 递归列出 repos/ 下的仓库键(键本身可能含 `/`,目录按层级展开)。 */
async function walkRepoKeys(dir: string, prefix = ''): Promise<string[]> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out: string[] = []
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      out.push(...await walkRepoKeys(join(dir, entry.name), rel))
    } else if (entry.name.endsWith('.md')) {
      out.push(rel.slice(0, -3))
    }
  }
  return out
}

export async function listRepoMemories(
  userId: string,
): Promise<Array<{ repoKey: string; label: string; roots: string[]; entries: MemoryEntry[] }>> {
  const keys = await walkRepoKeys(join(memoryRoot(userId), 'repos'))
  const out = []
  for (const repoKey of keys) {
    const file = await readRepoMemory(userId, repoKey)
    out.push({ repoKey, ...file })
  }
  return out
}

function cwdMatches(roots: string[], cwds: string[]): boolean {
  return cwds.some(cwd => roots.some(root => {
    const r = root.replace(/\/+$/, '')
    return cwd === r || cwd.startsWith(`${r}/`)
  }))
}

/** Jarvis 侧召回:全局规则 + 命中 cwd 的仓库条目。 */
export async function recallForCwd(userId: string, cwds: string[], budget = 1500): Promise<string> {
  const [globalEntries, repos] = await Promise.all([readGlobalMemory(userId), listRepoMemories(userId)])
  const matched = repos.filter(r => cwdMatches(r.roots, cwds))
  const sections: string[] = []
  if (globalEntries.length) {
    sections.push(`### 全局规则\n${formatEntriesBudget(globalEntries, Math.floor(budget * 0.5))}`)
  }
  for (const repo of matched.slice(0, 2)) {
    if (!repo.entries.length) continue
    sections.push(`### 当前仓库 · ${repo.label || repo.repoKey}\n${formatEntriesBudget(repo.entries, Math.floor(budget / 2))}`)
  }
  return sections.length ? `## 长期记忆（自动沉淀，供参考）\n${sections.join('\n')}` : ''
}

/** 派活侧摘要:只带这个仓库的条目,不带全局规则。 */
export async function memoryBriefForCwd(userId: string, cwd: string, budget = 800): Promise<string> {
  const repos = await listRepoMemories(userId)
  const hit = repos.find(r => cwdMatches(r.roots, [cwd]))
  if (!hit?.entries.length) return ''
  return `## 这个仓库的历史经验（系统自动沉淀，供参考）\n${formatEntriesBudget(hit.entries, budget)}`
}

/** 工作目录 → 仓库身份(优先 git remote,失败退回目录名)。 */
export async function resolveRepoKey(
  workdir: string,
): Promise<{ repoKey: string; label: string; root: string } | null> {
  if (!workdir) return null
  try {
    const root = (await execFileAsync('git', ['-C', workdir, 'rev-parse', '--show-toplevel'], { timeout: 5000 })).stdout.trim()
    if (!root) return null
    let remote = ''
    try {
      remote = (await execFileAsync('git', ['-C', root, 'remote', 'get-url', 'origin'], { timeout: 5000 })).stdout.trim()
    } catch { /* 无 remote */ }
    const repoKey = normalizeRepoKey(remote || root)
    if (!repoKey) return null
    return { repoKey, label: basename(root), root }
  } catch {
    return null
  }
}

/** 当前短 commit(作最小出处);非仓库/命令失败返回 undefined。 */
export async function currentShortCommit(workdir: string): Promise<string | undefined> {
  try {
    const out = (await execFileAsync('git', ['-C', workdir, 'rev-parse', '--short', 'HEAD'], { timeout: 5000 })).stdout.trim()
    return out || undefined
  } catch {
    return undefined
  }
}

/** 按关键词定位条目(大小写不敏感的子串匹配),返回 0-based 下标。 */
export function matchEntryIndexes(entries: MemoryEntry[], keyword: string): number[] {
  const k = String(keyword ?? '').trim().toLowerCase()
  if (!k) return []
  return entries
    .map((entry, index) => (entry.text.toLowerCase().includes(k) ? index : -1))
    .filter(index => index >= 0)
}
