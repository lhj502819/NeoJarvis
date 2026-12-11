import { createTask, updateTask, addSubTask, getTask, getTaskSummary, listTasks, updateSubTask, getActiveTasks, cleanupStaleTasks } from '../task/manager.js'
import { ledgerWriteback, claimLedgerTask, getLedgerTask, bindClaimTerminal, bindLedgerSession, patchClaimById, patchLedgerSessionTerminal, type LedgerTask } from './ledger.js'
import { dispatchToCmux, registerExternalExecutor, resolveExternalSubtask, getPendingExternal, touchExternalActivity, sendToExternalSession, updateExternalBinding, findLiveWorkspace, focusWorkspace, reopenWorkspaceWithResume, hasClaudeTranscript, sendToStoredSession, buildPasteInstruction } from '../runtime/cmux-executor.js'
import { saveClaudeSession, getClaudeSession, findClaudeSessionByTask, findLiveWorkspaceForSession, boundSessionKey } from './claude-session-store.js'
import { findLedgerByJarvisTask } from './ledger.js'
import { getGroupNote } from './subtask-group-note.js'
import { scheduleAllRunnable, handleSubTaskComplete, handleSubTaskFailed, checkTaskCompletion } from '../task/scheduler.js'
import { listRecipes, getRecipe, incrementUsage } from '../team/registry.js'
import { dispatchToAgent, interruptAgent, sendToAgent, takeWrittenFiles } from '../a2a/client.js'
import { listAdhocAgents } from '../a2a/adhoc.js'
import { registerRunningTask, unregisterRunningTask, getRunningSubtasksForTask, updateRunningTaskProgress } from '../a2a/registry.js'
import { bus } from '../a2a/bus.js'
import { broadcast } from './sse.js'
import { buildSubtaskEvent } from './subtask-event.js'
import { sanitizeCwd, resolveSubtaskCwd } from './cwd-guard.js'
import { memoryBriefForCwd, resolveRepoKey } from './memory-store.js'
import { getTaskWorkspace, getUserWorkspace } from '../shared/user-workspace.js'
import { serverGet } from '../shared/server-client.js'
import { consumeArtifact } from './tools.js'
import { onMessageHandled, onTaskCompleted } from './state.js'
import { withBrainLock, rawLlmCall } from './llm.js'
import { addToBuffer, saveArtifact } from './conversation.js'
import { onShutdown } from './lifecycle.js'
import { readFileSync, statSync } from 'fs'
import { extname, basename } from 'path'
import type { PendingArtifact } from './tools.js'
import { appendComms } from './timeline-store.js'
import { getTaskOrigin, clearTaskOrigin, setTaskOrigin, type TaskOrigin } from './task-origin.js'
import { sendJdMe } from '../events/sources/jdsme.js'
import { docList } from '../shared/docs.js'
import type { Task } from '../shared/types.js'

// 成品文件扩展名 → 预览类型。只挑"可展示的成品",不含中间代码文件。
const PREVIEW_EXT: Record<string, PendingArtifact['type']> = {
  '.html': 'html', '.htm': 'html',
  '.md': 'markdown', '.markdown': 'markdown',
  '.mmd': 'mermaid', '.mermaid': 'mermaid',
}
const PREVIEW_MAX_BYTES = 5 * 1024 * 1024

// 从小弟写过的文件里确定性挑一个主成品,读出来建预览 artifact。
// 优先级:html > markdown > mermaid;同类取最后写的(通常是最终成品)。
export function buildPreviewFromFiles(files: string[]): PendingArtifact | null {
  const pick = (types: Array<PendingArtifact['type']>) => {
    for (let i = files.length - 1; i >= 0; i--) {
      const t = PREVIEW_EXT[extname(files[i]).toLowerCase()]
      if (t && types.includes(t)) return files[i]
    }
    return null
  }
  const path = pick(['html']) || pick(['markdown']) || pick(['mermaid'])
  if (!path) return null
  try {
    if (statSync(path).size > PREVIEW_MAX_BYTES) return null
    const content = readFileSync(path, 'utf-8')
    if (!content.trim()) return null
    return {
      type: PREVIEW_EXT[extname(path).toLowerCase()],
      title: basename(path),
      content,
    }
  } catch {
    return null
  }
}

interface ActionResponse {
  action: string
  data: Record<string, unknown>
}

// 任务完成后,算出本次涉及的领域里"该转正"的临时工(累计 ≥3 次、尚未转正),
// 生成一段汇报附言让 Jarvis 主动向 Sir 推荐收编。只看本任务干过的 domain。
// 拿不到数据 / 无候选 → 返回空串,汇报里就不提。
async function buildPromoteNote(
  userId: string,
  subtasks: Array<{ domain?: string }>,
): Promise<string> {
  const touchedDomains = new Set(subtasks.map(st => st.domain).filter((d): d is string => !!d))
  if (touchedDomains.size === 0) return ''

  const adhocs = await listAdhocAgents(userId)  // 已按 promoted=0 过滤
  const ready = adhocs.filter(a => touchedDomains.has(a.domain) && a.taskCount >= 3)
  if (ready.length === 0) return ''

  const list = ready.map(a => `「${a.domain}」(已干 ${a.taskCount} 次)`).join('、')
  return `\n\n【主动推荐转正】本次涉及的 ${list} 领域,临时工已累计达转正线。` +
    `请在汇报末尾自然地顺带向 Sir 推荐把他转正为正式小弟 —— 按 promote_agent 工具描述执行,` +
    `简短说明理由 + 给他起个拟人昵称和 emoji,让 Sir 一句话决定。别生硬,像同事间顺口提一嘴。`
}

const taskAbortControllers: Map<string, AbortController> = new Map()

/** 把主任务背景拼进小弟的输入；子任务描述里已包含主描述时不重复。 */
export function buildDispatchDescription(parentDescription: string | undefined, subtaskDescription: string): string {
  const parent = parentDescription?.trim() ?? ''
  const capped = parent.length > 12_000
    ? `${parent.slice(0, 12_000)}\n\n[...主任务描述已截断]`
    : parent
  return capped && !subtaskDescription.includes(capped)
    ? `## 主任务背景（来自 Jarvis）\n${capped}\n\n## 你负责的子任务\n${subtaskDescription}`
    : subtaskDescription
}

/**
 * 解析 create_task 的 dependsOn：支持前置子任务名或 1-based 序号。
 * 只能依赖已经创建过的子任务；解析不了的返回给调用方广播警告。
 */
export function resolveSubtaskDependsOn(
  deps: string[] | undefined,
  idByKey: Map<string, string>,
  createdIds: string[],
): { ids: string[]; unresolved: string[] } {
  const ids: string[] = []
  const unresolved: string[] = []
  for (const raw of deps ?? []) {
    const key = String(raw ?? '').trim()
    if (!key) continue
    const byName = idByKey.get(key)
    const byIndex = /^\d+$/.test(key) ? createdIds[Number(key) - 1] : undefined
    const dep = byName || byIndex
    if (dep) ids.push(dep)
    else unresolved.push(key)
  }
  return { ids: [...new Set(ids)], unresolved }
}

export function abortTask(taskId: string) {
  // 实体模型 v2:执行置 cancelled(用运行中子任务带出的真实 userId,store 按 user 过滤)
  const runningForOwner = getRunningSubtasksForTask(taskId)[0]
  if (runningForOwner?.userId) safeUpdateTask(runningForOwner.userId, taskId, { state: 'cancelled' })
  // 取消不走小弟的正常完成流程,得主动收尾两件事,否则前端和 DB 都留残影:
  //  ① 给前端补发结束事件 —— 否则 MonitorPanel 里那条 running 会一直挂到页面刷新。
  //  ② 把运行中子任务标记 cancelled —— cancel_task 只改了任务表,子任务会永远停在 running。
  // 用 failed + error='已取消'(前端对非 running 一视同仁:立即结束态、30s 后淡出),
  // 避免为取消新增一套状态枚举;子任务侧则落 'cancelled' 语义。
  for (const st of getRunningSubtasksForTask(taskId)) {
    broadcast('subtask', JSON.stringify(buildSubtaskEvent({
      subtaskId: st.subtaskId, taskId,
      agentName: st.agentName, agentType: st.agentType,
      taskName: st.description.slice(0, 60),
      status: 'failed', turnCount: 0,
      startedAt: st.startedAt, error: '已取消',
    })), st.userId)
    // fire-and-forget:不阻塞取消,更新失败也不影响 abort(DB 偶发失败可容忍)
    updateSubTask(st.userId, taskId, st.subtaskId, { status: 'cancelled', error: '已取消' }).catch(() => {})
    // ③ 立即从内存 registry 摘除 —— 否则会滞留到 executeSubTask 的 finally(要等 SDK abort
    //    冒泡返回,有延迟)。窗口期内切 tab / 重挂 MonitorPanel 会 fetch /api/agents 读到这条
    //    残影,把已取消的任务又渲染成"执行中"。finally 里的 unregister 幂等,留作兜底。
    unregisterRunningTask(st.subtaskId)
  }
  const controller = taskAbortControllers.get(taskId)
  if (controller) {
    controller.abort()
    taskAbortControllers.delete(taskId)
  }
}

