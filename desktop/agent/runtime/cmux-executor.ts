import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { accessSync, constants, statSync, existsSync, readdirSync } from 'node:fs'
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
export function buildDispatchCommand(instructionFile: string, dangerousMode: boolean, sessionId?: string): string {
  const bypass = dangerousMode ? '--dangerously-skip-permissions ' : ''
  // 会话 id 派单时就定死(照抄 task-hud):窗口关掉后能用同一个 id --resume 接上原上下文
  const sid = sessionId ? `--session-id ${sessionId} ` : ''
  return `claude ${sid}${bypass}"$(cat ${shellQuote(instructionFile)})"`
}

/** 续单投递指令:投进还活着的原终端时用(它带着原上下文,只需要知道新执行单号和要干什么)。 */
export function buildPasteInstruction(subtaskId: string, taskDescription: string): string {
  return [
    `【Jarvis 续单】执行单 ID:${subtaskId}`,
    taskDescription,
    '',
    '请继续用 jarvis MCP 回报,subtaskId 用上面这个新执行单号:',
    `- 收到:report_execution(subtaskId="${subtaskId}", status="progress", note="收到:<一句话计划>")`,
    `- **这是群里的人在问话**:答复用 groupNote 一起带上,它会立刻转发回群里(别只在终端里说):`,
    `  report_execution(subtaskId="${subtaskId}", status="progress", note="答复", groupNote="<给群里看的两三行>")`,
    `- 阶段进展/完成/失败照常回报;完成用 status="completed" 并带 result + groupNote。`,
  ].join('\n')
}

/** 续会话的启动命令:同一个会话 id --resume,指令文件作为首条消息传入。 */
export function buildResumeDispatchCommand(instructionFile: string, dangerousMode: boolean, sessionId: string): string {
  const bypass = dangerousMode ? '--dangerously-skip-permissions ' : ''
  return `claude --resume ${sessionId} ${bypass}"$(cat ${shellQuote(instructionFile)})"`
}

export interface CmuxDispatchInput {
  sessionName: string
  cwd: string
  subtaskId: string
  taskDescription: string
  parentDescription?: string
  /** 续会话:传入原 CC 会话 id 时用 claude --resume 接回上下文,不新开会话 */
  resumeSessionId?: string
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
    '本机已配置 jarvis MCP,请严格用它的工具回报:',
    `1. **认领(第一件事)**:工作目录建好 / 仓库克隆完 / 分支切好之后,立刻调 claim_execution(subtaskId="${input.subtaskId}", workdir="<实际绝对路径>", branch="<分支名>", repo="<仓库>") —— 把现场绑到 jarvis 账本上,Sir 才能看到目录和分支、一键跳回这个终端。`,
    `2. 开工:report_execution(subtaskId="${input.subtaskId}", status="progress", note="开工:<一句话计划>")`,
    `3. 干活期间:每完成一个阶段就再报一次 progress(建议不超过 10 分钟一次),让 jarvis 知道你还活着、在做什么`,
    `   群里来问进展时(消息里会写「群追问」),用 progress + groupNote 回一句——groupNote 会**立刻转发到来源群**,别只在终端里自言自语。`,
    `4. 完成:report_execution(subtaskId="${input.subtaskId}", status="completed", result="<结果摘要,含关键证据>", groupNote="<给来源群看的话>")`,
    `   groupNote 是**直接发到群里的话**,3 行以内、纯文本、像人话:办成了什么 + 关键结果一句;失败就如实说卡在哪。jarvis 会原样转发,所以别写 markdown,别写"详细版请见…"。`,
    `5. 失败/卡住:report_execution(subtaskId="${input.subtaskId}", status="failed", result="<卡在哪/原因>")`,
    '6. 汇报后即可结束会话,不需要等 jarvis 回复;除汇报外不要通过 MCP 给 jarvis 发其他消息。',
  ].join('\n')
}

