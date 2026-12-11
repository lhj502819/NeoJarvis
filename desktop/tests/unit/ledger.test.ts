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
  docList: vi.fn(async (userId: string, kind: string, _prefix?: string, _limit?: number) => {
    const out: Array<{ key: string; data: unknown }> = []
    for (const [k, v] of store) {
      if (k.startsWith(`${userId}:${kind}:`)) out.push({ key: k.slice(`${userId}:${kind}:`.length), data: structuredClone(v) })
    }
    return out
  }),
}))

const {
  addLedgerTask, updateLedgerTask, claimLedgerTask, endLedgerClaim, activeClaim,
  addLedgerTodo, completeLedgerTodo, listReleaseTodos, addLedgerNote, addLedgerArtifact,
  listLedgerTasks, getLedgerTask, formatLedgerSummary, ledgerBoardCounts, LedgerForbidden,
  findLedgerByJarvisTask, bindClaimTerminal, patchClaimById, bindLedgerTicket, findLedgerByTicketKey,
} = await import('../../agent/jarvis/ledger.js')

const USER = 'u-ledger'

beforeEach(() => store.clear())

describe('addLedgerTask(记账 ≠ 派发)', () => {
  it('本地任务 id 前缀 local:,默认 todo/medium', async () => {
    const t = await addLedgerTask(USER, { title: 'PRD 导出 JoySpace 优化' })
    expect(t.id.startsWith('local:')).toBe(true)
    expect(t.status).toBe('todo')
    expect(t.priority).toBe('medium')
    expect(t.source).toBe('local')
  })

  it('行云卡按 externalRef 入账:同卡重复=更新不重复建条', async () => {
    const a = await addLedgerTask(USER, { source: 'xingyun', externalRef: '6571210', title: '百补团拼团加速包' })
    const b = await addLedgerTask(USER, { source: 'xingyun', externalRef: '6571210', title: '百补团拼团加速包 v2', description: '新描述' })
    expect(b.id).toBe('xingyun:6571210')
    expect(b.title).toBe('百补团拼团加速包 v2')
    expect((await listLedgerTasks(USER, { includeClosed: true })).filter(t => t.id === 'xingyun:6571210')).toHaveLength(1)
    void a
  })
})

describe('updateLedgerTask(纪律硬门禁)', () => {
  it('Agent 改 done/shelved/ready_for_release → LedgerForbidden,内容不落库', async () => {
    const t = await addLedgerTask(USER, { title: 'X' })
    for (const status of ['done', 'shelved', 'ready_for_release', 'todo'] as const) {
      await expect(updateLedgerTask(USER, t.id, { status }, { actor: 'agent' })).rejects.toBeInstanceOf(LedgerForbidden)
    }
    const after = await getLedgerTask(USER, t.id)
    expect(after?.status).toBe('todo')
  })

  it('Agent 可推进 in_progress/waiting_user/待联调/待验证', async () => {
    const t = await addLedgerTask(USER, { title: 'X' })
    for (const status of ['in_progress', 'waiting_user', 'ready_for_integration', 'verifying'] as const) {
      await expect(updateLedgerTask(USER, t.id, { status }, { actor: 'agent' })).resolves.toBeDefined()
      await updateLedgerTask(USER, t.id, { status: 'in_progress' }, { actor: 'agent' }) // 复位
    }
  })

  it('Sir 可以设任何状态(含 done)', async () => {
    const t = await addLedgerTask(USER, { title: 'X' })
    const after = await updateLedgerTask(USER, t.id, { status: 'done' }, { actor: 'user', note: '已上线确认' })
    expect(after.status).toBe('done')
    expect(after.notes.at(-1)?.content).toBe('已上线确认')
  })

  it('不存在的任务报错', async () => {
    await expect(updateLedgerTask(USER, 'nope', { status: 'verifying' }, { actor: 'agent' })).rejects.toThrow('不存在')
  })
})

