import { Router } from 'express'
import {
  addLedgerTask, getLedgerTask, listLedgerTasks, updateLedgerTask, LedgerForbidden,
  addLedgerTodo, completeLedgerTodo, addLedgerNote, listReleaseTodos, ledgerBoardCounts,
  claimLedgerTask,
  LEDGER_BOARD_ORDER, LEDGER_STATUS_LABEL,
  type LedgerStatus, type LedgerSource, type LedgerPriority,
} from '../ledger.js'
import { enqueueBackgroundMessage, type SSEWriter } from '../orchestrator.js'
import { broadcast } from '../sse.js'
import { dispatchLedgerTaskDirect } from '../action-dispatcher.js'
import type { LedgerTask } from '../ledger.js'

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
    const { status, priority, branch } = req.body ?? {}
    if (status && !LEDGER_BOARD_ORDER.includes(status)) {
      res.status(400).json({ ok: false, error: `非法状态:${status}` }); return
    }
    try {
      const task = await updateLedgerTask(req.userId!, req.params.taskId, {
        ...(status ? { status: status as LedgerStatus } : {}),
        ...(priority === 'high' || priority === 'medium' || priority === 'low' ? { priority: priority as LedgerPriority } : {}),
        ...(branch !== undefined ? { branch: String(branch) } : {}),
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
    if (executor === 'claude-code') {
      try {
        const { taskId } = await dispatchLedgerTaskDirect(req.userId!, task)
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
    enqueueBackgroundMessage(req.userId!, instruction, writer, undefined)
    res.json({ ok: true })
  })

  return router
}
