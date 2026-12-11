import { XingyunClient } from './xingyun-client.js'
import { getXingyunInstance } from './xingyun.js'
import { addLedgerTask, getLedgerTask, listLedgerTasks, updateLedgerTask, bindLedgerTicket } from '../../jarvis/ledger.js'
import { docPut } from '../../shared/docs.js'

/**
 * 行云迭代 → 任务账本 对账同步(P3 行云适配器,机制对齐 task-hud sync_current_iteration):
 *
 * 每日巡检类定时任务触发时,由**代码层**调用行云接口拉取「我创建∨我处理∨我负责」
 * 的未完成卡片并 upsert 进任务账本(source='xingyun',同卡幂等更新);
 * 行云侧已关闭但账本还在途的任务,按外部事实自动置 done(note 注明是代码同步,
 * 不是 Agent 自判 —— 与「done 仅 Sir」纪律不冲突:纪律防的是模型自称完成)。
 * diff 持久化('xingyun-sync' 文档)并渲染成播报文本,注入巡检任务的 prompt,
 * agent 只负责汇总播报与决策 —— 数据获取不再依赖 agent。
 */

export interface XingyunSyncDiff {
  at: string
  total: number
  added: Array<{ ledgerId: string; title: string; cardUrl: string; statusDesc: string }>
  closed: Array<{ ledgerId: string; title: string }>
}

/** 拉取当前迭代 + 账本对账。cookie 失效等错误原样抛出(调用方决定如何播报)。client 可注入(单测)。 */
export async function syncXingyunIteration(
  userId: string,
  client: XingyunClient = new XingyunClient(),
  opts: { includeDone?: boolean } = {},
): Promise<XingyunSyncDiff> {
  const cfg = await getXingyunInstance(userId)
  if (!cfg.sprintId) throw new Error('行云迭代未配置(配置页 → 事件源 → sprintId)')
  const tasks = await client.fetchCurrentIterationTasks(cfg.sprintId, undefined, { includeDone: opts.includeDone === true })

  const diff: XingyunSyncDiff = { at: new Date().toISOString(), total: tasks.length, added: [], closed: [] }
  const openCardIds = new Set<string>()
  for (const t of tasks) {
    openCardIds.add(t.cardId)
    const existing = await getLedgerTask(userId, `xingyun:${t.cardId}`)
    const isNew = !existing
    const description = [t.description, t.descLink ? `需求文档:${t.descLink}` : ''].filter(Boolean).join('\n\n')
    await addLedgerTask(userId, {
      source: 'xingyun',
      externalRef: t.cardId,
      title: t.title,
      ...(description ? { description } : {}),
    })
    // 票据信息落到账本上:卡片号 + 卡片链接,账本上可直接点开行云
    await bindLedgerTicket(userId, `xingyun:${t.cardId}`, {
      ticketKey: `xingyun:${t.cardId}`,
      ticket: {
        kind: 'card',
        chatId: t.cardId,
        chatName: t.title,
        cardCode: t.cardId,
        ...(t.cardUrl ? { cardUrl: t.cardUrl } : {}),
      },
    }).catch(() => {})
    if (isNew) {
      diff.added.push({ ledgerId: `xingyun:${t.cardId}`, title: t.title, cardUrl: t.cardUrl, statusDesc: t.statusDesc })
      // 含已完成模式下,新拉进来的已完成卡直接标 done(它们本来就已经结束了)
      if (t.statusDesc.includes('已完成')) {
        await updateLedgerTask(userId, `xingyun:${t.cardId}`, { status: 'done' }, { actor: 'user', note: '行云卡片已完成,同步时直接入账为已完成' }).catch(() => {})
      }
    }
  }

  // 行云侧已消失的卡:详情确认确实关闭(code=7)→ 账本任务自动 done;被挪到别的迭代则跳过
  const ledgerTasks = await listLedgerTasks(userId, { source: 'xingyun', includeClosed: true })
  for (const lt of ledgerTasks) {
    if (lt.status === 'done' || lt.status === 'shelved') continue
    const cardId = lt.externalRef ?? lt.id.replace(/^xingyun:/, '')
    if (openCardIds.has(cardId)) continue
    const statusCode = await client.cardStatusCode(cardId).catch(() => null)
    if (statusCode !== 7) continue
    await updateLedgerTask(userId, lt.id, { status: 'done' }, { actor: 'user', note: '行云卡片已关闭,代码同步自动关闭(非 Agent 判定)' })
    diff.closed.push({ ledgerId: lt.id, title: lt.title })
  }

  await docPut(userId, 'xingyun-sync', 'latest', diff)
  return diff
}

/** 渲染成播报文本(注入巡检任务的 prompt;空 diff 给一句干净的话)。 */
export function renderXingyunSync(diff: XingyunSyncDiff): string {
  const lines: string[] = [`当前迭代我的未完成行云任务共 ${diff.total} 条(已同步进任务账本)。`]
  if (diff.added.length > 0) {
    lines.push('新增卡片(账本已登记,待 Sir 决定是否派发):')
    for (const a of diff.added) lines.push(`- ${a.ledgerId}「${a.title}」[${a.statusDesc}]${a.cardUrl ? ` ${a.cardUrl}` : ''}`)
  }
  if (diff.closed.length > 0) {
    lines.push('行云侧已关闭,账本任务自动完成:')
    for (const c of diff.closed) lines.push(`- ${c.ledgerId}「${c.title}」`)
  }
  if (diff.added.length === 0 && diff.closed.length === 0) lines.push('与上次同步相比没有变化。')
  return lines.join('\n')
}

/** cron 占位符 {{xingyun:iteration}} 的渲染:同步成功给 diff 文本,失败给明确的报错说明。 */
export async function renderXingyunPlaceholder(userId: string): Promise<string> {
  try {
    const diff = await syncXingyunIteration(userId)
    return renderXingyunSync(diff)
  } catch (err) {
    return `⚠️ 行云同步失败:${err instanceof Error ? err.message : String(err)}。请在 task-hud 重新同步行云刷新登录态后重试。`
  }
}
