import { dispatch, StoreError } from './store.js'

/**
 * 数据层客户端(v0.4:Java+PG → 进程内 SQLite)。
 *
 * v0.3 时代本模块走 HTTP 到 Java 数据服务(:8080);v0.4 起改为进程内分发到
 * shared/store.ts(node:sqlite),**函数签名与错误语义完全不变**:
 *   - 非 2xx 一律抛 Error,消息保持 `server METHOD path -> 404 Not Found — …` 格式
 *     (调用方靠 `/ -> 404\b` 判定"不存在",如 docs/credentials/task 的 isNotFound)
 *   - 204/空体返回 undefined
 *   - 所有函数仍收 userId(数据按用户隔离,store 内部执行)
 *
 * 回滚开关:设 JARVIS_SERVER_URL 即切回旧 HTTP 路径(Java 冻结期间保留)。
 */

const HTTP_BASE = process.env.JARVIS_SERVER_URL || ''
const INTERNAL_USER_HEADER = 'X-Internal-User'

const STATUS_TEXT: Record<number, string> = {
  400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found',
  405: 'Method Not Allowed', 500: 'Internal Server Error',
}

function httpFetch<T>(userId: string, method: string, path: string, body?: unknown): Promise<T> {
  return (async () => {
    const res = await fetch(`${HTTP_BASE}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', [INTERNAL_USER_HEADER]: userId },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`server ${method} ${path} -> ${res.status} ${res.statusText}${text ? ` — ${text}` : ''}`)
    }
    const text = await res.text()
    return (text ? JSON.parse(text) : undefined) as T
  })()
}

function localDispatch<T>(userId: string, method: string, path: string, body?: unknown): Promise<T> {
  return (async () => {
    let status = 500
    let out: unknown
    try {
      const res = dispatch(userId, method, path, body)
      status = res.status
      out = res.body
    } catch (err) {
      if (err instanceof StoreError) status = err.status
      const text = err instanceof StoreError ? String(err.message) : err instanceof Error ? `${err.message}` : String(err)
      throw new Error(`server ${method} ${path} -> ${status} ${STATUS_TEXT[status] ?? 'Error'}${text ? ` — ${text}` : ''}`)
    }
    if (status >= 400) {
      const text = out === undefined ? '' : typeof out === 'string' ? out : JSON.stringify(out)
      throw new Error(`server ${method} ${path} -> ${status} ${STATUS_TEXT[status] ?? ''}${text ? ` — ${text}` : ''}`)
    }
    return (out === undefined ? undefined : out) as T
  })()
}

export function serverGet<T>(userId: string, path: string): Promise<T> {
  return HTTP_BASE ? httpFetch<T>(userId, 'GET', path) : localDispatch<T>(userId, 'GET', path)
}
export function serverPost<T>(userId: string, path: string, body?: unknown): Promise<T> {
  return HTTP_BASE ? httpFetch<T>(userId, 'POST', path, body) : localDispatch<T>(userId, 'POST', path, body)
}
export function serverPatch<T>(userId: string, path: string, body?: unknown): Promise<T> {
  return HTTP_BASE ? httpFetch<T>(userId, 'PATCH', path, body) : localDispatch<T>(userId, 'PATCH', path, body)
}
export function serverPut<T>(userId: string, path: string, body?: unknown): Promise<T> {
  return HTTP_BASE ? httpFetch<T>(userId, 'PUT', path, body) : localDispatch<T>(userId, 'PUT', path, body)
}
export function serverDelete<T>(userId: string, path: string): Promise<T> {
  return HTTP_BASE ? httpFetch<T>(userId, 'DELETE', path) : localDispatch<T>(userId, 'DELETE', path)
}
