# 执行复盘 → 长期记忆 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 每段 Claude Code 执行结束后自动复盘，把结论沉淀为两个文件型长期记忆库（仓库 / 全局），并在 Jarvis 思考和派活时自动注入。

**Architecture:** 事实来自 Claude Code 的会话文件（transcript）与 git 现场；一个后台串行队列调用 LLM 把事实整理成「新增 / 合并 / 替换 / 跳过」操作，落盘到 `~/.jarvis/memory/<userId>/{global.md,repos/<repoKey>.md}`。水位（审到哪了）存文档表。触发点：执行结算、账本卡进入 done、绑定会话静默 30 分钟。

**Tech Stack:** TypeScript ESM（import 带 `.js`）· Node 22 · vitest · 现有 `shared/docs.ts`、`jarvis/llm.ts`、`runtime/cmux-executor.ts`。

## Global Constraints

- 设计依据：`docs/superpowers/specs/2026-12-02-execution-memory-review-design.md`（已批准）。
- 记忆只存两个库：仓库库、全局库。**不按群存、不存原始日志、不做管理页面。**
- 进记忆的只有结论（一行 ≤ 200 字）；transcript / 命令输出 / diff 不落记忆文件。
- 每条带最小出处：`（YYYY-MM-DD · 短commit）`，无 commit 只写日期。
- 上限：仓库 40 行、全局 30 行；超限淘汰最旧，`规则` 优先保留。
- 文件写入必须原子（临时文件 + rename）。
- 复盘失败不阻塞干活、不向 Sir 推送消息，只写日志。
- 自检命令：后端 `npx tsc --noEmit` + `npx vitest run`；本功能不改前端。
- **不自动 git commit / push**，Sir 明确要求才提交。

---

### Task 1: 记忆库纯函数（类型 / 仓库身份 / Markdown / 淘汰 / 预算）

**Files:**
- Create: `desktop/agent/jarvis/memory-store.ts`
- Test: `desktop/tests/unit/memory-store.test.ts`

**Interfaces:**
- Consumes: 无
- Produces:
  - `type MemoryType = '知识' | '坑' | '规则'`
  - `interface MemoryEntry { type: MemoryType; text: string; date: string; commit?: string }`
  - `normalizeRepoKey(input: string): string`
  - `parseMemoryMarkdown(raw: string): { label: string; roots: string[]; entries: MemoryEntry[] }`
  - `renderMemoryMarkdown(label: string, roots: string[], entries: MemoryEntry[]): string`
  - `capEntries(entries: MemoryEntry[], limit: number): MemoryEntry[]`
  - `formatEntriesBudget(entries: MemoryEntry[], budget: number): string`

- [ ] **Step 1: 写失败测试**

创建 `desktop/tests/unit/memory-store.test.ts`：

