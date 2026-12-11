import { readFile } from 'node:fs/promises'
import { rename } from 'node:fs/promises'
import { join } from 'node:path'
import { docGet, docPut } from '../../shared/docs.js'
import { loadJdMeConfig, JdMeClient, type JdMeConfig } from './jdsme-client.js'
import { gateJdmeMessage, isGroupAllowed } from './jdsme-filter.js'
import { extractImageUrls, downloadChatImages } from './jdsme-images.js'
import { addStage, bumpCounter, setOutcome, startTrace } from '../../jarvis/message-trace.js'
import { getJdmeInstance } from './registry.js'
import { listUsers } from '../../auth/users.js'
import { getSettings } from '../../jarvis/persona.js'
import { shouldAutoUpload, deriveDocTitle } from './joydoc-auto.js'
import type { EventSink, EventSourceDef, JarvisEvent } from '../types.js'

/**
 * 京ME 事件源(M3):长轮询事件服务 → 标准化 JarvisEvent(fastPath 在此完成)。
 *
 * 产品规则(已与 Sir 确认):
 *   - 私聊:一律处理(等同对话)
 *   - 群聊:必须 @机器人；配置了群白名单时只放行白名单群，未配置则放行全部群
 *   - 噪音分诊在 router 的 slowPath 做;这里只做白名单 / 去重 / @检测 / 游标
 *
 * 无凭证(找不到 task-hud 的 jdsme.json)时自动停用,不报错。凭证与 task-hud 共用一份。
 */

const STATE_VERSION = 1
const statePath = join(process.cwd(), 'data', 'jdsme-source-state.json')
const whitelistPath = join(process.cwd(), 'data', 'jarvis-events.json')

interface SourceState {
  version: number
  cursor: number
  /** 会话内已见 msgId(防重放),每会话封顶 */
  seen: Record<string, string[]>
}

let client: JdMeClient | null = null
let ownerErp = ''
let ownerNickname = ''
let config: JdMeConfig | null = null
let ownerId = 'system'
let stopped = false
let state: SourceState = { version: STATE_VERSION, cursor: 0, seen: {} }
let fresh = true
let whitelistedGroups: string[] = []
let runningFlag = false
let lastPollAt = 0
// P4:实例配置(source-instance 文档)——准入模式 + 白名单接管开关
let admission: 'explicit' | 'candidates' | 'ignore' = 'explicit'
let hasInstance = false

/** 事件归属用户:单机单主人,取第一个注册用户(多用户绑定后置) */
async function resolveOwner(): Promise<void> {
  try {
    const users = await listUsers()
    ownerId = users[0]?.id ?? 'system'
  } catch {
    ownerId = 'system'
  }
}

async function loadState(): Promise<void> {
  // 游标状态迁入通用文档表(superagent-v2 P0):kind='jdsme-cursor',按归属用户隔离。
  // 首次读空时尝试旧 JSON 侧车一次性导入,导入后改名留档。
  try {
    const doc = await docGet<SourceState>(ownerId, 'jdsme-cursor', 'state')
    if (doc?.version === STATE_VERSION) {
      state = doc
      fresh = false
      return
    }
  } catch (err) {
    console.error(`[jdsme] 游标文档表读取失败(走旧文件): ${err instanceof Error ? err.message : err}`)
  }
  try {
    const parsed = JSON.parse(await readFile(statePath, 'utf8'))
    if (parsed?.version === STATE_VERSION) {
      state = parsed
      fresh = false
      await persistState()
      await rename(statePath, `${statePath}.migrated`).catch(() => {})
      console.log('[jdsme] 旧游标文件已迁入文档表')
    }
  } catch { /* 首次运行无状态文件 */ }
}

async function persistState(): Promise<void> {
  try {
    await docPut(ownerId, 'jdsme-cursor', 'state', state)
  } catch { /* 游标落库失败不致命:下次轮询按水位校正 */ }
}

