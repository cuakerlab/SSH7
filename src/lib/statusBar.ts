/**
 * 底部状态条的写法。
 *
 * **写法统一，不自由发挥** —— 每一个值都只有一种样子，
 * 用户看久了就知道「这个数字是什么意思」。
 */

/** 已连时长：不足一小时是「分:秒」，超过一小时是「时:分:秒」。 */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`
}

/** 建连耗时：「建连 128ms」。没量到就返回空串 —— 不占地方。 */
export function formatHandshake(ms?: number): string {
  if (ms === undefined) return ''
  return `建连 ${Math.round(ms)}ms`
}

/** 终端尺寸：「120×32」。 */
export function formatTermSize(cols?: number, rows?: number): string {
  if (!cols || !rows) return ''
  return `${cols}×${rows}`
}

/**
 * 远端目录：超长时中间省略。
 *
 * 头尾都留着 —— 看目录主要看开头（在哪）和结尾（哪一层）。
 */
export function formatCwd(cwd?: string, max = 40): string {
  if (!cwd) return ''
  if (cwd.length <= max) return cwd
  const keep = max - 1 // 给中间的省略号留一个位置
  const head = Math.ceil(keep / 2)
  const tail = Math.floor(keep / 2)
  return `${cwd.slice(0, head)}…${cwd.slice(cwd.length - tail)}`
}
