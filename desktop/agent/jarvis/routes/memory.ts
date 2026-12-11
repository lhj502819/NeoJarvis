import { Router } from 'express'
import {
  GLOBAL_LIMIT, REPO_LIMIT,
  listRepoMemories, readGlobalMemory, writeGlobalMemory, writeRepoMemory,
  type MemoryEntry, type MemoryType,
} from '../memory-store.js'

/**
 * 长期记忆查看/编辑 API。
 * 记忆本体是文件(~/.jarvis/memory/<userId>/),这里只做读取与整库保存;
 * 写入仍走 memory-store 的原子写 + 去重/上限。
 */

const TYPES = new Set<MemoryType>(['知识', '坑', '规则'])
const MAX_TEXT = 200

/** 校验并清洗前端提交的条目;非法条目直接丢弃。 */
export function sanitizeEntries(input: unknown): MemoryEntry[] {
  if (!Array.isArray(input)) return []
  const out: MemoryEntry[] = []
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as Record<string, unknown>
    const type = String(item.type ?? '') as MemoryType
    const text = String(item.text ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT)
    if (!TYPES.has(type) || !text) continue
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(item.date ?? ''))
      ? String(item.date)
      : new Date().toISOString().slice(0, 10)
    const commit = typeof item.commit === 'string' && /^[0-9a-f]{4,40}$/i.test(item.commit)
      ? item.commit
      : undefined
    out.push({ type, text, date, ...(commit ? { commit } : {}) })
  }
  return out
}

export function memoryRoutes(): Router {
  const router = Router()

  router.get('/api/memory', async (req, res) => {
    try {
      const [globalEntries, repos] = await Promise.all([
        readGlobalMemory(req.userId!),
        listRepoMemories(req.userId!),
      ])
      res.json({ ok: true, global: globalEntries, repos, limits: { global: GLOBAL_LIMIT, repo: REPO_LIMIT } })
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  router.put('/api/memory/global', async (req, res) => {
    try {
      const entries = sanitizeEntries(req.body?.entries)
      await writeGlobalMemory(req.userId!, entries)
      res.json({ ok: true, global: await readGlobalMemory(req.userId!) })
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  router.put('/api/memory/repo', async (req, res) => {
    const repoKey = typeof req.body?.repoKey === 'string' ? req.body.repoKey.trim() : ''
    if (!repoKey) { res.status(400).json({ ok: false, error: '缺少 repoKey' }); return }
    try {
      const existing = (await listRepoMemories(req.userId!)).find(r => r.repoKey === repoKey)
      const entries = sanitizeEntries(req.body?.entries)
      const label = typeof req.body?.label === 'string' && req.body.label.trim()
        ? req.body.label.trim()
        : (existing?.label || repoKey)
      const roots = Array.isArray(req.body?.roots)
        ? (req.body.roots as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim() !== '')
        : (existing?.roots ?? [])
      await writeRepoMemory(req.userId!, repoKey, { label, roots, entries })
      res.json({ ok: true, repo: { repoKey, label, roots, entries } })
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  return router
}
