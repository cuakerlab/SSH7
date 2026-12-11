import { useEffect, useRef, useState } from 'react'

import type { SplitAxis } from '../lib/splitTree'
import { statusDotClass } from '../lib/sessionStatus'
import type { SessionState } from '../store/sessions'

import { Icon } from './Icons'

interface Props {
  session: SessionState
  /** 这块面板是不是当前有焦点的。 */
  active: boolean
  /** 正在改这块面板的名字。 */
  renaming: boolean
  /**
   * 请求切分 —— 带上按钮的位置，菜单就在那儿弹。
   *
   * `axis`：`horizontal` = 左右并排，`vertical` = 上下叠放。
   */
  onSplit: (axis: SplitAxis, at: { x: number; y: number }) => void
  onClose: () => void
  /** 双击会话名 → 改名。 */
  onRenameStart: () => void
  /** 改名结束：`label` 为 null 表示取消。 */
  onRenameEnd: (label: string | null) => void
  /** 右键 → 面板菜单。 */
  onMenu: (x: number, y: number) => void
  /** 点面板头 → 聚焦这块面板。 */
  onFocus: () => void
}

/**
 * 面板标题栏。
 *
 * 一块面板 = 一条独立的 SSH 连接，所以每块面板**自己**的标题栏要报出
 * 它的名字、状态和当前目录 —— 否则并排两块时根本分不清谁是谁。
 */
export default function PaneHeader({
  session,
  active,
  renaming,
  onSplit,
  onClose,
  onRenameStart,
  onRenameEnd,
  onMenu,
  onFocus,
}: Props) {
  const [draft, setDraft] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  /* 改名：先把当前名字装进输入框，等它挂上再聚焦。 */
  useEffect(() => {
    if (!renaming) return
    setDraft(session.label)
    const t = window.setTimeout(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    }, 0)
    return () => window.clearTimeout(t)
  }, [renaming, session.label])

  return (
    <div
      className={`pane-head${active ? ' is-active' : ''}`}
      onClick={onFocus}
      onContextMenu={(e) => {
        e.preventDefault()
        onMenu(e.clientX, e.clientY)
      }}
    >
      <span className={`status-dot ${statusDotClass(session.status)}`} />
      {renaming ? (
        <input
          ref={inputRef}
          className="pane-head-rename"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onBlur={() => onRenameEnd(draft.trim())}
          onKeyDown={(e) => {
            e.stopPropagation()
            if (e.key === 'Enter') {
              e.preventDefault()
              onRenameEnd(draft.trim())
            } else if (e.key === 'Escape') {
              e.preventDefault()
              onRenameEnd(null)
            }
          }}
        />
      ) : (
        <span
          className="pane-head-name"
          onDoubleClick={onRenameStart}
          title={`${session.label} — 双击改名`}
        >
          {session.label}
        </span>
      )}
      {session.cwd && <span className="pane-head-cwd">{session.cwd}</span>}
      <div className="pane-head-actions">
        <button
          className="pane-head-btn"
          title="水平切分（左右并排）"
          aria-label="水平切分"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            onSplit('horizontal', { x: r.left, y: r.bottom + 4 })
          }}
        >
          <Icon name="split-h" size={12} />
        </button>
        <button
          className="pane-head-btn"
          title="垂直切分（上下叠放）"
          aria-label="垂直切分"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            onSplit('vertical', { x: r.left, y: r.bottom + 4 })
          }}
        >
          <Icon name="split-v" size={12} />
        </button>
        <button
          className="pane-head-btn"
          title="关闭面板"
          aria-label="关闭面板"
          onClick={onClose}
        >
          <Icon name="x" size={12} />
        </button>
      </div>
    </div>
  )
}

/** 供外部引用的切分方向类型（避免各处重复 import）。 */
export type { SplitAxis }
