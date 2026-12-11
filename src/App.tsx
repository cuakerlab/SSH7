import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { UnlistenFn } from '@tauri-apps/api/event'

import { events, localApi, sessionApi, windowApi } from './api/bridge'
import type {
  AppErrorPayload,
  ConnectRequest,
  HostSaveRequest,
  SavedHost,
} from './api/types'
import ConnectDialog from './components/ConnectDialog'
import ConfirmDialog, { type ConfirmSpec } from './components/ConfirmDialog'
import ContextMenu, { type ContextMenuItem } from './components/ContextMenu'
import EmptyState from './components/EmptyState'
import FilePanel from './components/FilePanel'
import { Icon } from './components/Icons'
import SessionTabs from './components/SessionTabs'
import SplitStage, { type PaneHandlers } from './components/SplitStage'
import SettingsPanel from './components/SettingsPanel'
import Sidebar from './components/Sidebar'
import StatusBar from './components/StatusBar'
import Toasts from './components/Toasts'
import { useHotkeys } from './hooks/useHotkeys'
import { leaves } from './lib/splitTree'
import { useDrop } from './store/drop'
import { useHosts } from './store/hosts'
import {
  buildReconnectRequest,
  RECONNECT_DELAYS,
  useSessions,
} from './store/sessions'
import {
  TERMINAL_FONT_DEFAULT,
  applyUiScale,
  useSettings,
} from './store/settings'
import { useTransfers } from './store/transfers'
import { useUi } from './store/ui'

/** 占位会话的序号：连接建立之前先用它占个位置。 */
let pendingSeq = 0

/** 等一会儿（自动重连的退避）。 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 把后端抛出来的东西统一成结构化错误。
 *
 * 自动重连彻底失败时，界面上要能说清「为什么没连上」——
 * 总不能只丢一句「连接已断开」让人干瞪眼。
 */
function toAppError(e: unknown): AppErrorPayload {
  if (e && typeof e === 'object' && 'code' in e) return e as AppErrorPayload
  const err = e as Error | undefined
  return {
    code: 'INTERNAL',
    message: err?.message ? err.message : String(e),
    detail: 'detail' in (e as object) ? String((e as { detail?: unknown }).detail) : undefined,
  }
}

/**
 * 由后端的 session id 找到会话的 uid。
 *
 * **uid 才是界面层的身份** —— 后端每次连接都会换 session id，
 * 而 uid 永远不变（终端组件的存活依据就是它）。
 */
function uidOfSessionId(sessionId: string): string | undefined {
  return useSessions.getState().sessions.find((s) => s.id === sessionId)?.uid
}