function getOrCreateAbortController(taskId: string): AbortController {
  let controller = taskAbortControllers.get(taskId)
  if (!controller) {
    controller = new AbortController()
    taskAbortControllers.set(taskId, controller)
  }
  return controller
}

onShutdown(() => {
  for (const [id, controller] of taskAbortControllers) {
    controller.abort()
  }
  taskAbortControllers.clear()
})

export function parseAction(text: string): ActionResponse | null {
  const fenced = text.match(/```(?:json)?\s*\n?([\s\S]*?)```/)
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim())
    } catch {}
  }

  const braceMatch = text.match(/\{[\s\S]*"action"\s*:\s*"[\s\S]*\}/)
  if (braceMatch) {
    try {
      return JSON.parse(braceMatch[0].trim())
    } catch {}
  }

  return null
}

/**
 * Claude Code 终端执行器(cmux):不开 worker 进程,把指令送进 cmux 终端会话,
 * 挂起等 report_execution 机械回报(resolveExternalSubtask 解开)。超时/取消由登记层负责。
 * 完成回报的文本会走正常 handleSubTaskComplete → 复盘汇报链路,和内置小弟殊途同归。
 */
/**
 * 群绑定的账本:执行单一落地就把这条 CC 会话登记成它的会话绑定。
 * 这样群里的后续消息走透传桥(session-bridge),而不是旧订阅反复重开终端。
 */
async function bindSessionToGroupLedger(userId: string, taskId: string, session: {
  sessionId: string
  workspaceId?: string
  workspaceRef?: string
  surfaceId?: string
  surfaceRef?: string
  workdir?: string
  name?: string
}): Promise<void> {
  try {
    const ledger = await findLedgerByJarvisTask(userId, taskId)
    if (!ledger?.bindings?.group) return
    if (ledger.bindings.session?.sessionId === session.sessionId) return
    await bindLedgerSession(userId, ledger.id, {
      sessionId: session.sessionId,
      ...(session.workspaceId ? { workspaceId: session.workspaceId } : {}),
      ...(session.workspaceRef ? { workspaceRef: session.workspaceRef } : {}),
      ...(session.surfaceId ? { surfaceId: session.surfaceId } : {}),
      ...(session.surfaceRef ? { surfaceRef: session.surfaceRef } : {}),
      ...(session.workdir ? { workdir: session.workdir } : {}),
      ...(session.name ? { name: session.name } : {}),
    })
    console.log(`[ledger] 群绑定账本 ${ledger.id} 自动登记会话 ${session.sessionId.slice(0, 8)}`)
  } catch (err) {
    console.log(`[ledger] 自动登记会话失败(不阻塞): ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function executeViaCmux(userId: string, taskId: string, subtaskId: string, description: string, assignee: string, signal: AbortSignal, cwd?: string, resumeSubtaskId?: string): Promise<string> {
  // 续会话:resumeSubtaskId 指向的历史 Claude Code 单 → 用它落盘的会话 id 和目录 --resume
  const resumeBinding = resumeSubtaskId ? await getClaudeSession(userId, resumeSubtaskId) : null
  const effectiveCwd = cwd ?? resumeBinding?.workdir
  // 代码类任务必须有真实工作目录。以前空 cwd 会静默落到通用工作区 —— 小弟在一片空地上开工,
  // 连去哪个仓库都不知道(真实事故:排查单派出去,子任务 cwd 为空,执行方无从下手)。
  const safeCwd = sanitizeCwd(effectiveCwd)
  if (!safeCwd) {
    throw new Error('派单被拒:Claude Code 执行需要有效的工作目录(cwd)。请确认仓库的绝对路径(或已存在的父目录)后再派。')
  }
  const parentTask = await getTask(userId, taskId)
  // 工作区名用子任务标题,别用描述 —— 描述常以"见主任务描述…"开头,终端列表里看不出干啥。
  const subtaskName = parentTask?.subtasks.find(st => st.id === subtaskId)?.name?.trim()
  const dispatchDescription = buildDispatchDescription(parentTask?.description, description)
  const startedAtMs = Date.now()
  updateSubTask(userId, taskId, subtaskId, { status: 'running', progress: '派发到 cmux Claude Code 终端…' }).catch(() => {})
  registerRunningTask(userId, taskId, subtaskId, 'claude-code', description, 'adhoc', `ClaudeCode·${assignee}`)
  broadcast('subtask', JSON.stringify(buildSubtaskEvent({
    subtaskId, taskId, agentName: `ClaudeCode·${assignee}`, agentType: 'adhoc',
    executor: 'claude-code',
    taskName: description.slice(0, 60), status: 'running', turnCount: 0, startedAt: startedAtMs,
  })), userId)
  try {
    // 续会话优先走"投进还活着的原终端":Claude Code 会话是独占的,原会话还开着时
    // 再 --resume 开第二个终端会秒退(真实事故:2.4 秒退出、零模型调用)。
    // 探活按**会话 id**做:同一会话可能被登记到多个 workspace,任一还活着就用它。
    const liveResume = resumeBinding?.sessionId
      ? await findLiveWorkspaceForSession(userId, resumeBinding.sessionId)
      : null
    const result = await new Promise<string>((resolve, reject) => {
      const startFresh = () => {
        dispatchToCmux({
          sessionName: subtaskName || parentTask?.name || description.slice(0, 40) || subtaskId,
          cwd: safeCwd,
          subtaskId,
          taskDescription: dispatchDescription,
          parentDescription: parentTask?.description,
          ...(resumeBinding?.sessionId ? { resumeSessionId: resumeBinding.sessionId } : {}),
        }).then(res => {
        broadcast('progress', resumeBinding?.sessionId
          ? `🖥️ 已恢复原 Claude Code 会话「${res.workspaceName}」(接着上次的上下文干)`
          : `🖥️ 已在 cmux 开出 Claude Code 终端「${res.workspaceName}」(无人值守:${res.dangerousMode ? '开' : '关'}),完成会经 report_execution 回报`, userId)
        registerExternalExecutor({
          userId, taskId, subtaskId,
          workdir: safeCwd,
          workspaceRef: res.workspaceRef,
          workspaceId: res.workspaceId,
          surfaceRef: res.surfaceRef,
          surfaceId: res.surfaceId,
          claudeSessionId: res.claudeSessionId,
          resolve, reject,
        }, signal)
        // 执行现场写回执行单(统一句柄,续跑/跳转都靠它)
        safeUpdateTask(userId, taskId, {
          state: 'running',
          sessionRef: {
            kind: 'claude-code',
            claudeSessionId: res.claudeSessionId,
            ...(res.workspaceId ? { workspaceId: res.workspaceId } : {}),
            ...(res.surfaceId ? { surfaceId: res.surfaceId } : {}),
            workdir: safeCwd,
          },
        })
        // 会话身份落盘:任务结束后还能跳转 / 续会话(进程重启也不丢)
        void saveClaudeSession({
          subtaskId, taskId, userId,
          sessionId: res.claudeSessionId,
          workspaceRef: res.workspaceRef,
          workspaceId: res.workspaceId,
          surfaceRef: res.surfaceRef,
          surfaceId: res.surfaceId,
          workdir: safeCwd,
          name: res.workspaceName,
        })
        void bindSessionToGroupLedger(userId, taskId, {
          sessionId: res.claudeSessionId,
          workspaceId: res.workspaceId,
          workspaceRef: res.workspaceRef,
          surfaceId: res.surfaceId,
          surfaceRef: res.surfaceRef,
          workdir: safeCwd,
          name: res.workspaceName,
        })
        // 账本认领同步终端定位:卡片上立刻能看到「→ 终端」,不用等 Claude Code 认领
        void bindClaimTerminal(userId, taskId, {
          subtaskId, workdir: safeCwd, claudeSessionId: res.claudeSessionId,
          ...(res.workspaceRef ? { workspaceRef: res.workspaceRef } : {}),
          ...(res.workspaceId ? { workspaceId: res.workspaceId } : {}),
          ...(res.surfaceRef ? { surfaceRef: res.surfaceRef } : {}),
          ...(res.surfaceId ? { surfaceId: res.surfaceId } : {}),
        }).catch(() => {})
        }).catch(reject)
      }

      // 续单优先投原终端;投不进去就改用 --resume 重开(不再直接判失败)
      if (liveResume && resumeBinding) {
        updateSubTask(userId, taskId, subtaskId, { progress: '续单投递到原终端…' }).catch(() => {})
        broadcast('subtask', JSON.stringify(buildSubtaskEvent({
          subtaskId, taskId, agentName: `ClaudeCode·${assignee}`, agentType: 'adhoc',
          executor: 'claude-code',
          taskName: description.slice(0, 60), status: 'running', turnCount: 0, startedAt: startedAtMs,
        })), userId)
        const fallbackToResume = (why: string) => {
          console.log(`[events] 续单投递失败(${why}),改用 --resume 重开终端`)
          startFresh()
        }
        void sendToStoredSession(liveResume, buildPasteInstruction(subtaskId, dispatchDescription))
          .then(sent => {
            if (!sent) { fallbackToResume('原终端不可用'); return }
            broadcast('progress', `🖥️ 原 Claude Code 会话还开着,续单已投进终端「${resumeBinding.name ?? resumeBinding.sessionId.slice(0, 8)}」`, userId)
            registerExternalExecutor({
              userId, taskId, subtaskId,
              workdir: safeCwd,
              workspaceRef: liveResume.workspaceRef,
              workspaceId: liveResume.workspaceId,
              surfaceRef: liveResume.surfaceRef,
              surfaceId: liveResume.surfaceId,
              claudeSessionId: resumeBinding.sessionId,
              resolve, reject,
            }, signal)
            void saveClaudeSession({
              subtaskId, taskId, userId,
              sessionId: resumeBinding.sessionId,
              workspaceRef: liveResume.workspaceRef,
              workspaceId: liveResume.workspaceId,
              surfaceRef: liveResume.surfaceRef,
              surfaceId: liveResume.surfaceId,
              workdir: safeCwd,
              name: resumeBinding.name,
            })
            void bindSessionToGroupLedger(userId, taskId, {
              sessionId: resumeBinding.sessionId,
              workspaceId: liveResume.workspaceId,
              workspaceRef: liveResume.workspaceRef,
              surfaceId: liveResume.surfaceId,
              surfaceRef: liveResume.surfaceRef,
              workdir: safeCwd,
              ...(resumeBinding.name ? { name: resumeBinding.name } : {}),
            })
          })
          .catch(err => fallbackToResume(err instanceof Error ? err.message : String(err)))
        return
      }
      startFresh()
    })
    return result
  } catch (err) {
    if (signal.aborted) throw new Error('任务已取消')
    throw err instanceof Error ? err : new Error(String(err))
  } finally {
    unregisterRunningTask(subtaskId)
  }
}

/** 火焰式更新任务(不阻塞主流程;单测里 updateTask 是 mock,返回 undefined 也不能炸)。 */
function safeUpdateTask(userId: string, taskId: string, patch: Parameters<typeof updateTask>[2]): void {
  try {
    const p = updateTask(userId, taskId, patch) as unknown
    if (p && typeof (p as Promise<unknown>).catch === 'function') (p as Promise<unknown>).catch(() => {})
  } catch { /* 尽力而为 */ }
}

async function executeSubTask(userId: string, taskId: string, subtaskId: string, description: string, assignee: string, signal: AbortSignal, resumeSubtaskId?: string, domain?: string, cwd?: string, skills?: string[], executor?: string): Promise<string> {
  if (signal.aborted) throw new Error('任务已取消')
  if (executor === 'claude-code') return executeViaCmux(userId, taskId, subtaskId, description, assignee, signal, cwd, resumeSubtaskId)

  const recipe = await getRecipe(userId, assignee)
  const agentId = recipe ? recipe.id : `adhoc-${subtaskId.slice(0, 6)}`

  if (recipe) {
    await incrementUsage(userId, recipe.id)
  }

  registerRunningTask(userId, taskId, subtaskId, agentId, description, recipe ? 'permanent' : 'adhoc', recipe?.name || assignee)
  const startedAtMs = Date.now()
  // 小弟只拿到子任务描述；把主任务描述一起注入，避免子任务里写“见主任务描述”但小弟看不到。
  // 这是 9b72d37a 暴露的问题：业务边界/仓库清单只存在主任务描述里，小弟实际收不到。
  const parentTask = await getTask(userId, taskId)
  const dispatchDescription = buildDispatchDescription(parentTask?.description, description)
  // 启动即广播一条 running 事件,让前端监控卡立刻出现 —— 否则第一条 subtask 事件要等
  // onProgress(小弟首个 assistant 消息)才发,而 extended thinking 的首 token 常要几十秒到
  // 几分钟,导致卡片迟迟不弹、非刷新不可见。MonitorPanel 按 subtaskId 合并,后续 onProgress
  // 只更新同一张卡的回合数/工具,不会重复。
  broadcast('subtask', JSON.stringify(buildSubtaskEvent({
    subtaskId, taskId,
    agentName: recipe?.name || assignee,
    agentType: recipe ? 'permanent' : 'adhoc',
    taskName: description.slice(0, 60),
    status: 'running',
    turnCount: 0,
    startedAt: startedAtMs,
  })), userId)
  try {
    // 续跑:上一次若是内置小弟(Pi),按它的会话文件 open;没有就新建
    let resumeSessionFile: string | undefined
    if (resumeSubtaskId) {
      try {
        const prev = await serverGet<{ taskId: string }>('local', `/api/subtask/${encodeURIComponent(resumeSubtaskId)}`)
        if (prev?.taskId) {
          const prevTask = await getTask(userId, prev.taskId)
          const ref = prevTask?.sessionRef as { kind?: string; sessionFile?: string } | undefined
          if (ref?.kind === 'worker' && ref.sessionFile) resumeSessionFile = ref.sessionFile
        }
      } catch { /* 查不到就新开 */ }
    }
    const result = await dispatchToAgent(assignee, dispatchDescription, {
      userId,
      taskId,
      subtaskId,
      domain,
      cwd,
      skills,
      signal,
      resumeSubtaskId,
      ...(resumeSessionFile ? { resumeSessionFile } : {}),
      onSessionFile: (file: string) => {
        safeUpdateTask(userId, taskId, { state: 'running', sessionRef: { kind: 'worker', sessionFile: file } })
      },
      onProgress: (progress) => {
        updateSubTask(userId, taskId, subtaskId, { progress: progress.text }).catch(() => {})
        // 同步实时进度到 registry,让前端刷新后能从 /api/agents 拿到真实回合数(而非重置为 0)
        updateRunningTaskProgress(subtaskId, progress.turnCount, progress.currentTool)
        const payload = buildSubtaskEvent({
          subtaskId, taskId,
          agentName: recipe?.name || assignee,
          agentType: recipe ? 'permanent' : 'adhoc',
          taskName: description.slice(0, 60),
          status: 'running',
          turnCount: progress.turnCount,
          currentAction: progress.currentAction,
          currentTool: progress.currentTool,
          startedAt: startedAtMs,
        })
        broadcast('subtask', JSON.stringify(payload), userId)
      },
    })
    return result
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (signal.aborted) throw new Error('任务已取消')
    return `执行失败: ${msg}`
  } finally {
    unregisterRunningTask(subtaskId)
  }
}

// 任务结算后,让 Jarvis 生成一段汇报推给 Sir。completed / failed 都要汇报 —— 全军覆没也得
// 明确告诉用户"这活儿没成、卡在哪",别静默。抽成独立函数供两处复用:正常后台跑完(executeTaskInBackground)、
// 进程重启恢复(recoverInterruptedTasks)。幂等由调用方保证(只在刚结算的任务上调一次)。
// 导出仅为单测直接覆盖其"必定落库/兜底"契约。
export async function finalizeAndReport(
  userId: string,
  taskId: string,
  opts?: { subtaskIds?: string[] },
): Promise<void> {
  const finalTask = await getTask(userId, taskId)
  if (!finalTask) return
  // 实体模型 v2:执行终态(与 status 并存)
  if (finalTask.status === 'completed' || finalTask.status === 'failed') {
    safeUpdateTask(userId, taskId, { state: finalTask.status === 'completed' ? 'done' : 'failed' })
  }
  // 只汇报已结算(completed/failed)且有内容的任务;仍在跑 / 已取消的不在这里报。
  if (finalTask.status !== 'completed' && finalTask.status !== 'failed') return
  // 执行结束 → 后台复盘(读会话文件 + git 现场,沉淀长期记忆)。失败不影响汇报。
  void import('./memory-review.js')
    .then(m => m.enqueueExecutionReview(userId, taskId))
    .catch(() => {})
  if (!finalTask.result) return

  // 任务账本回写(P2 派发闭环):结束认领 + 推进状态(完成→待联调,永不自动 done)。
  // 内部吞错,绝不阻塞汇报主流程。
  await ledgerWriteback(userId, taskId, finalTask.status)

  const failed = finalTask.status === 'failed'
  // 复用执行单时子任务会跨轮累积:汇报/产物只认本轮(传了 id 就过滤),
  // 否则每轮都会把历史轮次的 groupNote 全拼进群消息(真实事故:群里反复收到同一大段)。
  const roundSubtasks = opts?.subtaskIds?.length
    ? finalTask.subtasks.filter(st => opts.subtaskIds!.includes(st.id))
    : finalTask.subtasks
  broadcast('progress', failed ? `任务未能完成,正在为您说明情况...` : `正在为您整理汇报...`, userId)

  // 确定性挑成品预览:汇总本轮子任务写过的文件,代码层面挑主成品,
  // 不靠 LLM 主动调 render_preview(它会偷懒/幻觉"已推送预览"却没真调)
  const producedFiles = roundSubtasks.flatMap(st => takeWrittenFiles(st.id))
  const autoArtifact = buildPreviewFromFiles(producedFiles)

  const previewNote = autoArtifact
    ? `\n\n【已自动预览】团队产出的成品「${autoArtifact.title}」已推送到右侧预览面板,汇报时可以自然提一句"已在右侧预览"。`
    : ''

  // 任务收尾检查：小弟是否还有未读的中途修正。有就必须在汇报里说明，
  // 不能让 Sir 以为所有指令都执行了（9b72d37a 的 one-workbench 修正就是这样丢的）。
  const unreadCorrections = roundSubtasks.flatMap(st => {
    const messages = [...bus.peekInbox(st.id), ...bus.peekOfflineInbox(st.id)]
    return messages.map(m => {
      const text = m.parts.find(p => p.kind === 'text')?.text ?? ''
      return `${st.name}: ${text.slice(0, 300)}`
    })
  })
  const unreadNote = unreadCorrections.length > 0
    ? `\n\n【未读修正】以下子任务完成时仍有未读消息，可能没有被执行。汇报时必须明确告诉 Sir，不要包装成已完成：\n${unreadCorrections.map(t => `- ${t}`).join('\n')}`
    : ''

  // 主动推荐转正:本次任务涉及的领域里,若有临时工累计达线(≥3 次且未转正),
  // 把推荐指令拼进汇报 prompt —— Jarvis 汇报完顺口提一句,不用 Sir 开口问。
  // 只看本任务干过的 domain(刚干完活、顺势推荐的自然时机),不翻无关历史候选。
  // 全军覆没(failed)时不推荐转正 —— 没干成就别顺带请功。
  const promoteNote = failed ? '' : await buildPromoteNote(userId, finalTask.subtasks).catch(() => '')

  // 京ME 来源(早一点算出来:下面的"直发群"分支也要用)
  const origin = await resolveTaskOrigin(userId, taskId)
  const canSyncJdme = !!origin && (origin.channel !== 'xingyun' || origin.kind === 'group')

  // ── 执行者自带群消息 → 原样转发,不再让 LLM 重写 ──
  // 执行者最清楚自己干了什么;重写一次既多花一次调用,又会把原话转述失真。
  // Jarvis 保留的是"出口控制 + 失败兜底":成功才直发,失败/没写仍走下面的 LLM 汇报。
  const directNotes = failed
    ? []
    : (await Promise.all(roundSubtasks.map(st => getGroupNote(userId, st.id).catch(() => null))))
      .map(n => (n ?? '').trim()).filter(Boolean) as string[]
  if (directNotes.length > 0) {
    const text = directNotes.join('\n\n')
    console.log(`[perf] report direct(groupNote) task=${taskId} notes=${directNotes.length}`)
    if (origin && canSyncJdme) {
      try {
        const ok = await sendJdMe(origin.kind, origin.chatId, `【任务完成】「${finalTask.name}」\n${text}`)
        if (ok) {
          console.log(`[perf] report jdme-direct task=${taskId} → 已同步到${origin.kind === 'group' ? '群' : '私聊'}「${origin.chatName}」`)
        } else {
          await flagGroupNotSent(userId, finalTask.name, '京ME 事件源未启用(无凭证),消息发不出去', finalTask.ticketKey)
        }
      } catch (err) {
        await flagGroupNotSent(userId, finalTask.name, `京ME 发送失败:${err instanceof Error ? err.message : String(err)}`, finalTask.ticketKey)
      }
    } else {
      // 执行者写了群消息,但我们不知道往哪个群发 —— 必须说清楚,不能悄悄只进网页
      await flagGroupNotSent(userId, finalTask.name, '找不到来源聊天(没有来源登记,也没有订阅记录)', finalTask.ticketKey)
    }
    // 网页对话流同样落一条(顺便进 Jarvis 的记忆,下次对话看得到)
    await deliverReport(userId, taskId, finalTask, false, text, autoArtifact)
    if (origin) await clearTaskOrigin(userId, taskId).catch(() => {})
    return
  }

  const intro = failed
    ? `你刚安排的任务「${finalTask.name}」没能顺利完成 —— 团队部分或全部环节失败/中断了。以下是各环节的原始情况(含失败原因):`
    : `你刚刚完成了任务「${finalTask.name}」。以下是团队交回的原始结果:`
  const extraReq = failed
    ? `- 如实说明哪些环节没成、卡在哪,别粉饰;能补救就给下一步建议\n`
    : ''

  let reportPrompt = `你是 Jarvis，一个有幽默感的私人管家。称呼用户为 Sir。\n` +
    `${intro}\n\n${finalTask.result}\n\n` +
    `请向 Sir 汇报结果。要求：\n` +
    `- 直接输出汇报内容，不要输出 JSON\n` +
    `- 短!先一句结论(办成了/没办成+卡在哪),再最多 3-5 行关键细节;超过就砍,细节等 Sir 问\n` +
    `- 不用列表/表格/小标题堆结构,两三句自然段说完\n` +
    extraReq +
    `- 语气像管家顺口一提,不是写文档;俏皮话至多一句\n` +
    `- Sir 想要细节会自己追问,到时再展开${previewNote}${unreadNote}${promoteNote}`

  // 京ME 同步短讯:这个任务若是从京ME 群/私聊派来的,完成情况要同步回那个聊天。
  // 行云卡来源默认不回京ME(P5);但批准后自动拉了对接口群时,群就是协作信道
  // (开场白承诺了"进展都在这个群里同步"),完成汇报要同步回群 —— 对齐 task-hud。
  // 同一次 LLM 调用顺带产出(标记分隔,解析出来),失败不影响主汇报。
  if (origin && canSyncJdme) {
    reportPrompt += `\n\n【额外任务】这个任务是从京ME ${origin.kind === 'group' ? `群「${origin.chatName}」` : `私聊「${origin.chatName}」`}里派下来的，群里的人还在等结果。` +
      `请在汇报正文之后，另起一行输出分隔标记 =====JDME===== ，然后写一条直接发到该${origin.kind === 'group' ? '群' : '私聊'}的同步短讯：\n` +
      `- 3 行以内,说清:办没办成 + 关键结果一句话\n` +
      `- 不要 markdown 符号(群里显示不了),不要"详细版"字样,细节等对方追问\n` +
      `- 如果任务失败,如实说卡在哪,给下一步一句话建议`
  }

  // 汇报的 LLM 调用套超时 + 可中断。背景:任务结算瞬间常有多个 claude 并发 spawn(小弟结尾的
  // message_jarvis 回复 + 这条汇报),实测出现过汇报 rawLlmCall 起了头就永不返回、日志冻结数小时。
  // 若不设超时:① withBrainLock 的 .finally(resolve) 永不执行 → 该 user 的脑锁被永久占死 → 之后
  // 所有汇报(含重启恢复那条路)全部死锁;② 用户永远等不到汇报。超时 abort 让 SDK 的 for-await 结束
  // → rawLlmCall 返回/抛 → 锁一定释放。REPORT 独立日志,方便下次定位(这次就是因无独立日志靠通用 perf 行反推)。
  const REPORT_TIMEOUT_MS = 120_000
  console.log(`[perf] report start, task=${taskId} status=${finalTask.status}`)
  let summary = ''
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), REPORT_TIMEOUT_MS)
  try {
    summary = await withBrainLock(userId, () => rawLlmCall(userId, reportPrompt, '请汇报', undefined, undefined, ac))
  } catch (err) {
    // 超时/spawn 失败/流早结束都吞掉走兜底 —— 绝不让汇报这一步把整个任务收尾流程带崩(否则会冒泡到
    // executeTaskInBackground 的外层 catch,那里只 broadcast SSE-only 的 task-error、不落库 → 静默)。
    console.log(`[perf] report LLM failed/timeout, fallback to raw result: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    clearTimeout(timer)
  }

  // 兜底:LLM 空/失败也必定有内容发出。退回 finalTask.result(已聚合各子任务产出,Fix A 保证非空),
  // 并点明"自动汇报生成失败" —— 宁可给原始结果,也绝不静默。
  const report = summary.trim()
    || `Sir，任务「${finalTask.name}」已${failed ? '结束（部分环节未成）' : '完成'}。自动汇报这步没生成出来，先把团队交回的原始结果原样给您：\n\n${finalTask.result}${unreadNote}`
  console.log(`[perf] report done, task=${taskId} llm=${summary.trim() ? 'ok' : 'fallback'} len=${report.length}`)

  // 发回来源聊天:优先用 LLM 写的那段短讯(=====JDME===== 之后);
  // **它忘了写也必须发**(真实事故:失败任务群里一条都没收到)—— 代码兜底发一句,
  // 绝不让"群里没人说话"这种事再发生。
  if (origin && canSyncJdme) {
    const [mainReport, ...rest] = report.split('=====JDME=====')
    let jdmeNote = rest.join('').split('=====JDME=====')[0].trim()
    if (!jdmeNote) {
      jdmeNote = failed
        ? `任务没能顺利完成,卡在处理环节;详细情况我已在网页里说清。`
        : `已经办完:${mainReport.trim().slice(0, 150)}`
      console.log(`[perf] report jdme-sync task=${taskId} LLM 未给短讯,走代码兜底`)
    }
    try {
      const ok = await sendJdMe(origin.kind, origin.chatId, `【${failed ? '任务未成' : '任务完成'}】「${finalTask.name}」\n${jdmeNote}`)
      if (ok) console.log(`[perf] report jdme-sync task=${taskId} → 已同步到${origin.kind === 'group' ? '群' : '私聊'}「${origin.chatName}」`)
      else await flagGroupNotSent(userId, finalTask.name, '京ME 事件源未启用(无凭证)', finalTask.ticketKey)
    } catch (err) {
      await flagGroupNotSent(userId, finalTask.name, `京ME 发送失败:${err instanceof Error ? err.message : String(err)}`)
    }
    // 网页汇报只留正文,不展示内部短讯
    await deliverReport(userId, taskId, finalTask, failed, mainReport.trim() || report, autoArtifact)
    await clearTaskOrigin(userId, taskId).catch(() => {})
    return
  }
  await deliverReport(userId, taskId, finalTask, failed, report, autoArtifact)
  if (origin) await clearTaskOrigin(userId, taskId).catch(() => {})
}

/**
 * 汇报该回哪个聊天:先看任务来源登记;登记被清了就退回**订阅记录**
 * (续单/派生任务没有登记时,这条兜底能让结果照样回群 —— 真实事故:续单完成只进了网页)。
 */
async function resolveTaskOrigin(userId: string, taskId: string): Promise<TaskOrigin | null> {
  const direct = await getTaskOrigin(userId, taskId).catch(() => null)
  if (direct) return direct
  try {
    const items = await docList<{ threadKey?: string; taskId?: string; chatId?: string; chatName?: string; sender?: string }>(
      userId, 'subscription', '', 200,
    )
    const hit = items.map(i => i.data).find(d => d.taskId === taskId && d.chatId)
    if (hit?.chatId) {
      const kind = String(hit.threadKey ?? '').startsWith('jdsme:dm:') ? 'dm' : 'group'
      return { kind, chatId: hit.chatId, chatName: hit.chatName ?? hit.chatId, ticketKey: hit.threadKey }
    }
  } catch { /* 读不到就当没有 */ }
  return null
}

/**
 * "本该回群但没回成"必须留痕:在网页对话流里明确写一条,别让 Sir 以为群里收到了。
 * 覆盖三种情况:找不到来源聊天 / 京ME 未启用 / 发送抛错。
 */
async function flagGroupNotSent(userId: string, taskName: string, reason: string, ticketKey?: string): Promise<void> {
  const text = `[未回群]「${taskName}」的结果没能发回来源聊天:${reason}`
  console.log(`[report] ${text}`)
  broadcast('progress', `⚠️ ${text}`, userId)
  const { addToBuffer } = await import('./conversation.js')
  await addToBuffer(userId, 'jarvis', text, undefined, undefined, {
    ...(ticketKey ? { ticketKey } : {}),
    meta: { taskName, kind: 'report_not_sent' },
  }).catch(() => {})
}

/** 汇报落库 + SSE(原 finalizeAndReport 尾段抽出;artifact 逻辑不变)。 */
async function deliverReport(
  userId: string,
  taskId: string,
  finalTask: Task,
  failed: boolean,
  report: string,
  autoArtifact: PendingArtifact | null,
): Promise<void> {

  // 落库是唯一持久化路径(broadcast 仅 SSE、页面不在就丢)。整段保护:任一步抛也要保证 addToBuffer 执行到,
  // 只要走进 finalizeAndReport,聊天里必有一条 jarvis 汇报。
  try {
    // 优先用确定性挑出的成品;若无,兜底看 LLM 是否手动 render_preview 过
    const artifact = autoArtifact || consumeArtifact(userId)
    const artifactId = artifact ? await saveArtifact(userId, artifact, taskId).catch(() => undefined) : undefined
    broadcast('response', report, userId, 'task-report')
    if (artifact) broadcast('artifact', JSON.stringify(artifact), userId, 'task-report')
    await addToBuffer(userId, 'jarvis', report, artifactId, undefined, {
      ...(finalTask.ticketKey ? { ticketKey: finalTask.ticketKey } : {}),
      meta: { taskId, kind: 'report' },
    })
  } catch (err) {
    // 连 artifact/broadcast 都抛了也别放弃落库 —— 最后再兜一次纯文本汇报进库。
    console.log(`[perf] report persist failed, retry addToBuffer text-only: ${err instanceof Error ? err.message : String(err)}`)
    await addToBuffer(userId, 'jarvis', report, undefined, undefined, {
      ...(finalTask.ticketKey ? { ticketKey: finalTask.ticketKey } : {}),
      meta: { taskId, kind: 'report' },
    }).catch(() => {})
  }
}

// ── 进程重启恢复 ──
// 汇报逻辑整个长在 executeTaskInBackground 的内存循环里,进程一重启(热重载/手动重启)循环直接
// 死掉:小弟哪怕真干完了,checkTaskCompletion + 汇报也永不执行,任务永远停在 executing。旧行为
// 是下次请求进来 cleanupStaleTasks 把它盲判 cancelled —— 静默、还把已完成的活儿当取消。
//
// 这里在进程启动时先扫一遍该用户"卡在 executing/planning"的任务,分两种收场:
//   ① 子任务已全终态(小弟真跑完了,只是没人结算)→ checkTaskCompletion 结算 + finalizeAndReport 补汇报。
//   ② 还有子任务在 running/pending(真被打断)→ cleanupStaleTasks 落 cancelled,并明确告诉 Sir 中断了。
// 必须跑在 cleanupStaleTasks(auth middleware 首次请求触发)之前,否则任务已被盲改成 cancelled、无从区分。
const recoveredUsers = new Set<string>()
const NON_TERMINAL_SUBTASK = ['pending', 'running', 'input-required']

export async function recoverInterruptedTasks(userId: string): Promise<void> {
  if (recoveredUsers.has(userId)) return
  recoveredUsers.add(userId)
  try {
    const active = await getActiveTasks(userId)  // status NOT IN (completed/failed/cancelled)
    const stuck = active.filter(t => (t.status === 'executing' || t.status === 'planning') && t.subtasks.length > 0)

    // ── 失联对账(重启后内存登记全空)──
    // running 的 Claude Code 单:终端还活着就继续等它回报(它可能干得正欢);
    // 终端已经不在了 → 判失联失败。以前不判,它会永远卡在 running(真实事故)。
    let lost = 0
    for (const t of stuck) {
      for (const st of t.subtasks) {
        if (st.status !== 'running' || st.executor !== 'claude-code') continue
        const binding = await getClaudeSession(userId, st.id).catch(() => null)
        const live = binding?.sessionId
          ? await findLiveWorkspaceForSession(userId, binding.sessionId).catch(() => null)
          : null
        if (live) continue
        await updateSubTask(userId, t.id, st.id, {
          status: 'failed',
          error: '失联:服务重启后找不到该 Claude Code 会话,也没等到回报',
        }).catch(() => {})
        lost++
      }
    }
    if (lost > 0) {
      broadcast('response',
        `Sir，服务重启后有 ${lost} 个 Claude Code 执行单失联(终端不在了、也没有回报),已标记失败。需要的话我重新派。`,
        userId, 'task-error')
    }
    // 对账改过子任务状态,重新取一遍再判断"有没有在跑的"
    const stuckNow = lost > 0
      ? (await getActiveTasks(userId)).filter(t => (t.status === 'executing' || t.status === 'planning') && t.subtasks.length > 0)
      : stuck

    let interrupted = 0
    for (const t of stuckNow) {
      const anyLive = t.subtasks.some(st => NON_TERMINAL_SUBTASK.includes(st.status))
      if (anyLive) {
        // 真被打断:小弟进程已随主进程一起没了,活儿续不上。计数,稍后由 cleanupStaleTasks 统一落 cancelled。
        interrupted++
        continue
      }
      // 小弟已全部跑完(completed/failed/cancelled),只是上次没人结算 → 现在补上 + 补汇报。
      const settled = await checkTaskCompletion(userId, t.id).catch(() => false)
      const latest = [...t.subtasks].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))).at(-1)
      if (settled) await finalizeAndReport(userId, t.id, latest ? { subtaskIds: [latest.id] } : undefined).catch(() => {})
    }

    // 兜底清理:落下的被打断任务(executing/planning→cancelled、running/pending 子任务→cancelled)统一由它收拾。
    // 恒调 —— 保持旧 cleanupStaleTasks 的全部安全网语义(如"planning 且无子任务"的半截任务);已被上面
    // 结算成 completed/failed 的任务是终态,cleanupStaleTasks 只碰非终态,不会误伤。
    await cleanupStaleTasks(userId).catch(() => {})

    if (interrupted > 0) {
      broadcast('response',
        `Sir，服务刚重启过，有 ${interrupted} 个正在执行的任务被中断了,已标记取消。需要的话我可以重新安排。`,
        userId, 'task-error')
    }
  } catch {
    // 恢复是尽力而为,拉不到任务 / DB 抖动都不该阻塞启动。兜底退回旧行为。
    await cleanupStaleTasks(userId).catch(() => {})
  }
}

