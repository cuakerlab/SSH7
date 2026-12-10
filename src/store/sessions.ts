import { create } from 'zustand'

import type { AppErrorPayload, AuthType, ConnectRequest } from '../api/types'
import type { PaneNode, SplitAxis } from '../lib/splitTree'
import {
  leaves,
  removeLeaf,
  setRatio as setNodeRatio,
  splitLeaf,
} from '../lib/splitTree'

/** 一次 SSH 会话在前端的状态。 */
export interface SessionState {
  /**
   * 稳定标识 —— **不随重连改变**。
   *
   * 后端每次连接都会发一个新的 session id，重连时也就换了一个。React 的
   * `key` 用它的话，终端组件会被整个重建，屏幕内容全丢。所以另给一个
   * 永远不变的 `uid`：终端靠它保持存活，重连时只是换了个数据源。
   *
   * 它同时也是**分屏树里的身份** —— 树里存的是 uid，不是后端 session id。
   */
  uid: string
  /** 与 Rust 侧 `SessionInfo.sessionId` 一致 */
  id: string
  label: string
  host: string
  port: number
  username: string
  /** 本次使用的认证方式，用于「重试」时复用正确的凭据来源 */
  authType: AuthType
  status: 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'failed'
  /** 远端当前工作目录，由 OSC 7 跟踪得到 */
  cwd?: string
  /** 连接失败或中途出错时的结构化错误 */
  error?: AppErrorPayload
  /**
   * 这台主机在凭据库里的 id。
   *
   * **重连能不能成功，全看它** —— 后端拿不到 `hostId` 就没法从加密凭据库
   * 里取回密码（`resolve_credential`），少了它重连必然认证失败。
   */
  hostId?: string
  /** 私钥路径 —— 私钥认证的主机重连时靠它。 */
  privateKeyPath?: string
  /** 自动重连已经尝试了几次（用于界面上的「第 N 次尝试」）。 */
  attempt?: number
  /** 终端的列数与行数 —— 状态条上显示「120×32」。 */
  cols?: number
  rows?: number
  /** 建连耗时（毫秒）—— 后端量的「TCP + 握手 + 认证」。 */
  handshakeMs?: number
  /** 连接建立的时刻（epoch 毫秒）—— 用来算「已连 12:34」。 */
  connectedAt?: number
}

/**
 * 一个标签 = 一组会话的分屏布局。
 *
 * 标签不再等于「一条连接」—— 它是一棵**分屏树**：叶子是会话，
 * 分裂节点是一次切分（方向 + 比例）。
 */
export interface TabLayout {
  /** 标签 id */
  id: string
  /** 标签标题 —— 独立于会话名（双击标签改的是它） */
  title: string
  /** 组内的分屏树 */
  root: PaneNode
  /** 组内焦点所在的面板（会话 uid） */
  focusUid: string | null
}

/**
 * 自动重连的退避表（毫秒）。
 *
 * 第 1 次立刻试（多半是网络抖一下），第 2、3 次各等一会儿再试 ——
 * 服务器重启要时间，等太久也没意义。
 */
export const RECONNECT_DELAYS = [0, 1200, 3000] as const

/**
 * 构造「重新连接」用的请求。
 *
 * **必须带上 `hostId` 和 `privateKeyPath`**：
 *
 * - 少了 `hostId` → 后端没法从加密凭据库取回密码 → `AuthFailed`；
 * - 少了 `privateKeyPath` → 私钥认证的主机连私钥都找不到 → `InvalidInput`。
 *
 * 旧的「重试」按钮两个都没带，所以**每次重连都是失败的**（缺陷 #43）。
 */
export function buildReconnectRequest(s: Omit<SessionState, 'uid'>): ConnectRequest {
  return {
    label: s.label,
    host: s.host,
    port: s.port,
    username: s.username,
    authType: s.authType,
    hostId: s.hostId,
    privateKeyPath: s.privateKeyPath,
    // 重连不重新保存主机 —— 它已经在列表里了。
    save: false,
  }
}

