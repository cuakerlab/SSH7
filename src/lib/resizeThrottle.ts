/**
 * 节流 —— 并且**保证尾调用**。
 *
 * 为什么要尾调用：尺寸一直在变时，只发「最后一次」是不够的 ——
 * 不然松手那一刻的最终尺寸永远发不出去，远端 PTY 会停在倒数第二个尺寸上，
 * 表现是「终端内容对不齐」。
 *
 * 尾调用也保证了「拖分隔线」这种场景下，远端最多收到 ms 一次请求，
 * 而不是每个像素一次。
 */

/** 带 `flush` / `cancel` 的节流函数。 */
export interface Throttled<A extends unknown[]> {
  (...args: A): void
  /** 立刻把挂起的那次调用发出去。 */
  flush: () => void
  /** 丢掉挂起的那次调用。 */
  cancel: () => void
}

export function createThrottle<A extends unknown[]>(
  fn: (...args: A) => void,
  ms: number,
): Throttled<A> {
  let last = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  let pending: A | null = null

  const run = () => {
    if (!pending) return
    const args = pending
    pending = null
    last = Date.now()
    fn(...args)
  }

  const throttled = ((...args: A) => {
    pending = args
    // 已经在等着了 —— 挂起的参数会被新来的覆盖，尾调用自然落在最后
    if (timer !== null) return
    const wait = Math.max(0, ms - (Date.now() - last))
    timer = setTimeout(() => {
      timer = null
      run()
    }, wait)
  }) as Throttled<A>

  throttled.flush = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    run()
  }

  throttled.cancel = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    pending = null
  }

  return throttled
}
