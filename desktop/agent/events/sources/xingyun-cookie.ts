import { createDecipheriv, createHash, pbkdf2Sync } from 'node:crypto'
import { execFile } from 'node:child_process'
import { copyFile, mkdir, readdir, unlink, writeFile, chmod } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

/**
 * 从本机 Chrome 提取行云登录态(整段移植自 task-hud src/chrome-cookie.mjs)。
 *
 * 为什么需要它:Jarvis 原来只读 task-hud 写出来的 cookie 文件,那文件一过期,
 * 行云同步就整个停摆(日志里每 5 分钟一条"登录态已失效")。
 * 这里直接读 Chrome 的 Cookies 库 + 钥匙串解密,拿到 `.jd.com` 的登录态,
 * 落到 Jarvis 自己的 `~/.jarvis/xingyun-cookie`,`Sync 行云` 一键就能自愈。
 *
 * 首次会弹 macOS 钥匙串授权 —— 选「始终允许」即可。
 */

const execFileAsync = promisify(execFile)
const CHROME_ROOT = join(homedir(), 'Library', 'Application Support', 'Google', 'Chrome')

let DatabaseSyncClass: typeof import('node:sqlite').DatabaseSync | null = null
async function loadSqlite() {
  if (!DatabaseSyncClass) {
    ;({ DatabaseSync: DatabaseSyncClass } = await import('node:sqlite'))
  }
  return DatabaseSyncClass
}

async function keychainPassword(): Promise<Buffer> {
  const attempts = [['-s', 'Chrome Safe Storage'], ['-a', 'Chrome']]
  let lastError: unknown = null
  for (const where of attempts) {
    try {
      const { stdout } = await execFileAsync('/usr/bin/security', ['find-generic-password', '-w', ...where], { timeout: 30_000 })
      if (stdout.trim()) return Buffer.from(stdout.trim())
    } catch (error: any) {
      if (error?.killed) {
        throw new Error('无法读取 Chrome 登录密钥:钥匙串授权超时。若弹出授权框,请选择「始终允许」后重试。')
      }
      lastError = error
    }
  }
  const detail = `${(lastError as any)?.stderr ?? (lastError as Error)?.message ?? ''}`.trim().split('\n').filter(Boolean).pop() ?? ''
  throw new Error(`无法读取 Chrome 登录密钥${detail ? `:${detail}` : ''}。若弹出授权框,请选择「始终允许」后重试。`)
}

function decryptCookie(encryptedValue: unknown, host: string, key: Buffer): string {
  const bytes = Buffer.from((encryptedValue ?? []) as Uint8Array)
  if (!bytes.length) return ''
  const prefix = bytes.subarray(0, 3).toString()
  if (!['v10', 'v11'].includes(prefix)) return ''
  const decipher = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20))
  decipher.setAutoPadding(false)
  let raw = Buffer.concat([decipher.update(bytes.subarray(3)), decipher.final()])
  const padding = raw.at(-1) ?? 0
  if (padding > 0 && padding <= 16) raw = raw.subarray(0, raw.length - padding)
  const hostHash = createHash('sha256').update(host).digest()
  if (raw.length >= 32 && raw.subarray(0, 32).equals(hostHash)) raw = raw.subarray(32)
  return raw.toString('utf8')
}

async function chromeProfiles(): Promise<string[]> {
  let entries
  try {
    entries = await readdir(CHROME_ROOT, { withFileTypes: true })
  } catch {
    throw new Error('未检测到 Google Chrome。请安装 Chrome 并登录行云后重试。')
  }
  return entries
    .filter(e => e.isDirectory() && (e.name === 'Default' || e.name.startsWith('Profile ')))
    .map(e => e.name)
}

async function readCookieRows(profile: string, hostFilter: string): Promise<any[]> {
  const source = join(CHROME_ROOT, profile, 'Cookies')
  const temporary = join(tmpdir(), `jarvis-cookies-${process.pid}-${Date.now()}-${profile.replaceAll(' ', '-')}.sqlite`)
  try {
    await copyFile(source, temporary)   // Chrome 运行时库文件被锁,复制一份再读
  } catch {
    return []
  }
  try {
    const DatabaseSync = await loadSqlite()
    const db = new DatabaseSync(temporary, { readOnly: true })
    try {
      const stmt = db.prepare('SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure FROM cookies WHERE host_key LIKE ?')
      ;(stmt as any).setReadBigInts?.(true)
      return stmt.all(`%${hostFilter}%`) as any[]
    } finally {
      db.close()
    }
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

function appliesToRequest(cookie: any, host: string, requestPath: string, secure = false): boolean {
  const cookieHost = String(cookie.host_key ?? '')
  const normalized = cookieHost.startsWith('.') ? cookieHost.slice(1) : cookieHost
  const domainMatches = cookieHost.startsWith('.')
    ? host === normalized || host.endsWith(`.${normalized}`)
    : host === normalized
  if (!domainMatches) return false
  if (cookie.is_secure && !secure) return false
  if (!requestPath.startsWith(cookie.path || '/')) return false
  const chromeNow = BigInt(Date.now() + 11644473600000) * 1000n
  const expires = BigInt(cookie.expires_utc ?? 0)
  return expires === 0n || expires > chromeNow
}

function formatHeader(cookies: Array<{ host: string; name: string; value: string }>): string {
  const byName = new Map<string, { host: string; name: string; value: string }>()
  for (const c of cookies) {
    const existing = byName.get(c.name)
    if (!existing || c.host.length > existing.host.length) byName.set(c.name, c)
  }
  return [...byName.values()].map(c => `${c.name}=${c.value}`).join('; ')
}

/**
 * 提取行云登录态并落到 `outputFile`;返回 Cookie 头。
 * 失败抛错(带可执行指引),调用方决定是否静默降级。
 */
export async function extractChromeCookie({
  domain = '.jd.com',
  targetHost = 'xingyun.jd.com',
  targetPath = '/jacp/api/v1/',
  outputFile = join(homedir(), '.jarvis', 'xingyun-cookie'),
}: { domain?: string; targetHost?: string; targetPath?: string; outputFile?: string } = {}): Promise<string> {
  const profiles = await chromeProfiles()
  const candidates: Array<{ profile: string; rows: any[] }> = []
  for (const profile of profiles) {
    const rows = (await readCookieRows(profile, domain)).filter(r => appliesToRequest(r, targetHost, targetPath))
    if (rows.length) candidates.push({ profile, rows })
  }
  candidates.sort((a, b) => b.rows.length - a.rows.length)
  if (!candidates.length) {
    throw new Error('Chrome 里没有找到 .jd.com 的登录态。请先在 Chrome 登录行云后重试。')
  }
  const password = await keychainPassword()
  const key = pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1')
  const cookies = candidates[0].rows.flatMap(row => {
    const value = row.value || decryptCookie(row.encrypted_value, row.host_key, key)
    return value ? [{ host: row.host_key, name: row.name, value }] : []
  })
  const header = formatHeader(cookies)
  if (!header) throw new Error('Chrome 登录态无法解密。请允许本应用访问 Chrome 钥匙串后重试。')
  await mkdir(dirname(outputFile), { recursive: true })
  await writeFile(outputFile, `${header}\n`, { encoding: 'utf8', mode: 0o600 })
  await chmod(outputFile, 0o600)
  console.log(`[xingyun] 已从 Chrome 提取登录态 → ${outputFile}`)
  return header
}