export default function App() {
  const sessions = useSessions((s) => s.sessions)
  const tabs = useSessions((s) => s.tabs)
  const activeUid = useSessions((s) => s.activeUid)
  const activeTabId = useSessions((s) => s.activeTabId)
  const beginSession = useSessions((s) => s.begin)
  const patchSession = useSessions((s) => s.patch)
  const replaceSession = useSessions((s) => s.replace)
  const openTab = useSessions((s) => s.openTab)
  const renameTab = useSessions((s) => s.renameTab)
  const renamePane = useSessions((s) => s.renamePane)
  const closePane = useSessions((s) => s.closePane)
  const focusPane = useSessions((s) => s.focusPane)
  const activateTab = useSessions((s) => s.activateTab)

  const hosts = useHosts((s) => s.hosts)
  const loadHosts = useHosts((s) => s.load)
  const saveHost = useHosts((s) => s.save)
  const removeHost = useHosts((s) => s.remove)

  const filePanelOpen = useUi((s) => s.filePanelOpen)
  const setFilePanel = useUi((s) => s.setFilePanel)
  const reportError = useUi((s) => s.reportError)
  const push = useUi((s) => s.push)
  /* 正在改名的目标（标签标题或会话名）。
     放在 store 里，终端才知道「这会儿别抢焦点」。 */
  const renamingTarget = useUi((s) => s.renamingTarget)
  const setRenamingTarget = useUi((s) => s.setRenamingTarget)
  /** 只取动作本身 —— store 的 state 每次更新都是新对象，拿它当依赖会让监听反复重注册。 */
  const transferProgress = useTransfers((s) => s.progress)

  const [dialogOpen, setDialogOpen] = useState(false)
  const [editingHost, setEditingHost] = useState<SavedHost | null>(null)
  /**
   * 新建连接时指定落地的分组（从分组右键进来的）。
   * null = 不指定 —— 按「当前选中的主机所在的分组」算（见 D19）。
   */
  const [newConnGroup, setNewConnGroup] = useState<string | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  /**
   * 待确认的删除操作。null 表示没有。
   * 凡是会丢东西的操作都先走这里 —— 一次误点不该换来配置消失。
   */
  const [confirm, setConfirm] = useState<ConfirmSpec | null>(null)
  const askConfirm = useCallback((spec: ConfirmSpec) => setConfirm(spec), [])

  const initDrop = useDrop((s) => s.init)

  /**
   * 用户**主动**断开的会话。
   *
   * 这些断开之后不该自动重连 —— 用户点「断开连接」就是想断着，
   * 结果它自己又连回来，比不重连还烦。
   */
  const userClosedRef = useRef<Set<string>>(new Set())

  /**
   * 正在重连的会话。
   *
   * 同一条断开事件有可能被送到好几次（监听器重复注册、远端连着报了几次
   * closed），每来一次就开一条重连循环的话，会同时发出好几个连接请求 ——
   * 轻则刷屏，重则把服务器连接数打满。
   *
   * 这里给每个会话上一把锁：已经在重连的直接跳过。
   */
  const reconnectingRef = useRef<Set<string>>(new Set())

  /**
   * 自动重连的回调转发。
   *
   * 事件监听那个 effect 只注册一次，不能因为回调换了个引用就重跑 ——
   * 用 ref 转发出去，effect 的依赖就干净了。
   */
  const autoReconnectRef = useRef<(sessionId: string) => Promise<void>>(
    async () => {},
  )

  /* ── 启动：加载主机、注册原生拖放监听 ────────── */
  useEffect(() => {
    void loadHosts().catch((e) => reportError('读取主机列表失败', e as never))
    void initDrop()
  }, [loadHosts, initDrop, reportError])

  /* ── 界面缩放：写入根元素，供 CSS 令牌计算字号 ── */
  const uiScale = useSettings((s) => s.uiScale)
  useEffect(() => {
    applyUiScale(uiScale)
  }, [uiScale])

  /* ── 快捷键：Ctrl +/-/0 调整终端字号 ────────── */
  const nudgeTerminalFontSize = useSettings((s) => s.nudgeTerminalFontSize)
  const setTerminalFontSize = useSettings((s) => s.setTerminalFontSize)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 只用 Ctrl，避免和 macOS 的 Cmd+ 缩放打架。
      if (!e.ctrlKey || e.metaKey || e.altKey) return
      const t = e.target as HTMLElement | null
      if (
        t &&
        (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)
      ) {
        return
      }
      if (e.key === '+' || e.key === '=') {
        e.preventDefault()
        nudgeTerminalFontSize(1)
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault()
        nudgeTerminalFontSize(-1)
      } else if (e.key === '0') {
        e.preventDefault()
        setTerminalFontSize(TERMINAL_FONT_DEFAULT)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [nudgeTerminalFontSize, setTerminalFontSize])

  /* ── 全局事件监听（只注册一次）──────────────── */
  useEffect(() => {
    // 监听注册是**异步**的，而 effect 可能在这期间就被清理掉
    // （StrictMode 的双挂载、依赖变化）。那会儿拿到的 unlisten 必须立刻注销 ——
    // 否则监听器会越攒越多：一次断线就会触发好几次重连。
    let disposed = false
    const cleanups: Array<() => void> = []
    const reg = (p: Promise<UnlistenFn>) => {
      void p.then((un) => {
        if (disposed) un()
        else cleanups.push(un)
      })
    }

    reg(
      events.onCwd((e) => {
        patchSession(e.sessionId, { cwd: e.cwd })
      }),
    )

    reg(
      events.onClosed((e) => {
        // 标签页已经关了（会话被移除）—— 不用管。
        const s = useSessions.getState().sessions.find((x) => x.id === e.sessionId)
        if (!s) return
        patchSession(e.sessionId, { status: 'disconnected' })
        // 用户自己点的「断开连接」—— 就该断着，别自己接回去。
        if (userClosedRef.current.has(e.sessionId)) {
          userClosedRef.current.delete(e.sessionId)
          return
        }
        // 意外断的（网络抖动、远端重启、会话超时）：自己接回去。
        void autoReconnectRef.current(e.sessionId)
      }),
    )

    reg(
      events.onError((e) => {
        patchSession(e.sessionId, { status: 'failed', error: e.error })
        reportError('会话出错', e.error)
      }),
    )

    // 传输进度按 transfer_id 关联（缺陷 #6），不再用文件名匹配。
    reg(
      events.onTransfer((e) => {
        transferProgress(e.transferId, e.transferred, e.total, e.percent)
      }),
    )

    // 「定位到那扇窗」—— 别的窗口里开着同一台机器时，它会叫我们切过去。
    reg(
      events.onFocusSession((e) => {
        // 后端给的是 session id，界面用的是 uid —— 先反查。
        const uid = uidOfSessionId(e.sessionId)
        if (!uid) return
        const tabId = useSessions.getState().tabOf(uid)
        if (tabId) activateTab(tabId)
        focusPane(uid)
      }),
    )

    return () => {
      disposed = true
      for (const c of cleanups) c()
    }
  }, [patchSession, reportError, transferProgress, activateTab, focusPane])

  /* ── 会话被移除时真正断开连接 ───────────────────
     缺陷 #2 / #9：旧版关闭标签只是把 UI 移除，SSH 连接一直挂着。
     这里统一在「会话从列表消失」时调用 disconnect，无论关闭动作
     由哪个入口触发都不会漏。                                  */
  const knownIds = useRef<Set<string>>(new Set())
  useEffect(() => {
    const current = new Set(sessions.map((s) => s.id))
    for (const id of knownIds.current) {
      if (!current.has(id)) {
        void sessionApi.disconnect(id).catch(() => {})
      }
    }
    knownIds.current = current
  }, [sessions])

  /* ── 窗口关闭：不劫持原生关闭 ─────────────────── */
  //
  // 这里**故意不注册** `onCloseRequested`。
  //
  // Tauri 的规矩是：webview 一旦监听了「关闭请求」，它就会先取消原生关闭
  // （`prevent_close`），改由前端接手 —— 前端必须自己再调一次 `destroy()`
  // 才算关掉。而 `destroy()` 是要过权限的：`core:window:default` 里**没有**
  // `allow-destroy`。所以一旦注册了这个监听，又没配相应权限，窗口就永远
  // 关不掉（点左上角红点没反应）。
  //
  // 关窗要做的清理（断开这扇窗的所有 SSH 会话）放在 Rust 侧：
  // 窗口 `Destroyed` 时统一回收 —— 不依赖前端还在不在（前端马上就死了）。

  /* ── 建立连接 ───────────────────────────────── */
  /**
   * 真正去连一次，成功返回可以直接写进 store 的会话状态。
   *
   * **凭据来源必须记下来**（`hostId` / `privateKeyPath`）——
   * 断线之后要靠它们把密码从加密凭据库里取回来；没有它们，就再也连不上。
   */
  const doConnect = useCallback(async (req: ConnectRequest) => {
    const info = await sessionApi.connect(req)
    return {
      id: info.sessionId,
      label: info.label,
      host: info.host,
      port: info.port,
      username: info.username,
      authType: info.authType,
      hostId: info.hostId,
      privateKeyPath: req.privateKeyPath,
      // 状态条要的两样：后端量的建连耗时，和连接建立的时刻。
      handshakeMs: info.handshakeMs,
      connectedAt: Date.now(),
    }
  }, [])

  const handleConnect = useCallback(
    async (req: ConnectRequest, opts?: { pending?: boolean }) => {
      // 从主机列表点进来时，先把「正在连接」摆出来：完整走一遍 SSH 握手
      // 要小半秒，没有占位会话的话界面看起来就是没反应（缺陷 #22）。
      const pendingId = opts?.pending ? `pending-${++pendingSeq}` : null
      let pendingUid: string | undefined
      if (pendingId) {
        pendingUid = beginSession({
          id: pendingId,
          label: req.label || `${req.username}@${req.host}`,
          host: req.host,
          port: req.port ?? 22,
          username: req.username,
          authType: req.authType,
        })
        // 标签要跟着占位会话一起出现 —— 不然焦点无处安放。
        openTab(pendingUid, req.label || `${req.username}@${req.host}`)
      }
      try {
        const next = await doConnect(req)
        if (pendingId && pendingUid) {
          // 换成后端的真实会话：标签页原地替换，不闪。
          replaceSession(pendingId, { ...next, status: 'connected' })
        } else {
          const uid = beginSession(next)
          openTab(uid, next.label)
          patchSession(next.id, { status: 'connected' })
        }
        setDialogOpen(false)
        setEditingHost(null)
        push({ kind: 'success', title: '已连接', message: next.label })
        // 保存主机后刷新左侧列表（Rust 侧已经落盘）。
        if (req.save) {
          void loadHosts().catch(() => {})
        }
      } catch (e) {
        // 连不上就把占位会话收掉，错误照旧用提示条报给用户。
        if (pendingUid) closePane(pendingUid)
        reportError('连接失败', e as never)
        throw e
      }
    },
    [
      beginSession,
      patchSession,
      replaceSession,
      openTab,
      closePane,
      push,
      reportError,
      loadHosts,
      doConnect,
    ],
  )

  /* ── 重新连接 ─────────────────────────────────── */
  /**
   * 手动重连：用户点「重新连接」按钮时走这里。
   *
   * **原地重连** —— 标签页不新建、不挪位置，成功后把会话换成新的
   * （后端每次连接都会发新的 session id）。
   */
  const handleReconnect = useCallback(
    async (sessionId: string) => {
      const current = useSessions.getState().sessions.find((s) => s.id === sessionId)
      if (!current) return
      // 已经在重连了就别再发一次 —— 连点两下「重新连接」不该开两条连接。
      if (reconnectingRef.current.has(sessionId)) return
      reconnectingRef.current.add(sessionId)
      patchSession(sessionId, { status: 'reconnecting', error: undefined, attempt: 1 })
      try {
        const next = await doConnect(buildReconnectRequest(current))
        replaceSession(sessionId, { ...next, status: 'connected' })
        push({ kind: 'success', title: '已重新连接', message: next.label })
      } catch (e) {
        patchSession(sessionId, { status: 'disconnected', error: toAppError(e) })
        reportError('重新连接失败', e as never)
      } finally {
        reconnectingRef.current.delete(sessionId)
      }
    },
    [doConnect, patchSession, replaceSession, push, reportError],
  )

  /**
   * 自动重连：连接**意外**断掉时自己接回去。
   *
   * 用户主动点的「断开连接」不算 —— 那种断开就该老老实实断着，
   * 否则用户会发现「我明明断开了，它又连回来了」。
   */
  const autoReconnect = useCallback(
    async (sessionId: string) => {
      // 同一条断开事件可能被送到好几次 —— 只允许一条重连循环。
      if (reconnectingRef.current.has(sessionId)) return
      reconnectingRef.current.add(sessionId)
      // 最后一次失败的原因 —— 全都试完了就把它摆到界面上。
      let lastError: AppErrorPayload | undefined
      try {
        for (let i = 0; i < RECONNECT_DELAYS.length; i++) {
          const before = useSessions.getState().sessions.find((s) => s.id === sessionId)
          if (!before) return
          patchSession(sessionId, {
            status: 'reconnecting',
            error: undefined,
            attempt: i + 1,
          })
          if (RECONNECT_DELAYS[i] > 0) await sleep(RECONNECT_DELAYS[i])
          // 等退避的这段时间里，用户可能已经把标签关了。
          const current = useSessions.getState().sessions.find((s) => s.id === sessionId)
          if (!current) return
          try {
            const next = await doConnect(buildReconnectRequest(current))
            replaceSession(sessionId, { ...next, status: 'connected' })
            push({ kind: 'success', title: '已重新连接', message: next.label })
            return
          } catch (e) {
            // 这一次没成，退避后再试。
            lastError = toAppError(e)
          }
        }
        // 都试过了还是不行 —— 停下来，让用户自己决定要不要继续。
        patchSession(sessionId, {
          status: 'disconnected',
          attempt: RECONNECT_DELAYS.length,
          error: lastError,
        })
      } finally {
        reconnectingRef.current.delete(sessionId)
      }
    },
    [doConnect, patchSession, replaceSession, push],
  )

  // 转发给事件监听用（见 autoReconnectRef 的说明）。
  autoReconnectRef.current = autoReconnect

  /** 「仅保存」：只写进主机列表，不建立连接。 */
  const handleSaveOnly = useCallback(
    async (payload: HostSaveRequest) => {
      // 秘密交给凭据库，hosts.json 里只留标记 —— 前端不落盘明文。
      await saveHost(payload.host, {
        password: payload.password,
        passphrase: payload.passphrase,
      })
      setDialogOpen(false)
      setEditingHost(null)
      push({ kind: 'success', title: '已保存', message: payload.host.label })
    },
    [saveHost, push],
  )

  /** 强制为某台已保存主机新开一个会话。 */
  const openHostSession = useCallback(
    async (host: SavedHost) => {
      // 复用的主机直接连接；秘密由 Rust 从本地加密库读取，不经过前端。
      try {
        await handleConnect(
          {
            host: host.host,
            port: host.port,
            username: host.username,
            authType: host.authType,
            privateKeyPath: host.privateKeyPath,
            save: false,
            label: host.label,
            hostId: host.id,
          },
          { pending: true },
        )
      } catch {
        // 错误已经由 handleConnect 报过了。
      }
    },
    [handleConnect],
  )

  /** 切到该主机已有的会话（没有就不切）。 */
  const switchToHostSession = useCallback(
    (host: SavedHost) => {
      const existing = useSessions
        .getState()
        .findByTarget(host.host, host.port, host.username)
      if (existing) focusPane(existing.uid)
    },
    [focusPane],
  )

  /**
   * 双击主机：在**当前窗口**里激活这台机器。
   *
   * 已经开着就切到那个标签页（双击不该开出两个重复的会话），
   * 没开着才新连一个。
   */
  const handleActivateHost = useCallback(
    async (host: SavedHost) => {
      const existing = useSessions
        .getState()
        .findByTarget(host.host, host.port, host.username)
      if (existing) {
        focusPane(existing.uid)
        return
      }
      await openHostSession(host)
    },
    [openHostSession, focusPane],
  )

  /**
   * 把这台机器开到一个**独立窗口**里。
   *
   * 从主机右键菜单触发。已经开着就别再开一扇 —— Rust 侧知道那扇窗在哪，
   * 直接把它叫到前面；开着好几扇就挑一扇（「切换到其中一个」）。
   */
  const handleOpenInWindow = useCallback(
    async (host: SavedHost) => {
      try {
        const result = await windowApi.openInWindow({
          hostId: host.id,
          host: host.host,
          port: host.port,
          username: host.username,
          label: host.label,
        })
        if (result.action === 'switch' && result.sessionId) {
          // 就在当前窗口里 —— 切到那块面板就行。
          const uid = uidOfSessionId(result.sessionId)
          if (uid) {
            const tabId = useSessions.getState().tabOf(uid)
            if (tabId) activateTab(tabId)
            focusPane(uid)
          }
        } else if (result.action === 'focused') {
          push({
            kind: 'info',
            title: '已定位',
            message: `${host.label} 已经在另一个窗口开着`,
          })
        } else {
          push({ kind: 'success', title: '已在新窗口打开', message: host.label })
        }
      } catch (e) {
        reportError('打开新窗口失败', e as never)
      }
    },
    [activateTab, focusPane, push, reportError],
  )

  /* ── 本机终端 ───────────────────────────────── */
  /**
   * 拉起本机的终端程序。
   *
   * 失败时用统一的错误提示报出来 —— Rust 侧给的消息已经是人话了
   * （「没能打开本机终端」），这里只负责把它送到用户眼前。
   */
  const openLocalTerminal = useCallback(async () => {
    try {
      await localApi.openTerminal()
    } catch (e) {
      reportError('打开本机命令行', e as never)
    }
  }, [reportError])

  /* ── 新窗口启动：自动连上被指派的那台机器 ───────────
     双击主机开出来的新窗口靠这个连上目标 —— 参数从 Rust 侧拿，
     不经过 URL，也就没有「参数还没到就先连上了」的竞态。          */
  useEffect(() => {
    let cancelled = false
    void (async () => {
      let assignment
      try {
        assignment = await windowApi.boot()
      } catch {
        return
      }
      if (!assignment || cancelled) return
      // 主机列表可能还没加载好，先确保拿到。
      await loadHosts().catch(() => {})
      if (cancelled) return
      const pool = useHosts.getState().hosts
      const target = assignment.hostId
        ? pool.find((h) => h.id === assignment.hostId)
        : pool.find(
            (h) =>
              h.host === assignment.host &&
              h.port === assignment.port &&
              h.username === assignment.username,
          )
      if (!target) return
      await openHostSession(target)
    })()
    return () => {
      cancelled = true
    }
  }, [loadHosts, openHostSession])

  /** 克隆会话：凭据在 Rust 侧复用，前端不接触明文密码。 */
  const handleCloneSession = useCallback(
    async (sessionId: string) => {
      try {
        const src = useSessions.getState().sessions.find((s) => s.id === sessionId)
        // 沿用用户在标签栏里改过的名字
        const label = src?.label
        const info = await sessionApi.clone(sessionId, label)
        const uid = beginSession({
          id: info.sessionId,
          label: info.label,
          host: info.host,
          port: info.port,
          username: info.username,
          authType: info.authType,
          // 凭据字段要跟着走 —— `SessionInfo` 里没有它们，
          // 少了 `hostId` / `privateKeyPath`，克隆出来的会话断线后就再也重连不了。
          hostId: src?.hostId,
          privateKeyPath: src?.privateKeyPath,
        })
        patchSession(info.sessionId, { status: 'connected' })
        openTab(uid, info.label)
        push({ kind: 'success', title: '已克隆会话', message: info.label })
      } catch (e) {
        reportError('克隆会话失败', e as never)
      }
    },
    [beginSession, patchSession, openTab, push, reportError],
  )

  /* ── 关闭一块面板（确认框归这里，closePane 自己不弹）── */
  const confirmClosePane = useCallback(
    (uid: string) => {
      const s = useSessions.getState().sessionOf(uid)
      if (!s) return
      askConfirm({
        title: 'CLOSE SESSION',
        message: (
          <>
            关闭会话「<span className="confirm-target">{s.label}</span>」？
            <span className="confirm-hint">
              连接会断开，远端正在运行的进程可能受影响。
            </span>
          </>
        ),
        confirmLabel: '关闭面板',
        danger: true,
        onConfirm: () => closePane(uid),
      })
    },
    [askConfirm, closePane],
  )

  /* ── 切分：在某块面板旁边切出一块新面板 ──────────── */
  /**
   * 新面板连到哪台机器。
   *
   * - `clone` —— 当前会话的克隆（同一台机器、第二条连接）；
   * - `host` —— 已保存的**另一台**机器；
   * - `connect` —— 刚填好的新连接。
   *
   * 同屏对比两台机器，靠的就是后两种。
   */
  type PaneSource =
    | { kind: 'clone'; sessionId: string }
    | { kind: 'host'; host: SavedHost }
    | { kind: 'connect'; request: ConnectRequest }

  /**
   * 以某块面板为基准切分，新面板连到 `source` 指的那台机器。
   *
   * 新面板跑的是**一条新的 SSH 连接**。先摆出占位面板（用户马上看到东西），
   * 再异步去连 —— 连不上就把面板收掉，不留死叶子。
   */
  const openPane = useCallback(
    async (uid: string, axis: 'horizontal' | 'vertical', source: PaneSource) => {
      const store = useSessions.getState()
      const target = store.sessionOf(uid)
      if (!target) return

      /** 占位会话长什么样 —— 新面板的头部在连上之前就要显示这些。 */
      const placeholder =
        source.kind === 'clone'
          ? {
              label: `${target.label} · 副本`,
              host: target.host,
              port: target.port,
              username: target.username,
              authType: target.authType,
              hostId: target.hostId,
              privateKeyPath: target.privateKeyPath,
            }
          : source.kind === 'host'
            ? {
                label: source.host.label,
                host: source.host.host,
                port: source.host.port,
                username: source.host.username,
                authType: source.host.authType,
                hostId: source.host.id,
                privateKeyPath: source.host.privateKeyPath,
              }
            : {
                label:
                  source.request.label ||
                  `${source.request.username}@${source.request.host}`,
                host: source.request.host,
                port: source.request.port ?? 22,
                username: source.request.username,
                authType: source.request.authType,
                hostId: source.request.hostId,
                privateKeyPath: source.request.privateKeyPath,
              }

      const newUid = `split-${crypto.randomUUID()}`
      const pendingId = `pending-${++pendingSeq}`

      // 先摆出面板 —— 建连要小半秒，用户不能看着界面没反应。
      store.begin({ id: pendingId, ...placeholder }, { uid: newUid })
      store.splitPane(uid, axis, newUid)
      store.focusPane(newUid)

      try {
        const info =
          source.kind === 'clone'
            ? await sessionApi.clone(target.id, target.label)
            : await sessionApi.connect(
                source.kind === 'host'
                  ? {
                      label: source.host.label,
                      host: source.host.host,
                      port: source.host.port,
                      username: source.host.username,
                      authType: source.host.authType,
                      hostId: source.host.id,
                      privateKeyPath: source.host.privateKeyPath,
                      save: false,
                    }
                  : source.request,
              )
        // `replace` 是整体替换 —— 逐字段搬，别展开 info
        useSessions.getState().replace(pendingId, {
          id: info.sessionId,
          label: info.label,
          host: info.host,
          port: info.port,
          username: info.username,
          authType: info.authType,
          status: 'connected',
          handshakeMs: info.handshakeMs,
          // 凭据字段要补回来 —— `SessionInfo` 里没有它们，
          // 少了 `hostId` / `privateKeyPath`，新面板断线后就再也重连不了。
          hostId: placeholder.hostId,
          privateKeyPath: placeholder.privateKeyPath,
        })
      } catch (e) {
        // 失败也要走 closePane —— 直接删会话会在树上留一个死叶子
        useSessions.getState().closePane(newUid)
        reportError('切分失败', e as never)
      }
    },
    [reportError],
  )

  /* ── 切分菜单：选新面板连哪台机器 ───────────────── */
  const [splitMenu, setSplitMenu] = useState<{
    x: number
    y: number
    /** 以哪块面板为基准切。 */
    uid: string
    axis: 'horizontal' | 'vertical'
  } | null>(null)

  /**
   * 打开切分菜单。
   *
   * 位置默认落在面板标题栏的切分按钮上 —— 快捷键触发的��，
   * 就落在那块面板标题栏的右边。
   */
  const openSplitMenu = useCallback(
    (uid: string, axis: 'horizontal' | 'vertical', at?: { x: number; y: number }) => {
      let pos = at
      if (!pos) {
        const btn = document.querySelector(
          `.tab-stage.is-active .pane-slot[data-uid="${uid}"] .pane-head-btn`,
        )
        const rect = btn?.getBoundingClientRect()
        pos = rect
          ? { x: rect.left, y: rect.bottom + 4 }
          : { x: 120, y: 120 }
      }
      setSplitMenu({ x: pos.x, y: pos.y, uid, axis })
    },
    [],
  )

  /**
   * 切分菜单的条目。
   *
   * 新面板连哪台机器由这里定 —— **这才是同屏对比的关键**：
   * 左边是生产、右边是测试，两块面板各连各的。
   */
  const splitMenuItems = useMemo<ContextMenuItem[]>(() => {
    if (!splitMenu) return []
    const target = sessions.find((x) => x.uid === splitMenu.uid)
    const items: ContextMenuItem[] = []

    if (target) {
      items.push({
        id: 'clone',
        label: '当前会话（克隆）',
        icon: 'plus',
        hint: target.label,
        onSelect: () =>
          void openPane(splitMenu.uid, splitMenu.axis, {
            kind: 'clone',
            sessionId: target.id,
          }),
      })
    }

    if (items.length > 0) items.push({ id: 'sep-clone', label: '', separator: true })

    // 已保存的主机 —— 当前这块面板连的那条配置不重复列
    // （按「连接配置」比，不是按地址比：同一台机器换个端口/用户名就是另一条配置）
    const sameConfig = (h: SavedHost) =>
      !target
        ? false
        : (!!target.hostId && h.id === target.hostId) ||
          (h.host === target.host &&
            h.port === target.port &&
            h.username === target.username)
    const others = hosts.filter((h) => !sameConfig(h))
    if (others.length > 0) {
      for (const h of others) {
        items.push({
          id: `host-${h.id}`,
          label: h.label,
          icon: 'server',
          hint: `${h.username}@${h.host}:${h.port}`,
          onSelect: () =>
            void openPane(splitMenu.uid, splitMenu.axis, { kind: 'host', host: h }),
        })
      }
      items.push({ id: 'sep-hosts', label: '', separator: true })
    }

    items.push({
      id: 'new',
      label: '新建连接…',
      icon: 'terminal',
      onSelect: () => {
        // 这条连接要落在**新面板**里，不是新标签
        setPendingPane({ uid: splitMenu.uid, axis: splitMenu.axis })
        setEditingHost(null)
        setNewConnGroup(null)
        setDialogOpen(true)
      },
    })
    return items
  }, [splitMenu, sessions, hosts, openPane])

  /** 「切分并新建连接」：等连接对话框的结果，结果要放进新面板而不是新标签。 */
  const [pendingPane, setPendingPane] = useState<{
    uid: string
    axis: 'horizontal' | 'vertical'
  } | null>(null)

  /* ── 面板右键菜单 ─────────────────────────────── */
  const [menu, setMenu] = useState<{
    x: number
    y: number
    /** 面板对应会话的 uid —— 界面层的身份。 */
    uid: string
  } | null>(null)

  const menuItems = useMemo<ContextMenuItem[]>(() => {
    if (!menu) return []
    const s = sessions.find((x) => x.uid === menu.uid)
    if (!s) return []
    return [
      {
        id: 'rename',
        label: '重命名',
        icon: 'edit',
        onSelect: () => setRenamingTarget({ kind: 'pane', id: s.uid }),
      },
      {
        id: 'clone',
        label: '克隆为新面板',
        icon: 'plus',
        onSelect: () =>
          void openPane(s.uid, 'horizontal', { kind: 'clone', sessionId: s.id }),
      },
      {
        id: 'split-h',
        label: '水平切分（左右）…',
        icon: 'split-h',
        onSelect: () => openSplitMenu(s.uid, 'horizontal'),
      },
      {
        id: 'split-v',
        label: '垂直切分（上下）…',
        icon: 'split-v',
        onSelect: () => openSplitMenu(s.uid, 'vertical'),
      },
      {
        id: 'disconnect',
        label: '断开连接',
        icon: 'refresh',
        onSelect: () => {
          // 记一笔：这是用户主动断的，别自动重连。
          userClosedRef.current.add(s.id)
          void sessionApi.disconnect(s.id).catch(() => {})
          patchSession(s.id, { status: 'disconnected' })
        },
      },
      {
        id: 'close',
        label: '关闭面板',
        icon: 'x',
        danger: true,
        onSelect: () => confirmClosePane(s.uid),
      },
    ]
  }, [menu, sessions, openSplitMenu, patchSession, confirmClosePane])

  /* ── 关闭标签（一次确认，断掉整组）──────────────── */
  const handleCloseTab = useCallback(
    (tabId: string) => {
      const store = useSessions.getState()
      const tab = store.tabs.find((t) => t.id === tabId)
      if (!tab) return
      const uids = store.closeTab(tabId)
      if (uids.length === 0) return
      askConfirm({
        title: 'CLOSE TAB',
        message: (
          <>
            关闭标签「<span className="confirm-target">{tab.title}</span>」？
            <span className="confirm-hint">
              {uids.length === 1
                ? '里面的 1 条连接会断开，远端正在运行的进程可能受影响。'
                : `里面的 ${uids.length} 条连接会一并断开，远端正在运行的进程可能受影响。`}
            </span>
          </>
        ),
        confirmLabel: '关闭标签',
        danger: true,
        onConfirm: () => {
          // 一次确认，逐个关 —— `closePane` 自己不再弹框。
          for (const uid of uids) store.closePane(uid)
        },
      })
    },
    [askConfirm],
  )

  /* ── 标签右键菜单 ─────────────────────────────── */
  const [tabMenu, setTabMenu] = useState<{
    x: number
    y: number
    tabId: string
  } | null>(null)

  const tabMenuItems = useMemo<ContextMenuItem[]>(() => {
    if (!tabMenu) return []
    const tab = tabs.find((t) => t.id === tabMenu.tabId)
    if (!tab) return []
    // 标签级操作都落在「这个标签当前聚焦的那块面板」上。
    const focusUid = tab.focusUid ?? leaves(tab.root)[0] ?? null
    return [
      {
        id: 'rename-tab',
        label: '重命名标签',
        icon: 'edit',
        onSelect: () => setRenamingTarget({ kind: 'tab', id: tab.id }),
      },
      {
        id: 'clone-tab',
        label: '克隆为新标签',
        icon: 'plus',
        onSelect: () => {
          const uid = focusUid
          if (!uid) return
          const src = useSessions.getState().sessionOf(uid)
          if (!src) return
          void handleCloneSession(src.id)
        },
      },
      {
        id: 'split-h',
        label: '水平切分（左右）…',
        icon: 'split-h',
        onSelect: () => {
          if (focusUid) openSplitMenu(focusUid, 'horizontal')
        },
      },
      {
        id: 'split-v',
        label: '垂直切分（上下）…',
        icon: 'split-v',
        onSelect: () => {
          if (focusUid) openSplitMenu(focusUid, 'vertical')
        },
      },
      {
        id: 'close-tab',
        label: '关闭标签',
        icon: 'x',
        danger: true,
        onSelect: () => handleCloseTab(tab.id),
      },
    ]
  }, [tabMenu, tabs, handleCloneSession, openSplitMenu, handleCloseTab])


  /* ── 主机右键菜单 ───────────────────────────────── */
  const [hostMenu, setHostMenu] = useState<{
    x: number
    y: number
    hostId: string
  } | null>(null)

  /* ── 分组右键菜单 ───────────────────────────────── */
  const [groupMenu, setGroupMenu] = useState<{
    x: number
    y: number
    name: string
  } | null>(null)

  const groupMenuItems = useMemo<ContextMenuItem[]>(() => {
    if (!groupMenu) return []
    return [
      {
        id: 'connect',
        label: '新建连接',
        icon: 'plus',
        onSelect: () => {
          // 从这个分组右键进来的 —— 新建连接默认就落在这个分组。
          setNewConnGroup(groupMenu.name)
          setEditingHost(null)
          setDialogOpen(true)
        },
      },
    ]
  }, [groupMenu])

  const hostMenuItems = useMemo<ContextMenuItem[]>(() => {
    if (!hostMenu) return []
    const h = hosts.find((x) => x.id === hostMenu.hostId)
    if (!h) return []
    const existing = useSessions
      .getState()
      .findByTarget(h.host, h.port, h.username)
    const items: ContextMenuItem[] = [
      {
        id: 'open',
        label: '开启新会话',
        icon: 'plus',
        onSelect: () => void openHostSession(h),
      },
      {
        id: 'open-window',
        label: '在新窗口打开',
        icon: 'window',
        onSelect: () => void handleOpenInWindow(h),
      },
    ]
    if (existing) {
      items.push({
        id: 'switch',
        label: '切换到已有会话',
        icon: 'terminal',
        onSelect: () => switchToHostSession(h),
      })
    }
    items.push(
      {
        id: 'edit',
        label: '编辑',
        icon: 'edit',
        onSelect: () => {
          setEditingHost(h)
          setDialogOpen(true)
        },
      },
      {
        id: 'delete',
        label: '删除',
        icon: 'trash',
        danger: true,
        onSelect: () =>
          askConfirm({
            title: 'DELETE HOST',
            message: (
              <>
                删除主机「<span className="confirm-target">{h.label}</span>」？
                <span className="confirm-hint">
                  地址、用户名、凭据都会一起删掉，无法恢复。
                </span>
              </>
            ),
            confirmLabel: '删除',
            danger: true,
            onConfirm: () => void removeHost(h.id),
          }),
      },
    )
    return items
  }, [hostMenu, hosts, openHostSession, handleOpenInWindow, switchToHostSession, removeHost, askConfirm])

  /* ── 全局快捷键 ─────────────────────────────────
     切分 / 关面板 / 面板之间移焦。输入框里不响应。          */
  useHotkeys(
    useMemo(
      () => ({
        onSplit: (uid: string, axis: 'horizontal' | 'vertical') =>
          openSplitMenu(uid, axis),
        onClose: (uid: string) => confirmClosePane(uid),
      }),
      [openSplitMenu, confirmClosePane],
    ),
  )

  /* ── 面板级操作 ─────────────────────────────────
     分屏树里的每一块面板都要用它们 —— 抽成一个稳定对象，
     免得每次渲染都换引用，把整棵树都重渲染一遍。            */
  const paneHandlers = useMemo<PaneHandlers>(
    () => ({
      // 切分不是「立刻切」—— 先问新面板连哪台机器
      onSplit: (uid, axis, at) => openSplitMenu(uid, axis, at),
      onClose: (uid) => confirmClosePane(uid),
      onMenu: (uid, x, y) => setMenu({ uid, x, y }),
      onRenameStart: (uid) => setRenamingTarget({ kind: 'pane', id: uid }),
      onRenameEnd: (uid, label) => {
        setRenamingTarget(null)
        if (!label) return
        renamePane(uid, label)
      },
      onReconnect: (sessionId) => void handleReconnect(sessionId),
      // 点了哪块面板，「当前会话」就跟到哪块去
      onFocus: (uid) => focusPane(uid),
    }),
    [openSplitMenu, confirmClosePane, handleReconnect, renamePane, focusPane],
  )

  const activeSession = sessions.find((s) => s.uid === activeUid)

  return (
    <div className="app">
      <div className="titlebar" data-tauri-drag-region>
        <span className="titlebar-brand display" data-tauri-drag-region>
          SSH7
        </span>
        <div className="titlebar-actions">
          <button
            className="titlebar-btn"
            title="打开本机命令行"
            aria-label="打开本机命令行"
            onClick={() => void openLocalTerminal()}
          >
            <Icon name="terminal" size={13} />
          </button>
          <button
            className="titlebar-btn"
            title="设置"
            aria-label="设置"
            onClick={() => setSettingsOpen((v) => !v)}
          >
            <Icon name="settings" size={13} />
          </button>
        </div>
      </div>

      <div className="app-body">
        <Sidebar
          onConnect={() => {
            setEditingHost(null)
            // 从工具栏新建 —— 不指定分组，按当前选中的主机算。
            setNewConnGroup(null)
            setDialogOpen(true)
          }}
          onOpenNewSession={(host) => void openHostSession(host)}
          onActivateHost={(host) => void handleActivateHost(host)}
          onEditHost={(h) => {
            setEditingHost(h)
            setDialogOpen(true)
          }}
          onHostMenu={(host, x, y) => setHostMenu({ hostId: host.id, x, y })}
          onGroupMenu={(name, x, y) => setGroupMenu({ name, x, y })}
          askConfirm={askConfirm}
        />

        <main className="workspace">
          <SessionTabs
            onTabMenu={(tabId, x, y) => setTabMenu({ tabId, x, y })}
            onRenameStart={(tabId) => setRenamingTarget({ kind: 'tab', id: tabId })}
            renamingId={renamingTarget?.kind === 'tab' ? renamingTarget.id : null}
            onRenameEnd={(tabId, label) => {
              setRenamingTarget(null)
              if (!label) return
              renameTab(tabId, label)
            }}
            onCloseTab={(tabId) => handleCloseTab(tabId)}
          />

          <div className="stage">
            {tabs.length === 0 ? (
              <EmptyState
                hostCount={hosts.length}
                onConnect={() => {
                  setEditingHost(null)
                  setDialogOpen(true)
                }}
              />
            ) : (
              tabs.map((tab) => (
                <div
                  key={tab.id}
                  className={`tab-stage${tab.id === activeTabId ? ' is-active' : ''}`}
                  // visibility 而不是 display —— 前者保留布局尺寸，
                  // 终端不会塌成 0×0，屏幕内容也保住。
                  style={{ visibility: tab.id === activeTabId ? 'visible' : 'hidden' }}
                >
                  <SplitStage tabId={tab.id} handlers={paneHandlers} />
                </div>
              ))
            )}
          </div>

          <StatusBar />
        </main>

        {filePanelOpen && activeSession && activeSession.status === 'connected' && (
          <FilePanel
            key={activeSession.id}
            sessionId={activeSession.id}
            onClose={() => setFilePanel(false)}
            askConfirm={askConfirm}
          />
        )}
      </div>

      {dialogOpen && (
        <ConnectDialog
          // key 变了就重新挂载 —— 表单初值（尤其是默认分组）重新算一遍，
          // 不会把用户已经打过字的字段冲掉。
          // 新建时把分组也算进 key：从不同分组右键进来，落地分组才不一样。
          key={editingHost?.id ?? `new-${newConnGroup ?? ''}`}
          editHost={editingHost}
          initialGroup={newConnGroup ?? undefined}
          onSubmit={async (req) => {
            // 「切分并新建连接」：连上的会话要放进**那块新面板**，不是新标签
            if (pendingPane) {
              const { uid, axis } = pendingPane
              setPendingPane(null)
              setDialogOpen(false)
              await openPane(uid, axis, { kind: 'connect', request: req })
              return
            }
            await handleConnect(req)
          }}
          onSaveOnly={handleSaveOnly}
          onClose={() => {
            setDialogOpen(false)
            setEditingHost(null)
            setNewConnGroup(null)
          }}
        />
      )}

      {splitMenu && splitMenuItems.length > 0 && (
        <ContextMenu
          x={splitMenu.x}
          y={splitMenu.y}
          items={splitMenuItems}
          onClose={() => setSplitMenu(null)}
        />
      )}

      {tabMenu && tabMenuItems.length > 0 && (
        <ContextMenu
          x={tabMenu.x}
          y={tabMenu.y}
          items={tabMenuItems}
          onClose={() => setTabMenu(null)}
        />
      )}

      {menu && menuItems.length > 0 && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={menuItems}
          onClose={() => setMenu(null)}
        />
      )}

      {hostMenu && hostMenuItems.length > 0 && (
        <ContextMenu
          x={hostMenu.x}
          y={hostMenu.y}
          items={hostMenuItems}
          onClose={() => setHostMenu(null)}
        />
      )}

      {groupMenu && groupMenuItems.length > 0 && (
        <ContextMenu
          x={groupMenu.x}
          y={groupMenu.y}
          items={groupMenuItems}
          onClose={() => setGroupMenu(null)}
        />
      )}

      {settingsOpen && (
        <SettingsPanel onClose={() => setSettingsOpen(false)} askConfirm={askConfirm} />
      )}

      <ConfirmDialog spec={confirm} onClose={() => setConfirm(null)} />

      <Toasts />
    </div>
  )
}
