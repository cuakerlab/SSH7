import { useCallback, useEffect, useRef, useState } from 'react'
import { Terminal as XTerm } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import '@xterm/xterm/css/xterm.css'

import { events, sessionApi, sftpApi } from '../api/bridge'
import { useDropZone } from '../hooks/useDropZone'
import { createThrottle } from '../lib/resizeThrottle'
import { useSettings } from '../store/settings'
import { useSessions } from '../store/sessions'
import { transfersFor, useTransfers } from '../store/transfers'
import { useUi } from '../store/ui'

import { Icon } from './Icons'

interface Props {
  sessionId: string
  active: boolean
  /** 远端当前目录，用于拖拽上传的默认目标 */
  cwd?: string
  /**
   * 终端获得焦点时通知外面。
   *
   * 点了这块面板的终端，就得让「当前会话」也跟着换 ——
   * 否则字打进了 B，状态条、文件面板、快捷键却还作用在 A 上。
   */
  onFocus?: () => void
}

/** 尺寸上报的节流窗口（毫秒）。 */
const RESIZE_THROTTLE_MS = 80

/** 与设计令牌一致的 xterm 主题。 */
const THEME = {
  background: '#0b0b0e',
  foreground: '#f2efe6',
  cursor: '#f70121',
  cursorAccent: '#0b0b0e',
  selectionBackground: 'rgba(247, 1, 33, 0.28)',
  black: '#101014',
  red: '#f70121',
  green: '#3dd68c',
  yellow: '#e8b931',
  blue: '#5b8dee',
  magenta: '#c77dff',
  cyan: '#4fd6d2',
  white: '#f2efe6',
  brightBlack: '#5f5c56',
  brightRed: '#ff2440',
  brightGreen: '#6ee7a8',
  brightYellow: '#ffd75e',
  brightBlue: '#8bb0ff',
  brightMagenta: '#ddaaff',
  brightCyan: '#8ef0ec',
  brightWhite: '#ffffff',
}