describe('claim(一次执行一条)', () => {
  it('认领置执行中,新认领自动结束旧认领', async () => {
    const t0 = await addLedgerTask(USER, { title: '死锁根治' })
    const { claim: c1 } = await claimLedgerTask(USER, t0.id, { platform: 'jarvis', agentName: 'Jarvis·死锁排查', branch: 'fix/deadlock' })
    const t1 = await getLedgerTask(USER, t0.id)
    expect(t1?.status).toBe('in_progress')
    expect(t1?.branch).toBe('fix/deadlock')

    await claimLedgerTask(USER, t0.id, { platform: 'codex', agentName: 'Codex·初查' })
    const t2 = await getLedgerTask(USER, t0.id)
    expect(t2?.claims).toHaveLength(2)
    expect(t2?.claims.find(c => c.claimId === c1.claimId)?.endedAt).toBeTruthy()
    expect(activeClaim(t2!)?.platform).toBe('codex')
  })

  it('waiting_user 的任务被重新认领 → 回执行中', async () => {
    const t0 = await addLedgerTask(USER, { title: 'X' })
    await updateLedgerTask(USER, t0.id, { status: 'waiting_user' }, { actor: 'agent' })
    await claimLedgerTask(USER, t0.id, { platform: 'jarvis', agentName: 'Jarvis·A' })
    expect((await getLedgerTask(USER, t0.id))?.status).toBe('in_progress')
  })

  it('endLedgerClaim 收尾可顺带推进状态(仅 Agent 允许集)', async () => {
    const t0 = await addLedgerTask(USER, { title: 'X' })
    const { claim } = await claimLedgerTask(USER, t0.id, { platform: 'jarvis', agentName: 'J' })
    const t1 = await endLedgerClaim(USER, t0.id, claim.claimId, 'ready_for_integration')
    expect(t1.status).toBe('ready_for_integration')
    expect(t1.claims[0].endedAt).toBeTruthy()
    await expect(endLedgerClaim(USER, t0.id, claim.claimId, 'done')).rejects.toBeInstanceOf(LedgerForbidden)
  })
})

describe('上线待办(幂等)', () => {
  it('同 idempotencyKey 重复登记 → 幂等返回已有条,不重复', async () => {
    const t = await addLedgerTask(USER, { title: 'DDL' })
    const a = await addLedgerTodo(USER, t.id, { content: '生产发布窗口执行', category: '部署', dueDate: '2026-11-25', idempotencyKey: 'ddl-release-v1' })
    const b = await addLedgerTodo(USER, t.id, { content: '生产发布窗口执行', idempotencyKey: 'ddl-release-v1' })
    expect(b.deduped).toBe(true)
    expect(b.todo.id).toBe(a.todo.id)
    expect((await getLedgerTask(USER, t.id))?.todos).toHaveLength(1)
  })

  it('无 key 的登记不幂等(各建一条)', async () => {
    const t = await addLedgerTask(USER, { title: 'X' })
    await addLedgerTodo(USER, t.id, { content: 'A' })
    await addLedgerTodo(USER, t.id, { content: 'A' })
    expect((await getLedgerTask(USER, t.id))?.todos).toHaveLength(2)
  })

  it('listReleaseTodos 跨任务聚合未完成,按截止日排序', async () => {
    const t1 = await addLedgerTask(USER, { title: 'DDL' })
    const t2 = await addLedgerTask(USER, { title: '灰度' })
    await addLedgerTodo(USER, t1.id, { content: '晚的', dueDate: '2026-11-30' })
    await addLedgerTodo(USER, t2.id, { content: '早的', dueDate: '2026-11-22' })
    const open = await listReleaseTodos(USER, { completed: false })
    expect(open.map(o => o.todo.content)).toEqual(['早的', '晚的'])
    await completeLedgerTodo(USER, t1.id, (await listReleaseTodos(USER)).find(o => o.todo.content === '晚的')!.todo.id, true, '预发验证')
    expect((await listReleaseTodos(USER, { completed: false })).map(o => o.todo.content)).toEqual(['早的'])
  })
})

describe('产物与备注', () => {
  it('产物登记/备注追加', async () => {
    const t = await addLedgerTask(USER, { title: 'X' })
    await addLedgerArtifact(USER, t.id, { kind: 'link', name: '死锁分析', url: 'https://joyspace.jd.com/pages/x' })
    await addLedgerNote(USER, t.id, '根因:连接池未复用')
    const after = await getLedgerTask(USER, t.id)
    expect(after?.artifacts[0].name).toBe('死锁分析')
    expect(after?.notes[0].author).toBe('jarvis')
  })
})