export interface CmuxDispatchResult {
  workspaceName: string
  /** cmux workspace ref(短句柄);解析失败时为空 */
  workspaceRef?: string
  /** cmux workspace UUID —— 跳转/发消息都用它(surface 短 ref 会随窗口重排,不能存) */
  workspaceId?: string
  surfaceRef?: string
  surfaceId?: string
  /** 派单时预生成的 Claude Code 会话 id:窗口关掉后靠它 --resume 接回原上下文 */
  claudeSessionId: string
  instructionFile: string
  dangerousMode: boolean
}

/** cmux 解析出的终端三元组(workspace UUID + surface UUID)。 */
export interface CmuxWorkspaceHandle {
  workspaceRef: string
  workspaceId: string
  surfaceRef: string
  surfaceId: string
}

function runCmux(cliPath: string, args: string[], password?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    // --password 是全局参数,必须在子命令之前:cmux [全局] <command>
    const finalArgs = password ? ['--password', password, ...args] : args
    execFile(cliPath, finalArgs, { timeout: 15_000 }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr ?? '').trim() || error.message
        reject(new Error(/访问被拒绝|denied|not permitted/i.test(detail)
          ? `cmux 拒绝连接:${detail}\n请在 cmux「设置 → Automation → Socket control」中允许外部连接(automation 档)`
          : `cmux 启动失败:${detail}`))
      } else resolve(String(stdout ?? ''))
    })
  })
}

