import { execFile } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { accessSync, constants, statSync } from 'node:fs'
import { mkdir, copyFile, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { getSettings } from '../jarvis/persona.js'

/**
 * Claude Code 终端执行器(cmux 派发,v0.5;机制移植自 task-hud src/cmux-access.mjs / dispatch.mjs):
 *
 * 有些任务要在真实终端里由 Claude Code 跑(长任务/需要 Sir 围观/仓库级改动),
 * 而不是 jarvis 内置小弟。执行载体选择落在子任务级:executor='claude-code'。
 *
 * 职责边界(与 HUD 设计一致,方案 C+B):
 *   jarvis 职责到「把带上下文的指令送进 cmux 终端会话」为止——
 *   会话由 Claude Code 自己跑,完成/失败通过 jarvis MCP 的 report_execution 工具
 *   机械回报(resolveExternalSubtask 解开等待中的任务循环)。jarvis 不读终端回显、不猜进度。
 *
 * 派发通道(v1 只做 cmux;iTerm2 需要时再移植):
 *   1. locateCmux + ensureSocketAccess(cmuxOnly 档自动放宽为 automation,带备份)
 *   2. 指令落文件(cmux --command 是「敲进终端」,多行指令会被 shell 逐行当命令执行 —— 真实事故)
 *   3. cmux new-workspace --name <会话名> --cwd <目录> --command "claude [--dangerously-skip-permissions] \"$(cat 文件)\"" --focus true
 *
 * 无人值守:派出去的会话前面没人点「允许」,不开危险模式它会卡在第一个写操作上,
 * 把卡住伪装成成功(HUD 原注释)。所以 dangerousMode 是开关且默认开(settings.cmux.dangerousMode)。
 */

// ─── cmux CLI 定位与 socket 访问(逐条对齐 task-hud cmux-access.mjs) ───

const CMUX_PATHS = ['/Applications/cmux.app/Contents/Resources/bin/cmux', `${homedir()}/.cmux/bin/cmux`]

export function locateCmux(): string | null {
  for (const candidate of CMUX_PATHS) {
    try { accessSync(candidate, constants.X_OK); return candidate } catch { continue }
  }
  return null
}

function cmuxSocketPaths(): string[] {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null
  return [...new Set([
    process.env.CMUX_SOCKET_PATH,
    `${homedir()}/.local/state/cmux/cmux.sock`,
    '/tmp/cmux.sock',
    uid === null ? null : `${homedir()}/.local/state/cmux/cmux-${uid}.sock`,
    uid === null ? null : `/tmp/cmux-${uid}.sock`,
  ].filter(Boolean) as string[])]
}

export function findLiveCmuxSocket(): string | null {
  for (const p of cmuxSocketPaths()) {
    try { if (statSync(p).isSocket()) return p } catch { continue }
  }
  return null
}

function launchCmuxApp(): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('open', ['-a', 'cmux'], { timeout: 10_000 }, err => (err ? reject(err) : resolve()))
  })
}

async function ensureCmuxRunning(cliPath: string | null): Promise<void> {
  if (findLiveCmuxSocket()) return
  if (!cliPath) throw new Error('cmux 未运行且找不到 cmux CLI')
  await launchCmuxApp()
  for (let i = 0; i < 80; i++) {
    await new Promise(r => setTimeout(r, 250))
    if (findLiveCmuxSocket()) return
  }
  throw new Error('cmux 未运行,已自动启动但 20 秒内没有等到 socket')
}

function isInsideCmux(): boolean {
  return Boolean(process.env.CMUX_SOCKET_CAPABILITY || process.env.CMUX_WORKSPACE_ID)
}

function runCli(cliPath: string, args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    execFile(cliPath, args, { timeout: 15_000, env: { ...process.env, CMUX_QUIET: '1' } }, (error, stdout, stderr) => {
      resolve({ exitCode: error ? (typeof error.code === 'number' ? error.code : -1) : 0, stdout: stdout ?? '', stderr: stderr ?? '' })
    })
  })
}

async function probeSocketMode(cliPath: string): Promise<string | null> {
  const r = await runCli(cliPath, ['socket-status', '--json'])   // 不连 socket,只读配置,受限档也能问
  if (r.exitCode !== 0) return null
  try {
    const parsed = JSON.parse(r.stdout)
    return parsed.effective_mode ?? parsed.configured_mode ?? null
  } catch { return null }
}