async function loadWhitelist(): Promise<void> {
  // 优先配置界面(data/persona/settings.json 的 events.jdsmeGroups);没配则回退旧版 jarvis-events.json。
  try {
    const groups = getSettings().events.jdsmeGroups
    if (groups.length > 0) {
      whitelistedGroups = groups
      console.log(`[jdsme] 群白名单 ${groups.length} 个;仅放行这些群`)
      return
    }
  } catch { /* settings 读失败走旧文件 */ }
  try {
    const parsed = JSON.parse(await readFile(whitelistPath, 'utf8'))
    whitelistedGroups = Array.isArray(parsed?.groups) ? parsed.groups.map(String) : []
  } catch {
    whitelistedGroups = []
  }
  if (whitelistedGroups.length > 0) {
    console.log(`[jdsme] 群白名单 ${whitelistedGroups.length} 个(来自 jarvis-events.json);仅放行这些群`)
  } else {
    console.log('[jdsme] 未配置群白名单 → 放行全部群(仍要求 @机器人);私聊正常')
  }
}

/** 报文 → JarvisEvent(fastPath:类型过滤 / @检测 / 白名单 / 去重);不合规返回 null */
async function normalize(event: any): Promise<JarvisEvent | null> {
  if (!client || !config) return null
  const payload = event?.event ?? {}
  if (payload?.eventType !== 'chat_message') return null
  const body = payload.event ?? {}
  const robotPin = payload.robotPin
  const sender = String(body.sender?.pin ?? '').trim()
  if (!sender || sender === robotPin) return null
  // 图片藏在富文本 elements 里(纯图片消息 content 为空)——先挖出来,空正文也不再当垃圾丢掉
  const imageUrls = extractImageUrls(payload)

  const groupId = String(body.groupId ?? '').trim()
  const chatType = String(body.chatType ?? '')
  let kind: 'group' | 'dm'
  let chatId: string
  let chatName: string
  if (groupId) {
    kind = 'group'
    chatId = groupId
    chatName = String(body.groupName ?? body.groupTitle ?? '').trim() || `群 ${groupId}`
    const inner = body.body ?? {}
    const atUsers = Array.isArray(inner.atUsers) ? inner.atUsers : []
    const botName = config.bot?.displayName ?? ''
    const atRobot = atUsers.length
      ? atUsers.some((u: any) => u?.pin === robotPin)
      : Boolean(botName) && String(inner.content ?? '').includes(`@${botName}`)
    const content = stripMention(String(body.body?.content ?? ''), payload)
    const msgId = String(body.msgId ?? '').trim() || `seq-${event.seq}`
    // P4 Gate:结构化判定(白名单 + 准入表 + @检测),代码层 Fast Path
    const verdict = gateJdmeMessage({
      isDm: false,
      groupAllowed: isGroupAllowed(groupId, whitelistedGroups),
      atRobot,
      admission,
    })
    // 运行面板流水:每条消息从 gate 开始留痕(P6)
    const channel = 'jdsme-group' as const
    if (!verdict.pass) {
      startTrace(ownerId, msgId, { channel, chatName, sender, textPreview: content || `[图片 ${imageUrls.length} 张]` })
      addStage(msgId, `gate 过滤:${verdict.reason}`, { mech: 'gate-filter' })
      bumpCounter('jdsme-gate-filtered')
      setOutcome(msgId, 'dropped-gate', { detail: verdict.reason })
      console.log(`[jdsme] gate 过滤: 「${chatName}」${sender} "${String(inner.content ?? '').slice(0, 40)}" — ${verdict.reason}`)
      return null
    }
    startTrace(ownerId, msgId, { channel, chatName, sender, textPreview: content || `[图片 ${imageUrls.length} 张]` })
    addStage(msgId, `收到 · gate ${verdict.strength}`, { detail: verdict.reason, mech: verdict.strength === 'explicit' ? 'gate-explicit' : 'gate-candidates' })
    bumpCounter('jdsme-passed')
    if (verdict.strength === 'inferred') {
      // 候选放行(观察模式):未@的群消息作为候选,交给 slowPath 分诊 + 评估窗口定夺
      console.log(`[jdsme] 候选放行(未@):「${chatName}」${sender}: ${String(inner.content ?? '').slice(0, 60)}`)
    }
  } else {
    if (chatType === '2' || !sender) return null
    kind = 'dm'
    chatId = sender
    chatName = sender
  }

  const content = stripMention(String(body.body?.content ?? ''), payload)
  if (!content && imageUrls.length === 0) return null
  const msgId = String(body.msgId ?? '').trim() || `seq-${event.seq}`
  const preview = content || `[图片 ${imageUrls.length} 张]`

  // 私聊:此处补 trace(dm 无 gate,恒 explicit)
  if (kind === 'dm') {
    startTrace(ownerId, msgId, { channel: 'jdsme-dm', chatName, sender, textPreview: preview })
    addStage(msgId, '收到 · 私聊直进(不分诊不丢弃)', { mech: 'dm-bypass' })
    bumpCounter('jdsme-passed')
  }

  const seenKey = `${kind}:${chatId}`
  const seen = state.seen[seenKey] ?? (state.seen[seenKey] = [])
  if (seen.includes(msgId)) {
    addStage(msgId, '重复消息丢弃(会话内去重)', { mech: 'dedup' })
    setOutcome(msgId, 'dropped-dup')
    return null
  }
  seen.push(msgId)
  if (seen.length > 200) seen.splice(0, seen.length - 200)

  // 去重通过后才下载图片(重复投递不重复拉取)
  const images = imageUrls.length ? await downloadChatImages(imageUrls) : undefined
  console.log(`[jdsme] 收到 ${kind === 'group' ? '群' : '私聊'}「${chatName}」${sender}: ${preview.slice(0, 80)}${images?.length ? ` (+${images.length}img)` : ''}`)

  return {
    id: `jdsme-${event.seq}-${msgId}`,
    source: 'jdsme',
    type: 'im_message',
    userId: ownerId,
    payload: { kind, chatId, chatName, sender, text: content || '[图片]', msgId, ...(images?.length ? { images } : {}) },
    raw: event,
    receivedAt: Date.now(),
  }
}

