import type { SplitAxis } from '../lib/splitTree'
import type { SessionState } from '../store/sessions'

import PaneHeader from './PaneHeader'
import SessionOverlay from './SessionOverlay'
import TerminalView from './TerminalView'

interface Props {
  session: SessionState
  /** 这块面板是不是当前有焦点的。 */
  active: boolean
  /** 正在改这块面板的名字。 */
  renaming: boolean
  onSplit: (axis: SplitAxis) => void
  onClose: () => void
  onRenameStart: () => void
  /** 改名结束：`label` 为 null 表示取消。 */
  onRenameEnd: (label: string | null) => void
  onMenu: (x: number, y: number) => void
  onReconnect: () => void
}

/**
 * 一块面板 = 一个会话 = 一条独立的 SSH 连接。
 *
 * 终端一直留在下面 —— 断了也不抹掉屏幕上的内容。
 */
export default function Pane({
  session,
  active,
  renaming,
  onSplit,
  onClose,
  onRenameStart,
  onRenameEnd,
  onMenu,
  onReconnect,
}: Props) {
  return (
    <div className={`pane${active ? ' is-active' : ''}`}>
      <PaneHeader
        session={session}
        active={active}
        renaming={renaming}
        onSplitH={() => onSplit('horizontal')}
        onSplitV={() => onSplit('vertical')}
        onClose={onClose}
        onRenameStart={onRenameStart}
        onRenameEnd={onRenameEnd}
        onMenu={onMenu}
      />
      <div className="pane-body">
        <TerminalView sessionId={session.id} active={active} cwd={session.cwd} />
        {session.status !== 'connected' && (
          <SessionOverlay
            session={session}
            onReconnect={onReconnect}
            onClose={onClose}
          />
        )}
      </div>
    </div>
  )
}
