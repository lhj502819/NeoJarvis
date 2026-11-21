import { useCallback, useEffect, useMemo, useState } from 'react'
import { fetchJSON, postJSON, patchJSON } from '../../api/client'

/**
 * 任务账本(看板)—— 行云/本地/京ME 统一任务账本,类 task-hud 泳道。
 * Sir 侧操作 actor='user':done/shelved/待上线 都能设(代码层只对 Agent 拒绝);
 * ⚡ 派发把指令投进后台车道,Jarvis think → create_task 自动认领挂接。
 */

type LedgerStatus =
  | 'todo' | 'in_progress' | 'waiting_user'
  | 'ready_for_integration' | 'verifying' | 'ready_for_release'
  | 'done' | 'shelved'

interface LedgerClaim {
  claimId: string; platform: string; agentName: string
  workdir?: string; branch?: string; jarvisTaskId?: string
  startedAt: string; endedAt?: string
}
interface LedgerTodo { id: string; content: string; category?: string; dueDate?: string; completed: boolean; completionNote?: string; createdAt: string }
interface LedgerArtifact { id: string; kind: 'link' | 'file'; name: string; url?: string; filePath?: string; description?: string }
interface LedgerNote { id: string; content: string; author: 'jarvis' | 'sir'; createdAt: string }
interface LedgerTask {
  id: string; source: 'local' | 'xingyun' | 'jdsme'; externalRef?: string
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

function sourceBadge(t: LedgerTask): string {
  if (t.source === 'xingyun') return `行云·${t.externalRef ?? ''}`
  if (t.source === 'jdsme') return '京ME'
  return '本地'
}

function fmtTime(iso: string): string {
  const d = new Date(iso)
  return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function LedgerPage() {
  const [tasks, setTasks] = useState<LedgerTask[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [filterSource, setFilterSource] = useState<'all' | 'xingyun' | 'local' | 'jdsme'>('all')
  const [search, setSearch] = useState('')
  const [creating, setCreating] = useState(false)
  const [busy, setBusy] = useState(false)
  const [hint, setHint] = useState('')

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

  return (
    <div className="ledger-page">
      <div className="ledger-header">
        <div className="ledger-header-title">
          <span className="ledger-title">任务账本</span>
          <span className="ledger-sub">{openCount} 个活动 · {tasks.filter(t => t.status === 'waiting_user').length} 个待我处理 · 上线待办 {tasks.reduce((n, t) => n + t.todos.filter(td => !td.completed).length, 0)} 条未完成</span>
        </div>
        <input className="ledger-search" placeholder="按任务名模糊搜索…" value={search} onChange={e => setSearch(e.target.value)} />
        <div className="ledger-chips">
          {(['all', 'xingyun', 'local', 'jdsme'] as const).map(s => (
            <button key={s} className={`ledger-chip${filterSource === s ? ' active' : ''}`} onClick={() => setFilterSource(s)}>
              {s === 'all' ? '全部' : s === 'xingyun' ? '行云' : s === 'local' ? '本地' : '京ME'}
            </button>
          ))}
        </div>
        <button className="ledger-new-btn" onClick={() => setCreating(c => !c)}>＋ 新建任务</button>
      </div>

      {hint && <div className="ledger-hint">{hint}</div>}

      {creating && <TaskCreateForm onDone={() => { setCreating(false); void load() }} />}

      <div className="ledger-board">
        {BOARD_ORDER.map(status => {
          const colTasks = filtered.filter(t => t.status === status)
          return (
            <div key={status} className={`ledger-col${status === 'done' || status === 'shelved' ? ' closed-col' : ''}`}>
              <div className="ledger-col-head">
                <span className="ledger-col-dot" style={{ background: STATUS_COLOR[status] }} />
                <span className="ledger-col-name" style={{ color: STATUS_COLOR[status] }}>{STATUS_LABEL[status]}</span>
                <span className="ledger-col-count">{colTasks.length}</span>
              </div>
              <div className="ledger-col-body">
                {colTasks.map(t => {
                  const claim = t.claims.find(c => !c.endedAt)
                  const openTodos = t.todos.filter(td => !td.completed).length
                  return (
                    <div key={t.id} className="ledger-card" onClick={() => setSelectedId(t.id)}>
                      <div className="ledger-card-top">
                        <span className={`ledger-badge src-${t.source}`}>{sourceBadge(t)}</span>
                        {t.priority !== 'medium' && <span className={`ledger-prio p-${t.priority}`}>{t.priority === 'high' ? '高' : '低'}</span>}
                      </div>
                      <div className="ledger-card-title">{t.title}</div>
                      {claim && <div className="ledger-card-claim">▸ {claim.platform}·{claim.agentName}</div>}
                      <div className="ledger-card-meta">
                        {t.branch ? `${t.branch} · ` : ''}产物 {t.artifacts.length} · 待办 {openTodos}
                      </div>
                    </div>
                  )
                })}
                {colTasks.length === 0 && <div className="ledger-col-empty">—</div>}
              </div>
            </div>
          )
        })}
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
  const [noteDraft, setNoteDraft] = useState('')
  const [todoDraft, setTodoDraft] = useState('')
  const active = task.claims.find(c => !c.endedAt)
  const ended = task.claims.filter(c => c.endedAt)
  const flow: LedgerStatus[] = ['todo', 'in_progress', 'ready_for_integration', 'verifying', 'ready_for_release', 'done']

  return (
    <aside className="ledger-detail">
      <div className="ledger-detail-head">
        <span className={`ledger-badge src-${task.source}`}>{sourceBadge(task)}</span>
        <span className="ledger-detail-title">{task.title}</span>
        <span className="ledger-status-pill" style={{ background: STATUS_COLOR[task.status] + '22', color: STATUS_COLOR[task.status] }}>{STATUS_LABEL[task.status]}</span>
        <button className="ledger-detail-close" onClick={onClose}>×</button>
      </div>
      {task.description && <p className="ledger-detail-desc">{task.description}</p>}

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

      <div className="ledger-section-label">执行认领</div>
      {active ? (
        <div className="ledger-claim-box">
          <div className="ledger-claim-name">当前执行:{active.platform}·{active.agentName}</div>
          <div className="ledger-claim-meta">
            认领 {fmtTime(active.startedAt)}{active.branch ? ` · ${active.branch}` : ''}{active.workdir ? ` · ${active.workdir}` : ''}
          </div>
        </div>
      ) : <div className="ledger-empty-line">当前无执行者</div>}
      {ended.slice(-2).reverse().map(c => (
        <div key={c.claimId} className="ledger-claim-ended">最近执行:{c.platform}·{c.agentName} · {fmtTime(c.startedAt)} → 已结束</div>
      ))}

      {task.artifacts.length > 0 && (
        <>
          <div className="ledger-section-label">产物({task.artifacts.length})</div>
          {task.artifacts.map(a => (
            <div key={a.id} className="ledger-line-item">
              {a.kind === 'link' && a.url
                ? <a href={a.url} target="_blank" rel="noreferrer">📄 {a.name}</a>
                : <span>📦 {a.name}{a.filePath ? `(${a.filePath})` : ''}</span>}
              {a.description && <span className="ledger-item-desc">{a.description}</span>}
            </div>
          ))}
        </>
      )}

      <div className="ledger-section-label">上线待办</div>
      {task.todos.length === 0 && <div className="ledger-empty-line">无</div>}
      {task.todos.map(td => (
        <label key={td.id} className="ledger-todo-row">
          <input
            type="checkbox"
            checked={td.completed}
            disabled={busy}
            onChange={e => act(() => patchJSON(`/api/ledger/${encodeURIComponent(task.id)}/todos/${encodeURIComponent(td.id)}`, { completed: e.target.checked }))}
          />
          <span className={td.completed ? 'done' : ''}>{td.content}{td.category ? ` [${td.category}]` : ''}{td.dueDate ? ` (截止 ${td.dueDate})` : ''}</span>
        </label>
      ))}
      <div className="ledger-inline-add">
        <input className="j-input" placeholder="新增上线待办,回车登记" value={todoDraft}
          onChange={e => setTodoDraft(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && todoDraft.trim()) {
              const v = todoDraft.trim()
              setTodoDraft('')
              void act(() => postJSON(`/api/ledger/${encodeURIComponent(task.id)}/todos`, { content: v }))
            }
          }} />
      </div>

      <div className="ledger-section-label">备注</div>
      {task.notes.slice(-5).map(n => (
        <div key={n.id} className="ledger-note-row">
          <span className="ledger-note-author">{n.author === 'sir' ? 'Sir' : 'Jarvis'}</span>
          <span className="ledger-note-content">{n.content}</span>
          <span className="ledger-note-time">{fmtTime(n.createdAt)}</span>
        </div>
      ))}
      <div className="ledger-inline-add">
        <input className="j-input" placeholder="记一条备注,回车提交" value={noteDraft}
          onChange={e => setNoteDraft(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && noteDraft.trim()) {
              const v = noteDraft.trim()
              setNoteDraft('')
              void act(() => postJSON(`/api/ledger/${encodeURIComponent(task.id)}/notes`, { content: v }))
            }
          }} />
      </div>

      <div className="ledger-actions">
        <button className="ledger-btn primary" disabled={busy || task.status === 'done' || task.status === 'shelved'}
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
    </aside>
  )
}