interface SessionsStore {
  sessions: SessionState[]
  /** 所有标签（每组是一个分屏布局） */
  tabs: TabLayout[]
  /** 当前显示的标签 */
  activeTabId: string | null
  /** 当前获得键盘焦点的面板（会话 uid）—— 全窗口唯一 */
  activeUid: string | null

  /**
   * 新建一个「连接中」的占位会话。
   *
   * 返回该会话的 `uid` —— 调用方要拿它去建树。
   * `opts.uid` 可以指定 uid（切分时要先把面板摆出来）。
   */
  begin: (s: Omit<SessionState, 'status' | 'uid'>, opts?: { uid?: string }) => string
  patch: (id: string, patch: Partial<SessionState>) => void
  /**
   * 用真实会话替换占位会话（连接建立后调用）。
   *
   * **`uid` 保持不变** —— 它是终端组件的存活依据，重连时不能换。
   *
   * **它是整体替换**：除 `uid` 外所有字段都以 `next` 为准，
   * 没写进去的字段会丢（`SessionInfo` 里就没有 `privateKeyPath`）。
   */
  replace: (oldId: string, next: Omit<SessionState, 'uid'>) => void

  /**
   * 建一个只有单叶子的标签，并激活它。
   *
   * **建标签的唯一入口** —— `begin` 只管连接。
   */
  openTab: (uid: string, title: string) => string
  /** 切标签，并把焦点恢复到该标签上次聚焦的面板 */
  activateTab: (tabId: string) => void
  /** 改标签标题（不动会话） */
  renameTab: (tabId: string, title: string) => void
  /** 改某个面板里**会话**的名字 */
  renamePane: (uid: string, label: string) => void
  /**
   * 关掉整组。
   *
   * 只**返回**该组所有会话的 uid —— 由上层确认后逐个走 `closePane`。
   * 这样关闭标签是**一次**确认框，而不是每块面板一个。
   */
  closeTab: (tabId: string) => string[]
  /** 以 `uid` 为基准切分出新面板 */
  splitPane: (uid: string, axis: SplitAxis, newUid: string) => void
  /**
   * 关掉一个面板：摘叶子 + 折叠 + 焦点转移 + 移除会话。
   *
   * **唯一的会话移除入口** —— 所有「关掉会话」的地方都得走这里，
   * 否则树上会残留一个指向死会话的叶子。
   *
   * **自己不弹确认框** —— 确认框归调用方（否则关闭标签会弹 N 次）。
   */
  closePane: (uid: string) => void
  /** 聚焦某个面板：置 `activeUid` 与所属标签的 `focusUid`，并激活所在标签 */
  focusPane: (uid: string) => void
  /** 把标签挪到新位置（标签栏拖动排序） */
  moveTab: (tabId: string, toIndex: number) => void
  /** 拖拽分隔线回写比例（`path` 指向分裂节点，见 splitTree 的路径约定） */
  setRatio: (tabId: string, path: number[], ratio: number) => void
  /** 反查某个面板所在的标签 */
  tabOf: (uid: string) => string | undefined
  /** 反查某个面板对应的会话 */
  sessionOf: (uid: string) => SessionState | undefined
  /** 当前获得焦点的会话 */
  active: () => SessionState | undefined
  /**
   * 查找已经存在（或正在建立的）同一目标主机会话。
   * 用于「点击已保存主机时不再重复开新会话」。
   */
  findByTarget: (host: string, port: number, username: string) => SessionState | undefined
}

