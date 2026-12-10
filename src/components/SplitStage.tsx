import { useCallback, useRef, useState } from 'react'

import { lockDragCursor } from '../lib/drag'
import { dividerStyle, flattenTree, slotStyle } from '../lib/splitLayout'
import { clampRatio, type SplitAxis } from '../lib/splitTree'
import { useSessions } from '../store/sessions'
import { useUi } from '../store/ui'

import Pane from './Pane'

interface Props {
  tabId: string
  /** 面板级操作 —— 由上层（App）提供。 */
  handlers: PaneHandlers
}

/** 分隔线的拖拽热区宽度（px）。视觉上只画 1px 线。 */
const DIVIDER_SIZE = 6

/** 面板级操作 —— 由上层（App）提供。 */
export interface PaneHandlers {
  onSplit: (uid: string, axis: SplitAxis) => void
  onClose: (uid: string) => void
  onMenu: (uid: string, x: number, y: number) => void
  onRenameStart: (uid: string) => void
  /** 改名结束：`label` 为 null 表示取消。 */
  onRenameEnd: (uid: string, label: string | null) => void
  onReconnect: (sessionId: string) => void
}

/**
 * 分屏树的渲染。
 *
 * 一个标签 = 一组会话的排布。叶子是面板，内部节点是一次切分。
 */
export default function SplitStage({ tabId, handlers }: Props) {
  const tab = useSessions((s) => s.tabs.find((t) => t.id === tabId))
  const sessions = useSessions((s) => s.sessions)
  const activeUid = useSessions((s) => s.activeUid)
  const renamingTarget = useUi((s) => s.renamingTarget)

  if (!tab) return null

  const { slots, dividers } = flattenTree(tab.root)

  return (
    <div className="split-root">
      {slots.map((slot) => {
        const session = sessions.find((s) => s.uid === slot.uid)
        // 叶子指向的会话已经没了 —— 不渲染（正常情况下不会发生）
        if (!session) return null
        return (
          <div
            key={slot.uid}
            className="pane-slot"
            data-uid={slot.uid}
            style={slotStyle(slot.box)}
          >
            <Pane
              session={session}
              active={activeUid === slot.uid}
              onSplit={(axis) => handlers.onSplit(slot.uid, axis)}
              onClose={() => handlers.onClose(slot.uid)}
              renaming={
                renamingTarget?.kind === 'pane' && renamingTarget.id === slot.uid
              }
              onRenameStart={() => handlers.onRenameStart(slot.uid)}
              onRenameEnd={(label) => handlers.onRenameEnd(slot.uid, label)}
              onMenu={(x, y) => handlers.onMenu(slot.uid, x, y)}
              onReconnect={() => handlers.onReconnect(session.id)}
            />
          </div>
        )
      })}
      {dividers.map((d) => (
        <Divider
          key={d.key}
          axis={d.axis}
          path={d.pathArr}
          tabId={tabId}
          style={dividerStyle(d)}
        />
      ))}
    </div>
  )
}

interface DividerProps {
  axis: SplitAxis
  /** 这个分隔线所属的**分裂节点**的路径。 */
  path: number[]
  tabId: string
  style: React.CSSProperties
}

/**
 * 分隔线 —— 可拖拽调整两块面板的比例。
 *
 * 比例是相对「容器宽/高**减去分隔线自身**」算的：不扣这 6px，
 * 分隔线会跟指针差几个像素，拖久了会漂。
 */
function Divider({ axis, path, tabId, style }: DividerProps) {
  const setRatio = useSessions((s) => s.setRatio)
  const [dragging, setDragging] = useState(false)
  const rafRef = useRef<number | null>(null)

  const startDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault()
      const container = e.currentTarget.parentElement
      if (!container) return
      const horizontal = axis === 'horizontal'
      const rect = container.getBoundingClientRect()
      const usable = (horizontal ? rect.width : rect.height) - DIVIDER_SIZE
      if (usable <= 0) return

      setDragging(true)
      lockDragCursor(true)

      const onMove = (ev: PointerEvent) => {
        // 每帧最多写一次 —— 拖一次几十个事件，全写下去会拖垮渲染
        if (rafRef.current !== null) return
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = null
          const pos = horizontal
            ? ev.clientX - rect.left - DIVIDER_SIZE / 2
            : ev.clientY - rect.top - DIVIDER_SIZE / 2
          setRatio(tabId, path, clampRatio(pos / usable))
        })
      }

      const onUp = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        if (rafRef.current !== null) {
          cancelAnimationFrame(rafRef.current)
          rafRef.current = null
        }
        setDragging(false)
        lockDragCursor(false)
      }

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    },
    [axis, path, tabId, setRatio],
  )

  return (
    <div
      className={`pane-divider${dragging ? ' is-dragging' : ''}`}
      role="separator"
      aria-orientation={axis === 'horizontal' ? 'vertical' : 'horizontal'}
      style={style}
      onPointerDown={startDrag}
    />
  )
}
