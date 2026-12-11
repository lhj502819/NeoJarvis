import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { extractChromeCookie } from './xingyun-cookie.js'

/**
 * 行云 JACP 客户端(superagent-v2 P5)—— 从 task-hud 的 xingyun-client.mjs 移植的最小面。
 *
 * 认证(从弱到强,前三档零交互):
 *   1. env JARVIS_XINGYUN_COOKIE
 *   2. Jarvis 自己的缓存 ~/.jarvis/xingyun-cookie(手动同步时自动刷新)
 *   3. task-hud 等外部工具写出的 cookie 文件
 *   4. 最后兜底:直接从本机 Chrome 提取(会弹一次钥匙串授权,选「始终允许」)
 * 任何一档命中就不再往下试;401 时强制走 4 刷新一次再重试。
 */

const BASE_URL = 'http://xingyun.jd.com/jacp/api/v1'

export const JARVIS_COOKIE_FILE = join(homedir(), '.jarvis', 'xingyun-cookie')

export const DEFAULT_COOKIE_FILES = [
  JARVIS_COOKIE_FILE,
  join(homedir(), '.config', 'task-hud', 'cookie'),
  join(homedir(), '.config', 'one-decision-deploy', 'cookie'),
  join(homedir(), '.config', 'oxygen-req', 'cookie'),
]

export const DEFAULT_SPACE_ID = '233105'

/** OxygenONE 团队空间看板 URL(task-hud 同款);卡片链接从它派生 */
const BOARD_URL = 'http://xingyun.jd.com/teamspace/scrum/OxygenONE/allWorkItems'

function cardUrl(cardId: string, sprintId: string, workitemType?: string): string {
  const path = workitemType
    ? BOARD_URL.replace('/allWorkItems', `/workitems/${workitemType}`)
    : BOARD_URL
  return `${path}?sprintId=${encodeURIComponent(sprintId)}&cardId=${encodeURIComponent(cardId)}`
}

/** 看板卡上的相关人员(负责人/协作者/关注人),归属过滤第一层。 */
function peopleFrom(card: any): string[] {
  const out = new Set<string>()
  const push = (p: any) => { const erp = String(p?.erp ?? '').trim(); if (erp) out.add(erp) }
  push(card?.owner)
  for (const key of ['cooperators', 'followers']) {
    for (const p of Array.isArray(card?.[key]) ? card[key] : []) push(p)
  }
  return [...out]
}

