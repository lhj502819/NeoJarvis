import { mkdirSync } from 'fs'
import { homedir } from 'os'
import { join, resolve, sep } from 'path'

// 所有用户临时文件沙盒的根：~/.jarvis/workspaces/（测试可覆盖）
const WORKSPACES_ROOT = process.env.JARVIS_WORKSPACES_ROOT || join(homedir(), '.jarvis', 'workspaces')

// userId 只允许 UUID / 'system' 这类安全字符，杜绝 ../ 之类的路径注入
const SAFE_ID = /^[a-zA-Z0-9_-]+$/

/**
 * 返回该用户的临时文件沙盒目录：~/.jarvis/workspaces/{userId}/
 * 不存在则递归创建。作为调研/生活类等无明确项目 cwd 的任务的默认工作目录，
 * 避免临时产物（预览 html、中间草稿等）污染用户项目目录。
 */
export function getUserWorkspace(userId: string): string {
  if (!userId || !SAFE_ID.test(userId)) {
    throw new Error(`非法 userId，拒绝创建工作区：${JSON.stringify(userId)}`)
  }

  const dir = join(WORKSPACES_ROOT, userId)

  // 双重防护：解析后的路径必须仍在 WORKSPACES_ROOT 之内
  const resolved = resolve(dir)
  if (resolved !== resolve(WORKSPACES_ROOT, userId)) {
    throw new Error(`工作区路径越界，拒绝创建：${resolved}`)
  }

  mkdirSync(resolved, { recursive: true })
  return resolved
}

/**
 * 一个 ticket 一个独立工作空间：~/.jarvis/workspaces/{userId}/{ticketKey 安全化}/
 * 同一个票据（群 / 行云卡 / 网页 / 定时任务）的任务共享该目录；没有票据时退回用户沙盒根。
 */
export function getTicketWorkspace(userId: string, ticketKey?: string | null): string {
  const key = String(ticketKey ?? '').trim()
  if (!key) return getUserWorkspace(userId)
  const root = getUserWorkspace(userId)
  const safe = key
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._]+|[._]+$/g, '')
    .slice(0, 80) || 'ticket'
  const dir = join(root, safe)
  const resolved = resolve(dir)
  if (!resolved.startsWith(resolve(root) + sep)) {
    throw new Error(`工作区路径越界，拒绝创建：${resolved}`)
  }
  mkdirSync(resolved, { recursive: true })
  return resolved
}

/**
 * 每个任务独立的工作空间：~/.jarvis/workspaces/{userId}/{ticketKey}/{taskId}/
 * 由程序在派单成功后分配（不靠模型生成），同一票据下的不同任务互不干扰。
 */
export function getTaskWorkspace(
  userId: string,
  ticketKey: string | null | undefined,
  taskId: string,
): string {
  const ticketDir = getTicketWorkspace(userId, ticketKey)
  const safe = String(taskId ?? '')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60) || 'task'
  const dir = join(ticketDir, safe)
  const resolved = resolve(dir)
  if (!resolved.startsWith(resolve(ticketDir) + sep)) {
    throw new Error(`工作区路径越界，拒绝创建：${resolved}`)
  }
  mkdirSync(resolved, { recursive: true })
  return resolved
}
