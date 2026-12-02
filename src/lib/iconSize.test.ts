import { describe, expect, it } from 'vitest'

import { SCALABLE_ICON_MAX_SIZE, iconSize } from './iconSize'

describe('图标尺寸', () => {
  it('小图标（界面控件上的）跟随界面缩放', () => {
    expect(iconSize(11)).toBe('calc(11px * var(--ui-scale))')
    expect(iconSize(13)).toBe('calc(13px * var(--ui-scale))')
    expect(iconSize(16)).toBe('calc(16px * var(--ui-scale))')
  })

  it('大图标（空状态、提示用的主图形）不放大', () => {
    expect(iconSize(18)).toBe('18px')
    expect(iconSize(20)).toBe('20px')
    expect(iconSize(24)).toBe('24px')
    expect(iconSize(26)).toBe('26px')
  })

  it('分界线就是 16px', () => {
    expect(SCALABLE_ICON_MAX_SIZE).toBe(16)
  })
})