export default function TerminalView({ sessionId, active, cwd, onFocus }: Props) {
  const mountRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<XTerm | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const cwdRef = useRef<string | undefined>(cwd)

  const [uploading, setUploading] = useState(false)
  const { ref: zoneRef, isOver, dropped } = useDropZone<HTMLDivElement>()

  const transfers = useTransfers((s) => s.transfers)
  const startTransfer = useTransfers((s) => s.start)
  const finishTransfer = useTransfers((s) => s.finish)

  // 终端字号是显示偏好，可以在会话存续期间随时改。
  const fontSize = useSettings((s) => s.terminalFontSize)

  cwdRef.current = cwd

  /**
   * 当前会话 id。
   *
   * 终端实例与 sessionId 是**解耦**的 —— 重连会换一个新的 session id，
   * 但终端本身不该重建：重建等于把断线前的屏幕内容全丢了。
   * 于是回调里要发的数据得看**最新**的 id，就靠这个 ref。
   */
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId

  /**
   * 焦点回调走 ref —— 监听器在挂载时注册，回调却可能换过，
   * 直接闭包捕获会用到旧的。
   */
  const onFocusRef = useRef(onFocus)
  onFocusRef.current = onFocus

  const patchSession = useSessions((s) => s.patch)

  /**
   * fit 之后把新尺寸写进会话状态。
   *
   * 状态条上那个「120×32」就来自这里 —— 窗口缩放、界面缩放、
   * 拖动文件面板改宽度，都会走到这儿。
   */
  const reportSize = useCallback(
    (term: XTerm, sessionId: string) => {
      patchSession(sessionId, { cols: term.cols, rows: term.rows })
    },
    [patchSession],
  )

  /* ── 终端生命周期 ─────────────────────────────
     分成两个 effect：
     - 这个只管创建终端，不看 sessionId（所以重连时不会重建）；
     - 下面那个负责绑定数据源，跟着 sessionId 走。            */
  useEffect(() => {
    const mount = mountRef.current
    if (!mount) return

    const term = new XTerm({
      theme: THEME,
      fontFamily:
        '"Geist Mono", ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace',
      // 这里读一次当前字号；后续调整由下面的 effect 负责，
      // 不把 fontSize 放进依赖里，避免重建终端丢掉回滚缓冲。
      fontSize: useSettings.getState().terminalFontSize,
      lineHeight: 1.45,
      letterSpacing: 0.2,
      cursorBlink: true,
      cursorStyle: 'bar',
      scrollback: 8000,
      smoothScrollDuration: 90,
      allowProposedApi: true,
    })

    const fit = new FitAddon()
    term.loadAddon(fit)
    term.loadAddon(new WebLinksAddon())
    term.open(mount)

    termRef.current = term
    fitRef.current = fit

    // 初次 fit：等容器拿到真实尺寸
    const raf = requestAnimationFrame(() => {
      try {
        fit.fit()
        void sessionApi.resize(sessionIdRef.current, term.cols, term.rows)
        reportSize(term, sessionIdRef.current)
      } catch {
        /* 会话可能已关闭 */
      }
    })

    // 键盘输入 → SSH（发给**当前**的会话 —— 重连后会换 id）
    const dataSub = term.onData((data) => {
      void sessionApi.write(sessionIdRef.current, data).catch(() => {})
    })

    /**
     * 终端被点到 → 当前会话跟着换。
     *
     * xterm 5.5 没有 `onFocus` 事件，用 `focusin` 冒泡代替 ——
     * 隐藏的输入框拿到焦点时会冒到容器上，点终端与程序化聚焦都算数。
     */
    const focusHandler = () => onFocusRef.current?.()
    mount.addEventListener('focusin', focusHandler)

    /**
     * 尺寸上报走节流。
     *
     * 拖分隔线时尺寸每帧都在变，逐次上报会把远端 PTY 打爆
     * （一次拖动能发几百个 `session_resize`）。
     * 尾调用保证松手那一刻的最终尺寸一定送得到 ——
     * 不然远端会停在倒数第二个尺寸上，终端内容对不齐。
     */
    const reportResize = createThrottle(() => {
      try {
        void sessionApi.resize(sessionIdRef.current, term.cols, term.rows).catch(() => {})
        reportSize(term, sessionIdRef.current)
      } catch {
        /* ignore */
      }
    }, RESIZE_THROTTLE_MS)

    // 尺寸变化
    const ro = new ResizeObserver(() => {
      try {
        fit.fit()
      } catch {
        /* ignore */
      }
      reportResize()
    })
    ro.observe(mount)

    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
      reportResize.cancel()
      dataSub.dispose()
      mount.removeEventListener('focusin', focusHandler)
      term.dispose()
      termRef.current = null
      fitRef.current = null
    }
  }, [])

  /* ── 绑定数据源：跟着 sessionId 走 ─────────────
     重连换了新的 session id，这里重新订阅、把新会话接上来 ——
     终端屏幕本身留着，用户还能看到断线前的内容。            */
  useEffect(() => {
    const term = termRef.current
    if (!term) return

    // 事件监听必须先注册，再让 Rust 补发缓存的首批输出，否则会丢首屏。
    let disposed = false
    let unlistenData: (() => void) | undefined
    let unlistenClosed: (() => void) | undefined

    void (async () => {
      try {
        unlistenData = await events.onData((e) => {
          if (e.sessionId === sessionId) term.write(e.data)
        })
        unlistenClosed = await events.onClosed((e) => {
          if (e.sessionId !== sessionId) return
          term.write('\r\n\x1b[38;2;247;1;33m[连接已断开]\x1b[0m\r\n')
        })
        if (disposed) {
          unlistenData?.()
          unlistenClosed?.()
          return
        }
        await sessionApi.attach(sessionId).catch(() => {})
        // 新会话得重新知道终端有多大。
        try {
          fitRef.current?.fit()
          void sessionApi.resize(sessionId, term.cols, term.rows)
          reportSize(term, sessionId)
        } catch {
          /* ignore */
        }
      } catch (e) {
        // 监听注册失败（比如窗口没有对应权限）会让终端**一直空白**，
        // 而用户看不出发生了什么 —— 只能看到一块黑屏。
        // 所以这里把原因直接写到终端里。
        if (disposed) return
        const msg = e instanceof Error ? e.message : String(e)
        term.write(
          `\r\n\x1b[38;2;247;1;33m[终端无法接收远端输出]\x1b[0m\r\n${msg}\r\n`,
        )
      }
    })()

    return () => {
      disposed = true
      // 组件卸载时必须解除监听，否则会像旧版一样无限累积（缺陷 #7）
      unlistenData?.()
      unlistenClosed?.()
    }
  }, [sessionId])

  /* ── 字号变化：改 xterm 字号并重新 fit ──────────
     字号变了列数与行数也会跟着变，必须重新 fit 并把新尺寸同步给远端 PTY，
     否则远端程序会按旧的行列数排版。                          */
  useEffect(() => {
    const term = termRef.current
    if (!term) return
    // 字号没变就不动：终端刚创建时渲染器还没就绪，
    // 这时候再 fit 一次会踩到 xterm 的 dimensions 空引用。
    if (term.options.fontSize === fontSize) return
    term.options.fontSize = fontSize
    try {
      fitRef.current?.fit()
      void sessionApi.resize(sessionId, term.cols, term.rows)
      reportSize(term, sessionId)
    } catch {
      /* 会话可能已关闭 */
    }
  }, [fontSize, sessionId, reportSize])

  /* ── 标签激活时重新 fit + 聚焦 ─────────────── */
  /* 改标签名的时候不能抢焦点：xterm 一聚焦，改名输入框就失焦，
     用户打的字全跑到终端里去了。改名结束后再把焦点还回终端。 */
  const renamingTarget = useUi((s) => s.renamingTarget)
  useEffect(() => {
    if (!active) return
    if (renamingTarget) return
    const t = window.setTimeout(() => {
      try {
        fitRef.current?.fit()
        if (termRef.current) {
          void sessionApi.resize(sessionId, termRef.current.cols, termRef.current.rows)
          reportSize(termRef.current, sessionId)
          termRef.current.focus()
        }
      } catch {
        /* ignore */
      }
    }, 50)
    return () => window.clearTimeout(t)
  }, [active, sessionId, renamingTarget, reportSize])

  /* ── 拖拽上传 ─────────────────────────────────
     只在「松手」时触发：拖动过程中只是显示提示层。 */
  const consumedRef = useRef<number>(-1)

  useEffect(() => {
    if (!dropped || dropped.paths.length === 0) return
    // 同一次拖放只消费一次。
    if (consumedRef.current === dropped.seq) return
    consumedRef.current = dropped.seq

    void (async () => {
      setUploading(true)
      // 没有 OSC 7 目录信息时退回远端用户主目录（`.`）。
      const target = cwdRef.current && cwdRef.current !== '~' ? cwdRef.current : '.'
      for (const localPath of dropped.paths) {
        const name = localPath.split(/[\\/]/).pop() || localPath
        const transferId = crypto.randomUUID()
        startTransfer({
          id: transferId,
          sessionId,
          fileName: name,
          transferred: 0,
          total: 0,
          direction: 'upload',
          // 从终端发起的上传，提示只显示在终端里 —— 文件面板不再重复一份。
          origin: 'terminal',
        })
        try {
          // 后端会自动判断是文件还是目录，目录会递归上传。
          await sftpApi.upload(sessionId, localPath, target, transferId)
          finishTransfer(transferId)
          termRef.current?.write(
            `\x1b[38;2;61;214;140m✓ 上传完成\x1b[0m ${name} → ${target}\r\n`,
          )
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e)
          finishTransfer(transferId, msg)
          termRef.current?.write(
            `\x1b[38;2;247;1;33m✗ 上传失败\x1b[0m ${name}: ${msg}\r\n`,
          )
        }
      }
      setUploading(false)
    })()
  }, [dropped, sessionId, startTransfer, finishTransfer])

  const sessionTransfers = transfersFor(transfers, sessionId, 'terminal')

  return (
    <div className="terminal-wrap" ref={(el) => { zoneRef.current = el }}>
      <div className="terminal-mount" ref={mountRef} />

      {isOver && (
        <div className="drop-overlay">
          <div className="drop-overlay-inner">
            <Icon name="upload" size={26} />
            <div className="drop-overlay-title">松开即可上传</div>
            <div className="drop-overlay-sub">
              目标目录：<code>{cwd ?? '远端默认目录'}</code>
            </div>
          </div>
        </div>
      )}

      {uploading && !isOver && (
        <div className="terminal-uploading">
          <span className="spinner" /> 正在上传…
        </div>
      )}

      {sessionTransfers.length > 0 && (
        <div className="transfer-stack">
          <div className="meta transfer-stack-head">TRANSFER</div>
          {sessionTransfers.map((t) => (
            <div className="transfer-item" key={t.id}>
              <div className="transfer-row">
                <Icon
                  name={t.direction === 'upload' ? 'upload' : 'download'}
                  size={11}
                  className="transfer-icon"
                />
                <span className="transfer-name">{t.fileName}</span>
                <span
                  className={`transfer-pct${
                    t.status === 'error' ? ' is-error' : t.status === 'done' ? ' is-done' : ''
                  }`}
                >
                  {t.status === 'error' ? '失败' : t.status === 'done' ? '完成' : `${t.percent}%`}
                </span>
              </div>
              <div className="transfer-bar">
                <div
                  className={`transfer-bar-fill${
                    t.status === 'error' ? ' is-error' : t.status === 'done' ? ' is-done' : ''
                  }`}
                  style={{ width: `${t.percent}%` }}
                />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
