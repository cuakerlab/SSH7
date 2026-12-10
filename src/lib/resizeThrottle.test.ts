import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createThrottle } from './resizeThrottle'

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('createThrottle', () => {
  it('第一次调用立刻发出去', () => {
    const fn = vi.fn()
    const t = createThrottle(fn, 80)
    t(1, 2)
    vi.advanceTimersByTime(0)
    expect(fn).toHaveBeenCalledTimes(1)
    expect(fn).toHaveBeenCalledWith(1, 2)
  })

  it('一串快速调用只发一次，但发的是最后一次的参数', () => {
    const fn = vi.fn()
    const t = createThrottle(fn, 80)
    t(1)
    t(2)
    t(3)
    vi.advanceTimersByTime(0)
    expect(fn).toHaveBeenCalledTimes(1)
    expect(fn).toHaveBeenCalledWith(3)
  })

  it('时间窗过了之后又能发下一次', () => {
    const fn = vi.fn()
    const t = createThrottle(fn, 80)
    t(1)
    vi.advanceTimersByTime(0)
    expect(fn).toHaveBeenCalledTimes(1)

    t(2)
    vi.advanceTimersByTime(80)
    expect(fn).toHaveBeenCalledTimes(2)
    expect(fn).toHaveBeenLastCalledWith(2)
  })

  it('尾调用一定发得出去 —— 松手那一刻的最终尺寸不能丢', () => {
    const fn = vi.fn()
    const t = createThrottle(fn, 80)
    t(1)
    vi.advanceTimersByTime(0)
    // 窗口内的连续调用都挂在 pending 上
    t(2)
    t(3)
    vi.advanceTimersByTime(80)
    expect(fn).toHaveBeenCalledTimes(2)
    expect(fn).toHaveBeenLastCalledWith(3)
  })

  it('flush 立刻把挂起的那次发出去', () => {
    const fn = vi.fn()
    const t = createThrottle(fn, 80)
    t(1)
    vi.advanceTimersByTime(0)
    t(2)
    t.flush()
    expect(fn).toHaveBeenCalledTimes(2)
    expect(fn).toHaveBeenLastCalledWith(2)
  })

  it('cancel 把挂起的那次丢掉', () => {
    const fn = vi.fn()
    const t = createThrottle(fn, 80)
    t(1)
    vi.advanceTimersByTime(0)
    t(2)
    t.cancel()
    vi.advanceTimersByTime(200)
    expect(fn).toHaveBeenCalledTimes(1)
  })
})
