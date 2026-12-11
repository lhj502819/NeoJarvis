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
