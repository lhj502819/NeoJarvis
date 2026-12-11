/**
 * 记忆条目的任务标签。
 *
 * 并发多个任务时,对话流是它们混在一起的扁平日志;每条带一个 `任务#<id前8位>`,
 * Jarvis 事后才能顺着标签去 read_context 'task/<id>' 溯源(否则只知道"有人说了什么",
 * 不知道是哪件事说的)。
 *
 * 用文本标签而不是表字段:对话表没有 metadata 列,加列属于结构变更;
 * 前 8 位在个人账本量级(几十~几百条)足以唯一。
 */
export function taskTag(taskId?: string): string {
  const id = String(taskId ?? '').trim()
  return id ? `任务#${id.slice(0, 8)}` : ''
}

/** 行内标记(直通/进展/请示/未回群这类系统痕迹)。 */
export function tagSuffix(taskId?: string): string {
  const t = taskTag(taskId)
  return t ? `·${t}` : ''
}
