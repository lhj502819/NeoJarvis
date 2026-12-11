import { useCallback, useEffect, useState } from 'react'
import { fetchJSON, putJSON } from '../../api/client'

/**
 * 长期记忆(可视化):Jarvis 从执行里自动沉淀的「全局规则 + 按仓库的知识/坑」。
 * 本体是 Markdown 文件(~/.jarvis/memory/),这里直接改、保存即写回文件。
 */

type MemoryType = '知识' | '坑' | '规则'

interface MemoryEntry {
  type: MemoryType
  text: string
  date: string
  commit?: string
}

interface RepoMemory {
  repoKey: string
  label: string
  roots: string[]
  entries: MemoryEntry[]
}

interface MemoryResponse {
  ok: boolean
  global: MemoryEntry[]
  repos: RepoMemory[]
  limits?: { global: number; repo: number }
}

const TYPE_OPTIONS: MemoryType[] = ['知识', '坑', '规则']
const today = () => new Date().toISOString().slice(0, 10)

function badgeClass(type: MemoryType): string {
  return type === '坑' ? 'pitfall' : type === '规则' ? 'rule' : 'knowledge'
}

function EntryList(props: {
  title: string
  subtitle?: string
  entries: MemoryEntry[]
  limit?: number
  saving: boolean
  onChange: (entries: MemoryEntry[]) => void
  onSave: () => void
}) {
  const { title, subtitle, entries, limit, saving, onChange, onSave } = props
  const [draftType, setDraftType] = useState<MemoryType>('坑')
  const [draftText, setDraftText] = useState('')

  const update = (index: number, text: string) => {
    onChange(entries.map((e, i) => (i === index ? { ...e, text } : e)))
  }
  const remove = (index: number) => {
    onChange(entries.filter((_, i) => i !== index))
  }
  const add = () => {
    const text = draftText.replace(/\s+/g, ' ').trim()
    if (!text) return
    onChange([...entries, { type: draftType, text, date: today() }])
    setDraftText('')
  }

  return (
    <section className="memory-card">
      <div className="memory-card-head">
        <div>
          <div className="memory-card-title">{title}</div>
          {subtitle && <div className="memory-card-sub">{subtitle}</div>}
        </div>
        <div className="memory-card-tools">
          <span className="memory-count">{entries.length}{limit ? ` / ${limit}` : ''} 条</span>
          <button className="ledger-btn primary" disabled={saving} onClick={onSave}>
            {saving ? '保存中…' : '保存'}
          </button>
        </div>
      </div>

      {entries.length === 0 ? (
        <div className="memory-empty">还没有记忆。</div>
      ) : (
        <div className="memory-rows">
          {entries.map((entry, index) => (
            <div className="memory-row" key={index}>
              <span className={`memory-badge ${badgeClass(entry.type)}`}>{entry.type}</span>
              <textarea
                className="memory-text"
                rows={2}
                value={entry.text}
                onChange={e => update(index, e.target.value)}
              />
              <div className="memory-row-side">
                <span className="memory-meta">{entry.date}{entry.commit ? ` · ${entry.commit}` : ''}</span>
                <button className="memory-del" title="删除(保存后生效)" onClick={() => remove(index)}>×</button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="memory-add">
        <select value={draftType} onChange={e => setDraftType(e.target.value as MemoryType)}>
          {TYPE_OPTIONS.map(t => <option key={t} value={t}>{t}</option>)}
        </select>
        <input
          value={draftText}
          placeholder="新增一条,例如:分支必须用 feature/,feat/ 被保护"
          onChange={e => setDraftText(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') add() }}
        />
        <button className="ledger-btn" disabled={!draftText.trim()} onClick={add}>添加</button>
      </div>
    </section>
  )
}

export default function MemoryPage() {
  const [data, setData] = useState<MemoryResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setData(await fetchJSON<MemoryResponse>('/api/memory'))
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const saveGlobal = async () => {
    if (!data) return
    setSaving('global')
    try {
      await putJSON('/api/memory/global', { entries: data.global })
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving('')
    }
  }

  const saveRepo = async (repo: RepoMemory) => {
    setSaving(repo.repoKey)
    try {
      await putJSON('/api/memory/repo', {
        repoKey: repo.repoKey,
        label: repo.label,
        roots: repo.roots,
        entries: repo.entries,
      })
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving('')
    }
  }

  if (loading && !data) return <div className="memory-page"><div className="memory-empty">加载中…</div></div>

  return (
    <div className="memory-page">
      <div className="memory-head">
        <h1>记忆</h1>
        <p>Jarvis 从每次执行里自动沉淀的长期记忆。直接改，保存后下一轮生效。</p>
      </div>
      {error && <div className="memory-error">⚠️ {error}</div>}
      {data && (
        <>
          <EntryList
            title="全局规则"
            subtitle="你的纠正与偏好，每次思考都会带上"
            entries={data.global}
            limit={data.limits?.global}
            saving={saving === 'global'}
            onChange={global => setData({ ...data, global })}
            onSave={() => { void saveGlobal() }}
          />
          {data.repos.length === 0 ? (
            <div className="memory-empty">还没有仓库记忆 —— 干完一段活会自动出现。</div>
          ) : data.repos.map(repo => (
            <EntryList
              key={repo.repoKey}
              title={repo.label || repo.repoKey}
              subtitle={repo.repoKey}
              entries={repo.entries}
              limit={data.limits?.repo}
              saving={saving === repo.repoKey}
              onChange={entries => setData({
                ...data,
                repos: data.repos.map(r => (r.repoKey === repo.repoKey ? { ...r, entries } : r)),
              })}
              onSave={() => { void saveRepo(repo) }}
            />
          ))}
        </>
      )}
    </div>
  )
}
