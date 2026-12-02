import { describe, expect, it } from 'vitest'

import { formatCwd, formatElapsed, formatHandshake, formatTermSize } from './statusBar'

describe('状态条的写法', () => {
  it('已连时长不足一小时是分:秒', () => {
    expect(formatElapsed(0)).toBe('0:00')
    expect(formatElapsed(754_000)).toBe('12:34')
    expect(formatElapsed(59_000)).toBe('0:59')
  })

  it('超过一小时加上小时', () => {
    expect(formatElapsed(3_723_000)).toBe('1:02:03')
  })

  it('建连耗时写成「建连 128ms」', () => {
    expect(formatHandshake(128)).toBe('建连 128ms')
    expect(formatHandshake(128.6)).toBe('建连 129ms')
  })

  it('没量到建连耗时就不占地方', () => {
    expect(formatHandshake(undefined)).toBe('')
  })

  it('终端尺寸写成「120×32」', () => {
    expect(formatTermSize(120, 32)).toBe('120×32')
    expect(formatTermSize(undefined, undefined)).toBe('')
    expect(formatTermSize(120, undefined)).toBe('')
  })

  it('目录太长时中间省略', () => {
    const long = '/srv/app/deploy/logs/2026/12/02'
    expect(formatCwd(long, 20)).toBe('/srv/app/d…026/12/02')
    expect(formatCwd(long, 20)).toHaveLength(20)
  })

  it('目录不长就原样显示', () => {
    expect(formatCwd('/srv/app', 20)).toBe('/srv/app')
    expect(formatCwd(undefined)).toBe('')
  })
})