```ts
import { describe, it, expect } from 'vitest'
import {
  normalizeRepoKey,
  parseMemoryMarkdown,
  renderMemoryMarkdown,
  capEntries,
  formatEntriesBudget,
} from '../../agent/jarvis/memory-store.js'

describe('normalizeRepoKey', () => {
  it('https 远端去掉协议与 .git', () => {
    expect(normalizeRepoKey('https://github.com/Org/One-Decision.git')).toBe('github.com/org/one-decision')
  })
  it('ssh 远端转成 host/path', () => {
    expect(normalizeRepoKey('git@github.com:Org/One-Decision.git')).toBe('github.com/org/one-decision')
  })
  it('空串返回空串', () => {
    expect(normalizeRepoKey('  ')).toBe('')
  })
})

describe('markdown 读写', () => {
  it('解析标题、roots 与条目', () => {
    const raw = [
      '# one-decision-alarm',
      '<!-- roots: /Users/me/repo,/Users/me/repo2 -->',
      '',
      '- [坑] 分支必须用 feature/（2026-12-01 · 3f2a1c）',
      '- [知识] 部署到预发2（2026-12-02）',
    ].join('\n')
    const parsed = parseMemoryMarkdown(raw)
    expect(parsed.label).toBe('one-decision-alarm')
    expect(parsed.roots).toEqual(['/Users/me/repo', '/Users/me/repo2'])
    expect(parsed.entries).toEqual([
      { type: '坑', text: '分支必须用 feature/', date: '2026-12-01', commit: '3f2a1c' },
      { type: '知识', text: '部署到预发2', date: '2026-12-02' },
    ])
  })

  it('渲染后可被再次解析（往返一致）', () => {
    const entries = [{ type: '规则' as const, text: '先给方案再写码', date: '2026-12-02' }]
    const raw = renderMemoryMarkdown('global', [], entries)
    expect(parseMemoryMarkdown(raw).entries).toEqual(entries)
  })

  it('坏行直接跳过', () => {
    expect(parseMemoryMarkdown('- 随便一行\n- [坑] 有效（2026-12-01）').entries).toHaveLength(1)
  })
})

describe('capEntries', () => {
  it('去重并保留首次出现', () => {
    const entries = [
      { type: '坑' as const, text: 'A', date: '2026-12-01' },
      { type: '坑' as const, text: ' A ', date: '2026-12-02' },
    ]
    expect(capEntries(entries, 10)).toEqual([{ type: '坑', text: 'A', date: '2026-12-01' }])
  })

  it('超限时规则优先、其次保留较新条目', () => {
    const entries = [
      { type: '知识' as const, text: 'old', date: '2026-01-01' },
      { type: '知识' as const, text: 'new', date: '2026-12-02' },
      { type: '规则' as const, text: 'rule', date: '2026-01-01' },
    ]
    const kept = capEntries(entries, 2)
    expect(kept.map(e => e.text)).toEqual(['new', 'rule'])
  })
})

describe('formatEntriesBudget', () => {
  it('超预算时保留较新的行', () => {
    const entries = [
      { type: '知识' as const, text: 'A'.repeat(30), date: '2026-01-01' },
      { type: '知识' as const, text: 'B'.repeat(30), date: '2026-12-02' },
    ]
    const text = formatEntriesBudget(entries, 50)
    expect(text).not.toContain('A'.repeat(30))
    expect(text).toContain('B'.repeat(30))
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run desktop/tests/unit/memory-store.test.ts`
Expected: FAIL，报 `memory-store.js` 不存在。

- [ ] **Step 3: 写最小实现**

创建 `desktop/agent/jarvis/memory-store.ts`（本任务只放纯函数，文件 I/O 下一任务加）：

```ts
/**
 * 长期记忆库(文件):一个用户两个库 —— 全局规则 + 按仓库的项目知识/坑。
 * 格式刻意保持人可读可改:一行一条 `- [类型] 结论（日期 · commit）`。
 */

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
```

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run desktop/tests/unit/memory-store.test.ts`
Expected: PASS（7 个用例）。

- [ ] **Step 5: 全量自检**

Run: `npx tsc --noEmit && npx vitest run`
Expected: 无类型错误；原 342 个测试 + 新增全过。

---

### Task 2: 记忆文件读写（原子写 / 按 cwd 召回 / 派单摘要）

**Files:**
- Modify: `desktop/agent/jarvis/memory-store.ts`
- Test: `desktop/tests/unit/memory-store.test.ts`

**Interfaces:**
- Consumes: Task 1 的纯函数
- Produces:
  - `memoryRoot(userId): string`（支持 `JARVIS_MEMORY_DIR` 覆盖）
  - `readRepoMemory(userId, repoKey): Promise<{ label: string; roots: string[]; entries: MemoryEntry[] }>`
  - `writeRepoMemory(userId, repoKey, file): Promise<void>`
  - `readGlobalMemory(userId): Promise<MemoryEntry[]>`
  - `writeGlobalMemory(userId, entries): Promise<void>`
  - `recallForCwd(userId, cwds: string[], budget = 1500): Promise<string>`
  - `memoryBriefForCwd(userId, cwd, budget = 800): Promise<string>`
  - `resolveRepoKey(workdir): Promise<{ repoKey: string; label: string; root: string } | null>`

- [ ] **Step 1: 写失败测试**

追加到 `desktop/tests/unit/memory-store.test.ts`：

```ts
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach } from 'vitest'
import {
  memoryRoot, readRepoMemory, writeRepoMemory, readGlobalMemory, writeGlobalMemory,
  recallForCwd, memoryBriefForCwd,
} from '../../agent/jarvis/memory-store.js'