/** 外部执行者(Claude Code 终端)的进度心跳:记进子任务 progress,不影响挂起状态。 */
export function noteExternalProgress(subtaskId: string, note: string): boolean {
  const hit = getPendingExternal(subtaskId)
  if (!hit) return false
  touchExternalActivity(subtaskId)
  updateSubTask(hit.userId, hit.taskId, subtaskId, { progress: `Claude Code:${note}`.slice(0, 200) }).catch(() => {})
  return true
}

/**
 * 迟到回报兜底(服务重启后内存登记已清):若子任务仍是 running 的 claude-code 执行单,
 * 直接落库结算并走任务收尾链路(checkTaskCompletion → finalizeAndReport → 账本回写)。
 * 返回 false = 子任务不存在/不在 running/不是 claude-code 执行单。
 */
export async function settleExternalSubtask(subtaskId: string, status: 'completed' | 'failed', result: string): Promise<boolean> {
  try {
    const st = await serverGet<{ id: string; taskId: string; userId: string; status: string; executor?: string; error?: string }>('local', `/api/subtask/${encodeURIComponent(subtaskId)}`)
    if (!st || st.executor !== 'claude-code') return false
    // 正常路径:子任务仍 running(进程内登记丢了,比如服务重启)。
    // 例外:历史上被"30 分钟未回报"误判成 failed 的单子,允许真回报翻案 ——
    // 那条判死逻辑已删除(见 cmux-executor 顶部注释),这里只为把当年丢的结果捞回来。
    const legacyTimeoutFailed = st.status === 'failed' && /分钟未回报 report_execution/.test(String(st.error ?? ''))
    if (st.status !== 'running' && !legacyTimeoutFailed) return false
    if (status === 'completed') {
      await updateSubTask(st.userId, st.taskId, subtaskId, { status: 'completed', result: `(Claude Code 终端执行)\n${result}`, error: '' })
    } else {
      await updateSubTask(st.userId, st.taskId, subtaskId, { status: 'failed', error: result })
    }
    broadcast('progress', status === 'completed'
      ? `🖥️ Claude Code 终端迟到的回报已结算:${result.slice(0, 80)}`
      : `🖥️ Claude Code 终端汇报失败:${result.slice(0, 80)}`, st.userId)
    const settled = await checkTaskCompletion(st.userId, st.taskId).catch(() => false)
    if (settled) await finalizeAndReport(st.userId, st.taskId, { subtaskIds: [subtaskId] }).catch(() => {})
    return true
  } catch (err) {
    console.log(`[cmux] 迟到回报结算失败(不阻塞): ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

/**
 * 中途回群:执行者在 progress 里带了 groupNote(比如群里问「咋样了」),立刻转发到来源聊天。
 * 以前只有"任务完成"才会往群里说话,中途的追问在终端里答完就没了 —— 群里人看到的是没人理。
 */
export async function forwardSubtaskNoteToOrigin(subtaskId: string, note: string): Promise<boolean> {
  const text = String(note ?? '').trim()
  if (!text) return false
  let ownerId = ''       // catch 里也要用(留痕需要 userId)
  try {
    const pending = getPendingExternal(subtaskId)
    let userId = pending?.userId
    let taskId = pending?.taskId
    if (!userId || !taskId) {
      const st = await serverGet<{ taskId: string; userId: string }>('local', `/api/subtask/${encodeURIComponent(subtaskId)}`)
      userId = st?.userId
      taskId = st?.taskId
    }
    if (!userId || !taskId) return false
    ownerId = userId
    const origin = await getTaskOrigin(userId, taskId).catch(() => null)
    if (!origin) {
      await flagGroupNotSent(userId, '进展同步', '找不到来源聊天(没有来源登记)')
      return false
    }
    if (origin.channel === 'xingyun' && origin.kind !== 'group') return false
    const ok = await sendJdMe(origin.kind, origin.chatId, `【进展】${text}`)
    if (!ok) {
      await flagGroupNotSent(userId, '进展同步', '京ME 事件源未启用(无凭证)')
      return false
    }
    // 回群的话也进记忆:下次对话 Jarvis 知道群里已经同步过什么
    const { addToBuffer } = await import('./conversation.js')
    await addToBuffer(userId, 'jarvis', `[已回群·进展]${text}`.slice(0, 4000), undefined, undefined, {
      ticketKey: origin.ticketKey ?? `jdsme:${origin.kind}:${origin.chatId}`,
      meta: { taskId, subtaskId, kind: 'progress' },
    }).catch(() => {})
    console.log(`[report] 中途回群 subtask=${subtaskId.slice(0, 6)} → ${origin.kind === 'group' ? '群' : '私聊'}「${origin.chatName}」`)
    return true
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.log(`[report] 中途回群失败(不阻塞): ${msg}`)
    if (ownerId) await flagGroupNotSent(ownerId, '进展同步', `发送失败:${msg}`)
    return false
  }
}
/**
 * 群追问续单(确定性,不经 brain):订阅的任务已经没有在跑的子任务,但它有 Claude Code 会话登记
 * → 建一个「续」任务,带 resumeSubtaskId 派一个 Claude Code 子任务。
 * 执行层会判断:原终端还开着就直接投进去,没了才 --resume 重开。
 *
 * 为什么不让 brain 决定:真实事故里 Jarvis 看到"子任务已结束"就改用内置小弟,
 * 或者新开一个会话,原上下文全丢。续不续不该靠模型临场判断。
 */
export async function continueViaClaudeSession(userId: string, taskId: string, text: string, origin?: TaskOrigin): Promise<boolean> {
  try {
    const task = await getTask(userId, taskId)
    if (!task) return false
    const binding = await findClaudeSessionByTask(userId, taskId)
    if (!binding) return false
    // 复用同一个执行单:追问是"同一件工作的下一次执行",不该每问一句就在任务列表里
    // 长出一条「（续）」——真实事故:一个群聊下来列表里出现了 (续)×6。
    // 同 workItemId 下取最近一条执行单,追加一个子任务重跑;任务行不增。
    const workItemId = task.workItemId
      ?? (await findLedgerByJarvisTask(userId, taskId).catch(() => null))?.id
    let target = task
    if (workItemId) {
      const siblings = (await listTasks(userId).catch(() => [] as typeof task[]))
        .filter(t => t.workItemId === workItemId)
      if (siblings.length > 0) {
        target = siblings.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0]
      }
    }
    await updateTask(userId, target.id, { status: 'planning', state: 'starting' })
    // 续单也要继承来源:否则它完成时不知道往哪个群回(真实事故:续单结果只进了网页,群里没收到)
    if (origin) {
      await setTaskOrigin(userId, target.id, origin).catch(() => {})
      const { subscribeTask } = await import('../a2a/threads.js')
      await subscribeTask(userId, target.id, origin).catch(() => {})
    }
    // 这条追问同样是"没经过我"的往来,补进记忆,别让 Jarvis 事后失忆
    const { addToBuffer } = await import('./conversation.js')
    await addToBuffer(userId, 'user', `[直通·未经过我]${text}`.slice(0, 4000), undefined, undefined, {
      ticketKey: target.ticketKey ?? origin?.ticketKey ?? 'local:web',
      meta: { taskId: target.id, kind: 'direct_continue' },
    }).catch(() => {})
    executeTaskInBackground(userId, target.id, [{
      name: '续单',
      description: text,
      assignee: 'Claude Code',
      domain: 'claude-code',
      executor: 'claude-code',
      resumeSubtaskId: binding.subtaskId,
      ...(binding.workdir ? { cwd: binding.workdir } : {}),
    }])
    broadcast('progress', `↩️ 群追问已接到原 Claude Code 会话(${binding.sessionId.slice(0, 8)}),复用执行单 ${target.id.slice(0, 6)}`, userId)
    console.log(`[events] 群追问续单: ${taskId} → 复用执行单 ${target.id}(不新建), resume ${binding.subtaskId}`)
    return true
  } catch (err) {
    console.log(`[events] 群追问续单失败(回落 Router): ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

/**
 * Claude Code 认领执行现场(clone/拉分支之后调):把 workdir / 分支 / 仓库补进
 * 账本认领,加上派单时已知的 cmux workspace+surface 和 CC 会话 id。
 * 之后账本卡片能回显目录、分支,并能一键跳回终端(关了就 --resume 重开)。
 */
export async function claimExternalSubtask(
  subtaskId: string,
  input: { workdir?: string; branch?: string; repo?: string },
): Promise<{ ok: boolean; ledgerTaskId?: string; error?: string }> {
  try {
    const pending = getPendingExternal(subtaskId)
    let userId = pending?.userId
    let taskId = pending?.taskId
    if (!userId || !taskId) {
      // 服务重启后内存登记没了:按执行单 id 直查(桥接调用按 id 直查,不按 user 隔离)
      const st = await serverGet<{ taskId: string; userId: string }>('local', `/api/subtask/${encodeURIComponent(subtaskId)}`)
      userId = st?.userId
      taskId = st?.taskId
    }
    if (!userId || !taskId) return { ok: false, error: `执行单 ${subtaskId} 不存在` }

    const workdir = input.workdir?.trim()
    const branch = input.branch?.trim()
    const repo = input.repo?.trim()
    if (pending) updateExternalBinding(subtaskId, { ...(workdir ? { workdir } : {}) })
    // 落盘登记同步实际目录:后续 --resume 要用它 --cwd
    if (workdir) {
      const binding = await getClaudeSession(userId, subtaskId)
      if (binding) await saveClaudeSession({ ...binding, workdir })
    }
    const bound = await bindClaimTerminal(userId, taskId, {
      subtaskId,
      ...(workdir ? { workdir } : {}),
      ...(branch ? { branch } : {}),
      ...(repo ? { repo } : {}),
    })
    await updateSubTask(userId, taskId, subtaskId, {
      progress: `已认领:${workdir ?? '(未知目录)'}${branch ? ` @ ${branch}` : ''}`.slice(0, 200),
    }).catch(() => {})
    broadcast('progress', `📌 ${subtaskId.slice(0, 6)} 已认领${workdir ? `:${workdir}` : ''}${branch ? ` @ ${branch}` : ''}`, userId)
    return bound
      ? { ok: true, ledgerTaskId: bound.ledgerTaskId }
      : { ok: true, error: '已记录到执行单,但没有找到对应的账本认领(这单可能不是通过账本派发的)' }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * 跳到该账本任务对应的 cmux 终端。
 * workspace 还在 → 直接选中;已被关掉 → 用原 CC 会话 id --resume 重开一个终端,回写新句柄后再选中。
 */
export async function jumpExternalTerminal(
  userId: string,
  ledgerTaskId: string,
): Promise<{ ok: boolean; action: 'focused' | 'reopened' | 'missing'; detail?: string }> {
  const task = await getLedgerTask(userId, ledgerTaskId)
  if (!task) return { ok: false, action: 'missing', detail: '账本任务不存在' }
  const claim = task.claims.filter(c => !c.endedAt).at(-1) ?? task.claims.at(-1)
  // 关联了已有会话的账本条目可能还没有认领(绑定本身不派活)—— 用绑定里的终端兜底
  const bound = task.bindings?.session
  const workspaceId = claim?.workspaceId ?? bound?.workspaceId
  const workspaceRef = claim?.workspaceRef ?? bound?.workspaceRef
  const sessionId = claim?.claudeSessionId ?? bound?.sessionId
  const workdir = claim?.workdir ?? bound?.workdir

  if (workspaceId || workspaceRef) {
    const live = workspaceId ? await findLiveWorkspace(workspaceId) : null
    if (live) {
      const ok = await focusWorkspace(live.workspaceId)
      return ok
        ? { ok: true, action: 'focused' }
        : { ok: false, action: 'missing', detail: '找到了终端但切换失败(检查 cmux 是否允许自动化连接)' }
    }
  } else if (!sessionId) {
    // 既没有终端句柄,也没有会话 id:内置小弟执行的单无处可跳。
    return {
      ok: false, action: 'missing',
      detail: claim ? '认领里没有终端定位(可能是内置小弟执行的,或终端信息没登记上)' : '还没有执行记录,也没有关联终端',
    }
  }

  // 终端没了(或从未登记句柄):能 resume 就重开
  if (!sessionId) return { ok: false, action: 'missing', detail: '终端已关闭,且没有记录会话 id,无法恢复原会话' }
  if (!workdir) return { ok: false, action: 'missing', detail: '终端已关闭,且没有记录工作目录,无法恢复原会话' }
  if (!hasClaudeTranscript(sessionId)) {
    return { ok: false, action: 'missing', detail: '终端已关闭,原会话记录也已不在磁盘上,无法恢复(需要重新派单)' }
  }
  const handle = await reopenWorkspaceWithResume({
    name: task.title,
    cwd: workdir,
    sessionId,
    tag: (claim?.jarvisTaskId ?? ledgerTaskId).replace(/[^A-Za-z0-9]/g, '').slice(0, 4),
  })
  if (!handle) return { ok: false, action: 'missing', detail: '重开终端失败(检查 cmux 是否在运行)' }
  if (claim) {
    await patchClaimById(userId, ledgerTaskId, claim.claimId, {
      workspaceRef: handle.workspaceRef,
      workspaceId: handle.workspaceId,
      surfaceRef: handle.surfaceRef,
      surfaceId: handle.surfaceId,
    })
  }
  // 绑定里的终端句柄同步更新,免得下次跳转又以为终端没了
  if (bound) {
    await patchLedgerSessionTerminal(userId, ledgerTaskId, {
      workspaceRef: handle.workspaceRef,
      workspaceId: handle.workspaceId,
      surfaceRef: handle.surfaceRef,
      surfaceId: handle.surfaceId,
    }).catch(() => {})
    const binding = await getClaudeSession(userId, boundSessionKey(ledgerTaskId)).catch(() => null)
    if (binding) {
      await saveClaudeSession({
        ...binding,
        workspaceRef: handle.workspaceRef, workspaceId: handle.workspaceId,
        surfaceRef: handle.surfaceRef, surfaceId: handle.surfaceId,
      })
    }
  }
  // 落盘登记也更新新窗口句柄,免得下次跳转又以为终端没了
  if (claim?.subtaskId) {
    const binding = await getClaudeSession(userId, claim.subtaskId).catch(() => null)
    if (binding) {
      await saveClaudeSession({
        ...binding,
        workspaceRef: handle.workspaceRef, workspaceId: handle.workspaceId,
        surfaceRef: handle.surfaceRef, surfaceId: handle.surfaceId,
      })
    }
  }
  await focusWorkspace(handle.workspaceId)
  broadcast('progress', `🖥️ 已用原会话恢复终端「${task.title.slice(0, 20)}」`, userId)
  return { ok: true, action: 'reopened' }
}

/**
 * 账本任务直派(看板手动派发,选定了执行载体):不经 think,确定性建执行单并启动。
 * claude-code → 秒开 cmux 终端;worker → 内置小弟直接跑(assignee 用通用标签,不经 Jarvis 挑选)。
 * 账本认领挂接在此处完成(与 create_task 工具路径同款)。
 */
export async function dispatchLedgerTaskDirect(userId: string, ledgerTask: Pick<LedgerTask, 'id' | 'title' | 'description' | 'workdir'>, executor: 'worker' | 'claude-code' = 'claude-code'): Promise<{ taskId: string }> {
  const title = ledgerTask.title
  const description = ledgerTask.description?.trim() || ledgerTask.title
  const task = await createTask(userId, title, description, {
    workItemId: ledgerTask.id,
    ticketKey: (ledgerTask as { ticketKey?: string }).ticketKey ?? 'local:board',
    executor,
  })
  await updateTask(userId, task.id, { status: 'planning' })
  await claimLedgerTask(userId, ledgerTask.id, {
    platform: executor === 'claude-code' ? 'claudecode' : 'jarvis',
    agentName: executor === 'claude-code' ? `ClaudeCode·${title.slice(0, 30)}` : `Jarvis·${title.slice(0, 30)}`,
    workdir: ledgerTask.workdir,
    jarvisTaskId: task.id,
  }).catch(err => console.log(`[ledger] 直派挂接失败(不阻塞): ${err instanceof Error ? err.message : String(err)}`))
  executeTaskInBackground(userId, task.id, [{
    name: title,
    description,
    assignee: executor === 'claude-code' ? 'Claude Code' : '通用执行',
    domain: executor === 'claude-code' ? 'claude-code' : '通用',
    cwd: ledgerTask.workdir,
    executor,
  }])
  return { taskId: task.id }
}

export function executeTaskInBackground(userId: string, taskId: string, subtasks: Array<{ name: string; description: string; assignee?: string; resumeSubtaskId?: string; domain?: string; cwd?: string; skills?: string[]; dependsOn?: string[]; executor?: string }>) {
  ;(async () => {
    const task = await getTask(userId, taskId)
    if (!task) return
    // 每个任务独立工作空间:由程序分配,派单后绑定到任务上(不再沿用模型抄来的目录)。
    const taskWorkspace = getTaskWorkspace(userId, task.ticketKey, taskId)
    if (task.workdir !== taskWorkspace) safeUpdateTask(userId, taskId, { workdir: taskWorkspace })
    // 实体模型 v2:Execution 生命周期(与 status 并存)
    safeUpdateTask(userId, taskId, { state: 'running' })

    const controller = getOrCreateAbortController(taskId)
    const signal = controller.signal

    const resumeMap = new Map<string, string>()
    const domainMap = new Map<string, string>()
    const cwdMap = new Map<string, string>()
    const skillsMap = new Map<string, string[]>()
    const executorMap = new Map<string, string>()
    // dependsOn 解析：支持「前置子任务名」或「1-based 序号」；只能依赖前面已创建的子任务。
    const createdIds: string[] = []
    const idByKey = new Map<string, string>()
    for (let index = 0; index < subtasks.length; index++) {
      const st = subtasks[index]
      const assignee = st.assignee || 'general'
      // 防线:Jarvis 可能幻觉出不存在的 cwd(如错误用户名 /Users/hh/...)。
      // 校验后不存在的路径丢弃,广播提示,避免 spawn ENOENT 被 SDK 误包装成 libc 错误。
      const explicitCwd = sanitizeCwd(st.cwd)
      if (st.cwd && !explicitCwd) {
        broadcast('progress', `⚠️ 忽略无效 cwd "${st.cwd}"(路径不存在),改用该任务的工作空间`, userId)
      }
      // 模型抄来的目录只有当它确实是 git 仓库时才保留;其余(旧共享根/票据目录/默认目录)一律用
      // 程序给这个任务分配的工作空间。工作目录不再由模型决定。
      const explicitIsRepo = explicitCwd ? !!(await resolveRepoKey(explicitCwd).catch(() => null)) : false
      const sharedRoot = getUserWorkspace(userId)
      const { cwd: safeCwd, overridden } = resolveSubtaskCwd(
        explicitIsRepo ? explicitCwd : undefined,
        sharedRoot,
        taskWorkspace,
      )
      // Jarvis 可能把旧路径写进了任务描述:执行时同步改写,避免描述与真实 cwd 打架。
      let baseDescription = st.description
      if (overridden) {
        for (const old of new Set([sharedRoot, explicitCwd ?? ''].filter(Boolean))) {
          if (baseDescription.includes(old)) baseDescription = baseDescription.split(old).join(taskWorkspace)
        }
      }

      // 派活前带上这个仓库沉淀过的经验(只影响提示词,不改变执行参数)。
      const repoMemory = await memoryBriefForCwd(userId, safeCwd).catch(() => '')
      const subtaskDescription = repoMemory ? `${repoMemory}\n\n${baseDescription}` : baseDescription

      const depResult = resolveSubtaskDependsOn(st.dependsOn, idByKey, createdIds)
      for (const key of depResult.unresolved) {
        broadcast('progress', `⚠️ 子任务「${st.name}」依赖「${key}」无法解析(只能依赖前面的子任务),已忽略`, userId)
      }

      const sub = await addSubTask(userId, taskId, {
        name: st.name,
        description: subtaskDescription,
        assignee,
        domain: st.domain,
        cwd: safeCwd,
        dependsOn: depResult.ids.length ? depResult.ids : undefined,
        executor: st.executor,
      })
      idByKey.set(st.name, sub.id)
      idByKey.set(String(index + 1), sub.id)
      createdIds.push(sub.id)
      if (st.resumeSubtaskId) {
        resumeMap.set(sub.id, st.resumeSubtaskId)
      }
      if (st.executor) {
        executorMap.set(sub.id, st.executor)
      }
      if (st.domain) domainMap.set(sub.id, st.domain)
      if (safeCwd) cwdMap.set(sub.id, safeCwd)
      if (st.skills?.length) skillsMap.set(sub.id, st.skills)
    }
    await updateTask(userId, taskId, { status: 'executing' })

    let completed = 0
    while (true) {
      if (signal.aborted) break

      const currentTask = await getTask(userId, taskId)
      if (currentTask?.status === 'cancelled') {
        controller.abort()
        break
      }

      const runnables = await scheduleAllRunnable(userId, taskId)
      if (runnables.length === 0) break

      if (runnables.length > 1) {
        broadcast('progress', `⚡ 并行启动 ${runnables.length} 个子任务...`, userId)
      }

      const results = await Promise.allSettled(
        runnables.map(st => executeSubTask(userId, taskId, st.id, st.description, st.assignee, signal, resumeMap.get(st.id), domainMap.get(st.id), cwdMap.get(st.id), skillsMap.get(st.id), executorMap.get(st.id)))
      )

      if (signal.aborted) break

      for (let i = 0; i < runnables.length; i++) {
        const r = results[i]
        const st = runnables[i]
        // 拿 agent 名(有 recipe 用 recipe.name,否则用 assignee)
        const recipe = await getRecipe(userId, st.assignee)
        const agentName = recipe?.name || st.assignee
        if (r.status === 'fulfilled') {
          await handleSubTaskComplete(userId, taskId, st.id, r.value)
          completed++
          broadcast('progress', `✅ [${completed}/${subtasks.length}] ${st.name} — 完成`, userId)
          broadcast('subtask', JSON.stringify(buildSubtaskEvent({
            subtaskId: st.id, taskId,
            agentName, agentType: recipe ? 'permanent' : 'adhoc',
            taskName: st.name,
            status: 'done', turnCount: 0,
          })), userId)
          await onTaskCompleted(userId)
        } else {
          const errMsg = r.reason?.message || 'unknown'
          if (errMsg.includes('取消')) continue
          await handleSubTaskFailed(userId, taskId, st.id, errMsg)
          broadcast('progress', `❌ ${st.name} — 失败`, userId)
          broadcast('subtask', JSON.stringify(buildSubtaskEvent({
            subtaskId: st.id, taskId,
            agentName, agentType: recipe ? 'permanent' : 'adhoc',
            taskName: st.name,
            status: 'failed', turnCount: 0, error: errMsg,
          })), userId)
        }
      }
    }

    taskAbortControllers.delete(taskId)

    if (!signal.aborted) {
      await checkTaskCompletion(userId, taskId)
      await finalizeAndReport(userId, taskId, { subtaskIds: createdIds })
    }
  })().catch(err => {
    if (err?.message?.includes('取消')) return
    broadcast('response', `[错误] 任务执行异常: ${err instanceof Error ? err.message : String(err)}`, userId, 'task-error')
  })
}

export async function dispatchAction(
  userId: string,
  action: ActionResponse,
  llmResponse: string,
  userMessage: string
): Promise<{ response: string; artifact?: any }> {
  let response: string

  switch (action.action) {
    case 'create_task': {
      const { name, description, subtasks } = action.data as {
        name: string
        description: string
        subtasks?: Array<{ name: string; description: string; assignee?: string; resumeSubtaskId?: string; domain?: string; cwd?: string }>
      }
      const task = await createTask(userId, name, description)
      await updateTask(userId, task.id, { status: 'planning' })

      const preamble = llmResponse.split('```json')[0].trim()

      if (subtasks && subtasks.length > 0) {
        const subtaskList = subtasks.map((st, i) => `  ${i + 1}. ${st.name}`).join('\n')
        response = preamble
          ? `${preamble}\n\n执行计划：\n${subtaskList}\n\n正在后台执行，有进展会通知您。`
          : `明白，Sir。已创建任务「${name}」，计划：\n${subtaskList}\n\n正在后台执行，有进展会通知您。`

        executeTaskInBackground(userId, task.id, subtasks)
      } else {
        response = preamble || `已创建任务「${name}」(${task.id})，等待进一步规划。`
      }
      break
    }

    case 'respond': {
      response = (action.data as { message: string }).message
      break
    }

    case 'cancel_task': {
      const { taskId, reason } = action.data as { taskId: string; reason?: string }

      if (taskId === 'all') {
        const activeTasks = (await listTasks(userId)).filter(t => !['completed', 'failed', 'cancelled'].includes(t.status))
        for (const t of activeTasks) {
          await updateTask(userId, t.id, { status: 'cancelled' })
          abortTask(t.id)
        }
        response = `已取消全部 ${activeTasks.length} 个任务，Sir。${reason ? `原因：${reason}` : ''}`
      } else {
        const task = await getTask(userId, taskId)
        if (!task) {
          const activeTasks = (await listTasks(userId)).filter(t => !['completed', 'failed', 'cancelled'].includes(t.status))
          if (activeTasks.length > 0) {
            for (const t of activeTasks) {
              await updateTask(userId, t.id, { status: 'cancelled' })
              abortTask(t.id)
            }
            response = `已取消全部 ${activeTasks.length} 个活跃任务，Sir。`
          } else {
            response = '当前没有可取消的任务，Sir。'
          }
        } else {
          await updateTask(userId, taskId, { status: 'cancelled' })
          abortTask(taskId)
          response = `已取消任务「${task.name}」，Sir。`
        }
      }
      break
    }

    case 'ask_user': {
      response = (action.data as { question: string }).question
      break
    }

    case 'send_message': {
      const { subtaskId, message: msg } = action.data as { subtaskId: string; message: string }
      // 三条路:内置小弟(即时 steer) → Claude Code 终端(打进终端,下回合读到) → 离线收件箱
      const delivered = await sendToAgent(subtaskId, msg)
      const deliveredExternal = delivered ? false : await sendToExternalSession(subtaskId, msg)
      if (delivered || deliveredExternal) await bus.record(userId, 'jarvis', subtaskId, subtaskId, msg)
      else await bus.notify(userId, 'jarvis', subtaskId, subtaskId, msg)
      // 对话流 UI:Jarvis → 小弟 的沟通,结构化广播(前端渲染成沟通卡片)+ 沟通日志落盘
      broadcast('jarvis_msg', JSON.stringify({
        to: subtaskId,
        content: msg.slice(0, 600),
      }), userId, 'event-reply')
      await appendComms(userId, { at: Date.now(), dir: 'to_worker', agentName: subtaskId, type: 'jarvis', content: msg.slice(0, 600) })
      response = delivered
        ? `已即时送达 agent (${subtaskId.slice(0, 6)})：「${msg.slice(0, 40)}」`
        : deliveredExternal
          ? `已打进 Claude Code 终端会话 (${subtaskId.slice(0, 6)}),它会在当前回合结束后读到：「${msg.slice(0, 40)}」`
          : `agent 当前不在线，消息已放入离线收件箱，下次恢复 / check_inbox 时可读：「${msg.slice(0, 40)}」`
      break
    }

    case 'interrupt_agent': {
      const { subtaskId: stId } = action.data as { subtaskId: string }
      const interrupted = await interruptAgent(stId)
      response = interrupted
        ? `已打断 agent (${stId.slice(0, 6)})。`
        : `打断失败，该 agent 可能已结束。`
      break
    }

    default: {
      const cleanResponse = llmResponse.replace(/```json[\s\S]*?```/, '').trim()
      response = cleanResponse || llmResponse
    }
  }

  await onMessageHandled(userId)
  const artifact = consumeArtifact(userId)
  const artifactId = artifact ? await saveArtifact(userId, artifact) : undefined
  await addToBuffer(userId, 'jarvis', response, artifactId)

  return { response, artifact: artifact || undefined }
}
