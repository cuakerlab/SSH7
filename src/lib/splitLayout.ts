/**
 * 分屏树的**几何**计算。
 *
 * 树只说「谁跟谁并排、比例多少」，具体每个面板在容器里占多大，
 * 是这里算出来的。抽成纯函数，一来能单测（组件没法在 node 环境里测），
 * 二来渲染层只管把结果摆到屏幕上。
 *
 * 所有尺寸都是**百分比**（相对容器），所以不需要测量容器尺寸 ——
 * 窗口怎么变都不用重算，CSS 自己跟着走。
 */

import { clampRatio, type PaneNode, type SplitAxis } from './splitTree'

/** 一个矩形（百分比，0..100，相对于容器）。 */
export interface Box {
  x: number
  y: number
  w: number
  h: number
}

/** 一块面板在容器里的位置。 */
export interface Slot {
  uid: string
  box: Box
}

/** 一条分隔线在容器里的位置。 */
export interface DividerSlot {
  /** 分裂节点自己的路径 —— 当 React key 用。 */
  key: string
  axis: SplitAxis
  /** 切缝的位置（百分比）。 */
  cut: number
  /** 分隔线横跨的范围。 */
  box: Box
  /** 分裂节点的路径（数组形式）—— 回写比例时用。 */
  pathArr: number[]
}

/** 摊平后的结果。 */
export interface FlatLayout {
  slots: Slot[]
  dividers: DividerSlot[]
}

/**
 * 把树摊平成「若干块面板 + 若干条分隔线」。
 *
 * **为什么要摊平**：如果按树嵌套渲染，切分会把「叶子」换成「分裂节点」，
 * React 看到元素类型变了就整个重建 —— 终端组件会被销毁，
 * 屏幕上的内容全丢（正是这个项目最不能出的错）。
 *
 * 摊平之后每块面板都是同一个父节点下的兄弟，key 用 uid，
 * 切分只改它的位置和大小，**DOM 节点与终端实例都活着**。
 */
export function flattenTree(root: PaneNode): FlatLayout {
  const slots: Slot[] = []
  const dividers: DividerSlot[] = []
  walk(root, { x: 0, y: 0, w: 100, h: 100 }, slots, dividers, [])
  return { slots, dividers }
}

function walk(
  node: PaneNode,
  box: Box,
  slots: Slot[],
  dividers: DividerSlot[],
  path: number[],
): void {
  if (node.kind === 'leaf') {
    slots.push({ uid: node.uid, box })
    return
  }
  const [a, b] = node.children
  if (node.axis === 'horizontal') {
    // 左右并排：宽度按比例切开
    const w0 = box.w * node.ratio
    const cut = box.x + w0
    walk(a, { x: box.x, y: box.y, w: w0, h: box.h }, slots, dividers, [...path, 0])
    walk(
      b,
      { x: cut, y: box.y, w: box.w - w0, h: box.h },
      slots,
      dividers,
      [...path, 1],
    )
    dividers.push({
      key: path.length ? path.join(',') : 'root',
      axis: node.axis,
      cut,
      box: { x: box.x, y: box.y, w: box.w, h: box.h },
      pathArr: path,
    })
  } else {
    // 上下叠放：高度按比例切开
    const h0 = box.h * node.ratio
    const cut = box.y + h0
    walk(a, { x: box.x, y: box.y, w: box.w, h: h0 }, slots, dividers, [...path, 0])
    walk(
      b,
      { x: box.x, y: cut, w: box.w, h: box.h - h0 },
      slots,
      dividers,
      [...path, 1],
    )
    dividers.push({
      key: path.length ? path.join(',') : 'root',
      axis: node.axis,
      cut,
      box: { x: box.x, y: box.y, w: box.w, h: box.h },
      pathArr: path,
    })
  }
}

/**
 * 面板的位置 —— 精确到百分比，两块面板**正好相接**。
 *
 * 不留缝、也不重叠：终端的宽度就是它应得的宽度，一个像素都不差。
 */
export function slotStyle(box: Box): Record<string, string> {
  return {
    left: `${box.x}%`,
    top: `${box.y}%`,
    width: `${box.w}%`,
    height: `${box.h}%`,
  }
}

/**
 * 分隔线的位置 —— 压在两块面板的接缝上。
 *
 * 热区 6px 宽（各压进相邻面板 3px），视觉上只画中间 1px 线。
 */
export function dividerStyle(
  d: DividerSlot,
  dividerSize = 6,
): Record<string, string> {
  const half = dividerSize / 2
  if (d.axis === 'horizontal') {
    return {
      left: `calc(${d.cut}% - ${half}px)`,
      top: `${d.box.y}%`,
      width: `${dividerSize}px`,
      height: `${d.box.h}%`,
    }
  }
  return {
    left: `${d.box.x}%`,
    top: `calc(${d.cut}% - ${half}px)`,
    width: `${d.box.w}%`,
    height: `${dividerSize}px`,
  }
}

/**
 * 拖拽分隔线：由指针位置算出新的比例。
 *
 * `origin` / `size` 是**这个分裂节点自己**的矩形（像素）——
 * 相对整个舞台算的话，嵌套切分时比例会在第一帧就跳变。
 *
 * 摊平布局里分隔线是覆盖在接缝上的、不占布局宽度，
 * 所以这里不扣分隔线那 6px —— 扣了反而会差 3px。
 */
export function ratioFromPointer(pointer: number, origin: number, size: number): number {
  if (size <= 0) return 0.5
  return clampRatio((pointer - origin) / size)
}
