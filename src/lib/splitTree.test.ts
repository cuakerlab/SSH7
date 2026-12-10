import { describe, expect, it } from 'vitest'

import {
  leaves,
  MIN_RATIO,
  paneCount,
  pathTo,
  removeLeaf,
  setRatio,
  splitLeaf,
} from './splitTree'

const leaf = (uid: string) => ({ kind: 'leaf' as const, uid })

describe('splitTree.leaves', () => {
  it('单叶子的树只有一个叶子', () => {
    expect(leaves(leaf('a'))).toEqual(['a'])
  })

  it('按 DFS 序收集（先左后右）', () => {
    const tree = splitLeaf(
      splitLeaf(leaf('a'), 'a', 'horizontal', 'b'),
      'b',
      'vertical',
      'c',
    )
    expect(leaves(tree)).toEqual(['a', 'b', 'c'])
  })

  it('数得清面板数', () => {
    const tree = splitLeaf(leaf('a'), 'a', 'horizontal', 'b')
    expect(paneCount(tree)).toBe(2)
  })
})

describe('splitTree.splitLeaf', () => {
  it('原叶子留在左（水平）/上（垂直），新叶子在右/下', () => {
    const tree = splitLeaf(leaf('a'), 'a', 'horizontal', 'b')
    expect(tree.kind).toBe('split')
    if (tree.kind !== 'split') return
    expect(tree.axis).toBe('horizontal')
    expect(tree.ratio).toBe(0.5)
    expect(tree.children[0]).toEqual(leaf('a'))
    expect(tree.children[1]).toEqual(leaf('b'))
  })

  it('垂直切分也是原叶子在前', () => {
    const tree = splitLeaf(leaf('a'), 'a', 'vertical', 'b')
    if (tree.kind !== 'split') return
    expect(tree.axis).toBe('vertical')
    expect(tree.children[0]).toEqual(leaf('a'))
  })

  it('切分嵌套的叶子不影响别的分支', () => {
    const first = splitLeaf(leaf('a'), 'a', 'horizontal', 'b')
    const tree = splitLeaf(first, 'a', 'vertical', 'c')
    expect(leaves(tree)).toEqual(['a', 'c', 'b'])
  })

  it('切不存在的叶子时树不变', () => {
    const tree = leaf('a')
    expect(splitLeaf(tree, 'zz', 'horizontal', 'b')).toBe(tree)
  })
})

describe('splitTree.removeLeaf', () => {
  it('摘掉叶子后父节点折叠，幸存者占满', () => {
    const tree = splitLeaf(leaf('a'), 'a', 'horizontal', 'b')
    const after = removeLeaf(tree, 'b')
    expect(after).toEqual(leaf('a'))
  })

  it('摘掉根叶子返回 null（组变空）', () => {
    expect(removeLeaf(leaf('a'), 'a')).toBeNull()
  })

  it('摘掉嵌套里的叶子只塌那一支', () => {
    const tree = splitLeaf(
      splitLeaf(leaf('a'), 'a', 'horizontal', 'b'),
      'b',
      'horizontal',
      'c',
    )
    const after = removeLeaf(tree, 'c')
    expect(leaves(after!)).toEqual(['a', 'b'])
  })

  it('摘不存在的叶子时树不变', () => {
    const tree = splitLeaf(leaf('a'), 'a', 'horizontal', 'b')
    expect(removeLeaf(tree, 'zz')).toBe(tree)
  })
})

describe('splitTree.pathTo / setRatio', () => {
  it('根叶子的路径是空数组', () => {
    expect(pathTo(leaf('a'), 'a')).toEqual([])
  })

  it('左孩子的路径是 [0]，右孩子是 [1]', () => {
    const tree = splitLeaf(leaf('a'), 'a', 'horizontal', 'b')
    expect(pathTo(tree, 'a')).toEqual([0])
    expect(pathTo(tree, 'b')).toEqual([1])
  })

  it('分隔线的 path 是叶子路径去掉最后一段（父分裂节点）', () => {
    const tree = splitLeaf(leaf('a'), 'a', 'horizontal', 'b')
    const leafPath = pathTo(tree, 'b')!
    expect(setRatio(tree, leafPath.slice(0, -1), 0.7)).toEqual({
      kind: 'split',
      axis: 'horizontal',
      ratio: 0.7,
      children: [leaf('a'), leaf('b')],
    })
  })

  it('嵌套时能改到内层那个分裂节点（path 是父分裂节点自己的路径）', () => {
    const tree = splitLeaf(
      splitLeaf(leaf('a'), 'a', 'horizontal', 'b'),
      'a',
      'vertical',
      'c',
    )
    const dividerPath = pathTo(tree, 'a')!.slice(0, -1)
    expect(dividerPath).toEqual([0])
    const updated = setRatio(tree, dividerPath, 0.25)
    expect(updated.kind).toBe('split')
    if (updated.kind !== 'split') return
    const inner = updated.children[0]
    expect(inner.kind).toBe('split')
    if (inner.kind !== 'split') return
    expect(inner.ratio).toBe(0.25)
    // 外层那个分裂节点的比例没被动过
    expect(updated.ratio).toBe(0.5)
  })

  it('路径指向叶子时是无效调用，树不变', () => {
    const tree = splitLeaf(leaf('a'), 'a', 'horizontal', 'b')
    expect(setRatio(tree, [1], 0.3)).toBe(tree)
  })

  it('比例被夹在 [MIN_RATIO, 1-MIN_RATIO]', () => {
    const tree = splitLeaf(leaf('a'), 'a', 'horizontal', 'b')
    const low = setRatio(tree, [], 0.01)
    if (low.kind !== 'split') return
    expect(low.ratio).toBe(MIN_RATIO)
    const high = setRatio(tree, [], 0.99)
    if (high.kind !== 'split') return
    expect(high.ratio).toBe(1 - MIN_RATIO)
  })
})
