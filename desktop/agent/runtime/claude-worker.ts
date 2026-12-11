import { query, createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { existsSync, mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { piToolDefToRuntime, type RuntimeTool } from '../shared/agent-runtime.js'
import { getClaudeExecutable, jsonSchemaToZodShape } from './claude.js'
import { recordToolTrace } from '../shared/tool-trace.js'
import { recordTurn } from '../task/manager.js'
import { bus } from '../a2a/bus.js'

/**
 * Claude Agent SDK 小弟运行时(P6 Phase B):
 * 与 Pi 路径(dispatchToAgent 内联)同一契约:
 *   - 进度回调(onProgress:回合/工具)/ 工具轨迹(recordToolTrace scope=subtask)
 *   - 回合记录(recordTurn)/ 写文件捕获 / 结果累积
 *   - bus 跟进消息:不中断在跑 query,进收件箱,回合结束后 resume 续跑(逐条)
 *   - 重试(MAX_RETRIES=2)/ abort
 * 与 Pi 的差异:跟进消息在回合间投递(Pi 是回合内注入);skill 经 workDir/.claude/skills 软链加载。
 */

export interface ClaudeWorkerParams {
  userId: string
  subtaskId: string
  taskId: string
  agentName: string
  recipeId: string
  domain: string
  enrichedDescription: string
  systemPrompt: string
  agentSkillDir: string | null
  workDir: string
  customTools: ToolDefinition[]
  /** ticket 接力:上次执行留下的 SDK 会话 id(存在则 resume,记忆完整续接) */
  resumeSessionId?: string
  context?: {
    signal?: AbortSignal
    onProgress?(p: { text: string; turnCount: number; currentTool?: string; currentAction?: string }): void
  }
  recordedCwd?: string
}

export interface ClaudeWorkerResult {
  result: string
  sessionId: string
  totalTurns: number
  retriesUsed: number
  tokensInput: number
  tokensOutput: number
  writtenFiles: string[]
}

const MAX_RETRIES = 2
const RETRY_DELAYS = [3000, 8000]
/** 单次 query 的回合上限(env 可调)。调查类任务 40 轮经常不够,默认 200。 */
const MAX_TURNS_PER_QUERY = (() => {
  const n = Number(process.env.JARVIS_CLAUDE_MAX_TURNS)
  return Number.isFinite(n) && n > 0 ? n : 200
})()
/** 撞单轮次上限后,自动续跑(接上次会话)的轮数 —— 长任务不因一次预算耗尽而整单失败。 */
const MAX_CONTINUATIONS = 2
const MAX_INBOX_REFEEDS = 10

/** 单轮次上限耗尽(不是真错误):外层用 resume 续跑,而不是整单重试/失败。 */
class MaxTurnsReached extends Error {
  readonly partial: string
  constructor(partial: string) {
    super('claude worker 达到单轮次上限')
    this.name = 'MaxTurnsReached'
    this.partial = partial
  }
}

function isRetryableError(msg: string): boolean {
  return /timeout|ECONNRESET|ETIMEDOUT|529|overloaded|rate.?limit|503|504/i.test(msg)
}

function linkSkills(agentSkillDir: string | null, workDir: string): void {
  if (!agentSkillDir || !existsSync(agentSkillDir)) return
  try {
    const target = join(workDir, '.claude', 'skills', 'dev-avatar')
    if (!existsSync(target)) {
      mkdirSync(join(workDir, '.claude', 'skills'), { recursive: true })
      symlinkSync(agentSkillDir, target)
    }
  } catch { /* 软链失败不致命,系统提示词里已带约束 */ }
}

export async function runClaudeWorker(params: ClaudeWorkerParams): Promise<ClaudeWorkerResult> {
  const { userId, subtaskId, taskId, agentName, enrichedDescription, systemPrompt, agentSkillDir, workDir, customTools, context, resumeSessionId } = params

  // 工具:agent-comms/read_context 等 Pi 定义 → RuntimeTool → SDK MCP server
  const runtimeTools: RuntimeTool[] = customTools.map(d => piToolDefToRuntime(d as any))
  const zodShapes: Record<string, any> = {}
  const handlers: Record<string, any> = {}
  for (const rt of runtimeTools) {
    zodShapes[rt.name] = jsonSchemaToZodShape(rt.jsonSchema)
    handlers[rt.name] = async (args: Record<string, unknown>) => {
      try {
        const r = await rt.execute(args ?? {})
        return { content: [{ type: 'text' as const, text: r.text || '(空结果)' }], isError: !!r.isError }
      } catch (err) {
        return { content: [{ type: 'text' as const, text: `工具执行失败:${err instanceof Error ? err.message : String(err)}` }], isError: true }
      }
    }
  }
  // 每次 query 都新建 in-process MCP server —— 真实事故:同一个 server 对象跨 query(resume/续跑)
  // 复用后,MCP 工具调用全部"interrupted before a result"(4 次汇报全丢),而内置工具正常。
  const createWorkerSdkServer = () => runtimeTools.length > 0
    ? createSdkMcpServer({
        name: `worker-${subtaskId.slice(0, 8)}-${Date.now().toString(36)}`,
        version: '1.0.0',
        tools: runtimeTools.map(rt => tool(rt.name, rt.description, zodShapes[rt.name] ?? {}, handlers[rt.name])),
      })
    : undefined

  // SDK spawn 对不存在的 cwd 报误导性的 "failed to launch" —— 先确保 workDir 存在
  mkdirSync(workDir, { recursive: true })
  linkSkills(agentSkillDir, workDir)

  const inbox: string[] = []
  bus.register(subtaskId, `${agentName}#${subtaskId.slice(0, 6)}`, async (msg) => {
    const text = msg.parts.find(p => p.kind === 'text')?.text || ''
    if (text) {
      inbox.push(text)
      console.log(`[worker:claude] 收进收件箱(${inbox.length}): ${text.slice(0, 40)}`)
    }
    return null
  })

  // SDK 子进程 stderr 尾巴:失败时带进错误信息,避免「claude worker 出错」这种无上下文的报错
  const stderrTail: string[] = []
  const captureStderr = (data: string) => {
    for (const line of String(data ?? '').split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      stderrTail.push(trimmed.slice(0, 500))
      if (stderrTail.length > 20) stderrTail.shift()
    }
  }

  const writtenFiles: string[] = []
  let totalTurns = 0
  let tokensInput = 0
  let tokensOutput = 0
  let result = ''
  let sessionId = ''
  let lastError = ''
  let retriesUsed = 0
  // 同 runtime/claude:CLI 只认自己的模型名/别名;网关模型 id(DeepSeek-…)会 unrecognized_model
  const model = process.env.JARVIS_CLAUDE_MODEL || 'sonnet'
  const childEnv: Record<string, string | undefined> = { ...process.env }
  delete childEnv.ANTHROPIC_MODEL
  // 单条 Bash 默认 3 分钟、上限 10 分钟:防止全仓 find/grep 一条卡 4 分钟(实测 246s)
  childEnv.BASH_DEFAULT_TIMEOUT_MS = childEnv.BASH_DEFAULT_TIMEOUT_MS || '180000'
  childEnv.BASH_MAX_TIMEOUT_MS = childEnv.BASH_MAX_TIMEOUT_MS || '600000'

  const buildOptions = (resumeId?: string, signal?: AbortSignal) => {
    const ac = new AbortController()
    if (signal?.aborted) ac.abort()
    else signal?.addEventListener('abort', () => ac.abort(), { once: true })
    const sdkServer = createWorkerSdkServer()
    return {
      systemPrompt,
      settingSources: [] as any[],
      model,
      cwd: workDir,
      ...(sdkServer ? { mcpServers: { 'worker-tools': sdkServer } } : {}),
      maxTurns: MAX_TURNS_PER_QUERY,
      permissionMode: 'bypassPermissions' as const,
      includePartialMessages: false,
      env: childEnv,
      ...(resumeId ? { resume: resumeId } : {}),
      abortController: ac,
      stderr: captureStderr,
      ...(getClaudeExecutable() ? { pathToClaudeCodeExecutable: getClaudeExecutable() } : {}),
    }
  }

  /** 跑一次 query:返回本轮 assistant 文本累积;副作用:轨迹/回合记录/进度/usage。 */
  async function runQuery(prompt: string, resumeId?: string, signal?: AbortSignal): Promise<string> {
    let turnResult = ''
    const openCalls = new Map<string, { name: string; args: unknown; startedAt: string }>()

    try {
    for await (const message of query({ prompt, options: buildOptions(resumeId, signal) }) as AsyncIterable<any>) {
      if (message.session_id && !sessionId) sessionId = message.session_id

      if (message.type === 'assistant') {
        totalTurns++
        const content = message.message?.content ?? []
        for (const block of content) {
          if (block.type === 'tool_use') {
            openCalls.set(block.id, { name: block.name, args: block.input, startedAt: new Date().toISOString() })
            if (['Write', 'Edit', 'write', 'edit'].includes(block.name)) {
              const fp = (block.input as any)?.file_path || (block.input as any)?.path
              if (typeof fp === 'string') writtenFiles.push(fp)
            }
            context?.onProgress?.({
              text: `回合 ${totalTurns + 1} | 🔧 ${block.name}`,
              turnCount: totalTurns + 1,
              currentTool: block.name,
              currentAction: block.name,
            })
          }
          if (block.type === 'text' && block.text) {
            recordTurn(subtaskId, totalTurns, block.text, new Date().toISOString(), new Date().toISOString()).catch(() => {})
            turnResult += block.text
          }
        }
        continue
      }
      if (message.type === 'user') {
        for (const block of message.message?.content ?? []) {
          if (block.type === 'tool_result') {
            const open = openCalls.get(block.tool_use_id)
            if (open) {
              openCalls.delete(block.tool_use_id)
              const resultContent = block.content
              const resultText = typeof resultContent === 'string' ? resultContent
                : Array.isArray(resultContent)
                  ? resultContent.map((c: any) => c?.text ?? `[${c?.type}]`).join('\n')
                  : ''
              recordToolTrace(userId, {
                scope: 'subtask',
                subtaskId,
                turnIndex: totalTurns,
                callIndex: 0,
                toolCallId: block.tool_use_id,
                toolName: open.name,
                args: open.args,
                result: resultContent,
                resultText,
                isError: !!block.is_error,
                startedAt: open.startedAt,
                endedAt: new Date().toISOString(),
              }).catch(() => {})
            }
          }
        }
        continue
      }
      if (message.type === 'result') {
        if (typeof message.usage?.input_tokens === 'number') tokensInput += message.usage.input_tokens
        if (typeof message.usage?.output_tokens === 'number') tokensOutput += message.usage.output_tokens
        if (message.is_error) {
          const detail = String(message.result ?? '').trim()
          const subtype = String(message.subtype ?? '').trim()
          if (subtype === 'error_max_turns') {
            console.warn(`[worker:claude] 单轮次上限耗尽(partial ${turnResult.length} 字),将自动续跑`)
            throw new MaxTurnsReached(turnResult)
          }
          const tail = stderrTail.slice(-3).join(' | ')
          const parts = ['claude worker 出错']
          if (subtype) parts.push(`[${subtype}]`)
          if (detail) parts.push(detail)
          if (tail) parts.push(`stderr: ${tail}`)
          const err = new Error(parts.join(' ').slice(0, 800))
          // 没有错误文本的 is_error 更像子进程崩溃/被杀(OOM)→ 允许重试;有文本(如权限/参数错)不重试
          // (max_turns 已在上面单独走续跑,不参与 full-restart 重试)
          ;(err as any).transient = !detail
          console.error(`[worker:claude] SDK result error: ${JSON.stringify({
            subtype, is_error: message.is_error, result: detail.slice(0, 200), duration_ms: (message as any).duration_ms,
          })}`)
          throw err
        }
        if (message.result && !turnResult) turnResult = String(message.result)
        continue
      }
    }
    } catch (err) {
      // 实测:SDK 撞单轮次上限时直接抛错("Reached maximum number of turns"),不会发 is_error result。
      // 转成 MaxTurnsReached 让外层 resume 续跑;其它错误原样抛出(参与重试/失败判定)。
      const msg = err instanceof Error ? err.message : String(err)
      if (/maximum number of turns|error_max_turns/i.test(msg)) {
        console.warn(`[worker:claude] 单轮次上限(异常形态,partial ${turnResult.length} 字),将自动续跑`)
        throw new MaxTurnsReached(turnResult)
      }
      throw err
    }
    return turnResult
  }

  /** 跑一次任务;撞单轮次上限时自动 resume 续跑(最多 MAX_CONTINUATIONS 次)。 */
  async function runWithContinuation(prompt: string, resumeId?: string): Promise<string> {
    let total = ''
    let nextPrompt = prompt
    let nextResume = resumeId
    let resumeFailed = false
    for (let i = 0; i <= MAX_CONTINUATIONS; i++) {
      try {
        total += await runQuery(nextPrompt, nextResume, context?.signal)
        return total
      } catch (err) {
        // ticket 接力的会话失效(过期/被清理)→ 降级为全新会话,不整单失败
        const msg0 = err instanceof Error ? err.message : String(err)
        if (!resumeFailed && nextResume && !(err instanceof MaxTurnsReached) && /no conversation|session.*(not found|expired|invalid)|resume/i.test(msg0)) {
          resumeFailed = true
          console.warn(`[worker:claude] 续接会话失败,降级为全新会话: ${msg0.slice(0, 160)}`)
          nextResume = undefined
          nextPrompt = prompt
          continue
        }
        if (err instanceof MaxTurnsReached && i < MAX_CONTINUATIONS) {
          console.warn(`[worker:claude] 自动续跑 ${i + 1}/${MAX_CONTINUATIONS}(会话 ${String(sessionId).slice(0, 8)})`)
          total += err.partial
          nextPrompt = '继续未完成的工作并尽快收尾:把已完成的结论、关键证据和剩余项整理清楚,通过 message_jarvis 交回;不要再从头重查。'
          nextResume = sessionId || undefined
          continue
        }
        throw err
      }
    }
    throw new Error(`claude worker 续跑次数用尽(已有进展 ${total.length} 字)${total ? `\n${total.slice(-400)}` : ''}`)
  }

  // ── 主循环:首轮 + 收件箱续跑(retry 包在外层) ──
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (context?.signal?.aborted) throw new Error('任务已取消')
    if (attempt > 0) {
      retriesUsed = attempt
      await new Promise(r => setTimeout(r, RETRY_DELAYS[attempt - 1]))
      context?.onProgress?.({ text: `⚠️ API 错误,第 ${attempt} 次重试中...`, turnCount: 0 })
    }
    try {
      result = await runWithContinuation(enrichedDescription, resumeSessionId)
      // 回合间收件箱续跑:有跟进就 resume 继续跑(上限防死循环)
      let refeeds = 0
      for (;;) {
        const late = inbox.splice(0, inbox.length)
        if (late.length === 0) break
        if (refeeds >= MAX_INBOX_REFEEDS) { console.warn(`[worker:claude] 收件箱续跑上限,丢弃 ${late.length} 条`); break }
        refeeds++
        for (const t of late) {
          result += `\n${await runWithContinuation(t, sessionId)}`
        }
      }
      if (result) break
      lastError = '无输出'
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      lastError = errMsg
      if (((err as any)?.transient === true || isRetryableError(errMsg)) && attempt < MAX_RETRIES) continue
      result = result || `[执行错误] ${errMsg}`
      break
    }
  }

  bus.unregister(subtaskId)
  void taskId
  return { result: result || '(无结果)', sessionId, totalTurns, retriesUsed, tokensInput, tokensOutput, writtenFiles }
}
