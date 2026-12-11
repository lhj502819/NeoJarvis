import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * store 契约测试(Java→SQLite 迁移的对照锚点):
 * 逐条验证与 Java 服务对齐的行为 —— 404 错误消息格式(docs/credentials 靠它判"不存在")、
 * 任务 summary 拼装、工具轨迹 50K 截断、凭证加解密、adhoc upsert、docs 列表序、
 * conversation 会话语义、reset 清理范围。
 */

const tmp = mkdtempSync(join(tmpdir(), 'jarvis-store-'))
process.env.JARVIS_DB_PATH = join(tmp, 'test.db')
process.env.JARVIS_DATA_ROOT = tmp

const { dispatch, getChatImageBytes } = await import('../../agent/shared/store.js')
const { serverGet, serverPost, serverPut, serverPatch, serverDelete } = await import('../../agent/shared/server-client.js')

const U = 'u-store'
const L = 'local'

afterAll(() => { try { rmSync(tmp, { recursive: true, force: true }) } catch { /* win */ } })

async function rpc<T>(method: string, path: string, body?: unknown): Promise<T> {
  // 直接走 server-client(覆盖本地分发 + 错误格式双重契约)
  const fn = { GET: serverGet<T>, POST: serverPost<T>, PUT: serverPut<T>, PATCH: serverPatch<T>, DELETE: serverDelete<T> }[method]!
  return fn(U, path, body)
}

describe('docs(P0 文档表契约)', () => {
  it('PUT/GET 往返;GET 缺失 → 错误消息含 `-> 404`(调用方判空靠它)', async () => {
    await rpc('PUT', '/api/docs/ticket-run/abc', { data: { subtaskId: 's1' } })
    const data = await rpc<{ subtaskId: string }>('GET', '/api/docs/ticket-run/abc')
    expect(data).toEqual({ subtaskId: 's1' })
    await expect(rpc('GET', '/api/docs/ticket-run/missing')).rejects.toThrow(/ -> 404\b/)
  })

  it('LIST 按 id 倒序(最新在前)+ 前缀过滤', async () => {
    await rpc('PUT', '/api/docs/xingyun-group-map/g1', { data: { cardId: 'c1' } })
    await rpc('PUT', '/api/docs/xingyun-group-map/g2', { data: { cardId: 'c2' } })
    const all = await rpc<{ items: Array<{ key: string }> }>('GET', '/api/docs/xingyun-group-map?limit=100')
    expect(all.items.map(i => i.key)).toEqual(['g2', 'g1'])
    const none = await rpc<{ items: unknown[] }>('GET', '/api/docs/xingyun-group-map?prefix=zzz')
    expect(none.items).toEqual([])
  })

  it('DELETE 幂等返回 ok 布尔', async () => {
    const hit = await rpc<{ ok: boolean }>('DELETE', '/api/docs/ticket-run/abc')
    const miss = await rpc<{ ok: boolean }>('DELETE', '/api/docs/ticket-run/abc')
    expect(hit.ok).toBe(true)
    expect(miss.ok).toBe(false)
  })
})

describe('users(首个用户 = admin)', () => {
  it('创建/查询/列表红acted', async () => {
    const u = await rpc<{ id: string; role: string; passwordHash?: string }>('POST', '/api/internal/users', { username: 'sir', displayName: 'Sir', password: 'pw' })
    expect(u.role).toBe('admin')
    expect(u.passwordHash).toBeTruthy()
    const byName = await serverGet<typeof u>(L, `/api/internal/users/by-username?username=sir`)
    expect(byName.id).toBe(u.id)
    const list = await serverGet<Array<Record<string, unknown>>>(L, '/api/internal/users')
    expect(list[0].passwordHash).toBeUndefined()
  })
})