function getDangerousMode(): boolean {
  if (process.env.JARVIS_CMUX_DANGEROUS !== undefined) return process.env.JARVIS_CMUX_DANGEROUS !== 'false'
  return getSettings().cmux?.dangerousMode !== false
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

/** cmux 工作区名:按字符数截断(中文算 1 个字),终端列表里一眼区分。 */
function shortWorkspaceName(name: string, max: number): string {
  return [...String(name ?? '').replace(/\s+/g, ' ').trim()]
    .slice(0, Math.max(1, max))
    .join('')
    .trim()
}

/** 改名(创建时带 #短号便于认回窗口;认回后改成展示名)。失败不影响执行。 */
async function renameWorkspace(
  cliPath: string,
  password: string | undefined,
  workspaceId: string,
  title: string,
): Promise<void> {
  try {
    await runCmux(cliPath, ['workspace', 'rename', workspaceId, '--title', title], password)
  } catch (err) {
    console.log(`[cmux] 工作区改名失败(不影响执行): ${err instanceof Error ? err.message : String(err)}`)
  }
}

export async function dispatchToCmux(input: CmuxDispatchInput, opts?: { dangerousMode?: boolean; launcher?: (args: string[]) => Promise<void> }): Promise<CmuxDispatchResult> {
  const dangerous = opts?.dangerousMode ?? getDangerousMode()
  const instruction = buildJarvisInstruction(input)
  const dir = join(tmpdir(), 'jarvis-cmux-dispatch')
  mkdirSync(dir, { recursive: true })
  const instructionFile = join(dir, `${input.subtaskId.replace(/[^A-Za-z0-9._-]/g, '_')}.md`)
  writeFileSync(instructionFile, instruction, 'utf8')
  // 会话 id 派单时定死(task-hud 同款):关窗后同一个 id 能 --resume 接回原上下文。
  // 续会话时直接沿用原 id,不生成新的。
  const claudeSessionId = input.resumeSessionId || randomUUID()
  const command = input.resumeSessionId
    ? buildResumeDispatchCommand(instructionFile, dangerous, input.resumeSessionId)
    : buildDispatchCommand(instructionFile, dangerous, claudeSessionId)
  // 展示名 ≤10 个字;创建时临时带 #短号(用于认回刚建的窗口),解析完立刻改回展示名。
  const tag = input.subtaskId.slice(0, 4)
  const workspaceName = shortWorkspaceName(input.sessionName, 10)
  const createName = `${workspaceName}#${tag}`

  if (opts?.launcher) {
    await opts.launcher(['new-workspace', '--name', createName, '--cwd', input.cwd, '--command', command, '--focus', 'true'])
    return { workspaceName, claudeSessionId, instructionFile, dangerousMode: dangerous }
  }
  const cliPath = locateCmux()
  if (!cliPath) throw new Error('未找到 cmux:请先安装 cmux(https://cmux.com),Claude Code 终端派发需要它')
  const access = await ensureSocketAccess(cliPath)
  await ensureDirTrust(input.cwd)
  const created = await runCmux(cliPath, ['new-workspace', '--name', createName, '--cwd', input.cwd, '--command', command, '--focus', 'true'], access.password)
  const handle = await resolveCreatedWorkspace(cliPath, access.password, created, tag).catch(() => null)
  if (handle?.workspaceId) await renameWorkspace(cliPath, access.password, handle.workspaceId, workspaceName)
  if (!handle) console.log(`[cmux] 没能解析 workspace「${createName}」的 UUID,本轮跳转/发消息可能不可用`)
  return {
    workspaceName,
    workspaceRef: handle?.workspaceRef,
    workspaceId: handle?.workspaceId,
    surfaceRef: handle?.surfaceRef,
    surfaceId: handle?.surfaceId,
    claudeSessionId,
    instructionFile,
    dangerousMode: dangerous,
  }
}

/**
 * 解析刚建的 workspace → {workspace UUID, surface UUID}。
 * 优先用 new-workspace stdout 里的 `OK <ref>`(task-hud 同款);拿不到再按标题里的执行单短号兜底。
 * 刚建的窗口不一定立刻出现在列表里,重试几次。
 */
async function resolveCreatedWorkspace(
  cliPath: string, password: string | undefined, createStdout: string, tag: string,
): Promise<CmuxWorkspaceHandle | null> {
  const ref = createStdout.match(/OK\s+(\S+)/)?.[1] ?? ''
  for (let attempt = 0; attempt < 5; attempt++) {
    const handle = await findWorkspace(cliPath, password, (w) => (ref && (w.ref === ref || w.id === ref)) || w.title.includes(`#${tag}`))
    if (handle) return handle
    await new Promise(r => setTimeout(r, 300))
  }
  return null
}

/** 在 `cmux workspace list --json` 里按条件找一个 workspace,并补上它的 surface UUID。 */
async function findWorkspace(
  cliPath: string, password: string | undefined, match: (w: { ref: string; id: string; title: string }) => boolean,
): Promise<CmuxWorkspaceHandle | null> {
  const raw = await runCmux(cliPath, ['workspace', 'list', '--json'], password)
  let workspaces: Array<{ ref?: string; id?: string; title?: string; custom_title?: string }> = []
  try {
    workspaces = (JSON.parse(raw) as { workspaces?: typeof workspaces }).workspaces ?? []
  } catch {
    return null
  }
  const hit = workspaces.find(w => match({ ref: String(w.ref ?? ''), id: String(w.id ?? ''), title: String(w.custom_title ?? w.title ?? '') }))
  if (!hit?.id) return null
  // --id-format both 才能拿到 surface 的 UUID;只给 ref 的话,窗口重排后 paste 会报
  // invalid terminal_id(真实事故:续单投递失败被判"终端不可用")
  const panelsRaw = await runCmux(cliPath, ['list-panels', '--workspace', String(hit.id), '--json', '--id-format', 'both'], password)
  let surface: { ref?: string; id?: string } | undefined
  try {
    surface = ((JSON.parse(panelsRaw) as { surfaces?: Array<{ ref?: string; id?: string }> }).surfaces ?? [])[0]
  } catch { /* surface 解析失败只影响发消息,不影响派单 */ }
  return {
    workspaceRef: String(hit.ref ?? ''),
    workspaceId: String(hit.id),
    surfaceRef: String(surface?.ref ?? ''),
    surfaceId: String(surface?.id ?? ''),
  }
}

/** workspace 是否还活着(跳转/恢复前判断)。 */
export async function findLiveWorkspace(workspaceId: string): Promise<CmuxWorkspaceHandle | null> {
  const cliPath = locateCmux()
  if (!cliPath || !workspaceId) return null
  try {
    const access = await ensureSocketAccess(cliPath)
    return await findWorkspace(cliPath, access.password, w => w.id === workspaceId)
  } catch {
    return null
  }
}

/** 可关联的 Claude Code 会话(cmux 活终端里的一个 tab)。 */
export interface BindableClaudeSession {
  sessionId: string
  /** cmux tab 标题(同一工作区多个 tab 靠它区分) */
  title: string
  /** 所在工作区标题(展示用) */
  workspaceTitle: string
  /** 会话自己的工作目录 */
  cwd: string
  workspaceId: string
  workspaceRef: string
  surfaceId: string
  surfaceRef: string
  /** tab 在工作区里的序号(从 0 开始) */
  surfaceIndex: number
  /** 是否是工作区当前选中的 tab */
  focused: boolean
  /** transcript 最后修改时间(ISO;最近活动) */
  lastActiveAt?: string
}

/** 找这个 CC 会话的 transcript 路径(~/.claude/projects/<slug>/<id>.jsonl)。 */
export function claudeTranscriptPath(sessionId: string): string | null {
  const id = String(sessionId ?? '').trim()
  if (!id) return null
  const root = join(homedir(), '.claude', 'projects')
  try {
    for (const entry of readdirSync(root)) {
      const path = join(root, entry, `${id}.jsonl`)
      if (existsSync(path)) return path
    }
  } catch { /* 目录不存在当没有 */ }
  return null
}

/**
 * 枚举 cmux 里活着的 Claude Code 会话(账本「关联已有会话」用)。
 * 一个 workspace 可能有多个 tab(surface),每个 tab 都有自己的标题、目录和 CC 会话 id,
 * 所以这里按 **tab** 返回,而不是按 workspace —— 否则同工作区的几个会话长得一样,没法选。
 */
export async function listClaudeCodeSessions(): Promise<{ sessions: BindableClaudeSession[]; error?: string }> {
  const cliPath = locateCmux()
  if (!cliPath) return { sessions: [], error: '未找到 cmux(请先安装并启动)' }
  try {
    const access = await ensureSocketAccess(cliPath)
    const raw = await runCmux(cliPath, ['workspace', 'list', '--json'], access.password)
    const workspaces = (JSON.parse(raw) as {
      workspaces?: Array<{ id?: string; ref?: string; title?: string; custom_title?: string; current_directory?: string }>
    }).workspaces ?? []
    const sessions: BindableClaudeSession[] = []
    for (const w of workspaces) {
      if (!w.id) continue
      let surfaces: Array<{
        id?: string; ref?: string; title?: string; index?: number; focused?: boolean; selected_in_pane?: boolean
        resume_binding?: { kind?: string; checkpoint_id?: string; cwd?: string }
      }> = []
      try {
        const panelsRaw = await runCmux(cliPath, ['list-panels', '--workspace', String(w.id), '--json', '--id-format', 'both'], access.password)
        surfaces = (JSON.parse(panelsRaw) as { surfaces?: typeof surfaces }).surfaces ?? []
      } catch { continue }
      const workspaceTitle = String(w.custom_title ?? w.title ?? '').trim()
      for (const s of surfaces) {
        const sessionId = s.resume_binding?.checkpoint_id
        if (!sessionId || s.resume_binding?.kind !== 'claude') continue
        const transcript = claudeTranscriptPath(sessionId)
        let lastActiveAt: string | undefined
        if (transcript) {
          try { lastActiveAt = statSync(transcript).mtime.toISOString() } catch { /* ignore */ }
        }
        sessions.push({
          sessionId,
          title: String(s.title ?? '').trim() || workspaceTitle || String(sessionId).slice(0, 8),
          workspaceTitle: workspaceTitle || String(w.id).slice(0, 8),
          cwd: String(s.resume_binding?.cwd ?? w.current_directory ?? ''),
          workspaceId: String(w.id),
          workspaceRef: String(w.ref ?? ''),
          surfaceId: String(s.id ?? ''),
          surfaceRef: String(s.ref ?? ''),
          surfaceIndex: Number(s.index ?? 0),
          focused: Boolean(s.focused || s.selected_in_pane),
          ...(lastActiveAt ? { lastActiveAt } : {}),
        })
      }
    }
    sessions.sort((a, b) =>
      a.workspaceTitle.localeCompare(b.workspaceTitle) || a.surfaceIndex - b.surfaceIndex)
    return { sessions }
  } catch (err) {
    return { sessions: [], error: err instanceof Error ? err.message : String(err) }
  }
}

/** 跳到指定 workspace(点「→ 终端」)。返回是否成功。 */
export async function focusWorkspace(workspaceId: string): Promise<boolean> {
  const cliPath = locateCmux()
  if (!cliPath || !workspaceId) return false
  try {
    const access = await ensureSocketAccess(cliPath)
    await runCmux(cliPath, ['workspace', 'select', workspaceId], access.password)
    return true
  } catch (err) {
    console.log(`[cmux] 跳转 workspace 失败: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

/**
 * 重新开一个终端并 --resume 原会话(原 workspace 被关掉时用)。
 * 返回新 workspace 的句柄;调用方负责把它回写到账本认领里。
 */
export async function reopenWorkspaceWithResume(input: {
  name: string
  cwd: string
  sessionId: string
  tag?: string
  dangerousMode?: boolean
  /** 重开后作为首条消息传进去(透传桥用;不传就只接回原会话) */
  prompt?: string
}): Promise<CmuxWorkspaceHandle | null> {
  const cliPath = locateCmux()
  if (!cliPath) return null
  const access = await ensureSocketAccess(cliPath)
  await ensureDirTrust(input.cwd)
  const dangerous = input.dangerousMode ?? getDangerousMode()
  const bypass = dangerous ? '--dangerously-skip-permissions ' : ''
  let command = `claude --resume ${input.sessionId} ${bypass}`
  if (input.prompt?.trim()) {
    const dir = join(tmpdir(), 'jarvis-cmux-dispatch')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `bound-${input.sessionId.slice(0, 8)}-${Date.now()}.md`)
    writeFileSync(file, input.prompt, 'utf8')
    command = buildResumeDispatchCommand(file, dangerous, input.sessionId)
  }
  // 与派单一致的命名:创建时带 #短号,认回后改成 ≤10 字的展示名
  const tag = String(input.tag ?? '').trim()
  const workspaceName = shortWorkspaceName(input.name, 10)
  const createName = tag ? `${workspaceName}#${tag}` : workspaceName
  const created = await runCmux(cliPath, ['new-workspace', '--name', createName, '--cwd', input.cwd, '--command', command, '--focus', 'true'], access.password)
  const handle = await resolveCreatedWorkspace(cliPath, access.password, created, tag)
  if (handle?.workspaceId) await renameWorkspace(cliPath, access.password, handle.workspaceId, workspaceName)
  return handle
}

/** 该会话的 transcript 是否还在(~/.claude/projects/<cwd-slug>/<sessionId>.jsonl)。 */
export function hasClaudeTranscript(sessionId: string): boolean {
  return !!claudeTranscriptPath(sessionId)
}

/** 往指定 workspace 的终端里输入一段文本并回车(Jarvis 中途纠偏 / 续单投递用)。 */
async function pasteToWorkspace(handle: { workspaceId?: string; workspaceRef?: string; surfaceId?: string; surfaceRef?: string }, text: string): Promise<boolean> {
  const cliPath = locateCmux()
  if (!cliPath) return false
  const access = await ensureSocketAccess(cliPath)
  const attempt = async (h: typeof handle) => {
    const target = ['--workspace', h.workspaceId || h.workspaceRef || '']
    // surface 一律用 UUID:短 ref 在 cmux 重启/换窗口后会整体重排,存旧的会报 invalid terminal_id
    const surface = h.surfaceId || h.surfaceRef
    if (surface) target.push('--surface', surface)
    // 走 paste --submit:比 send 更保真(不解释特殊字符),--submit 自带回车。
    // 注意:这是往交互式 TUI 里打字 —— 会话在跑的时候,文字会排到它当前回合结束时处理,
    // 不是立刻打断;若它正停在确认框上,文字可能落到框里。
    await runCmux(cliPath, ['paste', ...target, '--submit', '--', text], access.password)
  }
  try {
    await attempt(handle)
    return true
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    // surface 失效(窗口重排/重连)时重新解析一次再试 —— task-hud 同款兜底
    if (!/terminal_id|surface|invalid/i.test(msg) || !handle.workspaceId) throw err
    const fresh = await findWorkspace(cliPath, access.password, w => w.id === handle.workspaceId).catch(() => null)
    if (!fresh) throw err
    await attempt(fresh)
    return true
  }
}

// ─── 外部执行登记(任务循环挂起,等 report_execution 解开) ───
//
// v0.5 起**不设超时判死**(真实事故:Claude Code 干 34 分钟的活,30 分钟被自动判失败,
// 之后真回报到达时已是终态、结果永久丢失)。理由:终端会话是外部进程,系统无法区分
// "死了"和"埋头干活没说话";用沉默推断死亡必然误杀长任务。
// 现在的规矩:等到回报为止。长时间无动静只做**提示**——watchdog 按 updated_at 判断
// 有没有进展,面板标黄,由 Sir / Jarvis 决定继续等、放弃还是重派,不自动改状态。

export interface PendingExternal {
  userId: string
  taskId: string
  subtaskId: string
  /** cmux 终端定位:发消息/跳转/关窗恢复都用这套 UUID(短 ref 会重排) */
  workspaceRef?: string
  workspaceId?: string
  surfaceRef?: string
  surfaceId?: string
  /** 派单时预生成的 Claude Code 会话 id(关窗后 --resume 用它) */
  claudeSessionId?: string
  /** 执行目录(认领时可被 Claude Code 补全为它实际 clone 的目录) */
  workdir?: string
  resolve: (result: string) => void
  reject: (err: Error) => void
  startedAt: number
  /** 最后一次有动静的时间(开工登记 / progress 回报);只用于"多久没动静"展示 */
  lastActivityAt: number
  /** 启动自检定时器:抓"会话根本没起来"(不是超时判死) */
  startupTimer?: ReturnType<typeof setTimeout>
  /** 是否收到过任何动静(progress / 认领 / 发消息);启动自检据此放行 */
  sawActivity?: boolean
}

const pendingExternal = new Map<string, PendingExternal>()

/** 启动自检窗口:派出去 1 分钟既没有任何回报、终端也没了 → 判会话没起来。 */
const STARTUP_CHECK_MS = 60_000

/** 登记:任务循环挂起等回报。取消(signal abort)会解开;另有一次启动自检。 */
export function registerExternalExecutor(p: Omit<PendingExternal, 'startedAt' | 'lastActivityAt' | 'startupTimer'>, signal?: AbortSignal): void {
  const startedAt = Date.now()
  const entry: PendingExternal = { ...p, startedAt, lastActivityAt: startedAt }
  // 启动自检:真实事故 —— claude --resume 撞上"会话仍被另一个终端占用",2 秒退出,
  // 一次模型都没调;没有超时后子任务就永远挂着。这里只抓"根本没起来":
  // 一分钟内没有 progress,且终端也已经不存在 → 判失败并说明原因。
  entry.startupTimer = setTimeout(async () => {
    const hit = pendingExternal.get(p.subtaskId)
    if (!hit) return
    if (hit.sawActivity) return                              // 报过 progress,说明活着
    const alive = hit.workspaceId ? await findLiveWorkspace(hit.workspaceId).catch(() => null) : null
    if (alive) return                                        // 终端还在,继续等(慢不等于死)
    if (!pendingExternal.delete(p.subtaskId)) return
    p.reject(new Error(
      'Claude Code 会话没有启动起来:终端窗口已经不存在,期间也没有任何回报。' +
      (hit.claudeSessionId ? `(会话 ${hit.claudeSessionId.slice(0, 8)} 可能仍被另一个终端占用 —— 这种情况不要 --resume 新开,直接投到原终端)` : ''),
    ))
  }, STARTUP_CHECK_MS)
  pendingExternal.set(p.subtaskId, entry)
  signal?.addEventListener('abort', () => {
    const hit = pendingExternal.get(p.subtaskId)
    if (!hit) return
    if (hit.startupTimer) clearTimeout(hit.startupTimer)
    pendingExternal.delete(p.subtaskId)
    p.reject(new Error('任务已取消'))
  }, { once: true })
}

/** 认领时回填执行现场(实际 workdir / 重开后的新 workspace 句柄)。 */
export function updateExternalBinding(subtaskId: string, patch: Partial<Pick<PendingExternal, 'workdir' | 'workspaceRef' | 'workspaceId' | 'surfaceRef' | 'surfaceId' | 'claudeSessionId'>>): boolean {
  const hit = pendingExternal.get(subtaskId)
  if (!hit) return false
  Object.assign(hit, patch)
  hit.lastActivityAt = Date.now()
  hit.sawActivity = true
  return true
}

/** progress 回报:刷新"最后活动时间"(用于展示多久没动静,不参与判死)。 */
export function touchExternalActivity(subtaskId: string): void {
  const hit = pendingExternal.get(subtaskId)
  if (hit) {
    hit.lastActivityAt = Date.now()
    hit.sawActivity = true
  }
}

/**
 * 给正在跑的 Claude Code 终端会话发消息(中途纠偏)。
 * 走 cmux paste --submit:文字进终端输入框并回车,会话在**当前回合结束后**读到 —— 不是打断。
 * 返回 false = 这单不在册 / 没拿到 workspace 定位 / cmux 不可用。
 */
export async function sendToExternalSession(subtaskId: string, text: string): Promise<boolean> {
  const hit = pendingExternal.get(subtaskId)
  if (!hit || (!hit.workspaceId && !hit.workspaceRef)) return false
  const msg = text.trim()
  if (!msg) return false
  try {
    const ok = await pasteToWorkspace(hit, msg)
    if (ok) touchExternalActivity(subtaskId)
    return ok
  } catch (err) {
    console.log(`[cmux] 向终端会话发消息失败(${subtaskId.slice(0, 6)}): ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

/**
 * 按落盘的会话登记投递消息(任务已结束、内存登记没了时用):
 * workspace 还活着就 paste 进去;死了返回 false(调用方提示用 resumeSubtaskId 续会话)。
 */
export async function sendToStoredSession(
  binding: { workspaceId?: string; workspaceRef?: string; surfaceId?: string; surfaceRef?: string },
  text: string,
): Promise<boolean> {
  const msg = text.trim()
  if (!msg || (!binding.workspaceId && !binding.workspaceRef)) return false
  const live = binding.workspaceId ? await findLiveWorkspace(binding.workspaceId) : null
  if (!live) return false
  try {
    return await pasteToWorkspace(live, msg)
  } catch {
    return false
  }
}

/** report_execution 到达:completed/failed 解开等待中的任务循环;progress 只确认在册。 */
export function resolveExternalSubtask(subtaskId: string, status: 'completed' | 'failed' | 'progress', result: string): boolean {
  if (status === 'progress') return pendingExternal.has(subtaskId)
  const p = pendingExternal.get(subtaskId)
  if (!p) return false
  if (p.startupTimer) clearTimeout(p.startupTimer)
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