// ─── JSONC 解析(逐字符移植 task-hud parseJsonc:两步处理,注释保留换行,再删尾逗号) ───

function stripComments(text: string): string {
  let output = ''
  let inString = false
  let inLineComment = false
  let inBlockComment = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    const next = text[i + 1]
    if (inLineComment) {
      if (ch === '\n') { inLineComment = false; output += ch }
      continue
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') { inBlockComment = false; i++ }
      continue
    }
    if (inString) {
      output += ch
      if (ch === '\\') { output += next ?? ''; i++ }
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; output += ch; continue }
    if (ch === '/' && next === '/') { inLineComment = true; continue }
    if (ch === '/' && next === '*') { inBlockComment = true; i++; continue }
    output += ch
  }
  return output
}

function stripTrailingCommas(text: string): string {
  let output = ''
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      output += ch
      if (ch === '\\') { output += text[i + 1] ?? ''; i++ }
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; output += ch; continue }
    if (ch === ',') {
      let lookahead = i + 1
      while (lookahead < text.length && /\s/.test(text[lookahead])) lookahead++
      if (text[lookahead] === '}' || text[lookahead] === ']') continue
    }
    output += ch
  }
  return output
}

function parseJsonc(text: string): string {
  return stripTrailingCommas(stripComments(text))
}

const RESTRICTED_MODES = new Set(['cmuxonly', 'password'])

/** 确保本进程能以外部身份连 cmux socket。返回 password(password 档已配密码时),调用方需前置 --password。 */
export async function ensureSocketAccess(cliPath: string): Promise<{ mode: string; changed: boolean; password?: string }> {
  if (isInsideCmux()) return { mode: 'inherited', changed: false }
  await ensureCmuxRunning(cliPath)
  const current = await probeSocketMode(cliPath)
  if (!current) return { mode: 'unknown', changed: false }   // 老版本没这子命令,不猜,交给派发去试
  if (!RESTRICTED_MODES.has(current.toLowerCase())) return { mode: current, changed: false }

  const configPath = join(homedir(), '.config', 'cmux', 'cmux.json')
  let config: Record<string, any> = {}
  try {
    config = JSON.parse(parseJsonc(await readFile(configPath, 'utf8')))
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw new Error(`cmux 配置无法解析:${configPath}(${err.message})`)
  }
  const automation = config.automation ?? {}
  if (current.toLowerCase() === 'password' && typeof automation.socketPassword === 'string' && automation.socketPassword) {
    return { mode: current, changed: false, password: automation.socketPassword }   // 已配密码:带密码即可,不降档
  }

  // 最小改动:备份 → 写 automation 档 → reload-config(它不受 socket 闸门限制,可自救)→ 复检
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace('Z', '')
  await copyFile(configPath, `${configPath}.bak-${stamp}`).catch((err: any) => { if (err?.code !== 'ENOENT') throw err })
  await mkdir(join(configPath, '..'), { recursive: true })
  const tmp = `${configPath}.tmp`
  await writeFile(tmp, `${JSON.stringify({ ...config, automation: { ...automation, socketControlMode: 'automation' } }, null, 2)}\n`, 'utf8')
  await rename(tmp, configPath)
  const reload = await runCli(cliPath, ['reload-config'])
  if (reload.exitCode !== 0) throw new Error(`已把 cmux 设为 automation 档,但 reload-config 失败:${reload.stderr.trim() || reload.stdout.trim()}`)
  const applied = await probeSocketMode(cliPath)
  if (applied && RESTRICTED_MODES.has(applied.toLowerCase())) {
    throw new Error(`cmux 仍处于 ${applied} 档,派发无法连接。请在 cmux「设置 → Automation → Socket control」里改为 automation`)
  }
  return { mode: applied ?? 'automation', changed: true }
}

// ─── 派发 ───

function shellQuote(v: string): string {
  return `'${String(v).replace(/'/g, "'\\''")}'`
}

/** 指令落文件 + 单行命令(见文件头注释:cmux --command 多行会碎成逐条命令)。 */
export function buildDispatchCommand(instructionFile: string, dangerousMode: boolean): string {
  const bypass = dangerousMode ? '--dangerously-skip-permissions ' : ''
  return `claude ${bypass}"$(cat ${shellQuote(instructionFile)})"`
}