describe('tasks(summary 拼装与 Java 逐字对齐)', () => {
  it('空 → 当前没有任何任务。', async () => {
    // 独立用户避免串数据
    const data = await serverGet<{ summary: string; tasks: unknown[] }>('u-empty', '/api/tasks')
    expect(data.summary).toBe('当前没有任何任务。')
  })

  it('创建任务+子任务 → summary 块格式/agentType/内嵌 subtasks', async () => {
    const t = await rpc<{ id: string; subtasks: unknown[] }>('POST', '/api/tasks', { name: '死锁根治', description: '排查 trd_plugin 死锁' })
    const st = await rpc<{ id: string; status: string; agentType: string; agentName: string }>('POST', `/api/task/${t.id}/subtasks`, { name: '初查', description: '先看日志', assignee: '临时工甲', cwd: '/tmp/x' })
    expect(t.subtasks).toEqual([])
    expect(st.status).toBe('pending')
    expect(st.agentType).toBe('adhoc')
    expect(st.agentName).toBe('临时工甲')

    const { summary, tasks } = await rpc<{ summary: string; tasks: Array<Record<string, unknown>> }>('GET', '/api/tasks')
    expect(summary).toContain(`[created] 死锁根治 (id: ${t.id})`)
    expect(summary).toContain(`  排查 trd_plugin 死锁`)
    expect(summary).toContain(`  - 初查 [pending]`)
    const task = tasks.find(x => x.id === t.id)!
    expect(Array.isArray(task.subtasks)).toBe(true)

    const detail = await rpc<{ task: Record<string, unknown>; turnsBySubtask: Record<string, unknown[]>; conversation: null }>('GET', `/api/task/${t.id}`)
    expect(detail.turnsBySubtask[st.id]).toEqual([])
    expect(detail.conversation).toBeNull()

    // PATCH 任务 + 结算 stale
    const updated = await rpc<{ status: string }>('PATCH', `/api/task/${t.id}`, { status: 'executing', plan: '先查日志再复现' })
    expect(updated.status).toBe('executing')
    const stale = await rpc<{ ok: boolean }>('POST', '/api/tasks/cleanup-stale')
    expect(stale.ok).toBe(true)
    const after = await serverGet<{ tasks: Array<{ status: string; error?: string }> }>(U, '/api/tasks')
    expect(after.tasks.find(x => x.id === t.id)?.status).toBe('cancelled')
    expect(after.tasks.find(x => x.id === t.id)?.error).toBe('进程重启，任务自动取消')
  })

  it('subtask turns/meta/full-history', async () => {
    const t = await rpc<{ id: string }>('POST', '/api/tasks', { name: 'T2', description: 'd' })
    const st = await rpc<{ id: string; description: string }>('POST', `/api/task/${t.id}/subtasks`, { name: 's', description: '子任务描述', assignee: 'a' })
    await serverPatch(L, `/api/subtask/${st.id}/started`, { startedAt: '2026-11-21T00:00:00Z' })
    await serverPost(L, `/api/subtask/${st.id}/turns`, { turnIndex: 0, text: '第一轮', startedAt: '2026-11-21T00:00:01Z', endedAt: '2026-11-21T00:00:09Z' })
    await serverPatch(L, `/api/subtask/${st.id}/meta`, { turnCount: 3, retryCount: 0, tokensInput: 100, tokensOutput: 20 })
    await rpc('POST', '/api/tool-traces', { scope: 'subtask', subtaskId: st.id, turnIndex: 0, callIndex: 0, toolCallId: 'call-1', toolName: 'read_context', args: '{}', resultText: 'ok' })
    const fh = await rpc<{ subtaskId: string; turns: unknown[]; toolTraces: Array<{ toolName: string; truncated: boolean }>; comms: unknown[] }>('GET', `/api/subtask/${st.id}/full-history`)
    expect(fh.subtaskId).toBe(st.id)
    expect(fh.turns).toHaveLength(1)
    expect(fh.toolTraces[0].toolName).toBe('read_context')
    expect(fh.comms).toEqual([])
    await expect(rpc('GET', '/api/subtask/nope/full-history')).rejects.toThrow(/ -> 404\b/)
  })
})