async function readFirstCookieFile(paths: string[]): Promise<string | null> {
  for (const filePath of paths) {
    try {
      const cookie = (await readFile(filePath, 'utf8')).trim()
      if (cookie) return cookie
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
  return null
}

/** 行云卡片(仅本源关心的字段,余者原样透传 raw) */
export interface XingyunCard {
  id: string
  cardCode: string
  title: string
  status: { code: number; desc: string }
  creatorErp: string
  creatorName: string
  description: string
  url: string
  /** 看板列表能直接拿到的相关人员 ERP(负责人/协作者/关注人)——归属过滤用 */
  people: string[]
}

export class XingyunClient {
  private cachedCookie: string | null = null

  constructor(private readonly cookieFiles: string[] = DEFAULT_COOKIE_FILES) {}

  private async getCookie(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.cachedCookie) return this.cachedCookie
    const envCookie = String(process.env.JARVIS_XINGYUN_COOKIE ?? '').trim()
    if (envCookie) return (this.cachedCookie = envCookie)
    if (!forceRefresh) {
      const fromFile = await readFirstCookieFile(this.cookieFiles)
      if (fromFile) return (this.cachedCookie = fromFile)
    }
    // 兜底/强刷:直接从 Chrome 取(拿不到再退回文件)
    const fromChrome = await extractChromeCookie({ outputFile: JARVIS_COOKIE_FILE }).catch(() => null)
    if (fromChrome) return (this.cachedCookie = fromChrome)
    const fromFile = await readFirstCookieFile(this.cookieFiles)
    if (fromFile) return (this.cachedCookie = fromFile)
    throw new Error('行云登录态没拿到:请先在 Chrome 登录行云,再点一次「同步行云」;或用 JARVIS_XINGYUN_COOKIE 指定 cookie。')
  }

  private async requestOnce<T>(method: string, path: string, body: unknown, cookie: string): Promise<{ data?: T; authFailed?: boolean }> {
    const res = await fetch(`${BASE_URL}${path}`, {
      method,
      headers: { Cookie: cookie, appId: 'jacp', Accept: 'application/json', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    let envelope: { code?: number; message?: string; data?: T }
    try {
      envelope = await res.json() as typeof envelope
    } catch {
      throw new Error(`行云返回了非 JSON 响应,HTTP ${res.status}`)
    }
    if (!res.ok || [304, 401].includes(envelope.code ?? 0)) return { authFailed: true }
    if (![0, 200].includes(envelope.code ?? 0)) {
      throw new Error(`行云接口失败: code=${envelope.code} ${envelope.message ?? ''}`.trim())
    }
    return { data: envelope.data }
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let result = await this.requestOnce<T>(method, path, body, await this.getCookie())
    if (result.authFailed) {
      this.cachedCookie = null
      // 强制刷新一次(会尝试 Chrome 提取),再失败才报错
      result = await this.requestOnce<T>(method, path, body, await this.getCookie(true))
      if (result.authFailed) throw new Error('行云登录态已失效:请在 Chrome 登录行云后点一次「同步行云」')
    }
    return result.data as T
  }

  /** 我可见的迭代列表(同步时选迭代用) */
  async listSprints(spaceId = DEFAULT_SPACE_ID): Promise<Array<{ id: string; name: string; archived: boolean; startDate?: number }>> {
    const data = await this.request<any>('GET', `/spaces/sprints?spaceId=${Number(spaceId)}&queryType=0`)
    const sprints = Array.isArray(data) ? data : (data?.list ?? [])
    return sprints
      .map((s: any) => ({
        id: String(s.id),
        name: String(s.name ?? '').trim(),
        archived: Boolean(s.archived),
        startDate: typeof s.startDate === 'number' ? s.startDate : undefined,
      }))
      .sort((a: any, b: any) => Number(b.startDate ?? 0) - Number(a.startDate ?? 0))
  }

  /** 迭代下全部卡片(boardCardList,未过滤人)——源轮询用:新卡片/状态流转检测 */
  async listSprintCards(sprintId: string, spaceId = DEFAULT_SPACE_ID): Promise<XingyunCard[]> {
    const boardData = await this.request<any>('POST', '/bizSpaceCard/boardCardList', {
      sprintId: Number(sprintId),
      spaceId: Number(spaceId),
    })
    const cards: any[] = Array.isArray(boardData) ? boardData : (boardData?.list ?? [])
    return cards.map(card => ({
      id: String(card.id),
      cardCode: String(card.cardCode ?? '').trim(),
      title: String(card.cardName ?? card.name ?? '').trim(),
      status: { code: Number(card.cardStatus?.code ?? 0), desc: String(card.cardStatus?.desc ?? card.cardStatus?.statusName ?? '') },
      creatorErp: String(card.creator?.erp ?? '').trim(),
      creatorName: String(card.creator?.name ?? '').trim(),
      description: String(card.description ?? '').trim(),
      url: cardUrl(String(card.id), String(sprintId), card.workitemType?.code),
      people: peopleFrom(card),
    }))
  }

  /** 卡片详情里的人员(测试主责/受理人/评审人等在列表接口拿不到,归属过滤补查用) */
  async cardPeople(cardId: string): Promise<string[]> {
    const d = await this.request<any>('GET', `/bizSpaceCard/cardDetail?id=${encodeURIComponent(cardId)}`)
    const out = new Set<string>()
    const push = (p: any) => { const erp = String(p?.erp ?? '').trim(); if (erp) out.add(erp) }
    push(d?.owner)
    if (String(d?.processorErp ?? '').trim()) out.add(String(d.processorErp).trim())
    for (const key of ['testOwners', 'followers', 'cooperators', 'receivers', 'approvers']) {
      for (const p of Array.isArray(d?.[key]) ? d[key] : []) push(p)
    }
    return [...out]
  }

  /** 卡片详情(需求正文)——建任务时注入 mandate 用 */
  async cardDetail(cardId: string): Promise<{ desc: string; descLink: string }> {
    const detail = await this.request<any>('GET', `/bizSpaceCard/cardDetail?id=${encodeURIComponent(cardId)}`)
    return {
      desc: String(detail?.desc ?? '').trim(),
      descLink: String(detail?.descLink ?? '').trim(),
    }
  }

  /** 当前登录人 ERP(GET /user/info)——迭代同步的归属过滤用 */
  async getCurrentUserErp(): Promise<string> {
    const info = await this.request<any>('GET', '/user/info')
    return String(info?.erp ?? info?.username ?? '').trim()
  }

  /** 卡片状态码(详情接口;对账时判断行云卡是否已关闭,7=关闭) */
  async cardStatusCode(cardId: string): Promise<number | null> {
    const detail = await this.request<any>('GET', `/bizSpaceCard/cardDetail?id=${encodeURIComponent(cardId)}`)
    const code = Number(detail?.cardStatus?.code)
    return Number.isFinite(code) ? code : null
  }

  /**
   * 迭代同步(代码层拉取,机制对齐 task-hud sync_current_iteration):
   * 当前迭代里「我创建 ∨ 我处理/协作 ∨ 我负责」且未完成的卡片。
   * 每日巡检/账本对账的数据源 —— agent 只消费结果,不自己摸行云接口。
   */
  async fetchCurrentIterationTasks(sprintId: string, spaceId = DEFAULT_SPACE_ID, opts: { includeDone?: boolean } = {}): Promise<Array<{
    cardId: string
    title: string
    cardUrl: string
    statusDesc: string
    description: string
    descLink: string
    mine: 'created' | 'processed'
  }>> {
    const erp = await this.getCurrentUserErp()
    const cards = await this.listSprintCards(sprintId, spaceId)
    // 默认只收未完成卡;includeDone=true 时连「已完成」也收(研发负责人常关心已完成的反馈卡)
    const mine = cards.filter(c => (opts.includeDone || c.status.code !== 7) && (c.creatorErp === erp || c.people.includes(erp)))
    const out: Array<{ cardId: string; title: string; cardUrl: string; statusDesc: string; description: string; descLink: string; mine: 'created' | 'processed' }> = []
    for (const c of mine) {
      const detail = await this.cardDetail(c.id).catch(() => ({ desc: c.description, descLink: '' }))
      out.push({
        cardId: c.id,
        title: c.title || c.cardCode,
        cardUrl: c.url,
        statusDesc: c.status.desc,
        description: detail.desc || c.description,
        descLink: detail.descLink,
        mine: c.creatorErp === erp ? 'created' : 'processed',
      })
    }
    return out
  }
}