export interface CmuxDispatchInput {
  sessionName: string
  cwd: string
  subtaskId: string
  taskDescription: string
  parentDescription?: string
}

/** jarvis 风格的初始指令:任务上下文 + 回报纪律(report_execution 机械回报,不靠 LLM 猜)。 */
export function buildJarvisInstruction(input: CmuxDispatchInput): string {
  return [
    `你的任务:${input.sessionName}`,
    `执行单 ID:${input.subtaskId}(jarvis 子任务,汇报时用)`,
    ...(input.parentDescription?.trim() ? [`背景(主任务):${input.parentDescription}`] : []),
    `具体诉求:${input.taskDescription}`,
    `工作目录:${input.cwd}`,
    '',
    '你是被 jarvis 派到本终端的执行者,当前会话无人值守(没有人在旁边点确认)。',
    '本机已配置 jarvis MCP,请严格用它的 report_execution 工具回报:',
    `1. 开工前:report_execution(subtaskId="${input.subtaskId}", status="progress", note="开工:<一句话计划>")`,
    `2. 完成:report_execution(subtaskId="${input.subtaskId}", status="completed", result="<结果摘要,含关键证据>")`,
    `3. 失败/卡住:report_execution(subtaskId="${input.subtaskId}", status="failed", result="<卡在哪/原因>")`,
    '4. 汇报后即可结束会话,不需要等 jarvis 回复;除汇报外不要通过 MCP 给 jarvis 发其他消息。',
  ].join('\n')
}

export interface CmuxDispatchResult {
  workspaceName: string
  instructionFile: string
  dangerousMode: boolean
}

function runCmux(cliPath: string, args: string[], password?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // --password 是全局参数,必须在子命令之前:cmux [全局] <command>
    const finalArgs = password ? ['--password', password, ...args] : args
    execFile(cliPath, finalArgs, { timeout: 15_000 }, (error, _stdout, stderr) => {
      if (error) {
        const detail = String(stderr ?? '').trim() || error.message
        reject(new Error(/访问被拒绝|denied|not permitted/i.test(detail)
          ? `cmux 拒绝连接:${detail}\n请在 cmux「设置 → Automation → Socket control」中允许外部连接(automation 档)`
          : `cmux 启动失败:${detail}`))
      } else resolve()
    })
  })
}

function getDangerousMode(): boolean {
  if (process.env.JARVIS_CMUX_DANGEROUS !== undefined) return process.env.JARVIS_CMUX_DANGEROUS !== 'false'
  return getSettings().cmux?.dangerousMode !== false
}

function getTimeoutMin(): number {
  const n = Number(process.env.JARVIS_CMUX_TIMEOUT_MIN)
  if (Number.isFinite(n) && n > 0) return n
  const v = Number(getSettings().cmux?.timeoutMin)
  return Number.isFinite(v) && v > 0 ? v : 30
}

/**
 * 预置 Claude Code 目录信任:未信任的 cwd 会卡在交互式信任确认门,无人值守会话永远不开始
 * (真实事故:首次派到 ~/.jarvis/workspaces/<uid> 的会话连 transcript 都没建)。
 * 只在缺标记时原子写回 ~/.claude.json;读取失败不赌写(不碰用户全局配置)。
 */
async function ensureDirTrust(cwd: string): Promise<void> {
  const claudeJson = join(homedir(), '.claude.json')
  let config: Record<string, any>
  try {
    config = JSON.parse(await readFile(claudeJson, 'utf8'))
  } catch {
    console.log(`[cmux] ~/.claude.json 读取失败,跳过目录信任预置`)
    return
  }
  const projects: Record<string, any> = config.projects ?? {}
  const entry = projects[cwd]
  if (entry?.hasTrustDialogAccepted) return
  projects[cwd] = { ...(entry ?? { allowedTools: [] }), hasTrustDialogAccepted: true }
  const tmp = `${claudeJson}.tmp`
  await writeFile(tmp, JSON.stringify(config, null, 2), 'utf8')
  await rename(tmp, claudeJson)
  console.log(`[cmux] 已预置目录信任: ${cwd}`)
}

