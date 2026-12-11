import { docGet, docPut } from '../shared/docs.js'

/**
 * Ticket 执行接力(用户核心诉求:同一个 ticket 的上下文不能断)。
 *
 * 每次有 ticket 来源(行云卡 / 京ME 群 / 京ME 私聊)的任务派给小弟后,把
 * 「ticketKey → 本次执行的 subtask / 会话 id」登记下来;同一 ticket 再来活时,
 * dispatch 先查这里,直接接上次的小弟现场:
 *   - Claude 运行时:带 sessionId 走 SDK resume —— 真正的会话续接(记忆完整)
 *   - Pi 运行时:走压缩历史注入(回合/工具轨迹/comms ≤30K)
 *
 * 与 assignee/关键词启发式(findLastSubtaskForReuse)的区别:那是"猜",这是
 * "同一个票据"的确定性绑定 —— 换 assignee、隔天再来,都能接上。
 */

const KIND = 'ticket-run'

export interface TicketRunRecord {
  ticketKey: string
  subtaskId: string
  /** Claude 运行时的 SDK 会话 id(resume 用);Pi 运行时为空 */
  sessionId?: string
  runtime: 'claude' | 'pi'
  assignee: string
  domain?: string
  at: number
}

/** 文档 key:encodeURIComponent 压平 ':' 等字符,截断防超长 */
function docKey(ticketKey: string): string {
  return encodeURIComponent(ticketKey).slice(0, 180)
}

export async function recordTicketRun(
  userId: string,
  ticketKey: string,
  record: Omit<TicketRunRecord, 'ticketKey'>,
): Promise<void> {
  if (!ticketKey) return
  await docPut(userId, KIND, docKey(ticketKey), { ...record, ticketKey })
}

export async function findTicketRun(userId: string, ticketKey: string): Promise<TicketRunRecord | null> {
  if (!ticketKey) return null
  const record = await docGet<TicketRunRecord>(userId, KIND, docKey(ticketKey))
  if (!record || !record.subtaskId) return null
  return record
}

export const _internals = { KIND, docKey }