let dir = ''
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'jarvis-mem-')); process.env.JARVIS_MEMORY_DIR = dir })
afterEach(async () => { delete process.env.JARVIS_MEMORY_DIR; await rm(dir, { recursive: true, force: true }) })

describe('记忆文件', () => {
  it('写入后可读回，且路径在用户目录下', async () => {
    await writeRepoMemory('u1', 'github.com/o/r', {
      label: 'r', roots: ['/tmp/r'],
      entries: [{ type: '坑', text: '分支用 feature/', date: '2026-12-01', commit: '3f2a1c' }],
    })
    expect(memoryRoot('u1').startsWith(dir)).toBe(true)
    const back = await readRepoMemory('u1', 'github.com/o/r')
    expect(back.label).toBe('r')
    expect(back.entries[0].text).toBe('分支用 feature/')
  })

  it('读不存在的库返回空', async () => {
    expect(await readGlobalMemory('u2')).toEqual([])
  })

  it('写全局库同样可读回', async () => {
    await writeGlobalMemory('u1', [{ type: '规则', text: '先给方案', date: '2026-12-02' }])
    expect(await readGlobalMemory('u1')).toHaveLength(1)
  })
})

describe('召回', () => {
  beforeEach(async () => {
    await writeRepoMemory('u1', 'github.com/o/r', {
      label: 'r', roots: ['/work/r'],
      entries: [{ type: '知识', text: '构建用 npm run build', date: '2026-12-01' }],
    })
    await writeGlobalMemory('u1', [{ type: '规则', text: '先给方案再写码', date: '2026-12-02' }])
  })

  it('cwd 命中仓库时带出仓库条目', async () => {
    const text = await recallForCwd('u1', ['/work/r/sub'])
    expect(text).toContain('先给方案再写码')
    expect(text).toContain('构建用 npm run build')
  })

  it('cwd 不命中时只带全局规则', async () => {
    const text = await recallForCwd('u1', ['/elsewhere'])
    expect(text).toContain('先给方案再写码')
    expect(text).not.toContain('构建用 npm run build')
  })

  it('派单摘要只含仓库条目', async () => {
    const text = await memoryBriefForCwd('u1', '/work/r')
    expect(text).toContain('构建用 npm run build')
    expect(text).not.toContain('先给方案再写码')
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run desktop/tests/unit/memory-store.test.ts`
Expected: FAIL，`memoryRoot` 等未导出。

- [ ] **Step 3: 写实现**

在 `memory-store.ts` 顶部补 import，并在文件末尾追加：

```ts
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { homedir } from 'node:os'

const execFileAsync = promisify(execFile)

export function memoryRoot(userId: string): string {
  const base = process.env.JARVIS_MEMORY_DIR || join(homedir(), '.jarvis', 'memory')
  return join(base, userId)
}

const globalPath = (userId: string) => join(memoryRoot(userId), 'global.md')
const repoPath = (userId: string, repoKey: string) => join(memoryRoot(userId), 'repos', `${repoKey}.md`)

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

async function listRepoMemories(
  userId: string,
): Promise<Array<{ repoKey: string; label: string; roots: string[]; entries: MemoryEntry[] }>> {
  let names: string[] = []
  try { names = (await readdir(join(memoryRoot(userId), 'repos'))).filter(n => n.endsWith('.md')) } catch { return [] }
  const out = []
  for (const name of names) {
    const repoKey = name.slice(0, -3)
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
```

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run desktop/tests/unit/memory-store.test.ts`
Expected: PASS（13 个用例）。

- [ ] **Step 5: 全量自检**

Run: `npx tsc --noEmit && npx vitest run`
Expected: 全过。

---

### Task 3: 复盘纯函数（操作应用 / JSON 解析 / transcript 压缩）

**Files:**
- Create: `desktop/agent/jarvis/memory-review.ts`
- Test: `desktop/tests/unit/memory-review.test.ts`

**Interfaces:**
- Consumes: Task 1/2 的 `MemoryEntry`、`MemoryType`
- Produces:
  - `interface MemoryOp { op: 'add' | 'merge' | 'replace' | 'skip'; type?: MemoryType; text?: string; date?: string; commit?: string; line?: number; reason?: string }`
  - `applyOps(entries: MemoryEntry[], ops: MemoryOp[], today: string): { entries: MemoryEntry[]; added: number; updated: number; skipped: number }`
  - `parseReviewJson(raw: string): { repoOps: MemoryOp[]; globalOps: MemoryOp[] } | null`
  - `compactTranscript(raw: string, maxChars?: number): string`

- [ ] **Step 1: 写失败测试**

创建 `desktop/tests/unit/memory-review.test.ts`：

```ts
import { describe, it, expect } from 'vitest'
import { applyOps, parseReviewJson, compactTranscript } from '../../agent/jarvis/memory-review.js'

describe('applyOps', () => {
  const base = [
    { type: '坑' as const, text: '旧坑', date: '2026-01-01' },
    { type: '知识' as const, text: '旧知识', date: '2026-01-01' },
  ]

  it('add 补日期并计数', () => {
    const r = applyOps(base, [{ op: 'add', type: '坑', text: '新坑' }], '2026-12-02')
    expect(r.added).toBe(1)
    expect(r.entries.at(-1)).toEqual({ type: '坑', text: '新坑', date: '2026-12-02' })
  })

  it('merge/replace 按 1-based 行号改文本', () => {
    const r = applyOps(base, [{ op: 'replace', line: 2, text: '新知识' }], '2026-12-02')
    expect(r.entries[1]).toEqual({ type: '知识', text: '新知识', date: '2026-12-02' })
    expect(r.updated).toBe(1)
  })

  it('非法操作丢弃（坏类型/空文本/越界行）', () => {
    const r = applyOps(base, [
      { op: 'add', type: '乱写' as never, text: 'x' },
      { op: 'add', type: '坑', text: '   ' },
      { op: 'replace', line: 99, text: 'x' },
    ], '2026-12-02')
    expect(r.entries).toEqual(base)
    expect(r.added).toBe(0)
    expect(r.updated).toBe(0)
  })
})

describe('parseReviewJson', () => {
  it('能剥掉 ```json 围栏', () => {
    const r = parseReviewJson('```json\n{"repoOps":[{"op":"skip","reason":"重复"}],"globalOps":[]}\n```')
    expect(r?.repoOps).toHaveLength(1)
  })
  it('非 JSON 返回 null', () => {
    expect(parseReviewJson('我说完了')).toBeNull()
  })
})

describe('compactTranscript', () => {
  it('只留指令/结论/工具与报错，丢弃 sidechain', () => {
    const lines = [
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '把 A 改成 B' }] } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '改好了' }, { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: 'test failed' }] } }),
      JSON.stringify({ type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: '旁路' }] } }),
    ]
    const text = compactTranscript(lines.join('\n'))
    expect(text).toContain('把 A 改成 B')
    expect(text).toContain('改好了')
    expect(text).toContain('Bash')
    expect(text).toContain('test failed')
    expect(text).not.toContain('旁路')
  })

  it('超长时只保留尾部', () => {
    const text = compactTranscript(`[Sir/用户] ${'x'.repeat(100)}`, 30)
    expect(text.length).toBeLessThanOrEqual(30)
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run desktop/tests/unit/memory-review.test.ts`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 写实现**

创建 `desktop/agent/jarvis/memory-review.ts`（本任务只放纯函数）：

```ts
import type { MemoryEntry, MemoryType } from './memory-store.js'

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
```

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run desktop/tests/unit/memory-review.test.ts`
Expected: PASS（7 个用例）。

- [ ] **Step 5: 全量自检**

Run: `npx tsc --noEmit && npx vitest run`
Expected: 全过。

---

### Task 4: 复盘执行（transcript 水位 + git 事实 + LLM + 落盘 + 队列）

**Files:**
- Modify: `desktop/agent/jarvis/memory-review.ts`
- Test: `desktop/tests/unit/memory-review.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `readRepoMemory`/`writeRepoMemory`/`readGlobalMemory`/`writeGlobalMemory`/`resolveRepoKey`；`shared/docs.ts` 的 `docGet`/`docPut`；`runtime/cmux-executor.ts` 的 `claudeTranscriptPath`；`jarvis/llm.ts` 的 `rawLlmCall`；`claude-session-store.ts` 的 `findClaudeSessionByTask`；`task/manager.ts` 的 `getTask`/`listTasks`。
- Produces:
  - `enqueueExecutionReview(userId, taskId): Promise<void>`
  - `enqueueSessionReview(userId, sessionId, cwd, sinceIso?): Promise<void>`
  - `enqueueLedgerReview(userId, ledgerId): Promise<void>`
  - `buildReviewPrompt(input): string`（导出便于测试）
  - `readTranscriptSegment(path, offset, maxBytes?): Promise<{ raw: string; nextOffset: number } | null>`（导出便于测试）

- [ ] **Step 1: 写失败测试**

追加到 `desktop/tests/unit/memory-review.test.ts`：

```ts
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildReviewPrompt, readTranscriptSegment } from '../../agent/jarvis/memory-review.js'

describe('buildReviewPrompt', () => {
  it('带上事实、行编号与输出约束', () => {
    const prompt = buildReviewPrompt({
      facts: '[助手] 用了 feature/ 分支',
      git: '分支: feature/x',
      repoLabel: 'r',
      repoEntries: [{ type: '坑', text: '旧坑', date: '2026-01-01' }],
      globalEntries: [],
    })
    expect(prompt).toContain('feature/ 分支')
    expect(prompt).toContain('1. [坑] 旧坑')
    expect(prompt).toContain('repoOps')
    expect(prompt).toContain('200')
  })
})

describe('readTranscriptSegment', () => {
  it('从 offset 往后读，并给出下一水位', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'jarvis-tx-'))
    const file = join(dir, 's.jsonl')
    await writeFile(file, 'aaa\nbbb\n')
    const seg = await readTranscriptSegment(file, 4)
    expect(seg?.raw).toBe('bbb\n')
    expect(seg?.nextOffset).toBe(8)
    await rm(dir, { recursive: true, force: true })
  })

  it('文件不存在返回 null', async () => {
    expect(await readTranscriptSegment('/no/such/file', 0)).toBeNull()
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run desktop/tests/unit/memory-review.test.ts`
Expected: FAIL，`buildReviewPrompt` / `readTranscriptSegment` 未导出。

- [ ] **Step 3: 写实现**

在 `memory-review.ts` 顶部补 import，文件末尾追加：

```ts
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
  type MemoryEntry,
} from './memory-store.js'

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
  } catch { return '' }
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
```

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run desktop/tests/unit/memory-review.test.ts`
Expected: PASS（9 个用例）。

