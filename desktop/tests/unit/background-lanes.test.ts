import { describe, it, expect } from 'vitest'
import { laneKeyOf } from '../../agent/jarvis/orchestrator.js'
import { peekCurrentOrigin, runWithOrigin, type TaskOrigin } from '../../agent/jarvis/task-origin.js'

const groupA: TaskOrigin = { kind: 'group', chatId: '1023', chatName: '群A', channel: 'jdsme' }
const groupB: TaskOrigin = { kind: 'group', chatId: '9999', chatName: '群B', channel: 'jdsme' }

describe('laneKeyOf(后台车道键)', () => {
  it('同一群 → 同键(串行);不同群 → 不同键(并发)', () => {
    expect(laneKeyOf(groupA)).toBe('jdsme:group:1023')
    expect(laneKeyOf({ ...groupA, chatName: '改名了' })).toBe(laneKeyOf(groupA))
    expect(laneKeyOf(groupB)).not.toBe(laneKeyOf(groupA))
  })

  it('信道/类型/会话 id 都参与区分', () => {
    expect(laneKeyOf({ ...groupA, channel: 'xingyun' })).toBe('xingyun:group:1023')
    expect(laneKeyOf({ kind: 'dm', chatId: 'lihongjian.34', chatName: '私聊' })).toBe('jdsme:dm:lihongjian.34')
  })

  it('无来源(晨报/定时任务)归 default 车道', () => {
    expect(laneKeyOf(undefined)).toBe('default')
  })
})

describe('来源隔离(AsyncLocalStorage)', () => {
  it('并发上下文各看各的来源,不串台;上下文外读到 null', async () => {
    const seen = await Promise.all([
      runWithOrigin(groupA, async () => {
        await new Promise(r => setTimeout(r, 10))   // 交错执行
        return peekCurrentOrigin()?.chatId
      }),
      runWithOrigin(groupB, async () => peekCurrentOrigin()?.chatId),
    ])
    expect(seen).toEqual(['1023', '9999'])
    expect(peekCurrentOrigin()).toBeNull()
  })
})
