import { describe, it, expect } from 'vitest'
import { formatToolTracesForPrompt, type MessageTraces, type ToolTraceRowDTO } from '../../agent/jarvis/tool-trace-context.js'

/** 构造一条 trace(默认成功、无错误) */
function trace(over: Partial<ToolTraceRowDTO> = {}): ToolTraceRowDTO {
  return {
    id: 'tr-1',
    toolCallId: 'call-1',
    toolName: 'create_task',
    args: JSON.stringify({ name: '调研', description: 'x' }),
    result: null,
    resultText: 'task_id=t_abc status=queued',
    isError: false,
    bytesOriginal: null,
    truncated: false,
    startedAt: '2026-11-19T00:00:00Z',
    endedAt: null,
    ...over,
  }
}

function item(over: Partial<MessageTraces> = {}): MessageTraces {
  return {
    messageId: 101,
    timestamp: Date.now() - 60_000,
    content: '已派单,小弟开始执行',
    traces: [trace()],
    ...over,
  }
}

describe('formatToolTracesForPrompt(索引卡)', () => {
  it('空输入返回空串', () => {
    expect(formatToolTracesForPrompt([])).toBe('')
  })

  it('每条工具一行:工具名 + 内容预览 + trace 读指针', () => {
    const out = formatToolTracesForPrompt([item()])
    expect(out).toContain('create_task')
    expect(out).toContain('task_id=t_abc')
    expect(out).toContain(`read_context 'trace/tr-1'`)
    expect(out).toContain('timeline/101')
  })

  it('长返回只保留开头,不整段灌入(每行远小于原文)', () => {
    const long = 'A'.repeat(50_000)
    const out = formatToolTracesForPrompt([item({ traces: [trace({ resultText: long })] })])
    expect(out.length).toBeLessThan(1_000)   // 索引卡,不是全文
    expect(out).toContain('结果(50000字)')
  })

  it('错误态标记 [错误]', () => {
    const out = formatToolTracesForPrompt([item({ traces: [trace({ isError: true })] })])
    expect(out).toContain('[错误]')
  })

  it('超预算从最老的丢,保留最新', () => {
    const many: MessageTraces[] = Array.from({ length: 40 }, (_, i) => item({
      messageId: 1000 + i,
      content: `第${i}条回复`,
      traces: [trace({ id: `tr-${i}`, resultText: 'R'.repeat(2_000) })],
    }))
    const out = formatToolTracesForPrompt(many)
    expect(out.length).toBeLessThanOrEqual(6_000 + 200)  // 段落头约 100 字
    expect(out).toContain('timeline/1000')               // 最新一条保留
    expect(out).not.toContain('timeline/1039')           // 最老一条被丢
  })
})
