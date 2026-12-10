import { useEffect, useRef, useState } from 'react'

import { lockDragCursor } from '../lib/drag'
import { leaves } from '../lib/splitTree'
import { statusDotClass, worstStatus } from '../lib/sessionStatus'
import { useSessions } from '../store/sessions'
import { Icon } from './Icons'

interface Props {
  /** 标签右键菜单。 */
  onTabMenu: (tabId: string, x: number, y: number) => void
  /** 开始改名（双击标签或右键菜单）。 */
  onRenameStart: (tabId: string) => void
  /** 正在改名的标签 id（null 表示没有）。 */
  renamingId: string | null
  /** 改名结束：`label` 为 null 表示取消。 */
  onRenameEnd: (tabId: string, label: string | null) => void
  /** 关闭标签（确认框由上层弹 —— 一次确认，断掉整组）。 */
  onCloseTab: (tabId: string) => void
}

/** 拖动超过这个距离（px）才算拖动，否则当成普通点击。 */
const DRAG_THRESHOLD = 6

export default function SessionTabs({
  onTabMenu,
  onRenameStart,
  renamingId,
  onRenameEnd,
  onCloseTab,
}: Props) {
  const tabs = useSessions((s) => s.tabs)
  const sessions = useSessions((s) => s.sessions)
  const activeTabId = useSessions((s) => s.activeTabId)
  const activateTab = useSessions((s) => s.activateTab)
  const moveTab = useSessions((s) => s.moveTab)

  const [draft, setDraft] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const barRef = useRef<HTMLDivElement>(null)

  /* ── 拖动排序 ─────────────────────────────────── */
  const [dragId, setDragId] = useState<string | null>(null)
  const [dropIndex, setDropIndex] = useState<number | null>(null)
  /** 拖动过程中的实时状态，放 ref 里避免每帧重渲染。 */
  const dragRef = useRef<{ id: string; startX: number; started: boolean } | null>(null)
  const dropIndexRef = useRef<number | null>(null)
  const skipClickRef = useRef(false)

  /**
   * 指针落在哪儿 —— 返回**去掉被拖标签之后**的插入序号。
   *
   * 这个序号直接就是被拖标签挪动之后的最终下标，
   * 和 store 里 `moveTab(id, toIndex)` 的语义一致，不用再换算。
   */
  const dropIndexAt = (clientX: number, draggingId: string): number => {
    const bar = barRef.current
    if (!bar) return 0
    const tabEls = Array.from(bar.querySelectorAll<HTMLElement>('.tab'))
    let idx = 0
    for (const tab of tabEls) {
      if (tab.dataset.id === draggingId) continue
      const r = tab.getBoundingClientRect()
      if (clientX < r.left + r.width / 2) break
      idx++
    }
    return idx
  }

  const startDrag = (e: React.PointerEvent, id: string) => {
    if (e.button !== 0) return
    // 点在关闭按钮上不算拖动
    if ((e.target as HTMLElement).closest('.tab-close')) return
    dragRef.current = { id, startX: e.clientX, started: false }

    const onMove = (ev: PointerEvent) => {
      const d = dragRef.current
      if (!d) return
      if (!d.started) {
        if (Math.abs(ev.clientX - d.startX) < DRAG_THRESHOLD) return
        d.started = true
        setDragId(d.id)
        lockDragCursor(true)
      }
      const idx = dropIndexAt(ev.clientX, d.id)
      dropIndexRef.current = idx
      setDropIndex(idx)
    }

    const onUp = () => {
      const d = dragRef.current
      dragRef.current = null
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      const idx = dropIndexRef.current
      dropIndexRef.current = null
      setDropIndex(null)
      setDragId(null)
      lockDragCursor(false)
      if (!d?.started) return
      skipClickRef.current = true
      window.setTimeout(() => {
        skipClickRef.current = false
      }, 0)
      if (idx != null) moveTab(d.id, idx)
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  /* ── 改名 ─────────────────────────────────────── */
  useEffect(() => {
    if (!renamingId) return
    // 从 store 里直接读，别把 tabs 放进依赖 —— 否则 cwd 一变就把正在打的字冲掉。
    const t = useSessions.getState().tabs.find((x) => x.id === renamingId)
    setDraft(t?.title ?? '')
    // 输入框这一轮渲染完才会挂上，聚焦要等 DOM 更新完
    const t2 = window.setTimeout(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    }, 0)
    return () => window.clearTimeout(t2)
  }, [renamingId])

  if (tabs.length === 0) return null

  /* 落点红线：插进去之后，前面是谁、后面是谁。 */
  const others = dragId ? tabs.filter((s) => s.id !== dragId) : []
  const afterId = dropIndex != null ? others[dropIndex]?.id : undefined
  const beforeId = dropIndex != null && dropIndex > 0 ? others[dropIndex - 1]?.id : undefined

  return (
    <div className="tabs" role="tablist" ref={barRef}>
      {tabs.map((t) => {
        const isRenaming = renamingId === t.id
        const dropBefore = t.id === afterId
        const dropAfter = t.id === beforeId
        // 这一组里的会话 —— 状态点取「最差」的，徽标数面板块数。
        const uids = leaves(t.root)
        const groupSessions = uids
          .map((uid) => sessions.find((s) => s.uid === uid))
          .filter((s): s is NonNullable<typeof s> => Boolean(s))
        const dot = worstStatus(groupSessions.map((s) => s.status))
        return (
          <div
            key={t.id}
            data-id={t.id}
            role="tab"
            aria-selected={activeTabId === t.id}
            className={[
              'tab',
              activeTabId === t.id ? 'is-active' : '',
              dragId === t.id ? 'is-dragging' : '',
              dropBefore ? 'is-drop-before' : '',
              dropAfter ? 'is-drop-after' : '',
            ]
              .filter(Boolean)
              .join(' ')}
            onClick={() => {
              if (skipClickRef.current) return
              activateTab(t.id)
            }}
            onDoubleClick={() => onRenameStart(t.id)}
            onPointerDown={(e) => startDrag(e, t.id)}
            onContextMenu={(e) => {
              e.preventDefault()
              onTabMenu(t.id, e.clientX, e.clientY)
            }}
            title={`${t.title} — 双击改名，拖动可调整顺序`}
          >
            <span className={`status-dot ${statusDotClass(dot)}`} />
            {isRenaming ? (
              <input
                ref={inputRef}
                className="tab-rename"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onClick={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onBlur={() => onRenameEnd(t.id, draft.trim())}
                onKeyDown={(e) => {
                  e.stopPropagation()
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    onRenameEnd(t.id, draft.trim())
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    onRenameEnd(t.id, null)
                  }
                }}
              />
            ) : (
              <span className="tab-label">{t.title}</span>
            )}
            {uids.length > 1 && <span className="tab-badge">▣{uids.length}</span>}
            <button
              className="tab-close"
              title="关闭标签"
              onClick={(e) => {
                e.stopPropagation()
                // 关闭标签 = 断掉整组，先问一句 —— 远端正在跑的东西说没就没了。
                onCloseTab(t.id)
              }}
            >
              <Icon name="x" size={11} />
            </button>
          </div>
        )
      })}
    </div>
  )
}
