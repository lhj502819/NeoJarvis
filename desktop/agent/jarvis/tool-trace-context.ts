import { serverGet } from '../shared/server-client.js'
import { redactSecrets } from '../shared/redact.js'

/**
 * Jarvis 本体的"上一轮工具调用轨迹"注入。
 *
 * 背景:Jarvis 每次 think() 都是新 session,SDK 不带历史。我们之前把 tool_use/tool_result
 * 落到了 jarvis_tool_traces 表(scope='jarvis',挂 message_id),但没接进 prompt ——
 * 导致 Jarvis 下一轮看不到自己上一步调过什么工具、返回了什么(比如 create_task 拿到的 task_id)。
 *
 * 这里做的事:从 /api/conversation 拿最近 N 条 jarvis 消息,对每条调
 * /api/message/{id}/tool-traces 拿工具调用,拼成结构化文字段落注入 contextualPrompt。
 * 5K/2K 截断在此层做(库里 50K 全量保留供审计/前端)。
 */

/** 后端 GET /api/conversation 返回的消息(加了 id 字段)。 */
interface ConversationMsg {
  id: number
  role: string
  content: string
  timestamp: number
}

/** 后端 GET /api/message/{id}/tool-traces 返回的单条 trace(字段对齐 ToolTraceRow)。 */
export interface ToolTraceRowDTO {
  id: string
  toolCallId: string
  toolName: string
  args: string         // JSON 字符串
  result: string | null
  resultText: string | null
  isError: boolean
  bytesOriginal: number | null
  truncated: boolean
  startedAt: string
  endedAt: string | null
}

/** 一条 jarvis 消息 + 它挂的工具调用。 */
export interface MessageTraces {
  messageId: number
  timestamp: number
  content: string
  traces: ToolTraceRowDTO[]
}

/**
 * 上下文层只放"索引卡片"(Inline & Spill 的 Inline 半边):
 * 每条工具一行 —— 工具名 + 结果态 + 入参/结果各取开头一小段 + read_context 读指针。
 * 需要明细时模型自己 read_context 'trace/<id>' 或 'timeline/<messageId>' 展开,
 * 不再把 5K 原始返回整段灌进每次 think(实测曾占 17.6K/轮,是 prompt 最大的一段)。
 */
const ARGS_PREVIEW_LIMIT = 80
const RESULT_PREVIEW_LIMIT = 160
/** 整段注入的硬上限,超过则丢弃最老的 messageTraces。 */
const SECTION_TOTAL_LIMIT = 6_000

/**
 * 拉最近 N 条 role='jarvis' 消息的工具调用轨迹。
 * 失败时返回空数组(不阻塞 think)。
 */
export async function getRecentJarvisToolTraces(
  userId: string,
  limitMessages = 10,
): Promise<MessageTraces[]> {
  try {
    const messages = await serverGet<ConversationMsg[]>(userId, '/api/conversation')
    // 倒序(最新在前)过滤 jarvis 消息,取前 limitMessages 条
    const jarvisMsgs = messages
      .filter(m => m.role === 'jarvis')
      .slice(-limitMessages)   // 最新的在末尾,slice 取尾
      .reverse()                // 最新在前

    const out: MessageTraces[] = []
    for (const m of jarvisMsgs) {
      try {
        const traces = await serverGet<ToolTraceRowDTO[]>(
          userId,
          `/api/message/${m.id}/tool-traces`,
        )
        if (traces && traces.length > 0) {
          out.push({
            messageId: m.id,
            timestamp: m.timestamp,
            content: m.content,
            traces,
          })
        }
      } catch {
        // 单条 message 的 traces 拉失败,跳过,继续下一条
      }
    }
    return out
  } catch {
    return []
  }
}

/** 折叠空白并截到 limit 字(卡片预览的唯一实现)。 */
function oneLine(text: string | null, limit: number): string {
  if (!text) return ''
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : flat.slice(0, limit) + '…'
}

/** 美化 args JSON(已经是字符串),失败兜底原样。 */
function prettyArgs(argsJson: string): string {
  try {
    const obj = JSON.parse(argsJson)
    return JSON.stringify(obj, null, 0)  // 紧凑单行,省 token
  } catch {
    return argsJson
  }
}

/** 一条工具调用 → 一行卡片(工具名 + 部分内容 + 读指针)。 */
function toolCardLine(t: ToolTraceRowDTO): string {
  const rawArgs = prettyArgs(t.args)
  const argLen = rawArgs.length
  const resLen = t.resultText?.length ?? 0
  const parts = [`  🔧 ${t.toolName}${t.isError ? ' [错误]' : ' ✓'}`]
  if (rawArgs && rawArgs !== '{}') {
    parts.push(`入参(${argLen}字): ${oneLine(redactSecrets(rawArgs), ARGS_PREVIEW_LIMIT)}`)
  }
  if (resLen > 0) {
    parts.push(`结果(${resLen}字): ${oneLine(redactSecrets(t.resultText!), RESULT_PREVIEW_LIMIT)}`)
  }
  parts.push(`明细 read_context 'trace/${t.id}'`)
  return parts.join(' · ')
}

/** 把一组 trace 拼成卡片段(时间倒序,最新在前);超预算从最老的丢。 */
function formatTracesBlock(items: MessageTraces[]): string {
  const kept: string[] = []
  let totalLen = 0
  for (const item of items) {
    const ago = formatRelative(item.timestamp)
    const contentPreview = oneLine(item.content, 60)
    const lines = [
      `[${ago}] 你回复 Sir:"${contentPreview}" · timeline/${item.messageId}`,
      ...item.traces.map(toolCardLine),
      '',
    ]
    const block = lines.join('\n')
    if (totalLen + block.length > SECTION_TOTAL_LIMIT) break
    kept.push(block)
    totalLen += block.length
  }
  return kept.join('\n').trimEnd()
}

/** 相对时间(几秒前 / 几分钟前 / 几小时前)。 */
function formatRelative(ts: number): string {
  const diff = Date.now() - ts
  if (diff < 60_000) return `${Math.floor(diff / 1000)} 秒前`
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  return `${Math.floor(diff / 86_400_000)} 天前`
}

/**
 * 把工具调用轨迹拼成 prompt 段落。这只是索引:明细用 read_context 'trace/<id>' 展开。
 * 整体超 SECTION_TOTAL_LIMIT 时从最老的开始丢。
 * 输入空数组 → 返回空字符串(调用方据此决定是否插入 ## 段落头)。
 */
export function formatToolTracesForPrompt(items: MessageTraces[]): string {
  if (items.length === 0) return ''
  const block = formatTracesBlock(items)
  if (!block) return ''
  return `## 你最近的工具调用轨迹(索引卡:工具名 + 部分内容;完整入参/返回用 read_context 'trace/<id>',思考过程用 'timeline/<messageId>')
${block}`
}
