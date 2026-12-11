import { createHash } from 'node:crypto'
import { extname } from 'node:path'
import type { ChatImage } from '../../shared/types.js'

/**
 * 京ME 消息里的图片(移植自 task-hud src/jdsme/images.mjs)。
 *
 * 京ME 的图片不走 content 字段,而是散在富文本 elements 里;纯图片消息 content 为空,
 * 过去会被当成空消息丢掉(用户发张截图就石沉大海)。这里做两件事:
 *   1. 从回调报文里把图片 URL 挖出来
 *   2. 下载成 base64,直接喂给 think()(Jarvis 本来就支持多模态图片入参)
 *
 * 安全边界照搬 task-hud:只认京东域名、只认常见图片后缀、每条最多 10 张、单张 20MB,
 * 下载失败只跳过那一张,不影响消息本身。
 */

const ALLOWED_SUFFIXES = ['.360buyimg.com', '.jd.com', '.jd.local', '.jdcloud-oss.com', '.jdcloud.com']
const ALLOWED_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']
const MEDIA_TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
}

export const MAX_IMAGES = 10
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 15_000

function hostAllowed(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase()
    return ALLOWED_SUFFIXES.some(suffix => host === suffix.slice(1) || host.endsWith(suffix))
  } catch {
    return false
  }
}

function extAllowed(url: string): boolean {
  try {
    return ALLOWED_EXTS.includes(extname(new URL(url).pathname).toLowerCase())
  } catch {
    return false
  }
}

/**
 * 从回调报文里提取图片 URL。
 * 图片元素可能在 param.extraInfo.richInfo.elements,也可能直接挂在 body.elements / body.images。
 */
export function extractImageUrls(payload: any): string[] {
  const body = payload?.event?.body ?? payload?.body ?? {}
  const elements: any[] = []
  const rich = body?.param?.extraInfo?.richInfo
  if (Array.isArray(rich?.elements)) elements.push(...rich.elements)
  for (const key of ['elements', 'images']) {
    if (Array.isArray(body?.[key])) elements.push(...body[key])
  }

  const seen = new Set<string>()
  const urls: string[] = []
  for (const element of elements) {
    if (!element || (element.type !== 'img' && element.type !== 'image')) continue
    const url = String(element.url ?? '').trim()
    if (!url || seen.has(url)) continue
    if (!hostAllowed(url) || !extAllowed(url)) continue
    seen.add(url)
    urls.push(url)
    if (urls.length >= MAX_IMAGES) break
  }
  return urls
}

/** 下载成 ChatImage(base64),单张失败跳过。 */
export async function downloadChatImages(urls: string[], fetchImpl: typeof fetch = globalThis.fetch): Promise<ChatImage[]> {
  if (!urls.length) return []
  const out: ChatImage[] = []
  for (const url of urls) {
    try {
      const res = await fetchImpl(url, {
        headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' },
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      })
      if (!res.ok) continue
      const buf = Buffer.from(await res.arrayBuffer())
      if (!buf.length || buf.length > MAX_IMAGE_BYTES) continue
      const ext = extname(new URL(url).pathname).toLowerCase() || '.png'
      out.push({ mediaType: MEDIA_TYPES[ext] ?? 'image/png', data: buf.toString('base64') })
    } catch {
      /* 下载失败跳过这张 */
    }
  }
  return out
}

/** 图片 url 摘要(运行面板/日志用,不落原文)。 */
export function imageFingerprint(url: string): string {
  return createHash('sha1').update(url).digest('hex').slice(0, 8)
}