function stripMention(text: string, payload: any): string {
  const body = payload?.event?.body ?? {}
  const names = (body.atUsers ?? [])
    .filter((u: any) => u?.pin === payload?.robotPin)
    .map((u: any) => u?.nickname)
    .filter(Boolean)
  let output = String(text ?? '')
  for (const name of names) {
    output = output.replace(new RegExp(`^\\s*@\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+`), '')
    output = output.replace(new RegExp(`\\s+@\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`), '')
  }
  // 兜底:@ 与昵称之间夹特殊空白时,至少去掉开头的 @
  return output.replace(/^\s*@[^\s ]+[\s ]+/, '').trim()
}

/** 京ME 信道规范:短平快、纯文本、去 markdown 符号、按 maxLen 截断(sink/工具/任务同步共用) */
export function jdmePlain(text: string, maxLen = 500): string {
  return String(text ?? '')
    .replace(/[*_`#>]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .slice(0, maxLen)
}

/** 京ME 回复 sink:京ME 信道规范 —— 短平快、纯文本、去 markdown 符号 */
/** 长回复自动转 JoySpace(配置见 settings.joydocAuto);失败退回原文,绝不吞消息。 */
async function maybeUploadLongReply(text: string, chatName: string): Promise<string> {
  if (!client) return text
  const cfg = getSettings().joydocAuto
  if (!shouldAutoUpload(text, cfg)) return text
  try {
    const title = deriveDocTitle(text, chatName)
    const doc = await client.createJoyDoc({ title, markdown: text })
    console.log(`[jdsme] 长回复自动上传 JoySpace: ${title} → ${doc.url}`)
    const lead = jdmePlain(text, 120).replace(/\s+/g, ' ').trim()
    return `📄 ${title}\n${doc.url}\n\n${lead}${lead.length >= 120 ? '…' : ''}`
  } catch (err) {
    console.error(`[jdsme] 长回复自动上传失败,按原文发送: ${err instanceof Error ? err.message : err}`)
    return text
  }
}

export const jdsmeSink: EventSink = {
  id: 'jdsme',
  async reply(_userId: string, ev: JarvisEvent, text: string): Promise<void> {
    if (!client) return
    const payload = ev.payload as { kind: 'group' | 'dm'; chatId: string; chatName: string }
    const out = await maybeUploadLongReply(text, payload.chatName)
    const plain = jdmePlain(out)
    console.log(`[jdsme] 回复 ${payload.kind === 'group' ? '群' : '私聊'}「${payload.chatName}」: ${plain.slice(0, 80)}`)
    if (payload.kind === 'group') await client.sendGroup(payload.chatId, plain)
    else await client.sendPersonal(payload.chatId, plain)
  },
}

/**
 * 主动发京ME 消息(工具 send_jdme 用)。事件源未启用(无凭证)时返回 false。
 * chatId:群号(群聊)或对方 erp(私聊),与事件 payload 同一套标识。
 */
/** JoySpace 文档出口(P6 验证期):markdown 产物 → 在线文档,返回 url 供京ME发链接。 */
export async function createJoyDoc(input: { title: string; folderName?: string; markdown: string; members?: string[] }) {
  if (!client) throw new Error('京ME未启用(JoySpace 出口依赖同一服务)')
  return client.createJoyDoc(input)
}

export async function sendJdMe(
  kind: 'group' | 'dm',
  chatId: string,
  text: string,
): Promise<boolean> {
  if (!client) return false
  const out = await maybeUploadLongReply(text, chatId)
  const plain = jdmePlain(out)
  if (kind === 'group') await client.sendGroup(chatId, plain)
  else await client.sendPersonal(chatId, plain)
  console.log(`[jdsme] 主动发送 → ${kind === 'group' ? '群' : '私聊'}「${chatId}」: ${plain.slice(0, 80)}`)
  return true
}

/**
 * 初始化并返回京ME事件源;无凭证返回 null(事件系统跳过它)。
 */
/** 主人 ERP(router 判定消息说话人身份用);事件源未启用/未配置时为空串。 */
export function getJdMeOwnerErp(): string {
  return ownerErp
}

/** 主人昵称(建群开场白用);未配置时退回 ERP。 */
export function getJdMeOwnerNickname(): string {
  return ownerNickname || ownerErp
}

/**
 * 建京ME 群(行云需求卡批准后自动拉群,对齐 task-hud 行为)。
 * 事件源未启用(无凭证)时抛错,由调用方降级为不拉群。
 */
export async function createJdMeGroup(input: {
  name: string
  ownerErp: string
  members?: string[]
  intro?: string
  uniqueKey?: string
}): Promise<{ groupId: string; invalidMembers: unknown[] }> {
  if (!client) throw new Error('京ME 事件源未启用(无凭证),无法建群')
  return client.createGroup(input)
}

/** 往已有群加人(建群后补拉/校验用)。 */
export async function addJdMeGroupMember(
  groupId: string,
  members: Array<{ app: string; pin: string }>,
): Promise<{ invalidMembers: unknown[] }> {
  if (!client) throw new Error('京ME 事件源未启用(无凭证),无法拉人')
  return client.addGroupMember(groupId, members)
}

/** 往群里发消息(可 @ 人);信道规范同 sendJdMe(纯文本、去 markdown)。 */
export async function sendJdMeGroup(
  groupId: string,
  text: string,
  atUsers: Array<{ app: string; pin: string; nickname?: string }> = [],
): Promise<void> {
  if (!client) throw new Error('京ME 事件源未启用(无凭证),无法发群消息')
  await client.sendGroup(groupId, jdmePlain(text, 1200), atUsers)
}

/** 运行信息(事件源心跳):运行面板 /api/heartbeat 用 */
export function getJdMeRuntimeInfo(): { running: boolean; lastPollAt: number; cursor: number; admission: string; whitelistGroups: number } {
  return { running: runningFlag && !stopped, lastPollAt, cursor: state.cursor, admission, whitelistGroups: whitelistedGroups.length }
}

export async function initJdMeSource(): Promise<EventSourceDef | null> {
  config = await loadJdMeConfig()
  if (!config) {
    console.log('[jdsme] 未找到京ME凭证(jdsme.json),事件源停用')
    return null
  }
  client = new JdMeClient(config)
  await resolveOwner()
  await loadState()
  await loadWhitelist()

  // P4:实例配置(文档表 source-instance)优先于 settings/旧白名单文件
  try {
    const inst = await getJdmeInstance(ownerId)
    if (!inst.enabled) {
      console.log('[jdsme] 事件源已在配置页停用(source-instance.enabled=false)')
      return null
    }
    admission = inst.admission
    hasInstance = true
    if (inst.groups.length > 0 || admission !== 'explicit') {
      whitelistedGroups = inst.groups
      console.log(`[jdsme] 实例配置生效:准入=${inst.admission},白名单群 ${inst.groups.length} 个`)
    }
  } catch { /* 实例配置读不到 → 维持 settings/旧文件行为 */ }

  /** 主人 ERP(router 判定消息说话人身份用);未配置 ownerErp 时为空。 */
  ownerErp = String(config.ownerErp ?? '').trim()
  ownerNickname = String(config.ownerNickname ?? '').trim()

  return {
    id: 'jdsme',
    start(ctx) {
      void (async () => {
        if (!client || !config) return
        // 游标对齐:首次接入对到服务端最新,历史不回放;另外检测「游标超前」——
        // 京ME 服务换代(如迁到新域名)后 seq 从 0 重计,旧游标会让长轮询永远返回空,
        // 静默收不到消息。此时重置到服务端水位,只向前对齐(修法同 task-hud 4c77648)。
        try {
          const serverLastSeq = await client.fetchLastSeq()
          if (fresh) {
            state.cursor = serverLastSeq
            fresh = false
            await persistState()
          } else if (state.cursor > serverLastSeq) {
            console.log(`[jdsme] 本地游标 ${state.cursor} 超前于服务端水位 ${serverLastSeq},判定为 server 换代/游标失配,重置游标`)
            state.cursor = serverLastSeq
            await persistState()
          }
        } catch { /* 下轮再对 */ }
        console.log(`[jdsme] 事件源已启动(profile=${config.profile},游标=${state.cursor},${whitelistedGroups.length > 0 ? `白名单群 ${whitelistedGroups.length} 个` : '未设白名单 → 放行全部群'})`)

        let lastError = ''
        runningFlag = true
        while (!stopped) {
          try {
            const data = await client.fetchEvents(state.cursor, { wait: config.pollSeconds ?? 25 })
            lastPollAt = Date.now()
            if (lastError) {
              console.log('[jdsme] 轮询恢复')
              lastError = ''
            }
            for (const event of data.events ?? []) {
              state.cursor = Math.max(state.cursor, Number(event.seq) || 0)
              const ev = await normalize(event)
              if (ev) ctx.emit(ev)
            }
            await persistState()
          } catch (err) {
            lastError = err instanceof Error ? err.message : String(err)
            console.error(`[jdsme] 轮询失败,稍后重试: ${lastError}`)
            await new Promise(r => setTimeout(r, 5_000))
            if (stopped) break
          }
        }
      })().catch(err => {
        // 启动阶段异常不能冒泡成未捕获 rejection(Node 22 直接退出进程)
        console.error(`[jdsme] 源启动失败: ${err instanceof Error ? err.message : err}`)
      })
    },
    stop() {
      stopped = true
    },
  }
}