describe('上下文卡与看板聚合', () => {
  it('空账本 → 空串(不注入段落)', () => {
    expect(formatLedgerSummary([])).toBe('')
  })

  it('摘要卡:状态名+id+标题+认领,done/shelved 不出现', async () => {
    await addLedgerTask(USER, { source: 'xingyun', externalRef: '100', title: '甲任务' })
    const t2 = await addLedgerTask(USER, { title: '乙任务' })
    await claimLedgerTask(USER, t2.id, { platform: 'jarvis', agentName: 'Jarvis·乙' })
    await updateLedgerTask(USER, t2.id, { status: 'done' }, { actor: 'user' })
    const tasks = await listLedgerTasks(USER, { includeClosed: true })
    const card = formatLedgerSummary(tasks)
    expect(card).toContain('[待启动]')
    expect(card).toContain('xingyun:100 甲任务')
    expect(card).not.toContain('乙任务')
    expect(card).toContain("read_context 'ledger/")
  })

  it('看板计数按 8 状态聚合', async () => {
    await addLedgerTask(USER, { title: 'A' })
    const t = await addLedgerTask(USER, { title: 'B' })
    await claimLedgerTask(USER, t.id, { platform: 'jarvis', agentName: 'J' })
    const tasks = await listLedgerTasks(USER, { includeClosed: true })
    const counts = ledgerBoardCounts(tasks)
    expect(counts.todo).toBe(1)
    expect(counts.in_progress).toBe(1)
    expect(counts.done).toBe(0)
  })
})

describe('findLedgerByJarvisTask(双向链接)', () => {
  it('按认领里的 jarvisTaskId 反查账本条目', async () => {
    const t = await addLedgerTask(USER, { title: '子PRD SPM 埋点', description: 'x' })
    await claimLedgerTask(USER, t.id, { platform: 'claudecode', agentName: 'CC', jarvisTaskId: 'task-123' })
    const hit = await findLedgerByJarvisTask(USER, 'task-123')
    expect(hit?.id).toBe(t.id)
    expect(hit?.title).toBe('子PRD SPM 埋点')
  })

  it('没有对应认领 → null', async () => {
    await addLedgerTask(USER, { title: '无关条目' })
    expect(await findLedgerByJarvisTask(USER, 'task-999')).toBeNull()
  })
})

describe('执行现场绑定(认领时回填目录/分支/终端)', () => {
  it('按 jarvisTaskId 补 workdir/branch/会话句柄', async () => {
    const t = await addLedgerTask(USER, { title: '子PRD SPM 埋点' })
    await claimLedgerTask(USER, t.id, { platform: 'claudecode', agentName: 'CC', jarvisTaskId: 'task-1' })

    const r = await bindClaimTerminal(USER, 'task-1', {
      workdir: '/Users/x/workspace/repo', branch: 'feat/spm',
      claudeSessionId: 'sid-1', workspaceId: 'ws-1', surfaceId: 'sf-1',
    })
    expect(r?.ledgerTaskId).toBe(t.id)

    const got = await getLedgerTask(USER, t.id)
    const claim = got!.claims.at(-1)!
    expect(claim.workdir).toBe('/Users/x/workspace/repo')
    expect(claim.branch).toBe('feat/spm')
    expect(claim.claudeSessionId).toBe('sid-1')
    expect(claim.workspaceId).toBe('ws-1')
    // 顶层也回显,看板卡片直接读
    expect(got!.workdir).toBe('/Users/x/workspace/repo')
    expect(got!.branch).toBe('feat/spm')
  })

  it('没有对应认领 → null(不凭空建)', async () => {
    expect(await bindClaimTerminal(USER, 'task-404', { workdir: '/tmp' })).toBeNull()
  })

  it('patchClaimById:关窗重开后回写新 workspace 句柄', async () => {
    const t = await addLedgerTask(USER, { title: 'y' })
    const { claim } = await claimLedgerTask(USER, t.id, { platform: 'claudecode', agentName: 'CC', jarvisTaskId: 'task-2' })
    const updated = await patchClaimById(USER, t.id, claim.claimId, { workspaceId: 'ws-new', surfaceId: 'sf-new' })
    const c = updated!.claims.find(x => x.claimId === claim.claimId)!
    expect(c.workspaceId).toBe('ws-new')
    expect(c.surfaceId).toBe('sf-new')
  })
})

describe('票据绑定(WorkItem = 账本条目)', () => {
  it('写入 ticketKey + ticket 后可按票反查', async () => {
    const t = await addLedgerTask(USER, { title: 'JimDB 排查' })
    await bindLedgerTicket(USER, t.id, {
      ticketKey: 'jdsme:group:10236904239',
      ticket: { kind: 'group', chatId: '10236904239', chatName: '群 10236904239' },
    })
    const got = await getLedgerTask(USER, t.id)
    expect(got?.ticketKey).toBe('jdsme:group:10236904239')
    expect(got?.ticket?.chatId).toBe('10236904239')
    // 1 Ticket : 1 WorkItem —— 同票再来一条应命中同一条工作项
    const hit = await findLedgerByTicketKey(USER, 'jdsme:group:10236904239')
    expect(hit?.id).toBe(t.id)
  })

  it('没绑过票 → 反查为空', async () => {
    expect(await findLedgerByTicketKey(USER, 'jdsme:group:999')).toBeNull()
  })
})
