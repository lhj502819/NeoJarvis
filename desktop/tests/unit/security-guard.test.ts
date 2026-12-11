import { describe, it, expect } from 'vitest'
import { decideOwnerGate } from '../../agent/jarvis/security-guard.js'

describe('decideOwnerGate', () => {
  it('无事件来源(网页/内部流程)= 主人', () => {
    expect(decideOwnerGate(null)).toEqual({ allowed: true })
    expect(decideOwnerGate(undefined)).toEqual({ allowed: true })
  })

  it('isOwner=true 放行', () => {
    expect(decideOwnerGate({ isOwner: true, sender: 'lihongjian.34' }).allowed).toBe(true)
  })

  it('isOwner 缺省按主人处理(兼容旧来源)', () => {
    expect(decideOwnerGate({ sender: 'lihongjian.34' }).allowed).toBe(true)
  })

  it('isOwner=false 拒绝并带出 sender', () => {
    const decision = decideOwnerGate({ isOwner: false, sender: 'zhangsan' })
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toContain('zhangsan')
  })
})
