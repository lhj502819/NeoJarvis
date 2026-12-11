import { Router } from 'express'
import { mkdir, writeFile, unlink } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import {
  addLedgerTask, getLedgerTask, listLedgerTasks, updateLedgerTask, LedgerForbidden,
  addLedgerTodo, completeLedgerTodo, addLedgerNote, removeLedgerNote, listReleaseTodos, ledgerBoardCounts,
  addLedgerArtifact, removeLedgerArtifact, bindLedgerGroup, bindLedgerSession,
  claimLedgerTask, findLedgerByJarvisTask,
  LEDGER_BOARD_ORDER, LEDGER_STATUS_LABEL,
  type LedgerStatus, type LedgerSource, type LedgerPriority,
} from '../ledger.js'
import { enqueueBackgroundMessage, type SSEWriter } from '../orchestrator.js'
import { broadcast } from '../sse.js'
import { dispatchLedgerTaskDirect, jumpExternalTerminal } from '../action-dispatcher.js'
import type { LedgerTask } from '../ledger.js'
import { listClaudeCodeSessions } from '../../runtime/cmux-executor.js'
import { docDelete, docList } from '../../shared/docs.js'
import { deliverToBoundSession, cancelBoundSession } from '../session-bridge.js'
import { setTaskOrigin, type TaskOrigin } from '../task-origin.js'
import { ensureThread, groupThreadKey, subscribeTask } from '../../a2a/threads.js'

/** 账本产物的落盘目录(文件产物;链接产物只存 URL)。 */
const LEDGER_FILE_DIR = join(homedir(), '.jarvis', 'ledger-files')

function safeFileName(name: string): string {
  return name.replace(/[^A-Za-z0-9._一-龥-]+/g, '_').slice(0, 80) || 'file'
}

function humanSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${bytes} B`
}

/** 账本派发时的来源:绑定的工作群 > 来源票据(群/卡/私聊)。汇报/追问都靠它找回来路。 */
function ledgerDispatchOrigin(task: LedgerTask): TaskOrigin | null {
  const group = task.bindings?.group
    ?? (task.ticket?.kind === 'group' && task.ticket.chatId
      ? { chatId: task.ticket.chatId, chatName: task.ticket.chatName ?? task.ticket.chatId }
      : undefined)
  if (group?.chatId) {
    return {
      kind: 'group',
      chatId: group.chatId,
      chatName: group.chatName ?? group.chatId,
      ...(task.source === 'xingyun' ? { channel: 'xingyun' as const } : {}),
      ...(task.ticketKey ? { ticketKey: task.ticketKey } : {}),
    }
  }
  if (task.ticket?.kind === 'card') {
    const cardId = task.ticket.cardCode ?? task.externalRef ?? task.id
    return {
      kind: 'dm', chatId: cardId, chatName: task.ticket.chatName ?? `行云卡 ${task.title}`,
      channel: 'xingyun', ...(task.ticketKey ? { ticketKey: task.ticketKey } : {}),
    }
  }
  if (task.ticket?.kind === 'dm' && task.ticket.chatId) {
    return {
      kind: 'dm', chatId: task.ticket.chatId, chatName: task.ticket.chatName ?? task.ticket.chatId,
      ...(task.ticketKey ? { ticketKey: task.ticketKey } : {}),
    }
  }
  return null
}

/**
 * 清掉某个聊天线程下所有执行单订阅(群被账本接管时调用)。
 * 历史订阅会把群消息投给旧执行单,导致多个 Claude Code 会话被反复重开/乱投。
 */
async function clearThreadSubscriptions(userId: string, chatId: string): Promise<void> {
  for (const prefix of [`jdsme:group:${chatId}:`, `xingyun:card:${chatId}:`]) {
    const items = await docList<{ taskId?: string }>(userId, 'subscription', prefix).catch(() => [])
    for (const item of items) {
      await docDelete(userId, 'subscription', item.key).catch(() => {})
    }
    if (items.length) console.log(`[ledger] 绑群 ${chatId} 清理历史订阅 ${items.length} 条(${prefix})`)
  }
}

/**
 * 任务账本 API(web 任务管理页,Sir 侧操作,actor='user' —— done/shelved 对 Sir 放开)。
 * ⚡ 派发 = 投一条指令进后台车道,由 Jarvis 完整 think 走 create_task(账本自动认领挂接)。
 */
export function ledgerRoutes(): Router {
  const router = Router()

  // 看板全量(含 done/shelved)+ 泳道计数
  router.get('/api/ledger', async (req, res) => {
    const tasks = await listLedgerTasks(req.userId!, { includeClosed: true })
    res.json({ tasks, counts: ledgerBoardCounts(tasks), boardOrder: LEDGER_BOARD_ORDER })
  })

  // 跨任务上线待办汇总(放 :taskId 之前,避免被参数路由吃掉)
  router.get('/api/ledger/todos', async (req, res) => {
    res.json({ todos: await listReleaseTodos(req.userId!, { completed: false }) })
  })

  // 关联候选:已知京ME 群 + cmux 里活着的 Claude Code 会话(放 :taskId 之前)
  router.get('/api/ledger/bind-options', async (req, res) => {
    const userId = req.userId!
    const [threads, sessions, tasks] = await Promise.all([
      docList<{ label?: string }>(userId, 'thread', 'jdsme:group:', 200).catch(() => []),
      listClaudeCodeSessions(),
      listLedgerTasks(userId, { includeClosed: true }).catch(() => []),
    ])
    const seen = new Set<string>()
    const groups = threads
      .map(item => {
        const chatId = item.key.replace(/^jdsme:group:/, '')
        return { chatId, name: item.data?.label || chatId }
      })
      .filter(g => {
        if (!g.chatId || seen.has(g.chatId)) return false
        seen.add(g.chatId)
        return true
      })
    const boundBy = new Map<string, string>()
    for (const task of tasks) {
      const sessionId = task.bindings?.session?.sessionId
      if (sessionId) boundBy.set(sessionId, task.title)
    }
    res.json({
      ok: true,
      groups,
      sessions: sessions.sessions.map(s => ({ ...s, boundTo: boundBy.get(s.sessionId) ?? null })),
      ...(sessions.error ? { sessionError: sessions.error } : {}),
    })
  })

  /**
   * 关联群 / 已有 Claude Code 会话(两栏都可传;传 null = 解绑该项)。
   * 绑定时只写关联关系;第一次真有活派下去才建执行单、认领、进「执行中」。
   */
  router.post('/api/ledger/:taskId/bind', async (req, res) => {
    const userId = req.userId!
    const taskId = req.params.taskId
    const { group, session } = req.body ?? {}
    if (group === undefined && session === undefined) {
      res.status(400).json({ ok: false, error: '缺少 group 或 session' }); return
    }
    let task = await getLedgerTask(userId, taskId)
    if (!task) { res.status(404).json({ ok: false, error: '账本任务不存在' }); return }

    if (group !== undefined) {
      const chatId = group && typeof group.chatId === 'string' ? group.chatId.trim() : ''
      const chatName = group && typeof group.chatName === 'string' ? group.chatName.trim() : ''
      task = await bindLedgerGroup(userId, taskId, chatId ? { chatId, chatName } : null) ?? task
      // 绑群即接管这个群的路由:清掉历史遗留的执行单订阅(否则群消息还会被旧任务抢走,
      // 在别的终端里重开/乱投 —— 真实事故来源)。
      if (chatId) await clearThreadSubscriptions(userId, chatId)
    }

    if (session !== undefined) {
      const sessionId = session && typeof session.sessionId === 'string' ? session.sessionId.trim() : ''
      const pick = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined
      const binding = sessionId ? {
        sessionId,
        ...(pick(session.workspaceId) ? { workspaceId: pick(session.workspaceId)! } : {}),
        ...(pick(session.workspaceRef) ? { workspaceRef: pick(session.workspaceRef)! } : {}),
        ...(pick(session.surfaceId) ? { surfaceId: pick(session.surfaceId)! } : {}),
        ...(pick(session.surfaceRef) ? { surfaceRef: pick(session.surfaceRef)! } : {}),
        ...(pick(session.workdir) ? { workdir: pick(session.workdir)! } : {}),
        ...(pick(session.name) ? { name: pick(session.name)! } : {}),
      } : null
      // 换会话 / 解绑:终止正在等待的旧轮次,避免回复发到新会话的群里
      cancelBoundSession(userId, taskId)
      task = await bindLedgerSession(userId, taskId, binding) ?? task
    }

    res.json({ ok: true, task: await getLedgerTask(userId, taskId) })
  })

  // 手动发一条指令到绑定的会话(不经群、不经 brain;回复留在终端)
  router.post('/api/ledger/:taskId/send', async (req, res) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : ''
    if (!text) { res.status(400).json({ ok: false, error: '缺少 text' }); return }
    const result = await deliverToBoundSession(req.userId!, req.params.taskId, text)
    res.status(result.ok ? 200 : 400).json(result)
  })

  // 产物:链接 / 文件(文件落盘 ~/.jarvis/ledger-files,≤10MB)
  router.post('/api/ledger/:taskId/artifacts', async (req, res) => {
    const userId = req.userId!
    const { kind, name, url, description, fileName, mimeType, dataBase64 } = req.body ?? {}
    if (kind !== 'link' && kind !== 'file') { res.status(400).json({ ok: false, error: 'kind 只能是 link / file' }); return }
    if (typeof name !== 'string' || !name.trim()) { res.status(400).json({ ok: false, error: '缺少产物名称' }); return }
    const task = await getLedgerTask(userId, req.params.taskId)
    if (!task) { res.status(404).json({ ok: false, error: '账本任务不存在' }); return }

    let filePath: string | undefined
    let size: string | undefined
    if (kind === 'file') {
      if (typeof dataBase64 !== 'string' || !dataBase64) { res.status(400).json({ ok: false, error: '缺少文件数据' }); return }
      const bytes = Buffer.from(dataBase64, 'base64')
      if (bytes.length > 10 * 1024 * 1024) { res.status(400).json({ ok: false, error: '文件不能超过 10 MB' }); return }
      const dir = join(LEDGER_FILE_DIR, req.params.taskId.replace(/[^A-Za-z0-9._-]/g, '_'))
      await mkdir(dir, { recursive: true })
      const original = typeof fileName === 'string' && fileName ? fileName : `${name}.bin`
      filePath = join(dir, `${randomUUID().slice(0, 8)}-${safeFileName(original)}`)
      await writeFile(filePath, bytes)
      size = humanSize(bytes.length)
    } else if (typeof url !== 'string' || !url.trim()) {
      res.status(400).json({ ok: false, error: '缺少链接' }); return
    }

    try {
      const artifact = await addLedgerArtifact(userId, req.params.taskId, {
        kind,
        name: name.trim(),
        ...(kind === 'link' ? { url: String(url).trim() } : {}),
        ...(filePath ? { filePath } : {}),
        ...(typeof description === 'string' && description.trim() ? { description: description.trim() } : {}),
        ...(typeof fileName === 'string' && fileName ? { fileName } : {}),
        ...(size ? { size } : {}),
        ...(typeof mimeType === 'string' && mimeType ? { mimeType } : {}),
        actor: 'Sir',
      })
      res.json({ ok: true, artifact, task: await getLedgerTask(userId, req.params.taskId) })
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  // 下载文件产物
  router.get('/api/ledger/:taskId/artifacts/:artifactId/file', async (req, res) => {
    const task = await getLedgerTask(req.userId!, req.params.taskId)
    const artifact = task?.artifacts.find(a => a.id === req.params.artifactId)
    if (!artifact?.filePath || !existsSync(artifact.filePath)) {
      res.status(404).json({ ok: false, error: '文件不存在' }); return
    }
    res.download(artifact.filePath, artifact.fileName || artifact.name)
  })

  // 删除产物(文件产物顺手清理磁盘;链接只删记录)
  router.delete('/api/ledger/:taskId/artifacts/:artifactId', async (req, res) => {
    try {
      const removed = await removeLedgerArtifact(req.userId!, req.params.taskId, req.params.artifactId)
      if (!removed) { res.status(404).json({ ok: false, error: '产物不存在' }); return }
      if (removed.filePath && removed.filePath.startsWith(LEDGER_FILE_DIR)) {
        await unlink(removed.filePath).catch(() => {})
      }
      res.json({ ok: true, task: await getLedgerTask(req.userId!, req.params.taskId) })
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  // 删除备注
  router.delete('/api/ledger/:taskId/notes/:noteId', async (req, res) => {
    try {
      const ok = await removeLedgerNote(req.userId!, req.params.taskId, req.params.noteId)
      if (!ok) { res.status(404).json({ ok: false, error: '备注不存在' }); return }
      res.json({ ok: true, task: await getLedgerTask(req.userId!, req.params.taskId) })
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  // 可选迭代列表(同步时让 Sir 选同步哪个迭代)
  router.get('/api/xingyun/sprints', async (req, res) => {
    try {
      const [{ XingyunClient }, { getXingyunInstance }] = await Promise.all([
        import('../../events/sources/xingyun-client.js'),
        import('../../events/sources/xingyun.js'),
      ])
      const [sprints, cfg] = await Promise.all([new XingyunClient().listSprints(), getXingyunInstance(req.userId!)])
      res.json({ ok: true, sprints, current: cfg.sprintId })
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  // 手动同步行云:拉一次指定/当前迭代卡片,与账本比对,新增的入账(只做比对,不改别的)
  router.post('/api/xingyun/sync', async (req, res) => {
    try {
      const wanted = typeof req.body?.sprintId === 'string' ? req.body.sprintId.trim() : ''
      if (wanted) {
        // 选了别的迭代 → 记住它,后台轮询/自动同步也跟着切
        const { saveXingyunInstance } = await import('../../events/sources/xingyun.js')
        await saveXingyunInstance(req.userId!, { sprintId: wanted })
      }
      const { syncXingyunIteration } = await import('../../events/sources/xingyun-sync.js')
      const diff = await syncXingyunIteration(req.userId!, undefined, { includeDone: req.body?.includeDone === true })
      res.json({ ok: true, ...diff, addedCount: diff.added.length, closedCount: diff.closed.length })
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  // 按执行单 id 反查账本(任务详情页显示归属;必须在 :taskId 之前)
  router.get('/api/ledger/by-task/:taskId', async (req, res) => {
    const task = await findLedgerByJarvisTask(req.userId!, req.params.taskId)
    res.json({ task })
  })

  // 跳到这条任务的终端:还在就选中;关了就用原 CC 会话 --resume 重开再选中
  router.post('/api/ledger/:taskId/jump-terminal', async (req, res) => {
    const result = await jumpExternalTerminal(req.userId!, req.params.taskId)
    res.status(result.ok ? 200 : 404).json(result)
  })

  router.get('/api/ledger/:taskId', async (req, res) => {
    const task = await getLedgerTask(req.userId!, req.params.taskId)
    if (!task) { res.status(404).json({ ok: false, error: '账本任务不存在' }); return }
    res.json(task)
  })

  // Sir 新建任务(记账,不派发)
  router.post('/api/ledger', async (req, res) => {
    const { title, description, priority } = req.body ?? {}
    if (!title || typeof title !== 'string') { res.status(400).json({ ok: false, error: '缺少 title' }); return }
    const task = await addLedgerTask(req.userId!, {
      title: String(title).trim(),
      ...(typeof description === 'string' && description ? { description } : {}),
      ...(priority === 'high' || priority === 'medium' || priority === 'low' ? { priority } : {}),
    })
    res.json({ ok: true, task })
  })

  // Sir 更新(状态/优先级/分支):看板抽屉操作,actor='user',任何状态都放行
  router.patch('/api/ledger/:taskId', async (req, res) => {
    const { status, priority, branch, workdir } = req.body ?? {}
    if (status && !LEDGER_BOARD_ORDER.includes(status)) {
      res.status(400).json({ ok: false, error: `非法状态:${status}` }); return
    }
    try {
      const task = await updateLedgerTask(req.userId!, req.params.taskId, {
        ...(status ? { status: status as LedgerStatus } : {}),
        ...(priority === 'high' || priority === 'medium' || priority === 'low' ? { priority: priority as LedgerPriority } : {}),
        ...(branch !== undefined ? { branch: String(branch) } : {}),
        ...(workdir !== undefined ? { workdir: String(workdir).trim() } : {}),
      }, { actor: 'user' })
      res.json({ ok: true, task, statusLabel: LEDGER_STATUS_LABEL[task.status] })
    } catch (err) {
      const code = err instanceof LedgerForbidden ? 403 : err instanceof Error && err.message.includes('不存在') ? 404 : 500
      res.status(code).json({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  // 上线待办:登记 / 完成-重开
  router.post('/api/ledger/:taskId/todos', async (req, res) => {
    const { content, category, dueDate, idempotencyKey } = req.body ?? {}
    if (!content || typeof content !== 'string') { res.status(400).json({ ok: false, error: '缺少 content' }); return }
    try {
      const { todo, deduped } = await addLedgerTodo(req.userId!, req.params.taskId, {
        content, ...(category ? { category: String(category) } : {}), ...(dueDate ? { dueDate: String(dueDate) } : {}), ...(idempotencyKey ? { idempotencyKey: String(idempotencyKey) } : {}),
      })
      res.json({ ok: true, todo, deduped })
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  router.patch('/api/ledger/:taskId/todos/:todoId', async (req, res) => {
    const { completed = true, completionNote } = req.body ?? {}
    try {
      const task = await completeLedgerTodo(req.userId!, req.params.taskId, req.params.todoId, !!completed, typeof completionNote === 'string' ? completionNote : undefined)
      res.json({ ok: true, task })
    } catch (err) {
      res.status(err instanceof Error && err.message.includes('不存在') ? 404 : 500).json({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  // 备注(Sir 侧)
  router.post('/api/ledger/:taskId/notes', async (req, res) => {
    const { content } = req.body ?? {}
    if (!content || typeof content !== 'string') { res.status(400).json({ ok: false, error: '缺少 content' }); return }
    try {
      const task = await addLedgerNote(req.userId!, req.params.taskId, content, 'sir')
      res.json({ ok: true, task })
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  // ⚡ 派发:两种执行载体 ——
  //   executor='claude-code' → 直派 cmux 终端(确定性,不经过 think,秒开终端;
  //     assignee 是展示用标签,不需要 Jarvis 判断,所以直派是安全的)
  //   默认(worker)→ 指令进后台车道,Jarvis think → create_task(assignee/domain 由它判断)
  // 都不走 web 会话状态机,不打断 Sir 正在进行的对话;账本认领挂接两条路都会做。
  router.post('/api/ledger/:taskId/dispatch', async (req, res) => {
    const task = await getLedgerTask(req.userId!, req.params.taskId)
    if (!task) { res.status(404).json({ ok: false, error: '账本任务不存在' }); return }
    if (task.status === 'done' || task.status === 'shelved') {
      res.status(400).json({ ok: false, error: `任务已${LEDGER_STATUS_LABEL[task.status]},不能派发` }); return
    }
    const executor = req.body?.executor === 'claude-code' ? 'claude-code' : 'worker'
    const origin = ledgerDispatchOrigin(task)
    if (executor === 'claude-code') {
      // Claude Code 是真实进程:没有工作目录就不知道该在哪个仓库干活。
      // 取账本上登记过的目录,其次最近一次认领的现场;都没有就拒绝,让 Sir 先补目录。
      const workdir = task.workdir?.trim()
        || [...task.claims].reverse().find(c => c.workdir?.trim())?.workdir
      if (!workdir) {
        res.status(400).json({
          ok: false,
          error: '这条任务还没登记工作目录(cwd),Claude Code 终端无法开工。请先在账本任务里补一个真实仓库路径。',
        })
        return
      }
      try {
        const { taskId } = await dispatchLedgerTaskDirect(req.userId!, { ...task, workdir })
        // 直派也要把来源接上:完成后汇报才会回到工作群/来源聊天
        if (origin) {
          await setTaskOrigin(req.userId!, taskId, origin).catch(() => {})
          if (origin.kind === 'group') {
            await ensureThread(req.userId!, groupThreadKey(origin.chatId), origin.chatName).catch(() => {})
            await subscribeTask(req.userId!, taskId, origin).catch(() => {})
          }
        }
        broadcast('response', `🖥️ 账本任务「${task.title}」已直派 cmux Claude Code 终端(执行单 ${taskId}),完成会自动回报。`, req.userId!, 'event-reply')
        res.json({ ok: true, taskId, executor })
      } catch (err) {
        res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) })
      }
      return
    }
    const writer: SSEWriter = { id: `ledger-dispatch-${Date.now()}`, send: () => {}, end: () => {}, closed: false }
    const instruction = `开始干账本任务 ${task.id}「${task.title}」${task.description ? `,诉求:${task.description}` : ''}。` +
      `这是 Sir 在任务看板上点的派发。请用 create_task 派给小弟执行,并传 ledgerTaskId="${task.id}" 以便账本自动认领挂接。`
    enqueueBackgroundMessage(req.userId!, instruction, writer, origin ?? undefined)
    res.json({ ok: true })
  })

  return router
}
