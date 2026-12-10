/**
 * 分屏树 —— 一个标签内的面板排布。
 *
 * 树是二叉的：**叶子 = 一个会话**，**分裂节点 = 一次切分**。
 * 树里只存 `uid`（会话的稳定标识，跨重连不变），不存后端 `sessionId` ——
 * 重连会换 session id，用它会让终端实例重建、屏幕内容全丢。
 *
 * 这一层是**纯函数**，不依赖 React / store，所以能被 vitest 直接测。
 */

/**
 * 切分方向。
 *
 * - `horizontal` —— **左右并排**，中间一条竖线；
 * - `vertical` —— **上下叠放**，中间一条横线。
 *
 * 即分隔线与面板的排列方向互相垂直。
 */
export type SplitAxis = 'horizontal' | 'vertical'

export type PaneNode =
  | { kind: 'leaf'; uid: string }
  | {
      kind: 'split'
      axis: SplitAxis
      /** 第一个子节点占的比例（0..1） */
      ratio: number
      children: [PaneNode, PaneNode]
    }

/** 每块面板至少占这么多 —— 再窄就没法看了。 */
export const MIN_RATIO = 0.15

/** 比例的夹取 —— UI 拖拽与 store 回写用同一套边界。 */
export function clampRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0.5
  return Math.min(1 - MIN_RATIO, Math.max(MIN_RATIO, ratio))
}

/**
 * 按 DFS 序收集全部叶子 uid。
 *
 * 这是**焦点移动**的顺序依据 —— `⌘⌥←→` 沿着它走。
 */
export function leaves(node: PaneNode): string[] {
  if (node.kind === 'leaf') return [node.uid]
  return [...leaves(node.children[0]), ...leaves(node.children[1])]
}

/** 树里有几块面板。 */
export function paneCount(node: PaneNode): number {
  if (node.kind === 'leaf') return 1
  return paneCount(node.children[0]) + paneCount(node.children[1])
}

/**
 * 定位**叶子**的路径。
 *
 * 路径是从根出发、每层一个子下标（0 或 1）组成的数组。
 * 根就是那个叶子时路径是空数组 `[]`。
 *
 * **注意**：比例挂在**分裂节点**上，不在叶子上。要改某个分隔线的比例，
 * 传的是 `pathTo(叶子).slice(0, -1)` —— 去掉叶子那一段，得到父分裂节点。
 */
export function pathTo(node: PaneNode, uid: string): number[] | null {
  if (node.kind === 'leaf') return node.uid === uid ? [] : null
  for (let i = 0; i < 2; i++) {
    const p = pathTo(node.children[i], uid)
    // 空数组是 truthy —— 根叶子命中时不会被漏掉
    if (p) return [i, ...p]
  }
  return null
}

/**
 * 以 `uid` 为基准切分：新面板在原面板的**右边**（horizontal）或**下边**（vertical）。
 *
 * 树里没有这个 uid 时原样返回（不动别人的分支）。
 */
export function splitLeaf(
  node: PaneNode,
  uid: string,
  axis: SplitAxis,
  newUid: string,
): PaneNode {
  if (node.kind === 'leaf') {
    if (node.uid !== uid) return node
    return {
      kind: 'split',
      axis,
      ratio: 0.5,
      children: [
        { kind: 'leaf', uid: node.uid },
        { kind: 'leaf', uid: newUid },
      ],
    }
  }
  const [a, b] = node.children
  const na = splitLeaf(a, uid, axis, newUid)
  const nb = splitLeaf(b, uid, axis, newUid)
  if (na === a && nb === b) return node
  return { ...node, children: [na, nb] }
}

/**
 * 摘掉一个叶子。
 *
 * 父分裂节点只剩一个孩子时**折叠** —— 幸存的孩子占满整块空间。
 * 返回 `null` 表示这一组已经空了（该标签要删掉）。
 */
export function removeLeaf(node: PaneNode, uid: string): PaneNode | null {
  if (node.kind === 'leaf') return node.uid === uid ? null : node
  const [a, b] = node.children
  const na = removeLeaf(a, uid)
  const nb = removeLeaf(b, uid)
  if (na === null) return nb
  if (nb === null) return na
  if (na === a && nb === b) return node
  return { ...node, children: [na, nb] }
}

/**
 * 按路径改比例。
 *
 * **路径指向分裂节点本身**。所以分隔线回写比例时传的是
 * `pathTo(叶子).slice(0, -1)`（去掉叶子那一段，得到父分裂节点）。
 *
 * 路径指向叶子是**无效调用** —— 原样返回，绝不默默改错节点。
 */
export function setRatio(node: PaneNode, path: number[], ratio: number): PaneNode {
  if (path.length === 0) {
    if (node.kind === 'leaf') return node
    return { ...node, ratio: clampRatio(ratio) }
  }
  if (node.kind === 'leaf') return node
  const i = path[0]
  const child = node.children[i]
  const next = setRatio(child, path.slice(1), ratio)
  if (next === child) return node
  const children: [PaneNode, PaneNode] = [node.children[0], node.children[1]]
  children[i] = next
  return { ...node, children }
}
