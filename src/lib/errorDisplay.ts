import type { AppErrorPayload } from '../api/types'

/** 错误在界面上的展示内容。 */
export interface ErrorDisplay {
  /** 主标题：给用户看的一句话。 */
  title: string
  /** 操作建议。 */
  hint?: string
  /** 技术细节：后端给的原始错误文本，排查问题时全靠它。 */
  detail?: string
}

/**
 * 把结构化错误载荷整理成界面要显示的几段。
 *
 * `detail` 必须带到界面上 —— 后端已经给了原始错误文本
 * （比如「Connection reset by peer (os error 104)」），
 * 丢了它，用户就只能对着一句「内部错误」干瞪眼。
 */
export function describeError(
  payload?: AppErrorPayload | null,
  fallback = '连接失败',
): ErrorDisplay {
  if (!payload) return { title: fallback }
  const title = payload.message?.trim() || fallback
  const hint = payload.hint?.trim() || undefined
  const detail = payload.detail?.trim() || undefined
  return { title, hint, detail }
}
