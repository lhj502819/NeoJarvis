import { describe, it, expect, vi, beforeEach } from 'vitest'

const store = new Map<string, unknown>()
vi.mock('../../agent/shared/docs.js', () => ({
  docPut: vi.fn(async (userId: string, kind: string, key: string, data: unknown) => {
    store.set(`${userId}:${kind}:${key}`, structuredClone(data))
  }),
  docGet: vi.fn(async (userId: string, kind: string, key: string) => {
    const hit = store.get(`${userId}:${kind}:${key}`)
    return hit === undefined ? null : structuredClone(hit)
  }),
}))

const { saveClaudeSession, getClaudeSession } = await import('../../agent/jarvis/claude-session-store.js')

beforeEach(() => store.clear())

describe('Claude Code 会话登记(落盘,供续会话/跳转)', () => {
  it('存下来能按 subtaskId 取回,updatedAt 自动填', async () => {
    await saveClaudeSession({
      subtaskId: 'st-1', taskId: 'task-1', userId: 'u',
      sessionId: 'sid-1', workspaceId: 'ws-1', workdir: '/w/repo',
    })
    const got = await getClaudeSession('u', 'st-1')
    expect(got?.sessionId).toBe('sid-1')
    expect(got?.workspaceId).toBe('ws-1')
    expect(got?.workdir).toBe('/w/repo')
    expect(got?.updatedAt).toBeTruthy()
  })

  it('没有登记 → null', async () => {
    expect(await getClaudeSession('u', 'st-none')).toBeNull()
  })
})
