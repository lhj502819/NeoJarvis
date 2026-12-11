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

const { recordTicketRun, findTicketRun } = await import('../../agent/jarvis/ticket-context.js')

const USER = 'u-ticket'

beforeEach(() => store.clear())

describe('ticket 执行接力登记', () => {
  it('登记后可按 ticketKey 找回上次 subtask/会话', async () => {
    await recordTicketRun(USER, 'xingyun:6796071', {
      subtaskId: 'sub-1', sessionId: 'sess-1', runtime: 'claude', assignee: 'd8853618', domain: 'PRD开发', at: 1,
    })
    const run = await findTicketRun(USER, 'xingyun:6796071')
    expect(run).toMatchObject({ subtaskId: 'sub-1', sessionId: 'sess-1', runtime: 'claude' })
  })

  it('同 ticket 再次登记 → 覆盖为最新一次', async () => {
    await recordTicketRun(USER, 'jdsme:group:10236132771', { subtaskId: 'sub-1', runtime: 'pi', assignee: 'a', at: 1 })
    await recordTicketRun(USER, 'jdsme:group:10236132771', { subtaskId: 'sub-2', runtime: 'claude', sessionId: 'sess-2', assignee: 'a', at: 2 })
    const run = await findTicketRun(USER, 'jdsme:group:10236132771')
    expect(run?.subtaskId).toBe('sub-2')
    expect(run?.sessionId).toBe('sess-2')
  })

  it('未知 ticket → null;空 ticketKey → null', async () => {
    expect(await findTicketRun(USER, 'nope')).toBeNull()
    expect(await findTicketRun(USER, '')).toBeNull()
  })

  it('ticketKey 含特殊字符也能存取(: / 空格)', async () => {
    const key = 'jdsme:group:1023 6171'
    await recordTicketRun(USER, key, { subtaskId: 'sub-x', runtime: 'pi', assignee: 'a', at: 1 })
    expect((await findTicketRun(USER, key))?.subtaskId).toBe('sub-x')
  })
})
