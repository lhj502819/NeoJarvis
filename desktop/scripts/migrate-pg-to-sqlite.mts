import { execSync } from 'node:child_process'

/**
 * 一次性迁移:PostgreSQL(jarvis 库)→ 本地 SQLite(~/.jarvis/jarvis.db)。
 * 用 psql row_to_json 逐表导 JSONL,列名/布尔/JSONB 在此转换后原样入库。
 * 目标库必须为空(防二次迁移写重);密文列(api_key_enc/env_enc)原样迁移,
 * 由 shared/crypto.ts(与 Java CryptoUtil 逐字节兼容)解密。
 *
 * 运行:npx tsx desktop/scripts/migrate-pg-to-sqlite.ts
 */

const PG = 'psql -w -h localhost -U lihongjian.34 -d jarvis -At --set=ON_ERROR_STOP=1'
const { getDb } = await import('../agent/shared/store.js')

interface TableSpec {
  pg: string
  cols: string[]           // SQLite 列(PG 同名 snake_case)
  jsonCols?: string[]      // JSONB → 存 TEXT(重新序列化)
  boolCols?: string[]      // BOOLEAN → 0/1
}

const TABLES: TableSpec[] = [
  { pg: 'jarvis_users', cols: ['id', 'username', 'display_name', 'password_hash', 'salt', 'role', 'created_at'] },
  { pg: 'jarvis_tasks', cols: ['id', 'user_id', 'name', 'description', 'status', 'plan', 'result', 'error', 'created_at', 'updated_at'] },
  { pg: 'jarvis_subtasks', cols: ['id', 'task_id', 'user_id', 'name', 'description', 'assignee', 'domain', 'cwd', 'status', 'progress', 'result', 'error', 'blocked_reason', 'depends_on', 'created_at', 'updated_at', 'started_at', 'turn_count', 'retry_count', 'tokens_input', 'tokens_output'] },
  { pg: 'jarvis_recipes', cols: ['id', 'user_id', 'name', 'description', 'system_prompt', 'tools', 'model', 'context', 'persistent', 'usage_count', 'created_by', 'created_at', 'last_used_at', 'skills', 'avatar'] },
  { pg: 'jarvis_claude_sessions', cols: ['id', 'user_id', 'session_id', 'recipe_id', 'domain', 'cwd', 'topics', 'last_task_description', 'completed_at', 'task_count'] },
  { pg: 'jarvis_state', cols: ['user_id', 'mood', 'energy', 'confidence', 'tasks_completed_today', 'messages_handled_today', 'last_interaction_at', 'last_day_reset', 'familiarity', 'trust_level'] },
  { pg: 'user_jarvis_sessions', cols: ['id', 'user_id', 'created_at', 'updated_at'] },
  { pg: 'user_jarvis_messages', cols: ['id', 'session_id', 'user_id', 'role', 'content', 'timestamp', 'artifact_id', 'image_ids'] },
  { pg: 'jarvis_artifacts', cols: ['id', 'user_id', 'type', 'title', 'content', 'uri', 'language', 'created_at', 'version', 'updated_at', 'task_id'] },
  { pg: 'jarvis_agent_threads', cols: ['id', 'user_id', 'participants', 'created_at', 'updated_at'] },
  { pg: 'jarvis_agent_messages', cols: ['id', 'thread_id', 'sender', 'receiver', 'role', 'parts', 'timestamp', 'metadata'] },
  { pg: 'jarvis_user_credentials', cols: ['id', 'user_id', 'label', 'tier', 'api_key_enc', 'base_url', 'model', 'is_default', 'created_at', 'updated_at'] },
  { pg: 'jarvis_user_mcp_servers', cols: ['id', 'user_id', 'name', 'transport', 'command', 'args_json', 'url', 'env_enc', 'description', 'enabled', 'created_at', 'updated_at'] },
  { pg: 'jarvis_subtask_turns', cols: ['id', 'subtask_id', 'turn_index', 'text', 'started_at', 'ended_at', 'created_at'] },
  { pg: 'jarvis_adhoc_agents', cols: ['id', 'user_id', 'domain', 'task_count', 'last_task_description', 'cwd', 'topics', 'last_session_id', 'promoted', 'created_at', 'updated_at'] },
  { pg: 'jarvis_chat_images', cols: ['id', 'user_id', 'media_type', 'data', 'uri', 'created_at'] },
  { pg: 'jarvis_skill_prefs', cols: ['user_id', 'skill_name'] },
  { pg: 'jarvis_mcp_prefs', cols: ['user_id', 'mcp_name'] },
  { pg: 'jarvis_tool_traces', cols: ['id', 'user_id', 'scope', 'message_id', 'subtask_id', 'turn_index', 'call_index', 'tool_call_id', 'tool_name', 'args', 'result', 'result_text', 'is_error', 'bytes_original', 'truncated', 'started_at', 'ended_at', 'created_at'], jsonCols: ['args', 'result'], boolCols: ['is_error', 'truncated'] },
  { pg: 'jarvis_agent_docs', cols: ['id', 'user_id', 'kind', 'doc_key', 'data', 'created_at', 'updated_at'], jsonCols: ['data'] },
]

function pgRows(table: string): Array<Record<string, unknown>> {
  const out = execSync(`${PG} -c "SELECT COALESCE(json_agg(t.*), '[]'::json) FROM ${table} t"`, { encoding: 'utf-8', maxBuffer: 512 * 1024 * 1024 })
  return JSON.parse(out.trim())
}

const db = getDb()

// 目标库必须为空
for (const t of TABLES) {
  const c = (db.prepare(`SELECT COUNT(*) AS c FROM ${t.pg}`).get() as { c: number }).c
  if (c > 0) {
    console.error(`✗ 目标库非空(${t.pg} 已有 ${c} 行)——只允许空库首迁。`)
    process.exit(1)
  }
}

const db2 = getDb()
let total = 0
for (const spec of TABLES) {
  const rows = pgRows(spec.pg)
  if (rows.length === 0) { console.log(`  ${spec.pg}: 0`); continue }
  const quoted = spec.cols.map(c => spec.cols.includes(c) && /^[a-z_]+$/.test(c) ? c : `"${c}"`)
  const ins = db2.prepare(`INSERT INTO ${spec.pg} (${spec.cols.join(', ')}) VALUES (${spec.cols.map(() => '?').join(', ')})`)
  db2.exec('BEGIN')
  try {
    for (const raw of rows) {
      const vals = spec.cols.map(col => {
        let v = raw[col]
        if (spec.jsonCols?.includes(col) && v !== null && v !== undefined && typeof v !== 'string') v = JSON.stringify(v)
        if (spec.boolCols?.includes(col)) v = v ? 1 : 0
        return v === undefined ? null : v
      })
      ins.run(...vals)
    }
    db2.exec('COMMIT')
    total += rows.length
    console.log(`  ${spec.pg}: ${rows.length}`)
  } catch (err) {
    db2.exec('ROLLBACK')
    console.error(`✗ ${spec.pg} 迁移失败:`, err)
    process.exit(1)
  }
}
console.log(`✓ 迁移完成,共 ${total} 行 → ${process.env.JARVIS_DB_PATH || '~/.jarvis/jarvis.db'}`)
