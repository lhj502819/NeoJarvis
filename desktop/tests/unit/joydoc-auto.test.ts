import { describe, it, expect } from 'vitest'
import { shouldAutoUpload, deriveDocTitle, DEFAULT_JOYDOC_AUTO } from '../../agent/events/sources/joydoc-auto.js'

describe('shouldAutoUpload — 长回复是否自动转 JoySpace', () => {
  it('超过阈值且启用 → true', () => {
    expect(shouldAutoUpload('x'.repeat(700), { enabled: true, threshold: 600 })).toBe(true)
  })
  it('低于阈值 → false', () => {
    expect(shouldAutoUpload('短消息', { enabled: true, threshold: 600 })).toBe(false)
  })
  it('关闭开关 → false', () => {
    expect(shouldAutoUpload('x'.repeat(700), { enabled: false, threshold: 600 })).toBe(false)
  })
  it('已包含 JoySpace 链接 → 不重复上传', () => {
    const text = '📄 方案\nhttps://joyspace.jd.com/pages/abc\n' + 'x'.repeat(700)
    expect(shouldAutoUpload(text, DEFAULT_JOYDOC_AUTO)).toBe(false)
  })
})

describe('deriveDocTitle — 文档标题推导', () => {
  it('取首个非空行并去掉 markdown 前缀', () => {
    expect(deriveDocTitle('# trd_plugin 死锁根治方案\n正文…', '群 1023')).toBe('trd_plugin 死锁根治方案')
    expect(deriveDocTitle('## 【方案】放大按钮对齐\n正文', '群 1023')).toBe('方案放大按钮对齐')
  })
  it('首行太短 → 用会话名+时间兜底', () => {
    const title = deriveDocTitle('好\n正文很长……', '群 10236132771', new Date('2026-11-18T10:05:00'))
    expect(title).toBe('群 10236132771 回复 11-18 10:05')
  })
  it('首行过长 → 兜底', () => {
    expect(deriveDocTitle('一'.repeat(80) + '\n正文', '某群')).toContain('某群 回复')
  })
})