export async function dispatchToCmux(input: CmuxDispatchInput, opts?: { dangerousMode?: boolean; launcher?: (args: string[]) => Promise<void> }): Promise<CmuxDispatchResult> {
  const dangerous = opts?.dangerousMode ?? getDangerousMode()
  const instruction = buildJarvisInstruction(input)
  const dir = join(tmpdir(), 'jarvis-cmux-dispatch')
  mkdirSync(dir, { recursive: true })
  const instructionFile = join(dir, `${input.subtaskId.replace(/[^A-Za-z0-9._-]/g, '_')}.md`)
  writeFileSync(instructionFile, instruction, 'utf8')
  const command = buildDispatchCommand(instructionFile, dangerous)

  if (opts?.launcher) {
    await opts.launcher(['new-workspace', '--name', input.sessionName, '--cwd', input.cwd, '--command', command, '--focus', 'true'])
    return { workspaceName: input.sessionName, instructionFile, dangerousMode: dangerous }
  }
  const cliPath = locateCmux()
  if (!cliPath) throw new Error('未找到 cmux:请先安装 cmux(https://cmux.com),Claude Code 终端派发需要它')
  const access = await ensureSocketAccess(cliPath)
  await ensureDirTrust(input.cwd)
  await runCmux(cliPath, ['new-workspace', '--name', input.sessionName, '--cwd', input.cwd, '--command', command, '--focus', 'true'], access.password)
  return { workspaceName: input.sessionName, instructionFile, dangerousMode: dangerous }
}

// ─── 外部执行登记(任务循环挂起,等 report_execution 解开) ───

export interface PendingExternal {
  userId: string
  taskId: string
  subtaskId: string
  resolve: (result: string) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
  startedAt: number
}

const pendingExternal = new Map<string, PendingExternal>()

function getTimeoutMs(): number {
  const n = Number(process.env.JARVIS_CMUX_TIMEOUT_MIN)
  if (Number.isFinite(n) && n > 0) return n * 60_000
  const v = Number(getSettings().cmux?.timeoutMin)
  return Number.isFinite(v) && v > 0 ? v * 60_000 : 30 * 60_000
}

/** 登记:任务循环挂起等回报。超时/取消由 timer/signal 解开。 */
export function registerExternalExecutor(p: Omit<PendingExternal, 'timer' | 'startedAt'>, signal?: AbortSignal): void {
  const startedAt = Date.now()
  const timer = setTimeout(() => {
    if (!pendingExternal.has(p.subtaskId)) return
    pendingExternal.delete(p.subtaskId)
    p.reject(new Error(`Claude Code 终端 ${getTimeoutMs() / 60_000} 分钟未回报 report_execution,按超时失败处理(cmux 会话仍在,可人工接管)`))
  }, getTimeoutMs())
  pendingExternal.set(p.subtaskId, { ...p, timer, startedAt })
  signal?.addEventListener('abort', () => {
    const hit = pendingExternal.get(p.subtaskId)
    if (!hit) return
    clearTimeout(hit.timer)
    pendingExternal.delete(p.subtaskId)
    p.reject(new Error('任务已取消'))
  }, { once: true })
}

/** report_execution 到达:completed/failed 解开等待中的任务循环;progress 只确认在册(进度走 noteExternalProgress)。 */
export function resolveExternalSubtask(subtaskId: string, status: 'completed' | 'failed' | 'progress', result: string): boolean {
  if (status === 'progress') return pendingExternal.has(subtaskId)
  const p = pendingExternal.get(subtaskId)
  if (!p) return false
  clearTimeout(p.timer)
  pendingExternal.delete(subtaskId)
  const mins = Math.max(1, Math.round((Date.now() - p.startedAt) / 60_000))
  if (status === 'completed') p.resolve(`(Claude Code 终端执行 ${mins} 分钟)\n${result}`)
  else p.reject(new Error(`Claude Code 终端汇报失败:${result}`))
  return true
}

/** 查在册的外部执行单(report_execution progress 更新子任务用)。 */
export function getPendingExternal(subtaskId: string): PendingExternal | undefined {
  return pendingExternal.get(subtaskId)
}

/** 测试/排查:当前等待回报的执行单。 */
export function listPendingExternal(): string[] {
  return [...pendingExternal.keys()]
}
