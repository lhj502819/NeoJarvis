import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * cmux Claude Code 执行器单测(假 launcher,不依赖真 cmux app):
 * 指令内容/命令形态(危险模式旗标在 prompt 前)/派发参数/回报生命周期(完成/失败/进度/取消;
 * 不设超时判死 —— 长任务不该被沉默误杀)。
 */

process.env.JARVIS_CMUX_DANGEROUS = 'true'
const {
  buildJarvisInstruction,
  buildDispatchCommand,
  dispatchToCmux,
  registerExternalExecutor,
  resolveExternalSubtask,
  touchExternalActivity,
  listPendingExternal,
  sendToExternalSession,
  findLiveCmuxSocket,
} = await import('../../agent/runtime/cmux-executor.js')

afterEach(() => { vi.useRealTimers() })

describe('buildJarvisInstruction(回报纪律写进指令)', () => {
  it('含任务上下文 + report_execution 三段式回报', () => {
    const ins = buildJarvisInstruction({
      sessionName: '死锁排查', cwd: '/tmp/repo', subtaskId: 'st-abc123',
      taskDescription: '查 trd_plugin 死锁根因', parentDescription: '主任务:根治死锁',
    })
    expect(ins).toContain('你的任务:死锁排查')
    expect(ins).toContain('执行单 ID:st-abc123')
    expect(ins).toContain('背景(主任务):主任务:根治死锁')
    expect(ins).toContain('工作目录:/tmp/repo')
    expect(ins).toContain('report_execution(subtaskId="st-abc123", status="progress"')
    expect(ins).toContain('status="completed", result=')
    expect(ins).toContain('status="failed"')
    expect(ins).toContain('无人值守')
  })
})

describe('buildDispatchCommand(旗标必须在 prompt 前)', () => {
  it('危险模式开:--dangerously-skip-permissions 在 $(cat) 之前,单行命令', () => {
    const cmd = buildDispatchCommand('/tmp/ins.md', true)
    expect(cmd).toContain('claude --dangerously-skip-permissions "$(cat \'/tmp/ins.md\')"')
    expect(cmd.split('\n')).toHaveLength(1)
  })
  it('危险模式关:无旗标', () => {
    expect(buildDispatchCommand('/tmp/ins.md', false)).toBe('claude "$(cat \'/tmp/ins.md\')"')
  })

  it('带会话 id:--session-id 在旗标之前', () => {
    expect(buildDispatchCommand('/tmp/ins.md', true, '11111111-2222-3333-4444-555555555555'))
      .toBe('claude --session-id 11111111-2222-3333-4444-555555555555 --dangerously-skip-permissions "$(cat \'/tmp/ins.md\')"')
  })
})

describe('dispatchToCmux(假 launcher)', () => {
  it('new-workspace 参数齐全;指令落文件且内容完整', async () => {
    const calls: string[][] = []
    const res = await dispatchToCmux({
      sessionName: '清点目录', cwd: '/tmp/x', subtaskId: 'st-xyz',
      taskDescription: 'ls 一下', parentDescription: '主',
    }, { launcher: async args => { calls.push(args) } })
    expect(calls).toHaveLength(1)
    const args = calls[0]
    expect(args[0]).toBe('new-workspace')
    // 创建时带短号用于认回窗口;展示名是 ≤10 字的标题
    expect(args.join(' ')).toContain('--name 清点目录#st-x')
    expect(res.workspaceName).toBe('清点目录')
    expect([...res.workspaceName].length).toBeLessThanOrEqual(10)
    expect(args.join(' ')).toContain('--cwd /tmp/x')
    expect(args.join(' ')).toContain('--focus true')
    const cmdIdx = args.indexOf('--command')
    // 会话 id 派单时生成:关窗后能 --resume 接回原上下文
    expect(args[cmdIdx + 1]).toContain(`--session-id ${res.claudeSessionId}`)
    expect(args[cmdIdx + 1]).toContain('--dangerously-skip-permissions "$(cat')
    expect(res.claudeSessionId).toMatch(/^[0-9a-f-]{36}$/)
    const file = res.instructionFile
    expect(existsSync(file)).toBe(true)
    expect(readFileSync(file, 'utf-8')).toContain('执行单 ID:st-xyz')
  })
})