- [ ] **Step 5: 全量自检**

Run: `npx tsc --noEmit && npx vitest run`
Expected: 全过。

---

### Task 5: 触发接线（执行结算 / 卡完成 / 会话静默 30 分钟）

**Files:**
- Modify: `desktop/agent/jarvis/action-dispatcher.ts`（`finalizeAndReport` 内触发）
- Modify: `desktop/agent/jarvis/ledger.ts`（`updateLedgerTask` 进入 done 时触发）
- Modify: `desktop/agent/jarvis/session-bridge.ts`（镜像静默 30 分钟触发）
- Test: `desktop/tests/unit/memory-triggers.test.ts`

**Interfaces:**
- Consumes: Task 4 的 `enqueueExecutionReview` / `enqueueLedgerReview` / `enqueueSessionReview`
- Produces: 无新导出

- [ ] **Step 1: 写失败测试**

创建 `desktop/tests/unit/memory-triggers.test.ts`（只覆盖可确定验证的账本触发；执行结算与会话静默由类型检查 + Task 7 冒烟覆盖）：

```ts
import { describe, it, expect, vi } from 'vitest'

const store = new Map<string, unknown>()
vi.mock('../../agent/shared/docs.js', () => ({
  docPut: vi.fn(async (userId: string, kind: string, key: string, data: unknown) => {
    store.set(`${userId}:${kind}:${key}`, structuredClone(data))
  }),
  docGet: vi.fn(async (userId: string, kind: string, key: string) => {
    const hit = store.get(`${userId}:${kind}:${key}`)
    return hit === undefined ? null : structuredClone(hit)
  }),
  docList: vi.fn(async (userId: string, kind: string, prefix = '') => {
    return [...store.entries()]
      .filter(([k]) => k.startsWith(`${userId}:${kind}:${prefix}`))
      .map(([k, data]) => ({ key: k.slice(`${userId}:${kind}:`.length), data: structuredClone(data) }))
  }),
}))

const enqueueLedgerReview = vi.fn(async () => {})
vi.mock('../../agent/jarvis/memory-review.js', () => ({
  enqueueLedgerReview,
  enqueueExecutionReview: vi.fn(async () => {}),
  enqueueSessionReview: vi.fn(async () => {}),
}))

const { addLedgerTask, updateLedgerTask } = await import('../../agent/jarvis/ledger.js')

describe('复盘触发', () => {
  it('卡进入 done 时投递账本复盘', async () => {
    store.clear()
    enqueueLedgerReview.mockClear()
    const task = await addLedgerTask('u1', { title: 'x' })
    await updateLedgerTask('u1', task.id, { status: 'done' }, { actor: 'user' })
    await vi.waitFor(() => expect(enqueueLedgerReview).toHaveBeenCalledWith('u1', task.id))
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run desktop/tests/unit/memory-triggers.test.ts`
Expected: FAIL，`enqueueLedgerReview` 未被调用（`updateLedgerTask` 里还没接线）。

