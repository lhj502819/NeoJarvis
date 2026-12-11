import { describe, expect, it } from 'vitest'
import { scanTurnLines } from '../../agent/jarvis/session-bridge.js'

const line = (obj: unknown) => JSON.stringify(obj)
const userPrompt = (text: string) => line({
  type: 'user',
  message: { role: 'user', content: [{ type: 'text', text }] },
})
const assistantText = (text: string, stop: string | null) => line({
  type: 'assistant',
  message: { role: 'assistant', stop_reason: stop, content: [{ type: 'text', text }] },
})
const assistantTool = line({
  type: 'assistant',
  message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Bash', input: {} }] },
})
const userToolResult = line({
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] },
})

describe('scanTurnLines(群↔会话透传)', () => {
  it('只认本轮 prompt 之后的 end_turn,忽略之前的轮次', () => {
    const lines = [
      assistantText('上一轮的老回复', 'end_turn'),
      userPrompt('旧消息'),
      assistantText('旧的最终回复', 'end_turn'),
      userPrompt('新消息 (追踪号:abcd1234)'),
      assistantTool,
      userToolResult,
      assistantText('本轮最终回复', 'end_turn'),
    ]
    expect(scanTurnLines(lines, 'abcd1234', '', false)).toEqual({ sawPrompt: true, reply: '本轮最终回复' })
  })

  it('工具调用/思考阶段不当作回复', () => {
    const lines = [
      userPrompt('消息 (追踪号:abcd1234)'),
      assistantText('我先查一下', null),
      assistantTool,
      userToolResult,
      assistantText('查完了:结论是 X', 'end_turn'),
    ]
    expect(scanTurnLines(lines, 'abcd1234', '', false).reply).toBe('查完了:结论是 X')
  })

  it('没有看到本轮 prompt 时不返回任何回复', () => {
    const lines = [assistantText('不该被当成回复', 'end_turn')]
    expect(scanTurnLines(lines, 'abcd1234', '', false)).toEqual({ sawPrompt: false, reply: null })
  })

  it('追踪号丢了时用正文片段兜底认本轮 prompt', () => {
    const snippet = '把上传按钮换成拖拽区域'
    const lines = [
      userPrompt(snippet),
      assistantText('改好了', 'end_turn'),
    ]
    expect(scanTurnLines(lines, 'abcd1234', snippet, false)).toEqual({ sawPrompt: true, reply: '改好了' })
  })

  it('跳过子 agent 的旁路消息', () => {
    const lines = [
      userPrompt('消息 (追踪号:abcd1234)'),
      line({ type: 'assistant', isSidechain: true, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '子 agent 旁路' }] } }),
      assistantText('主会话回复', 'end_turn'),
    ]
    expect(scanTurnLines(lines, 'abcd1234', '', false).reply).toBe('主会话回复')
  })

  it('保留已见过 prompt 的状态继续扫后续分片', () => {
    const first = [userPrompt('消息 (追踪号:abcd1234)')]
    const r1 = scanTurnLines(first, 'abcd1234', '', false)
    expect(r1).toEqual({ sawPrompt: true, reply: null })
    const r2 = scanTurnLines([assistantText('分片后的回复', 'end_turn')], 'abcd1234', '', r1.sawPrompt)
    expect(r2).toEqual({ sawPrompt: true, reply: '分片后的回复' })
  })
})