export const useSessions = create<SessionsStore>((set, get) => ({
  sessions: [],
  tabs: [],
  activeTabId: null,
  activeUid: null,

  /**
   * 新建一个「连接中」的占位会话。
   *
   * **只管连接**：不建标签、不碰焦点 —— 标签由 `openTab` 建。
   */
  begin: (s, opts) => {
    const uid = opts?.uid ?? crypto.randomUUID()
    set((prev) => ({
      sessions: [...prev.sessions, { ...s, uid, status: 'connecting' }],
    }))
    return uid
  },

  patch: (id, patch) =>
    set((prev) => ({
      sessions: prev.sessions.map((s) => (s.id === id ? { ...s, ...patch } : s)),
    })),

  /**
   * 用真实会话替换占位会话。
   *
   * 连接建立之前先摆一个「正在连接」的占位会话（用户马上有反馈），
   * 拿到后端给的真实 session id 之后再换过去 —— 标签页不闪。
   *
   * `uid` 沿用原来的 —— 它是终端组件的存活依据，重连时不能换，
   * 否则终端会被重建，屏幕上的内容全丢。分屏树引用的是 uid，所以树也不用动。
   */
  replace: (oldId, next) =>
    set((prev) => {
      const idx = prev.sessions.findIndex((s) => s.id === oldId)
      if (idx < 0) return prev
      const sessions = [...prev.sessions]
      // `uid` 沿用原来的 —— 它是终端组件的存活依据，重连时不能换，
      // 否则终端会被重建，屏幕上的内容全丢。
      sessions[idx] = { ...next, uid: sessions[idx].uid }
      return { sessions }
    }),

  /**
   * 建标签 —— 组里只有一块面板。
   *
   * 焦点交给 `focusPane` 去置（只有它能写 `focusUid`），
   * 所以这里先把 `focusUid` 留空。
   */
  openTab: (uid, title) => {
    const id = crypto.randomUUID()
    set((prev) => ({
      tabs: [
        ...prev.tabs,
        { id, title, root: { kind: 'leaf', uid }, focusUid: null },
      ],
    }))
    get().focusPane(uid)
    return id
  },

  activateTab: (tabId) =>
    set((prev) => {
      const tab = prev.tabs.find((t) => t.id === tabId)
      if (!tab) return prev
      const uid = tab.focusUid ?? leaves(tab.root)[0] ?? null
      return { activeTabId: tabId, activeUid: uid }
    }),

  renameTab: (tabId, title) =>
    set((prev) => ({
      tabs: prev.tabs.map((t) => (t.id === tabId ? { ...t, title } : t)),
    })),

  renamePane: (uid, label) =>
    set((prev) => ({
      sessions: prev.sessions.map((s) => (s.uid === uid ? { ...s, label } : s)),
    })),

  /** 关掉整组 —— 只报出该组有哪些会话，由上层逐个 `closePane`。 */
  closeTab: (tabId) => {
    const tab = get().tabs.find((t) => t.id === tabId)
    return tab ? leaves(tab.root) : []
  },

  /** 以 `uid` 为基准切分出新面板（比例默认对半）。 */
  splitPane: (uid, axis, newUid) =>
    set((prev) => ({
      tabs: prev.tabs.map((t) =>
        leaves(t.root).includes(uid)
          ? { ...t, root: splitLeaf(t.root, uid, axis, newUid) }
          : t,
      ),
    })),

  /**
   * 关掉一块面板。
   *
   * 顺序很重要：先算好**移除前**的叶子顺序 —— 焦点要落到原来排在
   * 被关掉那块**后面**的那一块；没有就取前面那块。
   */
  closePane: (uid) =>
    set((prev) => {
      const tabIndex = prev.tabs.findIndex((t) => leaves(t.root).includes(uid))
      const tab = tabIndex >= 0 ? prev.tabs[tabIndex] : undefined
      const order = tab ? leaves(tab.root) : []
      const idx = order.indexOf(uid)
      const nextRoot = tab ? removeLeaf(tab.root, uid) : null
      const tabs = [...prev.tabs]

      if (tab && nextRoot) {
        const survivors = leaves(nextRoot)
        /**
         * 焦点该落到谁身上：
         *
         * - **关掉的不是焦点** → 焦点不动（原来在哪儿还在哪儿）；
         * - **关掉的正是焦点** → 原来排在它后面那块；没有就取前面那块。
         *
         * 少了第一条就会出怪事：焦点在 A、关掉 C，标签却把焦点记成了 B ——
         * 切走再切回来，落在的却是 B 而不是 A。
         */
        const remembered = tab.focusUid
        const candidate = order[idx + 1] ?? order[idx - 1]
        const focusUid =
          remembered && remembered !== uid && survivors.includes(remembered)
            ? remembered
            : candidate && survivors.includes(candidate)
              ? candidate
              : (survivors[0] ?? null)

        tabs[tabIndex] = { ...tab, root: nextRoot, focusUid }
        return {
          tabs,
          sessions: prev.sessions.filter((s) => s.uid !== uid),
          activeUid: prev.activeUid === uid ? focusUid : prev.activeUid,
        }
      }

      if (tab && !nextRoot) {
        // 组空了 → 标签删掉
        tabs.splice(tabIndex, 1)
        const sessions = prev.sessions.filter((s) => s.uid !== uid)
        // 只有关掉的**正是当前标签**，焦点才要重新找 ——
        // 关掉一个后台标签不该把人从正在用的标签里踢走。
        if (tab.id !== prev.activeTabId) return { tabs, sessions }
        const fallback = tabs[Math.min(tabIndex, tabs.length - 1)]
        return {
          tabs,
          sessions,
          activeTabId: fallback?.id ?? null,
          activeUid: fallback
            ? (fallback.focusUid ?? leaves(fallback.root)[0] ?? null)
            : null,
        }
      }

      // 这个会话压根不在任何标签里（比如刚建还没来得及开标签就连失败了）
      return {
        sessions: prev.sessions.filter((s) => s.uid !== uid),
        // 别让焦点指向一个已经不在的会话
        activeUid: prev.activeUid === uid ? null : prev.activeUid,
      }
    }),

  /** 聚焦某个面板 —— 同时置全局焦点与该标签记住的焦点。 */
  focusPane: (uid) =>
    set((prev) => {
      const tabIndex = prev.tabs.findIndex((t) => leaves(t.root).includes(uid))
      if (tabIndex < 0) return prev
      const tab = prev.tabs[tabIndex]
      // 已经是焦点了就别动 —— 点终端会触发 focusin，
      // 每次都重建一遍 tabs 会白渲染一整棵分屏树。
      if (prev.activeUid === uid && prev.activeTabId === tab.id && tab.focusUid === uid) {
        return prev
      }
      const tabs = [...prev.tabs]
      tabs[tabIndex] = { ...tabs[tabIndex], focusUid: uid }
      return { tabs, activeTabId: tabs[tabIndex].id, activeUid: uid }
    }),

  /** 拖动排序：把标签挪到 `toIndex` 这个最终位置。 */
  moveTab: (tabId, toIndex) =>
    set((prev) => {
      const from = prev.tabs.findIndex((t) => t.id === tabId)
      if (from < 0) return prev
      const tabs = [...prev.tabs]
      const [item] = tabs.splice(from, 1)
      // 先摘出来再插入，`toIndex` 就是它最终落在哪。
      const idx = Math.max(0, Math.min(toIndex, tabs.length))
      tabs.splice(idx, 0, item)
      return { tabs }
    }),

  /** 拖拽分隔线回写比例。`path` 指向分裂节点本身。 */
  setRatio: (tabId, path, ratio) =>
    set((prev) => ({
      tabs: prev.tabs.map((t) =>
        t.id === tabId ? { ...t, root: setNodeRatio(t.root, path, ratio) } : t,
      ),
    })),

  tabOf: (uid) => get().tabs.find((t) => leaves(t.root).includes(uid))?.id,

  sessionOf: (uid) => get().sessions.find((s) => s.uid === uid),

  active: () => get().sessions.find((s) => s.uid === get().activeUid),

  findByTarget: (host, port, username) =>
    get().sessions.find(
      (s) =>
        s.host === host &&
        s.port === port &&
        s.username === username &&
        s.status !== 'disconnected' &&
        s.status !== 'failed',
    ),
}))
