/**
 * 京ME 长回复自动转 JoySpace(用户要求:"需要回复京ME消息的时候,自动上传到 JS 并回复")。
 *
 * 京ME 信道适合短平快;超过阈值的正文(方案/报告/排查结论)在群里显示为长文体验差,
 * 而且发送端还有 500 字截断。这里在 sink 层做确定性处理:
 *   长回复 → 建 JoySpace 文档(正文完整保留 markdown) → 群里只发「📄 标题 + 链接 + 开头摘要」。
 *
 * 不做的事:
 *   - 已包含 joyspace 链接的回复不再二次上传(send_joydoc 的链接通知会走这里)
 *   - 上传失败(网络/凭证)退回原文发送,绝不吞消息
 * 阈值/开关来自 settings.json 的 joydocAuto(配置页「系统参数」可改)。
 */

export interface JoydocAutoConfig {
  enabled: boolean
  threshold: number
}

export const DEFAULT_JOYDOC_AUTO: JoydocAutoConfig = { enabled: true, threshold: 600 }

/** 纯函数(单测覆盖):这条回复要不要自动转文档。 */
export function shouldAutoUpload(text: string, cfg: JoydocAutoConfig, now = Date.now()): boolean {
  void now
  if (!cfg.enabled) return false
  const raw = String(text ?? '').trim()
  if (raw.length < cfg.threshold) return false
  // 已经是链接通知/含文档链接的短讯,不重复上传
  if (/joyspace\.jd\.com/i.test(raw)) return false
  return true
}

/** 文档标题:优先取正文首个非空行(去 markdown 前缀);太短/太长时用「会话名 + 时间」兜底。 */
export function deriveDocTitle(text: string, chatName: string, now = new Date()): string {
  const firstLine = String(text ?? '').split('\n').map(s => s.trim()).find(Boolean) ?? ''
  const cleaned = firstLine
    .replace(/^#+\s*/, '')
    .replace(/[【】「」]/g, '')
    .replace(/[*`>]/g, '')
    .trim()
  if (cleaned.length >= 6 && cleaned.length <= 60) return cleaned.slice(0, 50)
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
  return `${chatName || '京ME'} 回复 ${stamp}`
}
