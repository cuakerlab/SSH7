import { create } from 'zustand'

/**
 * 传输是从哪儿发起的。
 *
 * 进度提示**只显示在发起它的那一侧**：面板里发起的就只显示在文件面板，
 * 拖到终端里的就只显示在终端。
 *
 * 不分来源的话，同一次传输会在终端和文件面板各出现一张卡片 ——
 * 同一件事说两遍，纯噪音。
 */
export type TransferOrigin = 'panel' | 'terminal'

/** 一个进行中的文件传输。 */
export interface Transfer {
  /** 由 Rust 端生成，唯一标识一次传输（缺陷 #6：不再用文件名做标识） */
  id: string
  sessionId: string
  fileName: string
  transferred: number
  total: number
  /** 0..100 */
  percent: number
  direction: 'upload' | 'download'
  /** 从哪儿发起的 —— 决定这条提示显示在终端还是文件面板。 */
  origin: TransferOrigin
  status: 'active' | 'done' | 'error'
  error?: string
  /** 平滑后的传输速度（字节/秒）。第一次事件没有参照点，暂缺。 */
  bytesPerSec?: number
  /** 算速度用的样本 —— 界面不显示。 */
  sample?: SpeedSample
}

/**
 * 取某个会话里、某一边该显示的传输。
 *
 * 「谁显示什么」只在这里定义一次 —— 终端和文件面板各调各的，
 * 免得两边各写一套过滤规则，又写出两套不一样的来。
 */
export function transfersFor(
  transfers: Transfer[],
  sessionId: string,
  origin: TransferOrigin,
): Transfer[] {
  return transfers.filter((t) => t.sessionId === sessionId && t.origin === origin)
}

/**
 * 传输成功后，条目停留多久就自动消失（ms）。
 *
 * 进度条只是「知会一声」—— 传完了还一直占着屏幕角落，是噪音。
 * 失败的**不自动收**：用户得看得见错误消息。
 */
export const TRANSFER_DONE_TTL = 3000

/**
 * 一次速度采样。
 *
 * 传输事件只带 `transferred/total/percent`，速度得自己算 ——
 * 靠「这一段传了多少字节」除以「这一段花了多久」。
 */
export interface SpeedSample {
  /** 上一次采样时刻（epoch 毫秒） */
  at: number
  /** 上一次累计字节数 */
  bytes: number
  /** 平滑后的速度（字节/秒）—— 第一次采样还没有参照点，暂缺。 */
  ema?: number
}

/** 指数平滑的权重：新值占三成，旧值占七成。 */
export const SPEED_EMA_ALPHA = 0.3

/**
 * 算下一次的速度采样。
 *
 * - 第一次采样没有参照点 → 只有样本，没有速度（界面显示「—」）；
 * - 两次采样隔了不到 1 毫秒 → 样本原样留着，等下一次
 *   （否则会算出天文数字）；
 * - 字节数倒退 → 样本原样留着（不该发生，但别让界面显示负速度）。
 */
export function nextSpeedSample(
  prev: SpeedSample | undefined,
  transferred: number,
  now: number,
): SpeedSample {
  if (!prev) return { at: now, bytes: transferred }
  const dt = now - prev.at
  if (dt <= 0) return prev
  const instant = ((transferred - prev.bytes) / dt) * 1000
  if (instant < 0) return prev
  const ema =
    prev.ema === undefined
      ? instant
      : prev.ema * (1 - SPEED_EMA_ALPHA) + instant * SPEED_EMA_ALPHA
  return { at: now, bytes: transferred, ema }
}

/** 速度的显示格式。 */
export function formatSpeed(bytesPerSec?: number): string {
  if (bytesPerSec === undefined) return '—'
  if (bytesPerSec >= 1024 * 1024) {
    return `${(bytesPerSec / 1024 / 1024).toFixed(1)} MB/s`
  }
  if (bytesPerSec >= 1024) return `${Math.round(bytesPerSec / 1024)} KB/s`
  return `${Math.round(bytesPerSec)} B/s`
}

interface TransfersStore {
  transfers: Transfer[]
  start: (t: Omit<Transfer, 'percent' | 'status'>) => void
  progress: (id: string, transferred: number, total: number, percent: number) => void
  finish: (id: string, error?: string) => void
  clear: (id: string) => void
  clearFinished: () => void
}

export const useTransfers = create<TransfersStore>((set, get) => ({
  transfers: [],

  start: (t) =>
    set((prev) => ({
      transfers: [
        ...prev.transfers,
        { ...t, percent: 0, status: 'active' },
      ],
    })),

  progress: (id, transferred, total, percent) =>
    set((prev) => ({
      transfers: prev.transfers.map((t) => {
        if (t.id !== id) return t
        // 速度按事件到达的时刻算 —— 后端只管报进度。
        const sample = nextSpeedSample(t.sample, transferred, Date.now())
        return {
          ...t,
          transferred,
          total,
          percent,
          sample,
          bytesPerSec: sample.ema,
        }
      }),
    })),

  finish: (id, error) => {
    set((prev) => ({
      transfers: prev.transfers.map((t) =>
        t.id === id
          ? {
              ...t,
              status: error ? 'error' : 'done',
              percent: error ? t.percent : 100,
              error,
            }
          : t,
      ),
    }))
    // 传完了就自动收掉这条提示。
    if (!error) {
      setTimeout(() => get().clear(id), TRANSFER_DONE_TTL)
    }
  },

  clear: (id) =>
    set((prev) => ({
      transfers: prev.transfers.filter((t) => t.id !== id),
    })),

  clearFinished: () =>
    set((prev) => ({
      transfers: prev.transfers.filter((t) => t.status === 'active'),
    })),
}))
