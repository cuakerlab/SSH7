/**
 * 会话状态的显示口径。
 *
 * 状态条与标签栏都要说同一套话 —— 抽到这里，两边就不会各说各的。
 */

/** 会话状态。 */
export type SessionStatus =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'failed'

/** 连接状态的说法。 */
export function statusText(status: SessionStatus): string {
  switch (status) {
    case 'connecting':
      return '连接中'
    case 'reconnecting':
      return '重连中'
    case 'connected':
      return '已连接'
    case 'disconnected':
      return '已断开'
    case 'failed':
      return '连接失败'
  }
}

/** 状态点的颜色类。 */
export function statusDotClass(status: SessionStatus): string {
  switch (status) {
    case 'connected':
      return 'status-connected'
    case 'connecting':
    case 'reconnecting':
      return 'status-connecting'
    case 'failed':
      return 'status-failed'
    default:
      return 'status-disconnected'
  }
}

/**
 * 取一组会话里「最差」的那个状态。
 *
 * 标签栏一个条目代表的是**一组**会话，状态点得说清这组整体怎么样 ——
 * 只要有一块面板掉了线，整个标签就不能显示成「已连接」。
 *
 * 坏的顺序：`failed` > `disconnected` > `reconnecting` > `connecting` > `connected`。
 */
export function worstStatus(statuses: SessionStatus[]): SessionStatus {
  if (statuses.length === 0) return 'disconnected'
  if (statuses.includes('failed')) return 'failed'
  if (statuses.includes('disconnected')) return 'disconnected'
  if (statuses.includes('reconnecting')) return 'reconnecting'
  if (statuses.includes('connecting')) return 'connecting'
  return 'connected'
}
