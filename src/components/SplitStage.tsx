import { useCallback, useEffect, useRef, useState } from 'react'

import { lockDragCursor } from '../lib/drag'
import {
  dividerStyle,
  flattenTree,
  ratioFromPointer,
  slotStyle,
  type Box,
} from '../lib/splitLayout'
import { type SplitAxis } from '../lib/splitTree'
import { useSessions } from '../store/sessions'
import { useUi } from '../store/ui'

import Pane from './Pane'

interface Props {
  tabId: string
  /** 面板级操作 —— 由上层（App）提供。 */
  handlers: PaneHandlers
}

/** 面板级操作 —— 由上层（App）提供。 */
export interface PaneHandlers {
  onSplit: (uid: string, axis: SplitAxis, at?: { x: number; y: number }) => void
  onClose: (uid: string) => void
  onMenu: (uid: string, x: number, y: number) => void
  onRenameStart: (uid: string) => void
  /** 改名结束：`label` 为 null 表示取消。 */
  onRenameEnd: (uid: string, label: string | null) => void
  onReconnect: (sessionId: string) => void
  /** 这块面板获得焦点。 */
  onFocus: (uid: string) => void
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
              onSplit={(axis, at) => handlers.onSplit(slot.uid, axis, at)}
              onClose={() => handlers.onClose(slot.uid)}
              renaming={
                renamingTarget?.kind === 'pane' && renamingTarget.id === slot.uid
              }
              onRenameStart={() => handlers.onRenameStart(slot.uid)}
              onRenameEnd={(label) => handlers.onRenameEnd(slot.uid, label)}
              onMenu={(x, y) => handlers.onMenu(slot.uid, x, y)}
              onReconnect={() => handlers.onReconnect(session.id)}
              onFocus={() => handlers.onFocus(slot.uid)}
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
          box={d.box}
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
  /**
   * 这个分裂节点自己的矩形（百分比，相对容器）。
   *
   * 拖拽的比例是相对**它**算的，不是相对整个舞台 ——
   * 嵌套切分时用整个舞台当参照会让比例在第一帧就跳变。
   */
  box: Box
}

/**
 * 分隔线 —— 可拖拽调整两块面板的比例。
 *
 * 比例是相对**这个分裂节点自己的矩形**算的，不是相对整个舞台 ——
 * 嵌套切分时用整个舞台当参照，比例会在第一帧就跳变。
 */
function Divider({ axis, path, tabId, style, box }: DividerProps) {
  const setRatio = useSessions((s) => s.setRatio)
  const [dragging, setDragging] = useState(false)
  const rafRef = useRef<number | null>(null)
  /** 当前这次拖拽的收尾函数 —— 卸载时兜底调用。 */
  const cleanupRef = useRef<(() => void) | null>(null)
  /** 拖拽过程中最后算出来的比例 —— 松手时补写用。 */
  const lastRatioRef = useRef(0.5)

  const startDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault()
      const container = e.currentTarget.parentElement
      if (!container) return
      const horizontal = axis === 'horizontal'
      const root = container.getBoundingClientRect()
      // 这个分裂节点自己的矩形（换算成像素）
      const left = root.left + (root.width * box.x) / 100
      const top = root.top + (root.height * box.y) / 100
      const width = (root.width * box.w) / 100
      const height = (root.height * box.h) / 100
      // 比例是相对**这个分裂节点**算的。
      //
      // 摊平布局里分隔线是**覆盖**在接缝上的、不占布局宽度，
      // 所以这里不用扣分隔线那 6px —— 扣了反而会差 3px。
      const usable = horizontal ? width : height
      if (usable <= 0) return

      setDragging(true)
      lockDragCursor(true)
      // 抓手不对 —— 拖分隔线该是「变列宽」的箭头
      document.body.style.cursor = horizontal ? 'col-resize' : 'row-resize'

      const onMove = (ev: PointerEvent) => {
        // 先把位置算出来**存起来**，再排队写状态。
        //
        // 存一份是有原因的：松手时最后一帧可能还没来得及写，
        // 直接取消掉的话，拖到哪儿就停在哪儿之前的旧比例上。
        const pos = horizontal ? ev.clientX : ev.clientY
        const origin = horizontal ? left : top
        lastRatioRef.current = ratioFromPointer(pos, origin, usable)
        // 每帧最多写一次 —— 拖一次几十个事件，全写下去会拖垮渲染
        if (rafRef.current !== null) return
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = null
          setRatio(tabId, path, lastRatioRef.current)
        })
      }

      /** 收尾：解绑监听器、放开光标。 */
      const cleanup = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        if (rafRef.current !== null) {
          cancelAnimationFrame(rafRef.current)
          rafRef.current = null
        }
        setDragging(false)
        lockDragCursor(false)
      }

      /**
       * 松手。
       *
       * **最后一帧还没写出去的话，在这里补上** ——
       * 快快地甩一下再松手，指针走到的位置就是最后那帧。
       */
      const onUp = () => {
        if (rafRef.current !== null) {
          cancelAnimationFrame(rafRef.current)
          rafRef.current = null
          setRatio(tabId, path, lastRatioRef.current)
        }
        cleanup()
      }

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      // 拖到一半面板被关掉 → 组件卸载，这里兜底解绑
      cleanupRef.current = cleanup
    },
    [axis, path, tabId, box, setRatio],
  )

  /* 卸载时兜底：拖到一半组件没了，监听器与光标都得收干净。 */
  useEffect(
    () => () => {
      cleanupRef.current?.()
      cleanupRef.current = null
    },
    [],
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