describe('conversation(最新 session + reset 事务)', () => {
  it('写入按序返回;GET 最新 500 条升序;reset 清空', async () => {
    const m1 = await rpc<{ id: number }>('POST', '/api/conversation/messages', { role: 'user', content: '你好' })
    const m2 = await rpc<{ id: number }>('POST', '/api/conversation/messages', { role: 'jarvis', content: 'Sir 好' })
    expect(m2.id).toBeGreaterThan(m1.id)
    const turns = await rpc<Array<{ id: number; role: string; content: string; timestamp: number }>>('GET', '/api/conversation')
    expect(turns.map(t => t.role)).toEqual(['user', 'jarvis'])
    expect(typeof turns[0].timestamp).toBe('number')
    const res = await rpc<{ ok: boolean }>('POST', '/api/conversation/reset')
    expect(res.ok).toBe(true)
    expect(await rpc('GET', '/api/conversation')).toEqual([])
  })
  it('非法 role → 400', async () => {
    await expect(rpc('POST', '/api/conversation/messages', { role: 'system', content: 'x' })).rejects.toThrow(/ -> 400\b/)
  })
})

describe('credentials(加密落库 + resolve)', () => {
  it('首个即 default;resolved 返回明文;tier 优先', async () => {
    const c1 = await rpc<{ id: string; isDefault: boolean }>('POST', '/api/credentials', { label: 'l1', tier: 'standard', apiKey: 'sk-aaa', baseUrl: 'http://x', model: 'm1' })
    expect(c1.isDefault).toBe(true)
    const c2 = await rpc<{ id: string; isDefault: boolean }>('POST', '/api/credentials', { label: 'l2', tier: 'premium', apiKey: 'sk-bbb', baseUrl: 'http://y', model: 'm2' })
    expect(c2.isDefault).toBe(false)
    const r1 = await rpc<{ apiKey: string }>('GET', '/api/credentials/resolved')
    expect(r1.apiKey).toBe('sk-aaa')
    const r2 = await rpc<{ apiKey: string }>('GET', '/api/credentials/resolved?tier=premium')
    expect(r2.apiKey).toBe('sk-bbb')
    // PUT 改密 → resolve 变
    await serverPut(U, `/api/credentials/${c1.id}`, { apiKey: 'sk-ccc' })
    expect((await rpc<{ apiKey: string }>('GET', '/api/credentials/resolved')).apiKey).toBe('sk-ccc')
    // 删 default → 最早剩余提升
    await rpc('DELETE', `/api/credentials/${c1.id}`)
    const list = await rpc<Array<{ id: string; isDefault: boolean }>>('GET', '/api/credentials')
    expect(list.find(c => c.id === c2.id)?.isDefault).toBe(true)
    // tier 未命中 → 回退用户 default(Java CredentialService.resolve 同款)
    expect((await rpc<{ apiKey: string }>('GET', '/api/credentials/resolved?tier=standard')).apiKey).toBe('sk-bbb')
  })
})

