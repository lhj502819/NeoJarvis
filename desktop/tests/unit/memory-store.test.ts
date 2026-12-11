import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  normalizeRepoKey,
  parseMemoryMarkdown,
  renderMemoryMarkdown,
  capEntries,
  formatEntriesBudget,
  memoryRoot,
  readRepoMemory,
  writeRepoMemory,
  readGlobalMemory,
  writeGlobalMemory,
  recallForCwd,
  memoryBriefForCwd,
  matchEntryIndexes,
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

describe('matchEntryIndexes', () => {
  const entries = [
    { type: '坑' as const, text: '分支必须用 feature/', date: '2026-12-01' },
    { type: '知识' as const, text: '部署到预发2', date: '2026-12-01' },
  ]

  it('大小写不敏感子串匹配', () => {
    expect(matchEntryIndexes(entries, 'FEATURE')).toEqual([0])
  })

  it('无命中返回空', () => {
    expect(matchEntryIndexes(entries, '不存在')).toEqual([])
  })

  it('空关键词返回空', () => {
    expect(matchEntryIndexes(entries, '   ')).toEqual([])
  })
})
