import type { JarvisEvent } from './types.js'
import type { ChatImage } from '../shared/types.js'
import { enqueueBackgroundMessage, noopWriter } from '../jarvis/orchestrator.js'
import { pushProactiveMessage } from '../jarvis/proactive.js'
import { generateMorningReport } from './reports.js'
import { createEventWriter } from './writer.js'
import { triageMessage } from './triage.js'
import { jdsmeSink, initJdMeSource, getJdMeOwnerErp } from './sources/jdsme.js'
import { createCronSource } from './sources/cron.js'
import { broadcast } from '../jarvis/sse.js'
import { deliverToTask, ensureThread, formatGroupMessage, groupThreadKey, listSubscribers, recordTrigger, threadWindow } from '../a2a/threads.js'
import { getTask } from '../task/manager.js'
import { addStage, bumpCounter, setOutcome, startTrace } from '../jarvis/message-trace.js'
import { docGet } from '../shared/docs.js'
import { createXingyunSource, handleXingyunEvent } from './sources/xingyun.js'
import type { EventSink, EventSourceDef } from './types.js'

/**
 * 事件路由(docs/superagent-design.md §3 + superagent-v2.md P2):
 *   cron/morning_report → 程序组装 → 主动消息
 *   jdsme/im_message    → P2 intake 分流:
 *                          群消息先过 Trigger 幂等 → 有订阅任务且直通成功 → 结束(不进 brain)
 *                          否则 → slowPath 噪音分诊 → Jarvis 完整 think()(经后台队列)
 *                          → EventWriter 把最终回复送回京ME sink
 */

const sinks: EventSink[] = [jdsmeSink]
const sources: EventSourceDef[] = []

/**
 * 从订阅里挑唯一目标:优先"有在跑执行"的那个;都没有就取最近更新的那个。
 * 1 Ticket : 1 WorkItem 的模型下正常只会有一个;出现多个说明历史遗留,
 * 这里不猜错、只取最近的并留下告警日志。
 */
async function pickTargetTask(userId: string, taskIds: string[]): Promise<{ id: string; name: string } | null> {
  const tasks: Array<{ id: string; name: string; running: boolean; updatedAt: string }> = []
  for (const id of taskIds) {
    const t = await getTask(userId, id).catch(() => undefined)
    if (!t) continue
    tasks.push({ id: t.id, name: t.name, running: t.subtasks.some(st => st.status === 'running'), updatedAt: t.updatedAt })
  }
  if (tasks.length === 0) return null
  const running = tasks.filter(t => t.running)
  if (running.length > 1) {
    console.log(`[events] 警告:同一票下有 ${running.length} 个执行在跑(模型应为 1:1),取最近更新的`)
  }
  const pool = running.length > 0 ? running : tasks
  const pick = pool.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0]
  return { id: pick.id, name: pick.name }
}

