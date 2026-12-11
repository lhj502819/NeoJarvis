import { redactSecrets } from '../shared/redact.js'
import { serverGet, serverPost } from '../shared/server-client.js'
import { getChatImageBytes } from '../shared/store.js'
import type { ChatImage } from '../shared/types.js'

/**
 * v0.4: 数据层已从 Java HTTP 切到进程内 SQLite(shared/store.ts),本模块的
 * serverGet/serverPost 调用经 server-client 本地分发,签名不变。
 */

const MAX_BUFFER_TURNS = 20

export interface MemoryMeta {
  /** 归属票据(推荐):jdsme:group:<id> / xingyun:<cardId> / local:web */
  ticketKey?: string
  /** 附加归属:执行单 / 子任务 / 事件性质,便于溯源 */
  meta?: Record<string, unknown>
}

export async function addToBuffer(
  userId: string,
  role: 'user' | 'jarvis',
  content: string,
  artifactId?: string,
  imageIds?: string[],
  memory?: MemoryMeta,
): Promise<number> {
  // POST /api/conversation/messages appends to the user's latest session (server picks/creates it).
  // Undefined artifactId/imageIds are dropped by JSON.stringify → Java stores NULL (mirrors old SQL).
  // 返回自增主键 id,供工具调用 traces 按 message_id 关联使用。
  const { id } = await serverPost<{ id: number }>(userId, '/api/conversation/messages', {
    role, content, artifactId, imageIds,
    ...(memory?.ticketKey ? { ticketKey: memory.ticketKey } : {}),
    ...(memory?.meta ? { meta: memory.meta } : {}),
  })
  return id
}

// 存用户发来的图片(base64),返回 id 列表,供挂到消息 image_ids
export async function saveChatImages(userId: string, images: ChatImage[]): Promise<string[]> {
  // POST /api/chat-images → { ids } in input order (server assigns the ids the old code UUID'd locally).
  const { ids } = await serverPost<{ ids: string[] }>(userId, '/api/chat-images', { images })
  return ids
}

// 按 id 取回图片(供 /api/chat-image/:id)
export async function getChatImage(userId: string, id: string): Promise<{ mediaType: string; data: string } | null> {
  // v0.4:直接读本地 store(文件/旧 base64 行兼容),返回形状不变。
  const hit = getChatImageBytes(userId, id)
  if (!hit) return null
  return { mediaType: hit.mediaType, data: hit.bytes.toString('base64') }
}

export async function getRecentConversation(userId: string): Promise<string> {
  // GET /api/conversation returns the latest session's messages oldest-first (server caps at 500).
  // The old PG query kept only the last MAX_BUFFER_TURNS, so we slice the tail to match, then build
  // the same "Sir/Jarvis: <redacted>" transcript string (empty string when there are no messages).
  const messages = await serverGet<Array<{ role: string; content: string }>>(userId, '/api/conversation')
  if (messages.length === 0) return ''
  return messages
    .slice(-MAX_BUFFER_TURNS)
    .map(m => `${m.role === 'user' ? 'Sir' : 'Jarvis'}: ${redactSecrets(m.content)}`)
    .join('\n')
}

// 长期记忆(自建,规划中):原 saveConversation 只是把对话双写进 EverOS,EverOS 移除后无操作。
// 消息本身的持久化在 addToBuffer → Java/PG,不经过这里。

export async function saveArtifact(userId: string, artifact: { type: string; title: string; content: string; language?: string }, taskId?: string): Promise<string> {
  // POST /api/artifacts → { id } (server assigns the id + created_at + version default).
  const { id } = await serverPost<{ id: string }>(userId, '/api/artifacts', {
    type: artifact.type,
    title: artifact.title,
    content: artifact.content,
    language: artifact.language,
    taskId,
  })
  return id
}