describe('外部执行生命周期(register/resolve/cancel)', () => {
  it('completed 解开挂起,结果带执行时长标注', async () => {
    const p = new Promise<string>((resolve, reject) => {
      registerExternalExecutor({ userId: 'u', taskId: 't1', subtaskId: 'st-ok', resolve, reject })
    })
    expect(listPendingExternal()).toContain('st-ok')
    expect(resolveExternalSubtask('st-ok', 'progress', '开工')).toBe(true)   // 心跳不解开
    expect(resolveExternalSubtask('st-ok', 'completed', '干完了,结论是 X')).toBe(true)
    const text = await p
    expect(text).toContain('干完了,结论是 X')
    expect(text).toContain('Claude Code 终端执行')
    expect(listPendingExternal()).not.toContain('st-ok')
  })

  it('failed → reject 带原因', async () => {
    const p = new Promise<string>((resolve, reject) => {
      registerExternalExecutor({ userId: 'u', taskId: 't1', subtaskId: 'st-fail', resolve, reject })
    })
    resolveExternalSubtask('st-fail', 'failed', '权限不够')
    await expect(p).rejects.toThrow('Claude Code 终端汇报失败:权限不够')
  })

  it('未知执行单 → false(不在册)', () => {
    expect(resolveExternalSubtask('st-none', 'completed', 'x')).toBe(false)
    expect(resolveExternalSubtask('st-none', 'progress', 'x')).toBe(false)
  })

  it('报过 progress 的会话不会因为沉默被判死(只抓"根本没起来")', async () => {
    vi.useFakeTimers()
    const p = new Promise<string>((resolve, reject) => {
      registerExternalExecutor({ userId: 'u', taskId: 't1', subtaskId: 'st-long', resolve, reject })
    })
    touchExternalActivity('st-long')   // 它有动静(报过 progress)
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000)
    expect(listPendingExternal()).toContain('st-long')
    expect(resolveExternalSubtask('st-long', 'completed', '六小时后干完')).toBe(true)
    expect(await p).toContain('六小时后干完')
  })

  it('1 分钟既没回报、终端也没了 → 判"会话没起来"并给原因', async () => {
    vi.useFakeTimers()
    const p = new Promise<string>((_resolve, reject) => {
      registerExternalExecutor({ userId: 'u', taskId: 't1', subtaskId: 'st-dead', resolve: () => {}, reject })
    })
    const assertion = expect(p).rejects.toThrow(/没有启动起来/)
    await vi.advanceTimersByTimeAsync(61_000)
    await assertion
    expect(listPendingExternal()).not.toContain('st-dead')
  })

  it('abort 信号 → reject 任务已取消', async () => {
    const ac = new AbortController()
    const p = new Promise<string>((resolve, reject) => {
      registerExternalExecutor({ userId: 'u', taskId: 't1', subtaskId: 'st-cancel', resolve, reject }, ac.signal)
    })
    ac.abort()
    await expect(p).rejects.toThrow('任务已取消')
  })
})

describe('socket 发现(真机路径)', () => {
  it('findLiveCmuxSocket 不抛错(有 socket 返回路径,无则 null)', () => {
    expect(['string', 'object']).toContain(typeof findLiveCmuxSocket())
  })
})

describe('sendToExternalSession(向终端会话发消息)', () => {
  it('不在册 / 没拿到 workspace id → false(不会去碰 cmux 命令)', async () => {
    expect(await sendToExternalSession('st-absent', '改一下方向')).toBe(false)
  })

  it('空消息 → false', async () => {
    const p = new Promise<string>((_resolve, reject) => {
      registerExternalExecutor({ userId: 'u', taskId: 't', subtaskId: 'st-noref', resolve: () => {}, reject })
    })
    p.catch(() => {})   // 收尾时会 reject,避免未处理拒绝
    expect(await sendToExternalSession('st-noref', '   ')).toBe(false)
    resolveNoop('st-noref')
  })
})

/** 清掉上一条登记的挂起 Promise(避免用例间串状态)。 */
function resolveNoop(subtaskId: string) {
  resolveExternalSubtask(subtaskId, 'failed', '测试收尾')
}

describe('续会话(dispatchToCmux resumeSessionId)', () => {
  it('带 resumeSessionId:用 --resume 原会话,不生成新 id', async () => {
    const calls: string[][] = []
    const res = await dispatchToCmux({
      sessionName: '接着改', cwd: '/tmp/x', subtaskId: 'st-rsm',
      taskDescription: '把按钮置灰', resumeSessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    }, { launcher: async args => { calls.push(args) } })
    const cmd = calls[0][calls[0].indexOf('--command') + 1]
    expect(cmd).toContain('claude --resume aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
    expect(cmd).not.toContain('--session-id')
    expect(res.claudeSessionId).toBe('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
  })
})