- [ ] **Step 3: 接执行结算**

在 `desktop/agent/jarvis/action-dispatcher.ts` 的 `finalizeAndReport` 里，`if (finalTask.status !== 'completed' && finalTask.status !== 'failed') return` 之后加：

```ts
  // 执行结束 → 后台复盘(读会话文件 + git 现场,沉淀长期记忆)。失败不影响汇报。
  void import('./memory-review.js')
    .then(m => m.enqueueExecutionReview(userId, taskId))
    .catch(() => {})
```

（用动态 import 避免与 `ledger.ts` 形成初始化环。）

- [ ] **Step 4: 接账本卡完成**

在 `desktop/agent/jarvis/ledger.ts` 的 `updateLedgerTask` 末尾 `await putTask(userId, task)` 之后加：

```ts
  // 卡进入 done → 复盘这张卡名下的执行(水位保证不重复)。
  if (patch.status === 'done') {
    void import('./memory-review.js')
      .then(m => m.enqueueLedgerReview(userId, taskId))
      .catch(() => {})
  }
```

- [ ] **Step 5: 接会话静默 30 分钟**

在 `desktop/agent/jarvis/session-bridge.ts`：

1）`ReplyMirror` 接口加字段：

```ts
  sessionId: string
  workdir?: string
  idleTimer?: NodeJS.Timeout
```

