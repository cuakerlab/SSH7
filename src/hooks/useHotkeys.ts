import { useEffect } from 'react'

import { leaves, type SplitAxis } from '../lib/splitTree'
import { useSessions } from '../store/sessions'
import { useUi } from '../store/ui'

interface Handlers {
  /** 切分当前面板。 */
  onSplit: (uid: string, axis: SplitAxis) => void
  /** 关闭当前面板（弹确认框由上层负责）。 */
  onClose: (uid: string) => void
}

/**
 * 全局快捷键。
 *
 * - `⌘D`      垂直切分（上下叠放）
 * - `⌘⇧D`     水平切分（左右并排）
 * - `⌘⇧W`     关闭当前面板
 * - `⌘⌥←→`   沿 DFS 序上一个 / 下一个面板
 * - `⌘⌥↑↓`   空间导航（正上方 / 正下方的面板）
 *
 * **输入框里一律屏蔽** —— 改名字的时候按 `⌘D` 不能把面板切了。
 *
 * 注意 `⌘D` 的方向与多数终端相反（多数是左右切分）：本项目按规格
 * 「水平切分 = 左右并排、垂直切分 = 上下叠放」来，面板头按钮上带文字提示兜着。
 */
export function useHotkeys(handlers: Handlers): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 只认 ⌘（Windows / Linux 上就是 Ctrl），Ctrl+⌘ 一起按不算
      const cmd = e.metaKey !== e.ctrlKey && (e.metaKey || e.ctrlKey)
      if (!cmd) return

      // 输入框里不响应 —— 改名字的时候按 ⌘D 不能把面板切了
      const t = e.target as HTMLElement | null
      if (
        t &&
        (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)
      ) {
        return
      }
      if (useUi.getState().renamingTarget) return

      const store = useSessions.getState()
      const uid = store.activeUid
      if (!uid) return

      /* ── 切分 ─────────────────────────────────── */
      if (e.key === 'd' || e.key === 'D') {
        e.preventDefault()
        // ⌘⇧D = 左右并排，⌘D = 上下叠放
        handlers.onSplit(uid, e.shiftKey ? 'horizontal' : 'vertical')
        return
      }

      /* ── 关闭当前面板 ─────────────────────────── */
      if (e.key === 'w' || e.key === 'W') {
        if (!e.shiftKey) return
        e.preventDefault()
        handlers.onClose(uid)
        return
      }

      /* ── 面板之间移动焦点 ─────────────────────── */
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        if (!e.altKey) return
        e.preventDefault()
        moveFocus(e.key === 'ArrowRight' ? 1 : -1)
        return
      }
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        if (!e.altKey) return
        e.preventDefault()
        moveFocusSpatial(e.key === 'ArrowDown' ? 1 : -1)
        return
      }
    }

    /**
     * 沿着**当前标签**的分屏树 DFS 序走一步。
     *
     * 线性顺序，与树的形状无关 —— 上一个/下一个面板在哪儿一目了然。
     */
    const moveFocus = (step: number) => {
      const store = useSessions.getState()
      const tab = store.tabs.find((t) => t.id === store.activeTabId)
      const uid = store.activeUid
      if (!tab || !uid) return
      const order = leaves(tab.root)
      const idx = order.indexOf(uid)
      if (idx < 0) return
      const next = order[idx + step]
      if (!next) return
      store.focusPane(next)
    }

    /**
     * **空间导航** —— 找几何上正上方 / 正下方的面板。
     *
     * 用实际矩形算（`getBoundingClientRect`），不用树的 `axis` / `ratio` 反推 ——
     * 嵌套切分下那套推导不成立。
     */
    const moveFocusSpatial = (step: number) => {
      const store = useSessions.getState()
      const uid = store.activeUid
      if (!uid) return
      const slots = Array.from(
        document.querySelectorAll<HTMLElement>('.tab-stage.is-active .pane-slot'),
      )
      const current = slots.find((el) => el.dataset.uid === uid)
      if (!current) return
      const from = current.getBoundingClientRect()

      const candidates = slots
        .map((el) => ({ uid: el.dataset.uid, rect: el.getBoundingClientRect() }))
        .filter((c) => c.uid && c.uid !== uid)
        .filter((c) => {
          // 水平投影要有重叠，否则不算「正上方」
          const overlap =
            Math.min(from.right, c.rect.right) - Math.max(from.left, c.rect.left)
          if (overlap <= 0) return false
          return step > 0 ? c.rect.top >= from.bottom : c.rect.bottom <= from.top
        })

      if (candidates.length === 0) return
      // 取中心点距离最近的那一块
      const fromCx = from.left + from.width / 2
      const fromCy = from.top + from.height / 2
      candidates.sort((a, b) => {
        const da = Math.hypot(
          a.rect.left + a.rect.width / 2 - fromCx,
          a.rect.top + a.rect.height / 2 - fromCy,
        )
        const db = Math.hypot(
          b.rect.left + b.rect.width / 2 - fromCx,
          b.rect.top + b.rect.height / 2 - fromCy,
        )
        return da - db
      })
      const target = candidates[0].uid
      if (target) store.focusPane(target)
    }

    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [handlers])
}
