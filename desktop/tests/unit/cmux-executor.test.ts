import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * cmux Claude Code 执行器单测(假 launcher,不依赖真 cmux app):
 * 指令内容/命令形态(危险模式旗标在 prompt 前)/派发参数/回报生命周期(完成/失败/进度/超时/取消)。
 */

process.env.JARVIS_CMUX_DANGEROUS = 'true'
const {
  buildJarvisInstruction,
  buildDispatchCommand,
  dispatchToCmux,
  registerExternalExecutor,
  resolveExternalSubtask,
  listPendingExternal,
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
    expect(args.join(' ')).toContain('--name 清点目录')
    expect(args.join(' ')).toContain('--cwd /tmp/x')
    expect(args.join(' ')).toContain('--focus true')
    const cmdIdx = args.indexOf('--command')
    expect(args[cmdIdx + 1]).toContain('claude --dangerously-skip-permissions "$(cat')
    const file = res.instructionFile
    expect(existsSync(file)).toBe(true)
    expect(readFileSync(file, 'utf-8')).toContain('执行单 ID:st-xyz')
  })
})

describe('外部执行生命周期(register/resolve/cancel/timeout)', () => {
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

  it('超时 → reject 提示可人工接管', async () => {
    vi.useFakeTimers()
    const p = new Promise<string>((resolve, reject) => {
      registerExternalExecutor({ userId: 'u', taskId: 't1', subtaskId: 'st-timeout', resolve, reject })
    })
    const assertion = expect(p).rejects.toThrow(/未回报 report_execution/)
    await vi.advanceTimersByTimeAsync(31 * 60_000)
    await assertion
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