2）文件顶部常量：

```ts
const IDLE_REVIEW_MS = 30 * 60 * 1000
```

3）`ensureMirror` 签名改为：

```ts
function ensureMirror(
  userId: string,
  ledgerId: string,
  transcript: string,
  chatId: string,
  chatName: string | undefined,
  session: { sessionId: string; workdir?: string },
): void {
```

已有 mirror 时也更新 `sessionId`/`workdir`；新建时填字段。

4）新增函数：

```ts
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
```

5）`deliverToBoundSession` 调 `ensureMirror` 时传入 `session.sessionId` 与 `session.workdir`；`sendReply` 成功后调 `resetIdleReview(m)`。

6）`mirrorTick` 读到新内容时也调 `resetIdleReview(m)`（放在 `if (size === m.offset) return` 之后）：

```ts
    resetIdleReview(m)
```

——「静默」指会话真的没动静（没有新消息、没有新回复），而不是只在群里发过言。

7）`stopMirror` 里加 `if (m.idleTimer) clearTimeout(m.idleTimer)`。

- [ ] **Step 6: 运行测试确认通过**

Run: `npx vitest run desktop/tests/unit/memory-triggers.test.ts desktop/tests/unit/session-bridge.test.ts`
Expected: PASS（memory-triggers 1 个用例 + session-bridge 6 个用例）。

