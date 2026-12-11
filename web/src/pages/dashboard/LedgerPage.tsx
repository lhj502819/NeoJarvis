import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { fetchJSON, postJSON, patchJSON, deleteJSON, openExternalUrl } from '../../api/client'
import jdMeIcon from '../../assets/icons/jd-me.png'
import xingyunIcon from '../../assets/icons/xingyun.png'
import claudeIcon from '../../assets/icons/claude.svg'

/**
 * 任务账本(看板)—— 行云/本地/京ME 统一任务账本,类 task-hud 泳道。
 * Sir 侧操作 actor='user':done/shelved/待上线 都能设(代码层只对 Agent 拒绝);
 * ⚡ 派发把指令投进后台车道,Jarvis think → create_task 自动认领挂接。
 *
 * 关联(WorkItem 级):把一条账本挂到「京ME 群 + 已有 Claude Code 会话」上。
 * 长尾维护场景 —— 群里 @Jarvis 的修修改改直接投进既有终端,完成自动回群。
 */

type LedgerStatus =
  | 'todo' | 'in_progress' | 'waiting_user'
  | 'ready_for_integration' | 'verifying' | 'ready_for_release'
  | 'done' | 'shelved'

interface LedgerClaim {
  claimId: string; platform: string; agentName: string
  workdir?: string; branch?: string; jarvisTaskId?: string
  repo?: string; workspaceId?: string; workspaceRef?: string
  surfaceId?: string; surfaceRef?: string; claudeSessionId?: string
  startedAt: string; endedAt?: string
}
interface LedgerTodo { id: string; content: string; category?: string; dueDate?: string; completed: boolean; completionNote?: string; createdAt: string }
interface LedgerArtifact {
  id: string; kind: 'link' | 'file'; name: string; url?: string; filePath?: string
  description?: string; createdAt: string
  fileName?: string; size?: string; mimeType?: string; actor?: string
}
interface LedgerNote { id: string; content: string; author: 'jarvis' | 'sir'; createdAt: string }
/** 票据(实体模型 v2):账本条目自带来源信息,可直接跳回群/卡片 */
interface LedgerTicket {
  kind: 'group' | 'dm' | 'card' | 'web' | 'cron'
  chatId?: string; chatName?: string; cardCode?: string; cardUrl?: string
}
/** 关联:工作群 + 已有 Claude Code 会话 */
interface LedgerGroupBinding { chatId: string; chatName: string; boundAt: string }
interface LedgerSessionBinding {
  sessionId: string
  workspaceId?: string; workspaceRef?: string; surfaceId?: string; surfaceRef?: string
  workdir?: string; name?: string; boundAt: string
}
interface LedgerBindings { group?: LedgerGroupBinding; session?: LedgerSessionBinding }
interface LedgerTask {
  id: string; source: 'local' | 'xingyun' | 'jdsme'; externalRef?: string
  ticketKey?: string; ticket?: LedgerTicket; bindings?: LedgerBindings
  title: string; description?: string; priority: 'high' | 'medium' | 'low'
  status: LedgerStatus; branch?: string; workdir?: string
  claims: LedgerClaim[]; artifacts: LedgerArtifact[]; todos: LedgerTodo[]; notes: LedgerNote[]
  createdAt: string; updatedAt: string
}

const BOARD_ORDER: LedgerStatus[] = ['todo', 'in_progress', 'waiting_user', 'ready_for_integration', 'verifying', 'ready_for_release', 'done', 'shelved']
const STATUS_LABEL: Record<LedgerStatus, string> = {
  todo: '待启动', in_progress: '执行中', waiting_user: '待我处理',
  ready_for_integration: '待联调', verifying: '待验证', ready_for_release: '待上线',
  done: '已完成', shelved: '搁置',
}
const STATUS_COLOR: Record<LedgerStatus, string> = {
  todo: 'var(--text-muted)', in_progress: 'var(--accent)', waiting_user: 'var(--yellow)',
  ready_for_integration: 'var(--accent-teal)', verifying: 'var(--accent-purple)',
  ready_for_release: 'var(--green)', done: 'var(--text-muted)', shelved: 'var(--text-muted)',
}

/**
 * 票据跳转(照搬 task-hud 的做法):
 *   行云卡 → 直接打开卡片链接
 *   京ME 群/私聊 → timline://chat/?topin=<id>&type=2 调起客户端
 */
function TicketLink({ ticket, withLabel }: { ticket?: LedgerTicket; withLabel?: boolean }) {
  if (!ticket) return null
  if (ticket.kind === 'card' && ticket.cardUrl) {
    return (
      <a className="ledger-ticket-link" href={ticket.cardUrl} target="_blank" rel="noopener noreferrer"
         title={`打开行云卡片 ${ticket.cardCode ?? ''}`} draggable={false} onClick={e => e.stopPropagation()}>
        <img className="ledger-icon" src={xingyunIcon} alt="" />{withLabel ? ` 行云卡片 ${ticket.cardCode ?? ''}` : ''}
      </a>
    )
  }
  if ((ticket.kind === 'group' || ticket.kind === 'dm') && ticket.chatId) {
    const url = jdMeChatUrl(ticket.chatId)
    return (
      <a className="ledger-ticket-link" href={url}
         title={`在京ME打开${ticket.kind === 'group' ? `群：${ticket.chatName ?? ticket.chatId}` : `私聊：${ticket.chatName ?? ticket.chatId}`}`}
         draggable={false} onClick={e => { e.stopPropagation(); e.preventDefault(); openExternalUrl(url) }}>
        <img className="ledger-icon" src={jdMeIcon} alt="" />{withLabel ? ` ${ticket.chatName ?? ticket.chatId}` : ''}
      </a>
    )
  }
  return null
}

function sourceBadge(t: LedgerTask): string {
  if (t.source === 'xingyun') return `行云·${t.externalRef ?? ''}`
  if (t.source === 'jdsme') return '京ME'
  return '本地'
}

function fmtTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function shortSid(sid?: string): string {
  return String(sid ?? '').slice(0, 8)
}

/** 京ME 群/私聊深链(由主进程 shell.openExternal 打开,渲染层直接导航会被拦)。 */
function jdMeChatUrl(chatId: string): string {
  return `timline://chat/?topin=${encodeURIComponent(chatId)}&type=2`
}

/** 统一把 {ok:false} 变成异常,便于 act() 的失败提示。 */
async function postOk<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const r = await postJSON<T & { ok?: boolean; error?: string }>(path, body)
  if (r && r.ok === false) throw new Error(r.error || '操作失败')
  return r
}

async function deleteOk<T>(path: string): Promise<T> {
  const r = await deleteJSON<T & { ok?: boolean; error?: string }>(path)
  if (r && r.ok === false) throw new Error(r.error || '操作失败')
  return r
}

function readFileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const text = String(reader.result ?? '')
      resolve(text.includes(',') ? text.slice(text.indexOf(',') + 1) : text)
    }
    reader.onerror = () => reject(new Error('读取文件失败'))
    reader.readAsDataURL(file)
  })
}

export function LedgerPage() {
  const [tasks, setTasks] = useState<LedgerTask[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [filterSource, setFilterSource] = useState<'all' | 'xingyun' | 'local' | 'jdsme'>('all')
  const [search, setSearch] = useState('')
  const [creating, setCreating] = useState(false)
  const [busy, setBusy] = useState(false)
  const [hint, setHint] = useState('')
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dragOverStatus, setDragOverStatus] = useState<LedgerStatus | null>(null)
  const lastDragEnd = useRef(0)

  const load = useCallback(async () => {
    try {
      const data = await fetchJSON<{ tasks: LedgerTask[] }>('/api/ledger')
      setTasks(data.tasks)
    } catch { /* 刷新失败保留旧数据 */ }
  }, [])

  useEffect(() => { void load() }, [load])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return tasks.filter(t => {
      if (filterSource !== 'all' && t.source !== filterSource) return false
      if (q && !`${t.title} ${t.description ?? ''}`.toLowerCase().includes(q)) return false
      return true
    })
  }, [tasks, filterSource, search])

  const openCount = tasks.filter(t => t.status !== 'done' && t.status !== 'shelved').length
  const selected = selectedId ? tasks.find(t => t.id === selectedId) ?? null : null

  // 手动同步行云:拉一次卡片 → 与账本比对 → 新增的入账(只比对,不改执行状态)
  const [syncing, setSyncing] = useState(false)
  const [sprints, setSprints] = useState<Array<{ id: string; name: string; archived: boolean }>>([])
  const [sprintId, setSprintId] = useState('')
  const [includeDone, setIncludeDone] = useState(false)
  useEffect(() => {
    fetchJSON<{ ok: boolean; sprints: Array<{ id: string; name: string; archived: boolean }>; current: string }>('/api/xingyun/sprints')
      .then(r => {
        const list = r.sprints ?? []
        setSprints(list)
        // 配置的迭代若已归档/不在列表里,默认落到最近一个活跃迭代(否则会一直同步旧迭代)
        const configured = list.find(x => x.id === r.current && !x.archived)
        setSprintId(configured?.id ?? list.find(x => !x.archived)?.id ?? list[0]?.id ?? '')
      })
      .catch(() => { /* 行云不可用时不影响页面其它功能 */ })
  }, [])
  const syncXingyun = useCallback(async () => {
    setSyncing(true)
    try {
      const r = await postJSON<{
        ok: boolean; total?: number; addedCount?: number; closedCount?: number; error?: string
        added?: Array<{ title: string }>; closed?: Array<{ title: string }>
      }>('/api/xingyun/sync', { ...(sprintId ? { sprintId } : {}), includeDone })
      if (!r.ok) { window.alert(r.error || '行云同步失败'); return }
      const lines = [`行云同步完成:共 ${r.total ?? 0} 张卡,新增 ${r.addedCount ?? 0} 条,关闭 ${r.closedCount ?? 0} 条`]
      if (r.added?.length) lines.push(`新增:${r.added.map(a => a.title).join(' / ')}`)
      if (r.closed?.length) lines.push(`关闭:${r.closed.map(c => c.title).join(' / ')}`)
      window.alert(lines.join('\n'))
      await load()
    } catch (err) {
      window.alert(`行云同步失败:${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setSyncing(false)
    }
  }, [load, sprintId, includeDone])

  const act = useCallback(async (fn: () => Promise<unknown>, okMsg?: string) => {
    setBusy(true)
    try {
      await fn()
      if (okMsg) setHint(okMsg)
      await load()
    } catch (err) {
      setHint(`操作失败:${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setBusy(false)
      setTimeout(() => setHint(''), 4000)
    }
  }, [load])

  /** 拖动改状态:乐观更新,失败回滚。拖回原列不动。 */
  const moveTask = useCallback(async (id: string, status: LedgerStatus) => {
    const task = tasks.find(t => t.id === id)
    if (!task || task.status === status) return
    const previous = task.status
    setTasks(list => list.map(t => t.id === id ? { ...t, status } : t))
    try {
      const r = await patchJSON<{ ok?: boolean; error?: string }>(`/api/ledger/${encodeURIComponent(id)}`, { status })
      if (r && r.ok === false) throw new Error(r.error || '改状态失败')
      setHint(`已把「${task.title.slice(0, 20)}」移到「${STATUS_LABEL[status]}」`)
      void load()
    } catch (err) {
      setTasks(list => list.map(t => t.id === id ? { ...t, status: previous } : t))
      setHint(`移动失败:${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setTimeout(() => setHint(''), 4000)
    }
  }, [tasks, load])

  return (
    <div className="ledger-page">
      <div className="ledger-main">
      <div className="ledger-header">
        <div className="ledger-header-title">
          <span className="ledger-title">任务账本</span>
          <span className="ledger-sub">{openCount} 个活动 · {tasks.filter(t => t.status === 'waiting_user').length} 个待我处理 · 上线待办 {tasks.reduce((n, t) => n + t.todos.filter(td => !td.completed).length, 0)} 条未完成</span>
        </div>
        <div className="ledger-controls">
          <input className="ledger-search" placeholder="按任务名模糊搜索…" value={search} onChange={e => setSearch(e.target.value)} />
          <div className="ledger-chips">
            {(['all', 'xingyun', 'local', 'jdsme'] as const).map(s => (
              <button key={s} className={`ledger-chip${filterSource === s ? ' active' : ''}`} onClick={() => setFilterSource(s)}>
                {s === 'all' ? '全部' : s === 'xingyun' ? '行云' : s === 'local' ? '本地' : '京ME'}
              </button>
            ))}
          </div>
          {sprints.length > 0 && (
            <select
              className="ledger-sprint-select"
              value={sprintId}
              onChange={e => setSprintId(e.target.value)}
              title="要同步哪个迭代(选中后会记住,后台自动同步也跟着切)"
            >
              {sprints.map(sp => (
                <option key={sp.id} value={sp.id}>{sp.name || sp.id}{sp.archived ? '(已归档)' : ''}</option>
              ))}
            </select>
          )}
          <label className="ledger-include-done" title="勾上后连行云里「已完成」的卡一起同步(默认只收未完成)">
            <input type="checkbox" checked={includeDone} onChange={e => setIncludeDone(e.target.checked)} />
            含已完成
          </label>
          <button
            className="ledger-new-btn"
            disabled={syncing}
            onClick={syncXingyun}
            title="拉一次行云当前迭代的卡片,与账本比对,把新增的入账"
          >{syncing ? '同步中…' : '⟳ 同步行云'}</button>
          <button className="ledger-new-btn solid" onClick={() => setCreating(c => !c)}>＋ 新建任务</button>
        </div>
      </div>

      {hint && <div className="ledger-hint">{hint}</div>}

      {creating && <TaskCreateForm onDone={() => { setCreating(false); void load() }} />}

      <div className="ledger-board">
        {BOARD_ORDER.map(status => {
          const colTasks = filtered.filter(t => t.status === status)
          return (
            <div
              key={status}
              className={`ledger-col${status === 'done' || status === 'shelved' ? ' closed-col' : ''}${draggingId && dragOverStatus === status ? ' drop-target' : ''}`}
              onDragOver={e => {
                if (!draggingId) return
                e.preventDefault()
                e.dataTransfer.dropEffect = 'move'
                if (dragOverStatus !== status) setDragOverStatus(status)
              }}
              onDragLeave={e => {
                if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
                if (dragOverStatus === status) setDragOverStatus(null)
              }}
              onDrop={e => {
                e.preventDefault()
                const id = e.dataTransfer.getData('text/plain') || draggingId || ''
                setDraggingId(null)
                setDragOverStatus(null)
                lastDragEnd.current = Date.now()
                if (id) void moveTask(id, status)
              }}
            >
              <div className="ledger-col-head">
                <span className="ledger-col-dot" style={{ background: STATUS_COLOR[status] }} />
                <span className="ledger-col-name" style={{ color: STATUS_COLOR[status] }}>{STATUS_LABEL[status]}</span>
                <span className="ledger-col-count">{colTasks.length}</span>
              </div>
              <div className="ledger-col-body">
                {colTasks.map(t => {
                  // 结算后认领已结束,但仍要展示最近一次执行的现场(终端/目录可继续用)
                  const claim = t.claims.find(c => !c.endedAt) ?? t.claims.at(-1)
                  const openTodos = t.todos.filter(td => !td.completed).length
                  const doneTodos = t.todos.length - openTodos
                  return (
                    <div
                      key={t.id}
                      className={`ledger-card${draggingId === t.id ? ' dragging' : ''}`}
                      draggable
                      title="拖动到其它列可以改状态"
                      onDragStart={e => {
                        setDraggingId(t.id)
                        e.dataTransfer.effectAllowed = 'move'
                        try { e.dataTransfer.setData('text/plain', t.id) } catch { /* ignore */ }
                      }}
                      onDragEnd={() => {
                        setDraggingId(null)
                        setDragOverStatus(null)
                        lastDragEnd.current = Date.now()
                      }}
                      onClick={() => {
                        // 拖拽刚结束时浏览器仍会补一次 click,短暂屏蔽,避免误开详情
                        if (Date.now() - lastDragEnd.current < 300) return
                        setSelectedId(t.id)
                      }}
                    >
                      <div className="ledger-card-top">
                        <span className={`ledger-badge src-${t.source}`}>{sourceBadge(t)}</span>
                        {t.priority !== 'medium' && <span className={`ledger-prio p-${t.priority}`}>{t.priority === 'high' ? '高' : '低'}</span>}
                        <TicketLink ticket={t.ticket} />
                      </div>
                      <div className="ledger-card-title">{t.title}</div>
                      {claim && <div className="ledger-card-claim">▸ {claim.platform}·{claim.agentName}</div>}
                      {(t.bindings?.group || t.bindings?.session) && (
                        <div className="ledger-card-binds">
                          {t.bindings?.group && (
                            <span className="ledger-bind-chip" title={`关联群:${t.bindings.group.chatName}`}>
                              <img className="ledger-icon" src={jdMeIcon} alt="" />{t.bindings.group.chatName}
                            </span>
                          )}
                          {t.bindings?.session && (
                            <span className="ledger-bind-chip" title={`关联会话:${shortSid(t.bindings.session.sessionId)}`}>
                              <img className="ledger-icon" src={claudeIcon} alt="" />{shortSid(t.bindings.session.sessionId)}
                            </span>
                          )}
                        </div>
                      )}
                      <div className="ledger-card-meta ledger-card-ws">
                        {t.branch ? `${t.branch} · ` : ''}产物 {t.artifacts.length} · 待办 {doneTodos}/{t.todos.length} · 备注 {t.notes.length}
                      </div>
                      {(claim?.workdir || t.bindings?.session?.workdir) && (
                        <div className="ledger-card-meta" title={claim?.workdir ?? t.bindings?.session?.workdir}>
                          📁 {(claim?.workdir ?? t.bindings?.session?.workdir ?? '').split('/').slice(-2).join('/')}
                          {claim?.workspaceId || t.bindings?.session?.workspaceId ? ' · 🖥️ 可跳转' : ''}
                        </div>
                      )}
                    </div>
                  )
                })}
                {colTasks.length === 0 && <div className="ledger-col-empty">—</div>}
              </div>
            </div>
          )
        })}
      </div>

      </div>

      {selected && (
        <LedgerDetail
          task={tasks.find(t => t.id === selected.id) ?? selected}
          busy={busy}
          onClose={() => setSelectedId(null)}
          act={act}
        />
      )}
    </div>
  )
}

function TaskCreateForm({ onDone }: { onDone: () => void }) {
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [priority, setPriority] = useState<'high' | 'medium' | 'low'>('medium')
  const [err, setErr] = useState('')
  return (
    <div className="ledger-create">
      <input className="j-input" placeholder="任务标题(必填)" value={title} onChange={e => setTitle(e.target.value)} />
      <input className="j-input" placeholder="具体诉求/背景(可选)" value={description} onChange={e => setDescription(e.target.value)} />
      <select className="j-input" value={priority} onChange={e => setPriority(e.target.value as 'high' | 'medium' | 'low')}>
        <option value="high">高优先</option>
        <option value="medium">普通</option>
        <option value="low">低优先</option>
      </select>
      {err && <span className="ledger-err">{err}</span>}
      <button
        className="ledger-btn primary"
        onClick={async () => {
          if (!title.trim()) { setErr('标题必填'); return }
          const res = await postJSON<{ ok?: boolean; error?: string }>('/api/ledger', { title: title.trim(), description: description.trim() || undefined, priority })
          if (!res.ok) { setErr(res.error ?? '创建失败'); return }
          onDone()
        }}
      >入账(不派发)</button>
    </div>
  )
}

function LedgerDetail({ task, busy, onClose, act }: {
  task: LedgerTask
  busy: boolean
  onClose(): void
  act(fn: () => Promise<unknown>, okMsg?: string): Promise<void>
}) {
  const active = task.claims.find(c => !c.endedAt)
  // 任务结算后认领会结束(待联调/已完成),但终端现场还在 —— 展示"最近一次执行"
  const latest = active ?? task.claims.at(-1)
  // Claude Code 是真实进程,必须有工作目录;账本登记 > 最近一次认领现场
  const ccWorkdir = task.workdir?.trim() || [...task.claims].reverse().find(c => c.workdir?.trim())?.workdir
  const flow: LedgerStatus[] = ['todo', 'in_progress', 'ready_for_integration', 'verifying', 'ready_for_release', 'done']
  const [jumpMsg, setJumpMsg] = useState('')
  const [jumping, setJumping] = useState(false)
  const [bindOpen, setBindOpen] = useState(false)
  const [bindMsg, setBindMsg] = useState('')
  const [sendDraft, setSendDraft] = useState('')
  const [sending, setSending] = useState(false)
  const explicitGroup = task.bindings?.group
  // 京ME 来的任务,来源群天然就是工作群 —— 没显式绑定时用它兜底展示
  const sourceGroup = task.ticket?.kind === 'group' && task.ticket.chatId
    ? { chatId: task.ticket.chatId, chatName: task.ticket.chatName ?? task.ticket.chatId }
    : undefined
  const group = explicitGroup ?? sourceGroup
  const groupIsSource = !explicitGroup && !!sourceGroup
  const session = task.bindings?.session
  // 没显式绑定,但最近一次执行用的是 Claude Code 会话:在同一个位置展示,可一键绑定。
  const claimSession = latest?.claudeSessionId
    ? {
        sessionId: latest.claudeSessionId,
        ...(latest.workdir ? { workdir: latest.workdir } : {}),
        ...(latest.workspaceId ? { workspaceId: latest.workspaceId } : {}),
        ...(latest.workspaceRef ? { workspaceRef: latest.workspaceRef } : {}),
        ...(latest.surfaceId ? { surfaceId: latest.surfaceId } : {}),
        ...(latest.surfaceRef ? { surfaceRef: latest.surfaceRef } : {}),
        ...(latest.agentName ? { name: latest.agentName } : {}),
      }
    : undefined
  const shownSessionId = session?.sessionId ?? claimSession?.sessionId
  const shownWorkdir = session?.workdir ?? claimSession?.workdir

  const bindClaimSession = async () => {
    if (!claimSession) return
    await act(() => postJSON(`/api/ledger/${encodeURIComponent(task.id)}/bind`, {
      session: claimSession,
    }), '已把最近执行的会话绑定到这个任务')
  }

  // 跳到终端:还在就切过去;关了就用原会话 --resume 重开(有绑定时用绑定里的终端兜底)
  const jumpToTerminal = async () => {
    setJumping(true)
    setJumpMsg('正在切换…')
    try {
      const r = await postJSON<{ ok: boolean; action: 'focused' | 'reopened' | 'missing'; detail?: string }>(
        `/api/ledger/${encodeURIComponent(task.id)}/jump-terminal`, {},
      )
      setJumpMsg(r.ok ? (r.action === 'reopened' ? '原会话已恢复,已切到新终端' : '已切到对应终端') : (r.detail || '跳转失败'))
    } catch (err) {
      setJumpMsg(`跳转失败:${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setJumping(false)
    }
  }

  const unbind = (kind: 'group' | 'session') => {
    setBindMsg('')
    void act(
      () => postOk(`/api/ledger/${encodeURIComponent(task.id)}/bind`, { [kind]: null }),
      kind === 'group' ? '已解绑群' : '已解绑会话(终端保持原样)',
    )
  }

  const sendInstruction = async () => {
    const text = sendDraft.trim()
    if (!text || sending) return
    setSending(true)
    setBindMsg('')
    try {
      const r = await postJSON<{ ok: boolean; error?: string }>(`/api/ledger/${encodeURIComponent(task.id)}/send`, { text })
      setBindMsg(r.ok ? '已投进终端会话' : (r.error || '投递失败'))
      if (r.ok) setSendDraft('')
    } catch (err) {
      setBindMsg(`投递失败:${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setSending(false)
      setTimeout(() => setBindMsg(''), 4000)
    }
  }

  return (
    <aside className="ledger-detail">
      <div className="ledger-detail-head">
        <span className={`ledger-badge src-${task.source}`}>{sourceBadge(task)}</span>
        <span className="ledger-detail-title">{task.title}</span>
        <span className="ledger-status-pill" style={{ color: STATUS_COLOR[task.status] }}>{STATUS_LABEL[task.status]}</span>
        <TicketLink ticket={task.ticket} withLabel />
        <button className="ledger-detail-close" onClick={onClose}>×</button>
      </div>
      {task.description && <p className="ledger-detail-desc">{task.description}</p>}

      <div className="ledger-section-label">关联(群 + 已有 Claude Code 会话)</div>
      <div className="ledger-bind-box">
        <div className="ledger-bind-row">
          <span className="ledger-bind-ico"><img className="ledger-icon" src={jdMeIcon} alt="" /></span>
          <span className="ledger-bind-main">
            <span
              className={`ledger-bind-name${group ? ' clickable' : ' empty'}`}
              onClick={() => { if (group) openExternalUrl(jdMeChatUrl(group.chatId)) }}
              title={group ? '在京ME打开群' : undefined}
            >{group ? group.chatName : '未关联群'}</span>
            <span className="ledger-bind-meta">{group ? `群号 ${group.chatId}${groupIsSource ? ' · 来源群' : ''}` : '群里 @Jarvis 的活会直接投进会话'}</span>
          </span>
          <span className="ledger-bind-ops">
            <button className="ledger-mini-btn" onClick={() => setBindOpen(true)}>{group ? '更换' : '关联'}</button>
            {group && <button className="ledger-mini-btn" onClick={() => openExternalUrl(jdMeChatUrl(group.chatId))}>打开群</button>}
            {explicitGroup && <button className="ledger-mini-btn" disabled={busy} onClick={() => unbind('group')}>解绑</button>}
          </span>
        </div>

        <div className={`ledger-bind-row${shownSessionId ? ' stacked' : ''}`}>
          <span className="ledger-bind-ico"><img className="ledger-icon" src={claudeIcon} alt="" /></span>
          <span className="ledger-bind-main">
            <span className={`ledger-bind-name${shownSessionId ? '' : ' empty'}`}>
              {session ? (session.name || shortSid(session.sessionId))
                : claimSession ? '最近执行的 Claude Code 会话'
                : '未关联 Claude Code 会话'}
            </span>
            <span className="ledger-bind-meta">
              {shownSessionId
                ? `${shownWorkdir ? `${shownWorkdir} · ` : ''}${shortSid(shownSessionId)}${session ? '' : ' · 未绑定'}`
                : '从 cmux 活终端里选一个'}
            </span>
          </span>
          <span className="ledger-bind-ops">
            {session ? (
              <>
                <button className="ledger-mini-btn" onClick={() => setBindOpen(true)}>更换</button>
                <button className="ledger-mini-btn" disabled={busy} onClick={() => unbind('session')}>解绑</button>
                <button className="ledger-mini-btn primary" disabled={jumping} onClick={jumpToTerminal}>{jumping ? '切换中…' : '→ 终端'}</button>
              </>
            ) : claimSession ? (
              <>
                <button className="ledger-mini-btn" disabled={busy} onClick={() => { void bindClaimSession() }}>绑定</button>
                <button className="ledger-mini-btn primary" disabled={jumping} onClick={jumpToTerminal}>{jumping ? '切换中…' : '→ 终端'}</button>
              </>
            ) : (
              <button className="ledger-mini-btn" onClick={() => setBindOpen(true)}>关联</button>
            )}
          </span>
        </div>
        {latest && (
          <div className="ledger-bind-meta" style={{ padding: '0 2px' }}>
            最近执行:{latest.platform}·{latest.agentName} · {fmtTime(latest.startedAt)}
            {latest.branch ? ` · ${latest.branch}` : ''}{!active ? ' · 已结束' : ''}
          </div>
        )}

        {session ? (
          <div className="ledger-bind-active">
            <span className="tick">✓</span>
            <span>
              {group
                ? <>已生效:群里 <b>@Jarvis</b> 的消息会直接投进终端,它的最终回复会原样发回群。</>
                : <>会话已就绪,但还没绑群 —— 可以在下面手动发指令;绑群后群里 @Jarvis 才会触发。</>}
            </span>
          </div>
        ) : (
          <div className="ledger-bind-hint">绑定后,这个任务的长尾修改不用每次重新交代背景,终端会话一直沿用。</div>
        )}

        <div className="ledger-bind-send">
          <input
            className="j-input"
            placeholder={session ? '发一条指令到会话(回复留在终端)' : '先关联会话,才能直接发指令'}
            disabled={!session || sending}
            value={sendDraft}
            onChange={e => setSendDraft(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') void sendInstruction() }}
          />
          <button className="ledger-mini-btn primary" disabled={!session || sending || !sendDraft.trim()} onClick={() => void sendInstruction()}>
            {sending ? '投递中…' : '投递'}
          </button>
        </div>
        {bindMsg && <div className="ledger-bind-hint">{bindMsg}</div>}
        {jumpMsg && <div className="ledger-bind-hint">{jumpMsg}</div>}
      </div>

      <div className="ledger-section-label">状态流转(Sir 可设任意状态)</div>
      <div className="ledger-flow">
        {flow.map(s => (
          <button
            key={s}
            className={`ledger-flow-step${task.status === s ? ' current' : ''}${flow.indexOf(task.status) > flow.indexOf(s) ? ' passed' : ''}`}
            disabled={busy || task.status === s}
            onClick={() => act(() => patchJSON(`/api/ledger/${encodeURIComponent(task.id)}`, { status: s }))}
          >{STATUS_LABEL[s]}</button>
        ))}
        <button
          className={`ledger-flow-step shelved${task.status === 'shelved' ? ' current' : ''}`}
          disabled={busy || task.status === 'shelved'}
          onClick={() => act(() => patchJSON(`/api/ledger/${encodeURIComponent(task.id)}`, { status: 'shelved' }))}
        >搁置</button>
      </div>

      <ArtifactSection task={task} busy={busy} act={act} />
      <TodoSection task={task} busy={busy} act={act} />
      <NoteSection task={task} busy={busy} act={act} />

      <div className="ledger-actions">
        <button className="ledger-btn primary" disabled={busy || !ccWorkdir || task.status === 'done' || task.status === 'shelved'}
          title={ccWorkdir ? `在 ${ccWorkdir} 开 Claude Code 终端` : '这条任务还没登记工作目录(cwd),先补一个真实仓库路径再直派终端'}
          onClick={() => act(() => postJSON(`/api/ledger/${encodeURIComponent(task.id)}/dispatch`, { executor: 'claude-code' }), '已直派 cmux Claude Code 终端(秒开),完成会经 MCP 自动回报')}>
          🖥️ Claude Code 终端
        </button>
        <button className="ledger-btn" disabled={busy || task.status === 'done' || task.status === 'shelved'}
          onClick={() => act(() => postJSON(`/api/ledger/${encodeURIComponent(task.id)}/dispatch`, {}), '已派给内置小弟(Jarvis 挑选执行者),有进展会在对话流汇报')}>
          ⚡ 内置小弟
        </button>
        <button className="ledger-btn" disabled={busy || task.status === 'done'}
          onClick={() => act(() => patchJSON(`/api/ledger/${encodeURIComponent(task.id)}`, { status: 'done', }), '已标记完成(仅 Sir 可做)')}>
          ✓ 完成(done)
        </button>
      </div>

      {bindOpen && (
        <BindDialog
          task={task}
          onClose={() => setBindOpen(false)}
          onConfirm={(payload) => {
            setBindOpen(false)
            void act(
              () => postOk(`/api/ledger/${encodeURIComponent(task.id)}/bind`, payload as unknown as Record<string, unknown>),
              '已更新关联',
            )
          }}
        />
      )}
    </aside>
  )
}

/** 关联弹窗:左选群(可不选),右选 cmux 活着的 Claude Code 会话。 */
interface BindGroupOption { chatId: string; name: string }
interface BindSessionOption {
  sessionId: string
  /** cmux tab 标题(同工作区多个 tab 靠它区分) */
  title: string
  workspaceTitle?: string
  surfaceIndex?: number
  focused?: boolean
  lastActiveAt?: string
  cwd: string
  workspaceId: string; workspaceRef: string; surfaceId: string; surfaceRef: string
  boundTo?: string | null
}

function BindDialog({ task, onClose, onConfirm }: {
  task: LedgerTask
  onClose(): void
  onConfirm(payload: { group?: { chatId: string; chatName: string } | null; session: Omit<LedgerSessionBinding, 'boundAt'> | null }): void
}) {
  const [groups, setGroups] = useState<BindGroupOption[]>([])
  const [sessions, setSessions] = useState<BindSessionOption[]>([])
  const [sessionError, setSessionError] = useState('')
  const [loading, setLoading] = useState(true)
  const sourceTicketGroup: BindGroupOption | null = task.ticket?.kind === 'group' && task.ticket.chatId
    ? { chatId: task.ticket.chatId, name: task.ticket.chatName ?? task.ticket.chatId }
    : null
  const [group, setGroup] = useState<BindGroupOption | null>(
    task.bindings?.group
      ? { chatId: task.bindings.group.chatId, name: task.bindings.group.chatName }
      : sourceTicketGroup,
  )
  // 没动过群 = 不改关联关系(来源群不会被写进显式绑定)
  const [groupTouched, setGroupTouched] = useState(false)
  const [session, setSession] = useState<Omit<LedgerSessionBinding, 'boundAt'> | null>(
    task.bindings?.session ? { ...task.bindings.session } : null,
  )
  const [groupQuery, setGroupQuery] = useState('')
  const [sessionQuery, setSessionQuery] = useState('')
  const [manualGroupId, setManualGroupId] = useState('')
  const [manualGroupName, setManualGroupName] = useState('')
  const [manualSessionId, setManualSessionId] = useState('')
  const [manualWorkdir, setManualWorkdir] = useState('')

  useEffect(() => {
    let alive = true
    fetchJSON<{ groups: BindGroupOption[]; sessions: BindSessionOption[]; sessionError?: string }>('/api/ledger/bind-options')
      .then(r => {
        if (!alive) return
        setGroups(r.groups ?? [])
        setSessions(r.sessions ?? [])
        setSessionError(r.sessionError ?? '')
      })
      .catch(err => { if (alive) setSessionError(err instanceof Error ? err.message : String(err)) })
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [])

  const shownGroups = groups.filter(g => !groupQuery || g.name.includes(groupQuery) || g.chatId.includes(groupQuery))
  const shownSessions = sessions.filter(s => !sessionQuery
    || s.title.includes(sessionQuery) || s.cwd.includes(sessionQuery) || s.sessionId.includes(sessionQuery)
    || (s.workspaceTitle ?? '').includes(sessionQuery))
  // 只有真的选了会话,或动过群,才算一次有效变更
  const canConfirm = !!(session || manualSessionId) || (groupTouched && !!(group || manualGroupId))

  const confirm = () => {
    const manualGroup = manualGroupId.trim()
    const manualSession = manualSessionId.trim()
    const finalGroup: { chatId: string; chatName: string } | null = manualGroup
      ? { chatId: manualGroup, chatName: manualGroupName.trim() || group?.name || manualGroup }
      : group ? { chatId: group.chatId, chatName: group.name } : null
    const finalSession: Omit<LedgerSessionBinding, 'boundAt'> | null = manualSession
      ? { sessionId: manualSession, ...(manualWorkdir.trim() ? { workdir: manualWorkdir.trim() } : {}), name: '手动会话' }
      : session
    if (!finalGroup && !finalSession) return
    onConfirm({
      ...(groupTouched ? { group: finalGroup } : {}),
      session: finalSession
        ? {
            sessionId: finalSession.sessionId,
            ...(finalSession.workspaceId ? { workspaceId: finalSession.workspaceId } : {}),
            ...(finalSession.workspaceRef ? { workspaceRef: finalSession.workspaceRef } : {}),
            ...(finalSession.surfaceId ? { surfaceId: finalSession.surfaceId } : {}),
            ...(finalSession.surfaceRef ? { surfaceRef: finalSession.surfaceRef } : {}),
            ...(finalSession.workdir ? { workdir: finalSession.workdir } : {}),
            ...(finalSession.name ? { name: finalSession.name } : {}),
          }
        : null,
    })
  }

  return createPortal(
    <div className="ledger-bind-overlay" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="ledger-bind-dialog" role="dialog" aria-modal="true" aria-label="关联群与会话">
        <div className="ledger-bind-dialog-head">
          <div>
            <div className="ledger-bind-dialog-title">关联群和 Claude Code 会话</div>
            <div className="ledger-bind-dialog-sub">以后这个群里的活,直接投进这个终端;干完自动把结果回群。</div>
          </div>
          <button className="ledger-detail-close" onClick={onClose} aria-label="关闭">×</button>
        </div>

        <div className="ledger-bind-cols">
          <div className="ledger-bind-pane">
            <div className="ledger-bind-pane-head">
              <span className="ledger-bind-pane-title"><img className="ledger-icon" src={jdMeIcon} alt="" />京ME 群</span>
              <span className="ledger-bind-pane-note">可不选</span>
            </div>
            <input className="ledger-bind-search" placeholder="搜索群名 / 群号" value={groupQuery} onChange={e => setGroupQuery(e.target.value)} />
            <div className="ledger-bind-list">
              {loading && <div className="ledger-ws-empty">加载中…</div>}
              {!loading && shownGroups.length === 0 && <div className="ledger-ws-empty">没找到已知群,可在下方手动填群号</div>}
              {shownGroups.map(g => (
                <div key={g.chatId}
                  className={`ledger-bind-opt${group?.chatId === g.chatId && !manualGroupId ? ' selected' : ''}`}
                  onClick={() => { setGroup(g); setGroupTouched(true); setManualGroupId(''); setManualGroupName('') }}>
                  <span className="ledger-bind-radio" />
                  <span className="ledger-bind-opt-main">
                    <span className="ledger-bind-opt-title">{g.name}</span>
                    <span className="ledger-bind-opt-meta">{g.chatId}</span>
                  </span>
                </div>
              ))}
            </div>
            <div className="ledger-bind-manual">
              <span className="ledger-bind-manual-label">不在列表里?直接填群号</span>
              <div className="ledger-bind-manual-row">
                <input className="j-input" placeholder="群号" value={manualGroupId} onChange={e => { setManualGroupId(e.target.value); setGroupTouched(true); setGroup(null) }} />
                <input className="j-input" placeholder="群名(可选)" value={manualGroupName} onChange={e => { setManualGroupName(e.target.value); setGroupTouched(true) }} />
              </div>
            </div>
          </div>

          <div className="ledger-bind-pane">
            <div className="ledger-bind-pane-head">
              <span className="ledger-bind-pane-title"><img className="ledger-icon" src={claudeIcon} alt="" />Claude Code 会话</span>
              <span className="ledger-bind-pane-note">来自 cmux 活终端</span>
            </div>
            <input className="ledger-bind-search" placeholder="搜索标题 / 目录 / 会话号" value={sessionQuery} onChange={e => setSessionQuery(e.target.value)} />
            <div className="ledger-bind-list">
              {loading && <div className="ledger-ws-empty">加载中…</div>}
              {!loading && sessionError && <div className="ledger-ws-empty">枚举失败:{sessionError}</div>}
              {!loading && !sessionError && shownSessions.length === 0 && <div className="ledger-ws-empty">cmux 里没有活着的 Claude Code 会话</div>}
              {shownSessions.map(s => {
                const disabled = !!s.boundTo && task.bindings?.session?.sessionId !== s.sessionId
                const tabTotal = sessions.filter(x => x.workspaceId === s.workspaceId).length
                const focusedCount = sessions.filter(x => x.workspaceId === s.workspaceId && x.focused).length
                return (
                  <div key={`${s.workspaceId}:${s.sessionId}`}
                    className={`ledger-bind-opt${session?.sessionId === s.sessionId && !manualSessionId ? ' selected' : ''}${disabled ? ' disabled' : ''}`}
                    onClick={() => {
                      if (disabled) return
                      setSession({
                        sessionId: s.sessionId,
                        ...(s.workspaceId ? { workspaceId: s.workspaceId } : {}),
                        ...(s.workspaceRef ? { workspaceRef: s.workspaceRef } : {}),
                        ...(s.surfaceId ? { surfaceId: s.surfaceId } : {}),
                        ...(s.surfaceRef ? { surfaceRef: s.surfaceRef } : {}),
                        ...(s.cwd ? { workdir: s.cwd } : {}),
                        name: s.title,
                      })
                      setManualSessionId('')
                    }}>
                    <span className="ledger-bind-radio" />
                    <span className="ledger-bind-opt-main">
                      <span className="ledger-bind-opt-titlerow">
                        <span className="ledger-bind-opt-title">{s.title}</span>
                        {s.focused && focusedCount === 1 && <span className="ledger-bind-focus" title="该 tab 在所在分屏中处于选中状态">焦点</span>}
                      </span>
                      <span className="ledger-bind-opt-meta">
                        {s.workspaceTitle || '工作区'}{typeof s.surfaceIndex === 'number' ? ` · 标签 ${s.surfaceIndex + 1}/${tabTotal}` : ''}
                      </span>
                      <span className="ledger-bind-opt-meta">{s.cwd}</span>
                      <span className="ledger-bind-opt-meta">会话 {shortSid(s.sessionId)}{s.lastActiveAt ? ` · 最近 ${fmtTime(s.lastActiveAt)}` : ''}</span>
                      {disabled && <span className="ledger-bind-opt-warn">已被「{s.boundTo}」绑定</span>}
                    </span>
                  </div>
                )
              })}
            </div>
            <div className="ledger-bind-manual">
              <span className="ledger-bind-manual-label">不在列表里?手动填会话 id</span>
              <div className="ledger-bind-manual-row">
                <input className="j-input" placeholder="会话 id" value={manualSessionId} onChange={e => { setManualSessionId(e.target.value); setSession(null) }} />
                <input className="j-input" placeholder="工作目录(手填时需要)" value={manualWorkdir} onChange={e => setManualWorkdir(e.target.value)} />
              </div>
            </div>
          </div>
        </div>

        <div className="ledger-bind-foot">
          <div className="ledger-bind-dialog-sub">
            {session || manualSessionId
              ? (group || manualGroupId
                ? '关联后:群里 @Jarvis 的消息直接进这个终端,最终回复会原样回群。'
                : '只绑会话也能用 —— 在抽屉里手动发指令;绑群后群里 @Jarvis 才会触发。')
              : (sourceTicketGroup && !groupTouched
                ? '选一个会话。群已按来源关联,不用重复绑。'
                : '选一个会话。群可以先不绑。')}
          </div>
          <div className="ledger-bind-foot-actions">
            <button className="ledger-btn" onClick={onClose}>取消</button>
            <button className="ledger-btn primary" disabled={!canConfirm} onClick={confirm}>确认关联</button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}

/** 产物:链接 / 文件(文件落盘),添加表单 + 行内删除确认(5 秒回退)。 */
function ArtifactSection({ task, busy, act }: {
  task: LedgerTask
  busy: boolean
  act(fn: () => Promise<unknown>, okMsg?: string): Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [kind, setKind] = useState<'link' | 'file'>('link')
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [desc, setDesc] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [error, setError] = useState('')
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])

  const askDelete = (id: string) => {
    setConfirmId(id)
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => setConfirmId(null), 5000)
  }
  const reset = () => { setName(''); setUrl(''); setDesc(''); setFile(null); setError('') }
  const toggleForm = () => { if (open) reset(); setOpen(o => !o) }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!name.trim()) { setError('请输入产物名称'); return }
    if (kind === 'link' && !url.trim()) { setError('请填写链接'); return }
    if (kind === 'file' && !file) { setError('请选择文件'); return }
    if (kind === 'file' && file && file.size > 10 * 1024 * 1024) { setError('文件不能超过 10 MB'); return }
    setError('')
    try {
      const dataBase64 = kind === 'file' && file ? await readFileBase64(file) : undefined
      await act(() => postOk(`/api/ledger/${encodeURIComponent(task.id)}/artifacts`, {
        kind,
        name: name.trim(),
        ...(kind === 'link' ? { url: url.trim() } : {}),
        ...(kind === 'file' && file
          ? { fileName: file.name, mimeType: file.type || 'application/octet-stream', dataBase64 }
          : {}),
        ...(desc.trim() ? { description: desc.trim() } : {}),
      }), kind === 'file' ? '文件已保存' : '链接产物已记录')
      reset()
      setOpen(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const fileHref = (a: LedgerArtifact) => a.kind === 'file'
    ? `/api/ledger/${encodeURIComponent(task.id)}/artifacts/${encodeURIComponent(a.id)}/file`
    : a.url

  return (
    <div className="ledger-ws-section">
      <div className="ledger-ws-head">
        <span className="ledger-ws-title">产物 <span className="ledger-ws-count">{task.artifacts.length}</span></span>
        <button className="ledger-ws-add" onClick={toggleForm}>{open ? '收起' : '＋ 添加产物'}</button>
      </div>
      {task.artifacts.length === 0 && !open ? (
        <div className="ledger-ws-empty">还没有产物,先记录一个链接或文件。</div>
      ) : (
        <div className="ledger-ws-list">
          {task.artifacts.map(a => (
            <article className="ledger-ws-row" key={a.id}>
              <div className="ledger-ws-row-head">
                <span className={`ledger-ws-type${a.kind === 'file' ? ' file' : ''}`}>{a.kind === 'file' ? '文件' : '链接'}</span>
                <a className="ledger-ws-name" href={fileHref(a)} target="_blank" rel="noreferrer" title={a.url || a.fileName || a.name}>
                  {a.name} {a.kind === 'file' ? '↓' : '↗'}
                </a>
                <button className="ledger-row-del" disabled={busy} onClick={() => askDelete(a.id)} title="删除产物" aria-label={`删除产物 ${a.name}`}>
                  <span aria-hidden="true">✕</span>
                </button>
              </div>
              {a.description && <p className="ledger-ws-desc">{a.description}</p>}
              <div className="ledger-ws-meta">
                {a.kind === 'file' ? `${a.fileName ?? '文件'}${a.size ? ` · ${a.size}` : ''}` : '外部链接'}
                {' · '}{a.actor ?? 'Sir'}{a.createdAt ? ` · ${fmtTime(a.createdAt)}` : ''}
              </div>
              {confirmId === a.id && (
                <div className="ledger-ws-confirm">
                  <span>确定删除这个产物？</span>
                  <button className="ledger-mini-btn danger" disabled={busy} onClick={() => { setConfirmId(null); void act(() => deleteOk(`/api/ledger/${encodeURIComponent(task.id)}/artifacts/${encodeURIComponent(a.id)}`), '产物已删除') }}>删除</button>
                  <button className="ledger-mini-btn" onClick={() => setConfirmId(null)}>取消</button>
                </div>
              )}
            </article>
          ))}
        </div>
      )}
      {open && (
        <form className="ledger-ws-form" onSubmit={submit}>
          <div className="ledger-artifact-kind">
            <button type="button" className={kind === 'link' ? 'on' : ''} onClick={() => setKind('link')}>添加链接</button>
            <button type="button" className={kind === 'file' ? 'on' : ''} onClick={() => setKind('file')}>上传文件</button>
          </div>
          <label>产物名称<input className="j-input" value={name} onChange={e => setName(e.target.value)} /></label>
          {kind === 'link' ? (
            <label>链接<input className="j-input" value={url} onChange={e => setUrl(e.target.value)} placeholder="https://" /></label>
          ) : (
            <label>选择文件(≤10 MB)<input className="j-input" type="file" onChange={e => setFile(e.target.files?.[0] ?? null)} /></label>
          )}
          <label>说明(可选)<textarea className="j-input" rows={2} value={desc} onChange={e => setDesc(e.target.value)} /></label>
          {error && <p className="ledger-form-error">{error}</p>}
          <div className="ledger-ws-form-actions">
            <button type="button" onClick={() => { reset(); setOpen(false) }}>取消</button>
            <button type="submit" className="save">保存</button>
          </div>
        </form>
      )}
    </div>
  )
}

/** 上线待办:勾选 / 分类 / 截止时间。 */
function TodoSection({ task, busy, act }: {
  task: LedgerTask
  busy: boolean
  act(fn: () => Promise<unknown>, okMsg?: string): Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [content, setContent] = useState('')
  const [category, setCategory] = useState('')
  const [due, setDue] = useState('')
  const doneCount = task.todos.filter(t => t.completed).length

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!content.trim()) return
    await act(() => postOk(`/api/ledger/${encodeURIComponent(task.id)}/todos`, {
      content: content.trim(),
      ...(category.trim() ? { category: category.trim() } : {}),
      ...(due ? { dueDate: due.slice(5) } : {}),
    }), '待办已添加')
    setContent(''); setCategory(''); setDue(''); setOpen(false)
  }

  return (
    <div className="ledger-ws-section">
      <div className="ledger-ws-head">
        <span className="ledger-ws-title">上线待办 <span className="ledger-ws-count">{doneCount}/{task.todos.length}</span></span>
        <button className="ledger-ws-add" onClick={() => setOpen(o => !o)}>{open ? '收起' : '＋ 添加待办'}</button>
      </div>
      {task.todos.length === 0 && !open ? (
        <div className="ledger-ws-empty">还没有上线待办。</div>
      ) : (
        <div className="ledger-ws-list">
          {task.todos.map(td => (
            <label className={`ledger-todo-item${td.completed ? ' done' : ''}`} key={td.id}>
              <input
                type="checkbox"
                checked={td.completed}
                disabled={busy}
                onChange={e => void act(() => patchJSON(`/api/ledger/${encodeURIComponent(task.id)}/todos/${encodeURIComponent(td.id)}`, { completed: e.target.checked }))}
              />
              <span className="ledger-todo-text">{td.content}</span>
              <span className="ledger-todo-meta">{[td.category, td.dueDate].filter(Boolean).join(' · ')}</span>
            </label>
          ))}
        </div>
      )}
      {open && (
        <form className="ledger-ws-form" onSubmit={submit}>
          <label>待办内容<input className="j-input" value={content} onChange={e => setContent(e.target.value)} /></label>
          <div className="ledger-ws-form-grid">
            <label>分类<input className="j-input" value={category} onChange={e => setCategory(e.target.value)} placeholder="上线" /></label>
            <label>截止时间<input className="j-input" type="date" value={due} onChange={e => setDue(e.target.value)} /></label>
          </div>
          <div className="ledger-ws-form-actions">
            <button type="button" onClick={() => setOpen(false)}>取消</button>
            <button type="submit" className="save">保存</button>
          </div>
        </form>
      )}
    </div>
  )
}

/** 备注:倒序展示 + 作者/时间 + 删除确认。 */
function NoteSection({ task, busy, act }: {
  task: LedgerTask
  busy: boolean
  act(fn: () => Promise<unknown>, okMsg?: string): Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [content, setContent] = useState('')
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])

  const askDelete = (id: string) => {
    setConfirmId(id)
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => setConfirmId(null), 5000)
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!content.trim()) return
    await act(() => postOk(`/api/ledger/${encodeURIComponent(task.id)}/notes`, { content: content.trim() }), '备注已添加')
    setContent('')
    setOpen(false)
  }

  return (
    <div className="ledger-ws-section">
      <div className="ledger-ws-head">
        <span className="ledger-ws-title">备注 <span className="ledger-ws-count">{task.notes.length}</span></span>
        <button className="ledger-ws-add" onClick={() => setOpen(o => !o)}>{open ? '收起' : '＋ 写备注'}</button>
      </div>
      {task.notes.length === 0 && !open ? (
        <div className="ledger-ws-empty">还没有备注。</div>
      ) : (
        <div className="ledger-ws-list">
          {[...task.notes].reverse().map(n => (
            <article className="ledger-note-item" key={n.id}>
              <p>{n.content}</p>
              <div className="ledger-note-tail">
                <time>{n.author === 'sir' ? 'Sir' : 'Jarvis'} · {fmtTime(n.createdAt)}</time>
                <button className="ledger-row-del" disabled={busy} onClick={() => askDelete(n.id)} title="删除备注" aria-label="删除备注">
                  <span aria-hidden="true">✕</span>
                </button>
              </div>
              {confirmId === n.id && (
                <div className="ledger-ws-confirm">
                  <span>确定删除这条备注？</span>
                  <button className="ledger-mini-btn danger" disabled={busy} onClick={() => { setConfirmId(null); void act(() => deleteOk(`/api/ledger/${encodeURIComponent(task.id)}/notes/${encodeURIComponent(n.id)}`), '备注已删除') }}>删除</button>
                  <button className="ledger-mini-btn" onClick={() => setConfirmId(null)}>取消</button>
                </div>
              )}
            </article>
          ))}
        </div>
      )}
      {open && (
        <form className="ledger-ws-form" onSubmit={submit}>
          <label>备注内容<textarea className="j-input" rows={3} value={content} onChange={e => setContent(e.target.value)} /></label>
          <div className="ledger-ws-form-actions">
            <button type="button" onClick={() => setOpen(false)}>取消</button>
            <button type="submit" className="save">保存</button>
          </div>
        </form>
      )}
    </div>
  )
}
