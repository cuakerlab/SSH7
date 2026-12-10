import { describe, expect, it } from 'vitest'

import { dividerStyle, flattenTree, slotStyle } from './splitLayout'
import { splitLeaf, type PaneNode } from './splitTree'

const leaf = (uid: string): PaneNode => ({ kind: 'leaf', uid })

describe('flattenTree', () => {
  it('单叶子：一块面板，没有分隔线', () => {
    const { slots, dividers } = flattenTree(leaf('a'))
    expect(slots).toHaveLength(1)
    expect(slots[0].uid).toBe('a')
    expect(slots[0].box).toEqual({ x: 0, y: 0, w: 100, h: 100 })
    expect(dividers).toHaveLength(0)
  })

  it('水平切分：两块左右并排，正好相接', () => {
    const tree = splitLeaf(leaf('a'), 'a', 'horizontal', 'b')
    const { slots, dividers } = flattenTree(tree)

    expect(slots).toHaveLength(2)
    expect(slots[0].box).toEqual({ x: 0, y: 0, w: 50, h: 100 })
    expect(slots[1].box).toEqual({ x: 50, y: 0, w: 50, h: 100 })
    // 接缝处严丝合缝 —— 终端宽度才是一个像素都不差
    expect(slots[0].box.x + slots[0].box.w).toBe(slots[1].box.x)
    expect(dividers).toHaveLength(1)
  })

  it('垂直切分：两块上下叠放，正好相接', () => {
    const tree = splitLeaf(leaf('a'), 'a', 'vertical', 'b')
    const { slots, dividers } = flattenTree(tree)

    expect(slots[0].box).toEqual({ x: 0, y: 0, w: 100, h: 50 })
    expect(slots[1].box).toEqual({ x: 0, y: 50, w: 100, h: 50 })
    expect(slots[0].box.y + slots[0].box.h).toBe(slots[1].box.y)
    expect(dividers).toHaveLength(1)
  })

  it('分隔线落在接缝上', () => {
    const tree = splitLeaf(leaf('a'), 'a', 'horizontal', 'b')
    const { dividers } = flattenTree(tree)
    expect(dividers[0].cut).toBe(50)
    expect(dividers[0].axis).toBe('horizontal')
  })

  it('比例不是对半时按比例切', () => {
    const tree = splitLeaf(leaf('a'), 'a', 'horizontal', 'b')
    const scaled = { ...tree, ratio: 0.3 } as PaneNode
    const { slots } = flattenTree(scaled)
    expect(slots[0].box.w).toBeCloseTo(30)
    expect(slots[1].box.x).toBeCloseTo(30)
    expect(slots[0].box.x + slots[0].box.w).toBeCloseTo(slots[1].box.x)
  })

  it('嵌套切分：三块面板，两条分隔线', () => {
    // 先左右切（a | b），再把右半列上下切（b / c）
    const tree = splitLeaf(
      splitLeaf(leaf('a'), 'a', 'horizontal', 'b'),
      'b',
      'vertical',
      'c',
    )
    const { slots, dividers } = flattenTree(tree)

    expect(slots).toHaveLength(3)
    expect(dividers).toHaveLength(2)

    // a 占左半列
    const a = slots.find((s) => s.uid === 'a')!
    expect(a.box).toEqual({ x: 0, y: 0, w: 50, h: 100 })

    // b 与 c 在右半列里上下叠放，各占一半高
    const b = slots.find((s) => s.uid === 'b')!
    const c = slots.find((s) => s.uid === 'c')!
    expect(b.box).toEqual({ x: 50, y: 0, w: 50, h: 50 })
    expect(c.box).toEqual({ x: 50, y: 50, w: 50, h: 50 })
    expect(b.box.y + b.box.h).toBeCloseTo(c.box.y)
  })

  it('分隔线的 key 互不相同（React 靠它认人）', () => {
    const tree = splitLeaf(
      splitLeaf(leaf('a'), 'a', 'horizontal', 'b'),
      'b',
      'vertical',
      'c',
    )
    const { dividers } = flattenTree(tree)
    const keys = dividers.map((d) => d.key)
    expect(new Set(keys).size).toBe(keys.length)
  })
})

describe('slotStyle / dividerStyle', () => {
  it('面板用精确百分比，不留缝也不重叠', () => {
    const style = slotStyle({ x: 0, y: 0, w: 50, h: 100 })
    expect(style.left).toBe('0%')
    expect(style.width).toBe('50%')
  })

  it('分隔线压在接缝上，热区 6px', () => {
    const style = dividerStyle({
      key: '',
      axis: 'horizontal',
      cut: 50,
      box: { x: 0, y: 0, w: 100, h: 100 },
      pathArr: [],
    })
    expect(style.left).toBe('calc(50% - 3px)')
    expect(style.width).toBe('6px')
    expect(style.height).toBe('100%')
  })
})
