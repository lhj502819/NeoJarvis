import { docGet, docPut } from '../shared/docs.js'

/**
 * 执行者写给「群」的那段话(Claude Code / 小弟在 report_execution 里产出)。
 *
 * 为什么要它:任务完成后往来源群回复,原来要过一道 Jarvis 的 LLM 重写 ——
 * 多一次调用、多几秒、还容易把执行者的原话转述失真。执行者最清楚自己干了什么,
 * 让它顺手写 3 行「给群里看的话」,Jarvis 原样转发即可,只保留出口控制与失败兜底。
 */
const DOC_KIND = 'subtask-group-note'

export async function saveGroupNote(userId: string, subtaskId: string, note: string): Promise<void> {
  const text = String(note ?? '').trim()
  if (!text) return
  await docPut(userId, DOC_KIND, subtaskId, { note: text.slice(0, 2000), at: Date.now() })
    .catch(err => console.log(`[report] 群消息暂存失败(不阻塞): ${err instanceof Error ? err.message : String(err)}`))
}

export async function getGroupNote(userId: string, subtaskId: string): Promise<string | null> {
  try {
    const doc = await docGet<{ note?: string }>(userId, DOC_KIND, subtaskId)
    const text = String(doc?.note ?? '').trim()
    return text || null
  } catch {
    return null
  }
}