- [ ] **Step 7: 全量自检**

Run: `npx tsc --noEmit && npx vitest run`
Expected: 全过。

---

### Task 6: 召回注入（Jarvis 思考前 / 派活前）

**Files:**
- Modify: `desktop/agent/jarvis/brain.ts`（`memoriesSection`）
- Modify: `desktop/agent/jarvis/action-dispatcher.ts`（`executeTaskInBackground` 子任务描述）

**Interfaces:**
- Consumes: Task 2 的 `recallForCwd` / `memoryBriefForCwd`
- Produces: 无新导出

- [ ] **Step 1: Jarvis 侧注入**

在 `desktop/agent/jarvis/brain.ts` 顶部：

- 新增 `import { recallForCwd } from './memory-store.js'`
- 把现有 `import { ledgerSummarySection } from './ledger.js'` 改为 `import { ledgerSummarySection, listLedgerTasks } from './ledger.js'`

把原来的：

```ts
  // 长期记忆:自建规划中(EverOS 依赖已摘除," memoriesSection" 注入点保留在这条注释之后)
  const memoriesSection = ''
```

替换为：

```ts
  // 长期记忆:全局规则 + 当前在办账本工作目录命中的仓库记忆。
  const ledgerMemoryCwds = await listLedgerTasks(userId)
    .then(list => [...new Set(list
      .map(l => l.workdir || [...l.claims].reverse().find(c => c.workdir)?.workdir)
      .filter((c): c is string => !!c))])
    .catch(() => [] as string[])
  const memoriesSection = await recallForCwd(userId, ledgerMemoryCwds).catch(() => '')
```

- [ ] **Step 2: 派活侧注入**

在 `desktop/agent/jarvis/action-dispatcher.ts` 顶部补 import：

```ts
import { memoryBriefForCwd } from './memory-store.js'
```

在 `executeTaskInBackground` 的 `safeCwd` 校验之后、`resolveSubtaskDependsOn` 之前加：

```ts
      const repoMemory = safeCwd
        ? await memoryBriefForCwd(userId, safeCwd).catch(() => '')
        : ''
      const subtaskDescription = repoMemory ? `${repoMemory}\n\n${st.description}` : st.description
```

并把 `addSubTask` 的 `description: st.description` 改为 `description: subtaskDescription`。

- [ ] **Step 3: 全量自检**

Run: `npx tsc --noEmit && npx vitest run`
Expected: 全过。

---

### Task 7: 全量验证与手工冒烟

**Files:** 无新增

- [ ] **Step 1: 后端自检**

Run: `npx tsc --noEmit && npx vitest run`
Expected: 类型无错；56+ 个测试文件全过。

- [ ] **Step 2: 重启应用加载新代码**

```bash
pkill -f "jarvis_副本/desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron" || true
cd desktop && npm run dev > /tmp/jarvis-electron.log 2>&1 &
```

等待日志出现 `事件系统已启动`。

- [ ] **Step 3: 手工冒烟（选一个已完成的 Claude Code 执行）**

在应用里把一张已完成卡拖到 done（或等一次执行结算），观察日志：

```bash
grep -E "\[memory\]" /tmp/jarvis-electron.log
ls -la ~/.jarvis/memory/*/repos/
cat ~/.jarvis/memory/*/global.md
```

Expected:
- 日志出现 `[memory] 复盘完成 ...`；
- 对应仓库出现 `.md` 文件，条目带日期与 commit；
- 同一段再触发一次不会重复新增（水位生效）。

- [ ] **Step 4: 验证注入**

新建一个同仓库的小任务，查看 think 日志里 system prompt 是否包含 `## 长期记忆` 段（`rawLlmCall start, system prompt: ...` 行或临时 debug）；派出去的子任务描述开头应出现 `## 这个仓库的历史经验`。

- [ ] **Step 5: 汇报**

不自动提交。向 Sir 汇报：改了哪些文件、测试结果、冒烟观察到的记忆条目。
