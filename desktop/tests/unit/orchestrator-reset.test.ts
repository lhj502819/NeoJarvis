import { afterEach, describe, it, expect, vi } from 'vitest'
import {
  enqueueMessage,
  getQueueStatus,
  getStatus,
  resetRuntime,
  type SSEWriter,
} from '../../agent/jarvis/orchestrator.js'

function fakeWriter(): SSEWriter {
  return { id: `w-${Math.random()}`, send: vi.fn(), end: vi.fn(), closed: false }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('resetRuntime(清空记忆的运行时复位)', () => {
  it('空状态安全,不抛错', async () => {
    await resetRuntime('user-empty')
    expect(getQueueStatus('user-empty')).toEqual({ pending: 0, thinking: false, state: 'idle' })
  })

  it('打断 buffering 中的待发送消息,复位后不会再触发思考', async () => {
    vi.useFakeTimers()
    const writer = fakeWriter()
    await enqueueMessage('user-buffer', 'hello', writer)
    expect(getStatus('user-buffer').state).toBe('buffering')

    await resetRuntime('user-buffer')
    expect(getStatus('user-buffer').state).toBe('idle')

    // 原定时器若没清掉,推进时钟会把缓冲消息刷出去 → 状态变 thinking
    vi.advanceTimersByTime(60_000)
    expect(getStatus('user-buffer').state).toBe('idle')
    expect(writer.end).toHaveBeenCalled()  // 等待中的连接被收尾
  })
})