async function handleEvent(ev: JarvisEvent): Promise<void> {
  switch (ev.type) {
    case 'morning_report': {
      const text = await generateMorningReport(ev.userId)
      // 用户自己定的日程,force 推送(默认 9:00 也不在免打扰时段)
      await pushProactiveMessage(ev.userId, text, { force: true })
      break
    }

    case 'scheduled_task': {
      // 用户在配置页设的定时任务:把「一句话指令」原样交给 Jarvis 完整 think。
      // 无事件 sink(不来自某个聊天),回复走 web 聊天流;要发京ME 由它在指令里自己用 send_jdme。
      const p = ev.payload as { taskId: string; name: string; cmd: string }
      const labeled = `【定时任务「${p.name}」】\n${p.cmd}\n\n(这是 Sir 在配置页设置的定时任务,到点自动触发。按指令执行;要告诉 Sir 的内容直接回复,会显示在聊天里。需要主动发京ME 时用 send_jdme。)`
      enqueueBackgroundMessage(ev.userId, labeled, noopWriter)
      break
    }

    case 'im_message': {
      const payload = ev.payload as { kind: 'group' | 'dm'; chatId: string; chatName: string; sender: string; text: string; msgId: string; images?: ChatImage[] }
      // 私聊 = Sir 的直接对话,不分诊、不丢弃,全部进 Jarvis;
      // 噪音分诊只用于群聊(@机器人 的寒暄贴才可能成为噪音)——"你好"被丢的教训。
      if (payload.kind === 'group') {
        // ── P2 intake:Trigger 幂等 → 订阅直通 → 无订阅才走分诊/brain ──
        const threadKey = groupThreadKey(payload.chatId)
        const fresh = await recordTrigger(ev.userId, threadKey, payload)
        if (!fresh) {
          addStage(payload.msgId, 'Trigger 幂等:重复丢弃', { mech: 'dedup' })
          setOutcome(payload.msgId, 'dropped-dup')
          console.log(`[events] 重复消息丢弃: ${payload.msgId}`)
          return
        }
        addStage(payload.msgId, 'Trigger 登记 ✓', { detail: `线程 ${threadKey}`, mech: 'trigger-登记' })
        await ensureThread(ev.userId, threadKey, payload.chatName)
        const isOwner = !!getJdMeOwnerErp() && payload.sender === getJdMeOwnerErp()
        const senderLabel = isOwner ? 'Sir(唯一主人)' : payload.sender
        const shown = formatGroupMessage(payload, senderLabel)

        // ── 账本「关联会话」:群 ↔ 已有 Claude Code 会话,纯透传 ──
        // 不建执行单/子任务:消息直接进终端,本轮 end_turn 的回复原样发回群。
        const { findLedgerByBoundChat } = await import('../jarvis/ledger.js')
        const bound = await findLedgerByBoundChat(ev.userId, payload.chatId)
        // 群一旦绑定到账本,这条群的消息只归这个账本管 —— 不再回落到旧任务的订阅
        let ledgerBound = false
        if (bound?.bindings?.group) {
          ledgerBound = true
          let hasSession = !!bound.bindings.session?.sessionId
          if (!hasSession && isOwner) {
            // 第一条群消息触发 CC 任务后,这里自动收养它的会话,后续消息走透传桥
            const { adoptSessionForLedger } = await import('../jarvis/session-bridge.js')
            hasSession = await adoptSessionForLedger(ev.userId, bound)
            if (hasSession) addStage(payload.msgId, '群已绑账本,自动收养会话', { mech: '关联会话' })
          }
          if (hasSession && isOwner) {
            const { deliverToBoundSession } = await import('../jarvis/session-bridge.js')
            addStage(payload.msgId, `账本关联会话:${bound.title}`, { mech: '关联会话' })
            const r = await deliverToBoundSession(ev.userId, bound.id, payload.text, {
              chatId: payload.chatId,
              chatName: payload.chatName,
              senderLabel,
              ...(payload.images?.length ? { images: payload.images } : {}),
            })
            if (r.ok) {
              bumpCounter('direct-through')
              setOutcome(payload.msgId, 'direct-through', { detail: r.queued ? '排队中' : '已投会话' })
              console.log(`[events] 关联会话透传(${payload.msgId} → ${bound.id})${r.queued ? ',排队中' : ''}`)
              // Web 里留一条记录,便于回看;Jarvis 的记忆也知道群里说了什么
              broadcast('user_message', JSON.stringify({ text: shown }), ev.userId, 'event-reply')
              const { addToBuffer } = await import('../jarvis/conversation.js')
              await addToBuffer(ev.userId, 'user', `[直通·未经过我]${shown}`.slice(0, 4000), undefined, undefined, {
                ...(bound.ticketKey ? { ticketKey: bound.ticketKey } : {}),
                meta: { ledgerTaskId: bound.id, kind: 'bound_session' },
              }).catch(() => {})
              return
            }
            addStage(payload.msgId, `关联会话投递失败:${r.error ?? '未知'}`, { mech: '关联会话' })
            console.log(`[events] 关联会话投递失败,交给 Jarvis: ${r.error ?? ''}`)
          } else if (hasSession) {
            // 非主人 @Jarvis:不允许把话直接投进 Sir 的 Claude Code 终端,转普通对话。
            addStage(payload.msgId, '非主人消息:拒绝直通会话', { mech: '安全闸' })
            console.log('[events] 非主人消息,拒绝直通会话 → 转 Jarvis 对话')
          } else {
            addStage(payload.msgId, '群已绑账本,还没有会话 → 交给 Jarvis 开局', { mech: '关联会话' })
            console.log('[events] 群已绑账本、暂无会话 → 进 brain(跳过旧订阅)')
          }
        }

        // 群已属于某个账本 → 不再看旧订阅(那是历史幽灵,会把同一条消息投给别的执行者)。
        // 没绑账本的群才走「执行单订阅直通」这条路。
        if (!ledgerBound && !isOwner) {
          // 非主人:不允许直通执行单/续会话,只走普通对话(工具层还会二次拦截)。
          addStage(payload.msgId, '非主人消息:跳过订阅直通', { mech: '安全闸' })
          console.log('[events] 非主人消息,跳过订阅直通')
        }
        if (!ledgerBound && isOwner) {
          const subscribers = await listSubscribers(ev.userId, threadKey)
          if (subscribers.length > 0) {
            // ── 实体模型 v2:一个票只有一个目标(1 Ticket : 1 WorkItem)──
            // 不再 for 循环广播:那会把同一句话投给多件事的执行者(真实混乱来源)。
            const target = await pickTargetTask(ev.userId, subscribers)
            if (!target) {
              addStage(payload.msgId, '订阅任务已不存在,按无订阅处理')
            } else {
              addStage(payload.msgId, `目标唯一:${target.name}(#${target.id.slice(0, 6)})`, { mech: '订阅直通' })
              const r = await deliverToTask(ev.userId, target.id, payload, {
                senderLabel,
                broadcastOnce: (text) => broadcast('user_message', JSON.stringify({ text }), ev.userId, 'event-reply'),
              })
              if (r.delivered) {
                addStage(payload.msgId, `直通 ${r.note}`, { detail: shown.slice(0, 160), mech: '订阅直通' })
                bumpCounter('direct-through')
                setOutcome(payload.msgId, 'direct-through', { detail: r.note })
                console.log(`[events] 群消息直通(${payload.msgId} → ${r.note}),不进 brain`)
                return
              }
              // 没有在跑的执行 → 确定性续原会话(投活着的终端 / --resume 重开),不回落 brain
              const { continueViaClaudeSession } = await import('../jarvis/action-dispatcher.js')
              const originForTask = {
                kind: payload.kind, chatId: payload.chatId, chatName: payload.chatName,
                sender: payload.sender, isOwner, ticketKey: `jdsme:${payload.kind}:${payload.chatId}`,
              } as const
              if (await continueViaClaudeSession(ev.userId, target.id, shown, originForTask)) {
                addStage(payload.msgId, '订阅直通:续原执行会话', { mech: '订阅直通' })
                bumpCounter('direct-through')
                setOutcome(payload.msgId, 'direct-through', { detail: `续 ${target.id}` })
                console.log(`[events] 群追问续原会话(${payload.msgId} → ${target.id}),不进 brain`)
                return
              }
              addStage(payload.msgId, '目标任务无法投递也无法续,回落 Router')
              console.log('[events] 目标任务无法投递/续会话,回落 Router')
            }
          }
        }
        // 带图片的消息跳过噪音分诊:图里可能就是需求(截图/报错/原型),按文本分诊会误杀
        if (payload.images?.length) {
          addStage(payload.msgId, `含 ${payload.images.length} 张图片,跳过分诊直接进 brain`, { mech: 'LLM分诊' })
        } else {
          const triage = await triageMessage(ev.userId, payload.text)
          if (triage.category === 'noise') {
            addStage(payload.msgId, '分诊:噪音丢弃', { detail: triage.summary || payload.text.slice(0, 60), mech: 'LLM分诊' })
            bumpCounter('noise-dropped')
            setOutcome(payload.msgId, 'dropped-noise', { detail: triage.summary })
            console.log(`[events] 噪音丢弃: ${payload.chatId} "${payload.text.slice(0, 40)}"`)
            return
          }
          addStage(payload.msgId, '分诊放行', { detail: '分诊判定为实质消息', mech: 'LLM分诊' })
        }
      }
      // 走 Jarvis 完整 think():它按岗位纪律直接回话或 create_task;
      // 拿不准会反问——反问文本经 EventWriter 回到京ME,同时 web 聊天可见
      // P3:群聊候选注入评估窗口(线程最近消息)+ 评估纪律 —— 上下文有界,决策有据
      let evalWindow = ''
      let evalDiscipline = ''
      if (payload.kind === 'group') {
        const window = await threadWindow(ev.userId, groupThreadKey(payload.chatId))
        if (window) {
          evalWindow = `\n\n【该群最近消息(评估窗口)】\n${window}`
        }
        evalDiscipline = `\n\n【评估纪律(P3,先于一切动作)】\n` +
          `接单前确立三个独立事实:①讨论针对本系统/本团队的真实工作;②消息方明确表达了一件具体的事要办;③方向足够确定,无需替人做产品决策。` +
          `三者不齐 → 只反问澄清,**绝不 create_task**;纯寒暄/设计讨论/假设性偏好 → 礼貌略过,不追问不建任务。` +
          `群里的连续消息是自然澄清过程——等意图确立那一条再动手。`
      }
      const writer = createEventWriter(ev.userId, ev, sinks)
      // 身份标注(权限纪律用):京ME 消息的 sender 与配置的 ownerErp 比对,
      // 结果作为可信标注写进消息前缀 —— 模型不靠自称判身份。
      const isOwner = !!getJdMeOwnerErp() && payload.sender === getJdMeOwnerErp()
      const who = isOwner ? 'Sir(唯一主人)' : `其他人(${payload.sender},非主人)`
      const labeled = `【京ME ${payload.kind === 'group' ? '群' : '私聊'}「${payload.chatName}」· ${who}】\n${payload.text}\n\n(此消息来自京ME${payload.kind === 'group' ? '群聊' : '私聊'},发消息的是${who}。回复会送回该聊天,请按京ME 信道习惯说话——短平快,两三句说完,不用 markdown,先结论后细节。按「权限与拒绝纪律」判定此人可以要求什么。)${evalWindow}${evalDiscipline}`
      // 登记对话来源:本次 think 期间 Jarvis create_task 时会把它挂到任务上,
      // 任务完成后的复盘汇报会同步回这个群/私聊。来源随消息入队、开跑时生效、
      // 收尾时清空 —— 排队期间不会串台。
      // ticket 接力键:行云卡建的群 → 归到 xingyun:<cardId>;其它群/私聊按信道+会话。
      let ticketKey = `jdsme:${payload.kind}:${payload.chatId}`
      if (payload.kind === 'group') {
        const mapped = await docGet<{ cardId?: string }>(ev.userId, 'xingyun-group-map', payload.chatId).catch(() => null)
        if (mapped?.cardId) ticketKey = `xingyun:${mapped.cardId}`
      }
      enqueueBackgroundMessage(ev.userId, labeled, writer, {
        kind: payload.kind, chatId: payload.chatId, chatName: payload.chatName,
        sender: payload.sender, isOwner, ticketKey,
      }, payload.msgId, payload.images)
      break
    }

    case 'xingyun_card':
    case 'xingyun_card_closed': {
      // 行云需求卡(P5 车道A):卡片即 Mandate —— auto 直派 / approval 进队列 / closed 收尾
      await handleXingyunEvent(ev)
      break
    }

    default:
      console.log(`[events] 未处理事件类型: ${ev.type}(${ev.source})`)
  }
}

export async function startEventSystem(): Promise<void> {
  const defs: Array<EventSourceDef | null> = [createCronSource()]
  try {
    defs.push(await initJdMeSource())
  } catch (err) {
    console.error('[events] 京ME源初始化失败:', err instanceof Error ? err.message : err)
  }
  try {
    defs.push(createXingyunSource())
  } catch (err) {
    console.error('[events] 行云端初始化失败:', err instanceof Error ? err.message : err)
  }

  const ctx = {
    emit: (ev: JarvisEvent) => {
      handleEvent(ev).catch(err =>
        console.error('[events] 事件处理失败:', err instanceof Error ? err.message : err))
    },
  }
  for (const s of defs) {
    if (!s) continue
    sources.push(s)
    try {
      s.start(ctx)
    } catch (err) {
      console.error(`[events] 源 ${s.id} 启动失败:`, err instanceof Error ? err.message : err)
    }
  }
  console.log(`[events] 事件系统已启动(${sources.length} 个源: ${sources.map(s => s.id).join(', ')})`)
}

export function stopEventSystem(): void {
  for (const s of sources) s.stop()
  sources.length = 0
}
