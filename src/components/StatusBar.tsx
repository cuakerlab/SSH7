import { useEffect, useState } from 'react'

import { formatCwd, formatElapsed, formatHandshake, formatTermSize } from '../lib/statusBar'
import { useSessions, type SessionState } from '../store/sessions'
import { formatSpeed, useTransfers } from '../store/transfers'

/** 连接状态的说法。 */
function statusText(session: SessionState): string {
  switch (session.status) {
    case 'connecting':
      return '连接中'
    case 'reconnecting':
      return `重连中（第 ${session.attempt ?? 1}/3 次）`
    case 'connected':
      return '已连接'
    case 'disconnected':
      return '已断开'
    case 'failed':
      return '连接失败'
  }
}

/** 状态点的颜色。 */
function statusDotClass(session: SessionState): string {
  switch (session.status) {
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
 * 底部状态条。
 *
 * **常驻、只读** —— 它只说「现在是什么情况」，不提供任何操作。
 * 没有会话时不渲染（欢迎屏有它自己的设计，别跟它打架）。
 */
export default function StatusBar() {
  const session = useSessions((s) => s.active())

  if (!session) return null
  return <StatusBarBody session={session} />
}

function StatusBarBody({ session }: { session: SessionState }) {
  const transfers = useTransfers((s) => s.transfers)
  // 每秒走一下，「已连 12:34」自己会动。
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [])

  // 只看当前会话里还在跑的传输；多个的话显示最近开始的那个。
  const running = transfers.filter(
    (t) => t.sessionId === session.id && t.status === 'active',
  )
  const transfer = running.length > 0 ? running[running.length - 1] : undefined

  const elapsed =
    session.connectedAt && session.status === 'connected'
      ? formatElapsed(now - session.connectedAt)
      : ''

  return (
    <div className="status-bar">
      <div className="status-bar-seg">
        <span className={`status-dot ${statusDotClass(session)}`} />
        <span className="status-bar-state">{statusText(session)}</span>
        {session.status === 'connected' && (
          <>
            <span className="status-bar-meta">{formatHandshake(session.handshakeMs)}</span>
            {elapsed && <span className="status-bar-meta">已连 {elapsed}</span>}
          </>
        )}
      </div>

      <div className="status-bar-seg">
        {session.cwd && <span className="status-bar-cwd">{formatCwd(session.cwd)}</span>}
        <span className="status-bar-meta">{formatTermSize(session.cols, session.rows)}</span>
      </div>

      <div className="status-bar-seg status-bar-right">
        {transfer && (
          <>
            <span className="status-bar-meta">
              {transfer.direction === 'upload' ? '↑' : '↓'} {transfer.fileName}
            </span>
            <span className="status-bar-meta">{transfer.percent}%</span>
            <span className="status-bar-meta">{formatSpeed(transfer.bytesPerSec)}</span>
          </>
        )}
      </div>
    </div>
  )
}
