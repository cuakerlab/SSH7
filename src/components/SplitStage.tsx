import { useCallback, useRef, useState } from 'react'

import { lockDragCursor } from '../lib/drag'
import { clampRatio, type PaneNode, type SplitAxis } from '../lib/splitTree'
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

/** 一个矩形（百分比，0..100，相对于容器）。 */
interface Box {
  x: number
  y: number
  w: number
  h: number
}

/** 一块面板在容器里的位置。 */
interface Slot {
  uid: string
  box: Box
}

/** 一条分隔线在容器里的位置。 */
interface DividerSlot {
  /** 分裂节点自己的路径 —— 当 React key 用。 */
  key: string
  axis: SplitAxis
  /** 切缝的位置（百分比）。 */
  cut: number
  /** 分隔线横跨的范围。 */
  box: Box
  /** 分裂节点的路径（数组形式）—— 回写比例时用。 */
  pathArr: number[]
}

/**
 * 把树摊平成「若干块面板 + 若干条分隔线」。
 *
 * **为什么要摊平**：如果按树嵌套渲染，切分会把「叶子」换成「分裂节点」，
 * React 看到元素类型变了就整个重建 —— 终端组件会被销毁，
 * 屏幕上的内容全丢（正是这个项目最不能出的错）。
 *
 * 摊平之后每块面板都是同一个父节点下的兄弟，key 用 uid，
 * 切分只改它的位置和大小，**DOM 节点与终端实例都活着**。
 */
function flatten(
  node: PaneNode,
  box: Box,
  slots: Slot[],
  dividers: DividerSlot[],
  path: number[],
): void {
  if (node.kind === 'leaf') {
    slots.push({ uid: node.uid, box })
    return
  }
  const [a, b] = node.children
  if (node.axis === 'horizontal') {
    const w0 = box.w * node.ratio
    const cut = box.x + w0
    flatten(a, { x: box.x, y: box.y, w: w0, h: box.h }, slots, dividers, [...path, 0])
    flatten(
      b,
      { x: cut, y: box.y, w: box.w - w0, h: box.h },
      slots,
      dividers,
      [...path, 1],
    )
    dividers.push({
      key: path.join(','),
      axis: node.axis,
      cut,
      box: { x: box.x, y: box.y, w: box.w, h: box.h },
      pathArr: path,
    })
  } else {
    const h0 = box.h * node.ratio
    const cut = box.y + h0
    flatten(a, { x: box.x, y: box.y, w: box.w, h: h0 }, slots, dividers, [...path, 0])
    flatten(
      b,
      { x: box.x, y: cut, w: box.w, h: box.h - h0 },
      slots,
      dividers,
      [...path, 1],
    )
    dividers.push({
      key: path.join(','),
      axis: node.axis,
      cut,
      box: { x: box.x, y: box.y, w: box.w, h: box.h },
      pathArr: path,
    })
  }
}

/**
 * 面板的位置 —— 精确到百分比，两块面板**正好相接**。
 *
 * 不留缝、也不重叠：终端的宽度就是它应得的宽度，一个像素都不差。
 */
function slotStyle(box: Box): React.CSSProperties {
  return {
    left: `${box.x}%`,
    top: `${box.y}%`,
    width: `${box.w}%`,
    height: `${box.h}%`,
  }
}

/**
 * 分隔线的位置 —— 压在两块面板的接缝上。
 *
 * 热区 6px 宽（各压进相邻面板 3px），视觉上只画中间 1px 线。
 */
function dividerStyle(d: DividerSlot): React.CSSProperties {
  const half = DIVIDER_SIZE / 2
  if (d.axis === 'horizontal') {
    return {
      left: `calc(${d.cut}% - ${half}px)`,
      top: `${d.box.y}%`,
      width: `${DIVIDER_SIZE}px`,
      height: `${d.box.h}%`,
    }
  }
  return {
    left: `${d.box.x}%`,
    top: `calc(${d.cut}% - ${half}px)`,
    width: `${d.box.w}%`,
    height: `${DIVIDER_SIZE}px`,
  }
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

  const slots: Slot[] = []
  const dividers: DividerSlot[] = []
  flatten(tab.root, { x: 0, y: 0, w: 100, h: 100 }, slots, dividers, [])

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
