import { describe, it, expect } from 'vitest'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applyOps,
  parseReviewJson,
  compactTranscript,
  buildReviewPrompt,
  readTranscriptSegment,
} from '../../agent/jarvis/memory-review.js'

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
