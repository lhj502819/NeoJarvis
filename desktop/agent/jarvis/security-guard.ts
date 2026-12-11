import { docPut } from '../shared/docs.js'
import { peekCurrentOrigin } from './task-origin.js'

/**
 * 安全闸(代码层,不靠模型自觉)。
 *
 * 身份只认代码注入的来源标注:
 * - 无事件来源(网页/本机登录、内部任务) = 唯一主人 Sir;
 * - 京ME 等事件来源 = router 比对的 isOwner(sender == ownerErp);
 * - isOwner === false → 只允许对话/只读工具,所有会改状态或对外发送的工具一律拒绝并审计。
 */

export interface OwnerGateDecision {
  allowed: boolean
  reason?: string
  sender?: string
}

/** 纯函数,便于单测:null/undefined 视为本机主人。 */
export function decideOwnerGate(
  origin: { isOwner?: boolean; sender?: string; chatName?: string } | null | undefined,
): OwnerGateDecision {
  if (!origin) return { allowed: true }
  if (origin.isOwner !== false) return { allowed: true }
  const sender = origin.sender || origin.chatName || '非主人'
  return {
    allowed: false,
    sender,
    reason: `这个操作只有 Sir 本人可以要求(当前消息来自 ${sender},不是主人),`,
  }
}

function auditBlocked(
  userId: string,
  action: string,
  decision: OwnerGateDecision,
  origin: { chatId?: string; chatName?: string; ticketKey?: string } | null,
): void {
  const entry = {
    at: new Date().toISOString(),
    action,
    sender: decision.sender ?? '',
    chatId: origin?.chatId ?? '',
    chatName: origin?.chatName ?? '',
    ticketKey: origin?.ticketKey ?? '',
  }
  console.log(`[security] 拒绝非主人操作 action=${action} sender=${entry.sender}`)
  void docPut(userId, 'security-audit', `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, entry)
    .catch(() => { /* 审计失败不影响拒绝 */ })
}

export interface ToolDenial {
  content: Array<{ type: 'text'; text: string }>
  details: Record<string, unknown>
}

/**
 * 工具入口的统一闸:允许返回 null;拒绝返回可直接作为工具结果的 ToolDenial。
 * 无事件来源(网页登录/内部流程)视为 Sir 本人。
 */
export function ownerOnly(userId: string, action: string): ToolDenial | null {
  const origin = peekCurrentOrigin()
  const decision = decideOwnerGate(origin)
  if (decision.allowed) return null
  auditBlocked(userId, action, decision, origin)
  return {
    content: [{
      type: 'text',
      text: `${decision.reason}已拒绝执行。请让 Sir 本人确认后再来。`,
    }],
    details: {},
  }
}