describe('artifacts(文件落盘 + 搜索 + PATCH 版本)', () => {
  it('POST 写文件/uri 指向;GET content XOR uri;搜索 q;PATCH version+1', async () => {
    const { id } = await rpc<{ id: string }>('POST', '/api/artifacts', { type: 'markdown', title: '死锁分析', content: '# 分析\n连接池未复用' })
    const detail = await rpc<{ uri?: string; content?: string; version: number }>('GET', `/api/artifact/${id}`)
    expect(detail.content).toBeUndefined()
    expect(detail.uri).toMatch(/^file:\/\//)
    const path = detail.uri!.slice('file://'.length)
    expect(existsSync(path)).toBe(true)
    expect(readFileSync(path, 'utf-8')).toContain('连接池未复用')

    const list = await rpc<{ total: number; items: Array<{ id: string; createdAt: number }> }>('GET', '/api/artifacts?q=死锁')
    expect(list.total).toBe(1)
    expect(typeof list.items[0].createdAt).toBe('number')

    const patched = await rpc<{ version: number; code: number }>('PATCH', `/api/artifact/${id}`, { content: '# v2' })
    expect(patched.version).toBe(2)
    expect(patched.code).toBe(0)
    await expect(rpc('GET', '/api/artifact/missing')).rejects.toThrow(/制品不存在/)
  })
  it('chat-images 写盘/取回字节', async () => {
    const { ids } = await rpc<{ ids: string[] }>('POST', '/api/chat-images', { images: [{ mediaType: 'image/png', data: Buffer.from('png!').toString('base64') }] })
    const hit = getChatImageBytes(U, ids[0])
    expect(hit?.bytes.toString()).toBe('png!')
    expect(hit?.mediaType).toBe('image/png')
    expect(getChatImageBytes(U, 'missing')).toBeNull()
  })
})

describe('tool-traces(50K 截断契约)', () => {
  it('resultText > 50K → truncated + bytesOriginal + 截断尾注', async () => {
    const { id } = await rpc<{ id: string }>('POST', '/api/tool-traces', { scope: 'jarvis', messageId: 1, callIndex: 0, toolCallId: 'c', toolName: 'search_artifacts', args: '{}', resultText: 'A'.repeat(60_000) })
    const row = await rpc<{ resultText: string; truncated: boolean; bytesOriginal: number }>('GET', `/api/tool-traces/${id}`)
    expect(row.truncated).toBe(true)
    expect(row.bytesOriginal).toBe(60_000)
    expect(row.resultText).toContain('[...截断,原始 60000 字符]')
    expect(row.resultText.length).toBeLessThan(60_000)
    const byMsg = await rpc<Array<{ id: string }>>('GET', '/api/message/1/tool-traces')
    expect(byMsg.some(t => t.id === id)).toBe(true)
  })
})

describe('adhoc(upsert 语义)', () => {
  it('二次派单 task_count+1;promoted 后 no-op', async () => {
    await serverPost(U, '/api/adhoc', { domain: '技术调研', taskDescription: '查 A', topics: ['t1'], sessionId: 'auto-xyz' })
    await serverPost(U, '/api/adhoc', { domain: '技术调研', taskDescription: '查 B', topics: ['t2'], sessionId: 'real-1' })
    const got = await rpc<{ taskCount: number; topics: string[]; lastSessionId?: string; promoted: boolean }>('GET', '/api/adhoc/技术调研')
    expect(got.taskCount).toBe(2)
    expect(got.topics).toEqual(['t1', 't2'])
    expect(got.lastSessionId).toBe('real-1')
    await serverPost(U, '/api/adhoc/技术调研/promoted')
    await serverPost(U, '/api/adhoc', { domain: '技术调研', taskDescription: '查 C' })
    const after = await rpc<{ taskCount: number; lastTaskDescription: string }>('GET', '/api/adhoc/技术调研')
    expect(after.taskCount).toBe(2)          // promoted → no-op
    expect(after.lastTaskDescription).toBe('查 B')
    expect((await rpc<Array<unknown>>('GET', '/api/adhoc')).find(a => (a as { domain: string }).domain === '技术调研')).toBeUndefined()
  })
})

describe('sessions(执行会话登记簿)', () => {
  it('POST 204 空体;upsert task_count+1;by-domain/match/history', async () => {
    const first = await serverPost(U, '/api/sessions', { sessionId: 'sess-1', recipeId: 'r1', description: '修复 PRD 导出', domain: 'PRD开发', cwd: '/tmp/p' })
    expect(first).toBeUndefined()
    await serverPost(U, '/api/sessions', { sessionId: 'sess-1', recipeId: 'r1', description: '修复 PRD 导出样式' })
    const byDomain = await serverGet<Array<{ taskCount: number; topics: string[] }>>(U, '/api/sessions/by-domain?domain=PRD开发')
    expect(byDomain).toHaveLength(1)
    expect(byDomain[0].taskCount).toBe(2)
    expect(byDomain[0].topics.length).toBeGreaterThan(0)
    expect((await serverGet<Array<unknown>>(U, '/api/history')).length).toBe(1)
    expect((await serverGet<Array<unknown>>(U, '/api/sessions/match?recipeId=r1')).length).toBe(1)
  })
})

describe('state(默认值 + 跨天重置只读)', () => {
  it('无行 → 默认;mood PATCH 合并', async () => {
    const s = await rpc<{ mood: number; energy: number; tasksCompletedToday: number; lastDayReset: string }>('GET', '/api/state')
    expect(s.mood).toBe(80)
    expect(s.energy).toBe(90)
    const patched = await rpc<{ mood: number; trustLevel: number }>('PATCH', '/api/state', { mood: 66 })
    expect(patched.mood).toBe(66)
    expect(patched.trustLevel).toBe(45)
    expect((await rpc<{ energy: number }>('GET', '/api/state')).energy).toBe(90)
  })
})

describe('recipes(默认值契约)', () => {
  it('POST 默认 skills/model/lastUsedAt=""', async () => {
    const r = await rpc<{ skills: string[]; model: string; lastUsedAt: string; usageCount: number; persistent: boolean }>('POST', '/api/recipes', { name: '调研员', description: 'd', systemPrompt: 'p', tools: ['web'] })
    expect(r.skills).toEqual([])
    expect(r.model).toBe('sonnet')
    expect(r.lastUsedAt).toBe('')
    await serverPost(U, `/api/recipe/${r.id}/increment-usage`)
    expect((await rpc<{ usageCount: number }>('GET', '/api/recipes')).find?.(x => (x as { id: string }).id === r.id)?.usageCount ?? 0).toBe(1)
    await expect(serverGet('u-other', `/api/recipes/by-ids?ids=${r.id}`)).resolves.toHaveLength(1)   // by-ids 不做用户隔离(Java 同)
  })
})

describe('agent-threads(A2A 沟通)', () => {
  it('消息建线程/participants 合并/按 participant 查', async () => {
    await serverPost(U, '/api/agent-messages', { id: 'm1', from: 'jarvis', to: 'sub-1', contextId: 'sub-1', role: 'user', parts: [{ kind: 'text', text: '开工' }], timestamp: '2026-11-21T00:00:00Z' })
    await serverPost(U, '/api/agent-messages', { id: 'm2', from: 'sub-1', to: 'jarvis', contextId: 'sub-1', role: 'agent', parts: [{ kind: 'text', text: '收到' }], timestamp: '2026-11-21T00:00:05Z' })
    const log = await rpc<{ contextId: string; participants: string[]; messages: Array<{ id: string }> }>('GET', '/api/agent-threads/sub-1')
    expect(log.participants).toEqual(['jarvis', 'sub-1'])
    expect(log.messages.map(m => m.id)).toEqual(['m1', 'm2'])
    const latest = await rpc<Array<{ id: string }>>('GET', '/api/agent-threads/sub-1/messages?limit=1')
    expect(latest.map(m => m.id)).toEqual(['m2'])   // 最新 1 条、升序输出
    expect((await rpc<Array<{ contextId: string; messages: unknown[] }>>('GET', '/api/agent-threads?participant=sub-1'))[0].messages).toHaveLength(2)
    await expect(rpc('GET', '/api/agent-threads/nope')).rejects.toThrow(/ -> 404\b/)
  })
})

describe('mcp-servers(env 加密/脱敏视图)', () => {
  it('list 只回 envKeys;resolved 解密 env;validation 400', async () => {
    const created = await rpc<{ envKeys: string[]; args?: string[] }>('POST', '/api/mcp-servers', { name: 'semple', transport: 'stdio', command: 'node', args: ['x.js'], env: { TOKEN: 't-secret' } })
    expect(created.envKeys).toEqual(['TOKEN'])
    expect(created.args).toEqual(['x.js'])
    const resolved = await serverGet<Array<{ name: string; env: Record<string, string> }>>(U, '/api/mcp-servers/resolved')
    expect(resolved.find(s => s.name === 'semple')?.env.TOKEN).toBe('t-secret')
    await expect(rpc('POST', '/api/mcp-servers', { name: 'bad', transport: 'stdio' })).rejects.toThrow(/ -> 400\b/)
    await expect(rpc('DELETE', '/api/mcp-servers/nope')).rejects.toThrow(/ -> 404\b/)
  })
})

describe('ledger 端到端(走 store 的文档表)', () => {
  it('add_task 记账 → list_ledger 数据可查', async () => {
    await serverPut(U, '/api/docs/ledger-task/local:aaa', { data: { id: 'local:aaa', source: 'local', title: 'X', status: 'todo', priority: 'medium', claims: [], artifacts: [], todos: [], notes: [], createdAt: '2026-11-21T00:00:00Z', updatedAt: '2026-11-21T00:00:00Z' } })
    const items = await serverGet<{ items: Array<{ key: string }> }>(U, '/api/docs/ledger-task')
    expect(items.items[0].key).toBe('local:aaa')
  })
})

describe('skills/mcp prefs(启禁黑名单,toggle 幂等)', () => {
  it('默认空;toggle 禁用→有行;再启用→删行;mcp 带 code', async () => {
    expect((await rpc<{ disabled: string[] }>('GET', '/api/skills/prefs')).disabled).toEqual([])
    await rpc('POST', '/api/skills/deep-research/toggle', { enabled: false })
    await rpc('POST', '/api/skills/deep-research/toggle', { enabled: false })   // 幂等
    expect((await rpc<{ disabled: string[] }>('GET', '/api/skills/prefs')).disabled).toEqual(['deep-research'])
    await rpc('POST', '/api/skills/deep-research/toggle', { enabled: true })
    expect((await rpc<{ disabled: string[] }>('GET', '/api/skills/prefs')).disabled).toEqual([])
    expect((await rpc<{ code: number; disabled: string[] }>('GET', '/api/mcp/prefs')).code).toBe(0)
    await rpc('POST', '/api/mcp/semple/toggle', { enabled: false })
    expect((await rpc<{ disabled: string[] }>('GET', '/api/mcp/prefs')).disabled).toEqual(['semple'])
    await rpc('POST', '/api/mcp/semple/toggle', { enabled: true })
    expect((await rpc<{ disabled: string[] }>('GET', '/api/mcp/prefs')).disabled).toEqual([])
  })
})

describe('实体模型 v2:归属键(Execution ↔ WorkItem ↔ Ticket)', () => {
  it('建任务带 workItemId/ticketKey/executor → 读回原样', async () => {
    const t = await rpc<any>('POST', '/api/tasks', {
      name: '排查 X', description: 'd', workItemId: 'local:abc123', ticketKey: 'jdsme:group:42', executor: 'claude-code',
    })
    expect(t.workItemId).toBe('local:abc123')
    expect(t.ticketKey).toBe('jdsme:group:42')
    expect(t.executor).toBe('claude-code')
    expect(t.state).toBe('starting')

    const detail = await rpc<any>('GET', `/api/task/${t.id}`)
    expect(detail.task.ticketKey).toBe('jdsme:group:42')
  })

  it('PATCH 可更新 state / sessionRef(Execution 生命周期与会话句柄)', async () => {
    const t = await rpc<any>('POST', '/api/tasks', { name: 'y', description: 'd', ticketKey: 'local:web' })
    await rpc('PATCH', `/api/task/${t.id}`, { state: 'running', sessionRef: { kind: 'worker', sessionFile: '/tmp/s.jsonl' } })
    const detail = await rpc<any>('GET', `/api/task/${t.id}`)
    expect(detail.task.state).toBe('running')
    expect(detail.task.sessionRef).toEqual({ kind: 'worker', sessionFile: '/tmp/s.jsonl' })
  })

  it('消息带 ticket_key/meta → conversation 读回(按票可溯源)', async () => {
    await rpc('POST', '/api/conversation/messages', {
      role: 'user', content: '群里的追问', ticketKey: 'jdsme:group:42',
      meta: { taskId: 't-1', kind: 'direct_through' },
    })
    const turns = await rpc<any[]>('GET', '/api/conversation')
    const hit = turns.find((x: any) => x.content === '群里的追问')
    expect(hit?.ticketKey).toBe('jdsme:group:42')
    expect(hit?.meta).toEqual({ taskId: 't-1', kind: 'direct_through' })
  })
})
