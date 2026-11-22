import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 行云迭代同步契约测试(代码层拉取 → 账本对账 → diff 渲染):
 * client 注入假实现;文档表 mock。验证:新增入账本/同卡幂等/行云关闭自动 done/
 * cookie 失效播报路径/占位符渲染。
 */

const tmp = mkdtempSync(join(tmpdir(), 'jarvis-xy-sync-'))
process.env.JARVIS_DB_PATH = join(tmp, 'test.db')
process.env.JARVIS_DATA_ROOT = tmp

const store = new Map<string, unknown>()
vi.mock('../../agent/shared/docs.js', () => ({
  docPut: vi.fn(async (userId: string, kind: string, key: string, data: unknown) => {
    store.set(`${userId}:${kind}:${key}`, structuredClone(data))
  }),
  docGet: vi.fn(async (userId: string, kind: string, key: string) => {
    const hit = store.get(`${userId}:${kind}:${key}`)
    return hit === undefined ? null : structuredClone(hit)
  }),
  docList: vi.fn(async (userId: string, kind: string) => {
    const out: Array<{ key: string; data: unknown }> = []
    for (const [k, v] of store) {
      if (k.startsWith(`${userId}:${kind}:`)) out.push({ key: k.slice(`${userId}:${kind}:`.length), data: structuredClone(v) })
    }
    return out
  }),
}))

const U = 'u-xy-sync'
// 预置 source-instance 配置(sprintId)
await store.set(`${U}:source-instance:xingyun`, { enabled: true, sprintId: '348442', approval: 'approval', pollMin: 5 })

/** 假行云客户端:按脚本返回 */
function fakeClient(cards: Array<{ id: string; title: string; statusCode: number; creatorErp: string; people?: string[]; desc?: string }>, erp = 'zhangsan') {
  const mine = cards.filter(c => c.statusCode !== 7 && (c.creatorErp === erp || (c.people ?? []).includes(erp)))
  return {
    getCurrentUserErp: vi.fn(async () => erp),
    fetchCurrentIterationTasks: vi.fn(async () => mine.map(c => ({
      cardId: c.id, title: c.title, cardUrl: `https://xingyun.jd.com/card/${c.id}`,
      statusDesc: c.statusCode === 7 ? '已关闭' : '开发中',
      description: c.desc ?? '', descLink: c.id === '1002' ? 'https://joyspace.jd.com/pages/prd-1002' : '',
      mine: c.creatorErp === erp ? 'created' as const : 'processed' as const,
    }))),
    listSprintCards: vi.fn(async () => cards.map(c => ({
      id: c.id, cardCode: `CODE-${c.id}`, title: c.title,
      status: { code: c.statusCode, desc: c.statusCode === 7 ? '已关闭' : '开发中' },
      creatorErp: c.creatorErp, creatorName: '张三', description: '', url: `https://xingyun.jd.com/card/${c.id}`, people: c.people ?? [],
    }))),
    cardDetail: vi.fn(async (id: string) => {
      const c = cards.find(x => x.id === id)
      return { desc: c?.desc ?? '', descLink: c?.id === '1002' ? 'https://joyspace.jd.com/pages/prd-1002' : '' }
    }),
    cardStatusCode: vi.fn(async (id: string) => cards.find(x => x.id === id)?.statusCode ?? null),
  } as any
}

const { syncXingyunIteration, renderXingyunSync } = await import('../../agent/events/sources/xingyun-sync.js')
const { getLedgerTask } = await import('../../agent/jarvis/ledger.js')

beforeEach(() => {
  for (const k of [...store.keys()]) if (k.includes('ledger-task') || k.includes('xingyun-sync')) store.delete(k)
})

afterAll(() => { try { rmSync(tmp, { recursive: true, force: true }) } catch { /* win */ } })

describe('syncXingyunIteration(代码层拉取 → 账本对账)', () => {
  it('我创建/我处理的未完成卡 → 新入账本;别人的卡不入', async () => {
    const client = fakeClient([
      { id: '1001', title: '我创建的卡', statusCode: 3, creatorErp: 'zhangsan' },
      { id: '1002', title: '我处理的卡', statusCode: 4, creatorErp: 'lisi', people: ['zhangsan'], desc: '需求正文' },
      { id: '1003', title: '别人的卡', statusCode: 3, creatorErp: 'lisi', people: ['lisi'] },
    ])
    const diff = await syncXingyunIteration(U, client)
    expect(diff.total).toBe(2)
    expect(diff.added.map(a => a.ledgerId)).toEqual(['xingyun:1001', 'xingyun:1002'])
    expect((await getLedgerTask(U, 'xingyun:1003'))).toBeNull()
    expect(await getLedgerTask(U, 'xingyun:1002')).toMatchObject({ source: 'xingyun' })
    expect(renderXingyunSync(diff)).toContain('新增卡片')
    expect(renderXingyunSync(diff)).toContain('xingyun:1001「我创建的卡」')
  })

  it('同卡二次同步幂等(不重复新增);行云关闭 + 账本在途 → 自动 done', async () => {
    const cards = [{ id: '2001', title: '在途的卡', statusCode: 3, creatorErp: 'zhangsan' }]
    await syncXingyunIteration(U, fakeClient(cards))
    const second = await syncXingyunIteration(U, fakeClient([...cards, { id: '2002', title: '已关闭的卡', statusCode: 7, creatorErp: 'zhangsan' }]))
    expect(second.added).toEqual([])   // 2001 已在账本,不再是新增
    expect(second.closed.map(c => c.ledgerId)).toEqual([])  // 2002 从未入账本,不触发关闭
    expect(second.total).toBe(1)       // 关闭卡不进「我的未完成」
    // 2001 在账本且行云已关闭 → 自动 done
    // 行云看板现在只看到两张已关闭的卡(2001 挪走/关闭后 boardCardList 不再返回未完成态)
    const third = await syncXingyunIteration(U, fakeClient([{ id: '2001', title: '在途的卡', statusCode: 7, creatorErp: 'zhangsan' }, { id: '2002', title: '已关闭的卡', statusCode: 7, creatorErp: 'zhangsan' }]))
    expect(third.closed.map(c => c.ledgerId)).toEqual(['xingyun:2001'])
    expect(await getLedgerTask(U, 'xingyun:2001')).toMatchObject({ status: 'done' })
  })

  it('diff 持久化到 xingyun-sync 文档', async () => {
    await syncXingyunIteration(U, fakeClient([{ id: '3001', title: 'X', statusCode: 3, creatorErp: 'zhangsan' }]))
    const saved = store.get(`${U}:xingyun-sync:latest`) as { total: number }
    expect(saved.total).toBe(1)
  })
})

describe('renderXingyunSync(空 diff 给干净文案)', () => {
  it('无变化', () => {
    const text = renderXingyunSync({ at: '', total: 3, added: [], closed: [] })
    expect(text).toContain('共 3 条')
    expect(text).toContain('没有变化')
  })
})
