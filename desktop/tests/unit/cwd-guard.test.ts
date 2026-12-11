import { describe, it, expect } from 'vitest'
import { sanitizeCwd, resolveSubtaskCwd } from '../../agent/jarvis/cwd-guard.js'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

describe('sanitizeCwd', () => {
  it('undefined/空/null 返回 undefined', () => {
    expect(sanitizeCwd(undefined)).toBeUndefined()
    expect(sanitizeCwd(null as any)).toBeUndefined()
    expect(sanitizeCwd('')).toBeUndefined()
    expect(sanitizeCwd('   ')).toBeUndefined()
  })

  it('相对路径返回 undefined(歧义太大不放行)', () => {
    expect(sanitizeCwd('./foo')).toBeUndefined()
    expect(sanitizeCwd('foo/bar')).toBeUndefined()
    expect(sanitizeCwd('~/Desktop')).toBeUndefined()
  })

  it('绝对路径但不存在返回 undefined(LLM 幻觉路径的关键防线)', () => {
    expect(sanitizeCwd('/Users/hh/workspace/one-decision-cc')).toBeUndefined()
    expect(sanitizeCwd('/nonexistent-path-xyz-123')).toBeUndefined()
  })

  it('存在的绝对路径原样返回', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cwd-guard-'))
    try {
      expect(sanitizeCwd(tmp)).toBe(tmp)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('存在路径的前后空白被 trim', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cwd-guard-'))
    try {
      expect(sanitizeCwd(`  ${tmp}  `)).toBe(tmp)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('resolveSubtaskCwd', () => {
  const shared = '/Users/me/.jarvis/workspaces/u1'
  const ticket = `${shared}/jdsme_group_102`

  it('没给 cwd → 用票据工作空间', () => {
    expect(resolveSubtaskCwd(undefined, shared, ticket)).toEqual({ cwd: ticket, overridden: true })
  })

  it('给的是旧共享根目录 → 归一化到票据工作空间', () => {
    expect(resolveSubtaskCwd(shared, shared, ticket)).toEqual({ cwd: ticket, overridden: true })
  })

  it('给的是真实仓库 → 原样保留', () => {
    const repo = '/Users/me/.jarvis/workspaces/u1/one-decision-alarm'
    expect(resolveSubtaskCwd(repo, shared, ticket)).toEqual({ cwd: repo, overridden: false })
  })
})
