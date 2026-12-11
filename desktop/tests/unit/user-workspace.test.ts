import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let root = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'jarvis-ws-'))
  process.env.JARVIS_WORKSPACES_ROOT = root
  vi.resetModules()
})

afterEach(async () => {
  delete process.env.JARVIS_WORKSPACES_ROOT
  await rm(root, { recursive: true, force: true })
})

describe('getTicketWorkspace', () => {
  it('同一 ticket 同目录，不同 ticket 不同目录', async () => {
    const { getTicketWorkspace } = await import('../../agent/shared/user-workspace.js')
    const a = getTicketWorkspace('u1', 'jdsme:group:123')
    const b = getTicketWorkspace('u1', 'jdsme:group:123')
    const c = getTicketWorkspace('u1', 'xingyun:456')
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(a.startsWith(root)).toBe(true)
    expect((await stat(a)).isDirectory()).toBe(true)
  })

  it('无 ticket 退回用户沙盒根', async () => {
    const { getTicketWorkspace, getUserWorkspace } = await import('../../agent/shared/user-workspace.js')
    expect(getTicketWorkspace('u1', '')).toBe(getUserWorkspace('u1'))
  })

  it('票据键路径注入被消毒在根内', async () => {
    const { getTicketWorkspace } = await import('../../agent/shared/user-workspace.js')
    const dir = getTicketWorkspace('u1', '../../etc')
    expect(dir.startsWith(join(root, 'u1'))).toBe(true)
  })

  it('非法 userId 拒绝', async () => {
    const { getTicketWorkspace } = await import('../../agent/shared/user-workspace.js')
    expect(() => getTicketWorkspace('../evil', 'x')).toThrow()
  })
})

describe('getTaskWorkspace', () => {
  it('同任务同目录，不同任务不同目录，且落在票据目录下', async () => {
    const { getTaskWorkspace, getTicketWorkspace } = await import('../../agent/shared/user-workspace.js')
    const ticket = getTicketWorkspace('u1', 'jdsme:group:123')
    const a = getTaskWorkspace('u1', 'jdsme:group:123', 'task-a')
    const b = getTaskWorkspace('u1', 'jdsme:group:123', 'task-a')
    const c = getTaskWorkspace('u1', 'jdsme:group:123', 'task-b')
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(a.startsWith(`${ticket}/`)).toBe(true)
    expect(c.startsWith(`${ticket}/`)).toBe(true)
  })

  it('任务 id 里的斜杠被消毒', async () => {
    const { getTaskWorkspace } = await import('../../agent/shared/user-workspace.js')
    const dir = getTaskWorkspace('u1', 'local:web', '../../evil')
    expect(dir.includes('..')).toBe(false)
  })
})
