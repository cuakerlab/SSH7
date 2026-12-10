# SSH7 会话分屏实现计划

> **For agentic workers:** 按 Task 逐条执行，每条 Task 结束一次提交。步骤用 `- [ ]` 复选框跟踪。

**Goal:** 让一个标签可以承载一组会话的分屏布局 —— 同屏并排/上下对比；标签栏从「一标签一连接」升级为「一标签一组连接」；分隔线可拖拽；克隆出来的面板能自动重连。

**Architecture:** 分屏排布是一棵二叉树（`src/lib/splitTree.ts` 的纯函数，可直接单测）。树与连接状态放在**同一个 store**（`src/store/sessions.ts`）—— 一个叶子就是一个会话，拆成两个 store 必然出现「树上挂着死会话」。树只引用 `uid`（跨重连不变），重连时树结构完全不动，终端实例不重建。Rust 侧**零改动**。

**Tech Stack:** Tauri v2 · React 18.3.1 · zustand v5 · xterm.js 5 · vitest 2 · CSS 变量

**依据规格：** `docs/superpowers/specs/2026-12-10-split-panes-design.md` —— 全文（尤其是 §3.3 路径约定、§4.3 调用点清单、§4.4 store 动作、§6.1 切分流程的字段级映射、§6.2 关闭流程、§7 快捷键）

---

## Global Constraints

以下约束**每一条任务都默认适用**，不再逐条重复：

- **Rust 侧零改动**：分屏只用已有的 `session_clone` / `session_resize` / `session_disconnect` / `session_attach` 与现有事件。**不许新增 Tauri 命令、不许改 `src-tauri/`**。需要后端能力时先回头改规格。
- **uid 是唯一锚点**：分屏树里的一切引用都用 `SessionState.uid`，**绝不用后端 `sessionId`** —— 重连会换 `sessionId`，用它会让终端实例重建、屏幕内容全丢。
- **凭据安全**：密码与私钥口令**绝不落盘明文**，也绝不经过前端。克隆走 `session_clone`（Rust 侧复用凭据）。
- **克隆必须带走凭据字段**：克隆出来的会话要带上源会话的 `hostId` 与 `privateKeyPath`，否则断线后重连必然失败（见规格 §6.1）。
- **`replace` 是整体替换**：`sessions.replace(oldId, next)` 里除 `uid` 外**所有字段以 `next` 为准**，漏一个字段就丢一个字段。不许用 `as any` 绕过类型。
- **`closePane` 不弹确认框**：确认框归调用方（面板头 ✕ / `SessionOverlay` ✕ / 右键菜单 / `⌘⇧W`）。`closePane` 若自己弹框，关闭标签就会弹 N 次。
- **只有 `focusPane` 能写焦点**：`focusPane(uid)` 同时置 `activeUid` 与所属标签的 `focusUid`。别的地方不要直接给 `activeUid` 赋值。
- **`begin` 只建连接**：建标签一律走 `openTab`。切分走 `begin` + `splitPane`，**切分不新建标签**。
- **测试环境**：`vitest.config.ts` 的 `include` 是 `src/**/*.test.ts`（**不含 `.tsx`**），`environment: 'node'`（**没有 DOM**）。所以组件不能写渲染测试，**所有可测的纯逻辑必须抽到 `src/lib/*.ts` 或 `src/store/*.ts`**。
- **测试风格**：跟着现有 `src/store/*.test.ts` 走 —— `describe` / `it` / `expect`，中文用例名。
- **视觉**：Ink 黑 `#08080A` + Cream `#F2EFE6` + 信号红 `#F70121`。不引入新色，只用现有令牌（`--ink-*` / `--cream-*` / `--red` / `--line` / `--line-soft`）。
- **发布铁律**：本计划只到「改完 + 测过 + 提交到本地分支」为止。**推送远端、打标签、发 Release 都必须等用户确认**。
- **提交粒度**：每个 Task 结束一次提交，commit message 用中文祈使句，前缀按类型（`feat:` / `fix:` / `refactor:` / `test:` / `docs:`）。
- **不写死真实主机信息**：示例一律用 RFC 5737 保留段（`203.0.113.x`）。

---

## 文件地图

### 新建

| 文件 | 职责 |
|---|---|
| `src/lib/splitTree.ts` | 分屏树的纯函数：切分、摘叶、折叠、改比例、DFS 序 |
| `src/lib/splitTree.test.ts` | 同上 |
| `src/components/SplitStage.tsx` | 递归渲染分屏树 + 分隔线拖拽 |
| `src/components/Pane.tsx` | 单块面板：面板头 + 终端 + 断线浮层 |
| `src/components/PaneHeader.tsx` | 面板标题栏：状态点、会话名、cwd、切分/关闭按钮 |
| `src/hooks/useHotkeys.ts` | 全局快捷键（切分 / 关面板 / 移焦） |

### 改动

| 文件 | 改什么 |
|---|---|
| `src/store/sessions.ts` | 加 `tabs` / `activeTabId` / `activeUid` 与全部新动作；`begin` 返回 uid 并支持外部 uid；**退役 `activeId`** |
| `src/store/sessions.test.ts` | **重写**（现有用例断言的正是被退役的 `activeId`）+ 新用例 |
| `src/store/ui.ts` | `renamingSessionId` → `renamingTarget`（要能区分「改标签标题」与「改会话名」） |
| `src/App.tsx` | stage 渲染分屏树；切分 / 关闭 / 聚焦；`onFocusSession` 反查；菜单拆成面板菜单与标签菜单；`EmptyState` 条件 |
| `src/components/SessionTabs.tsx` | 渲染**标签**（不再是会话）：徽标、聚合状态点、标签菜单 |
| `src/components/TerminalView.tsx` | `active` 判定改用 uid；`session_resize` 节流（含尾调用）；`renamingSessionId` → `renamingTarget` |
| `src/components/StatusBar.tsx` | `active()` 改为按 `activeUid` 解析 |
| `src/components/SessionOverlay.tsx` | 关闭按钮改为走 `closePane`（不再直接删会话） |
| `src/styles/components.css` | 分隔线、面板头、标签徽标、聚焦标记 |
| `docs/使用手册.md` / `README.md` | 补分屏的用法说明 |

---

## 任务顺序与依赖

```
T1  分屏树纯函数（splitTree.ts）            ── 独立
T2  store 扩展 + 焦点迁移（activeId → activeUid）  ── 依赖 T1
T3  sessions.test.ts 重写 + 新用例            ── 依赖 T2
T4  SplitStage / Pane / PaneHeader            ── 依赖 T1
T5  SessionTabs 渲染标签                      ── 依赖 T2
T6  App.tsx 接线                              ── 依赖 T4、T5
T7  快捷键 useHotkeys                          ── 依赖 T6
T8  CSS                                       ── 依赖 T4、T5
T9  TerminalView 节流 + renamingTarget        ── 依赖 T2、T6
T10 克隆凭据修复                               ── 依赖 T6
T11 走查 + 构建验证 + 文档                     ── 依赖全部
```

> **T2 为什么这么大**：`activeId` 一退役，TypeScript 会立刻把所有引用它的地方标红（`App.tsx` / `SessionTabs.tsx` / `StatusBar.tsx` / `TerminalView.tsx` / `sessions.test.ts`）。拆成两步会在中间留下一个编译不过的提交。**所以 T2 是「大而原子」的一个提交** —— 类型系统把它的边界钉死了。

---

### Task 1: 分屏树的纯函数

**Files:**
- Create: `src/lib/splitTree.ts`
- Create: `src/lib/splitTree.test.ts`

**Interfaces:**
- Consumes: 无（第一个任务）
- Produces:
  - `export type SplitAxis = 'horizontal' | 'vertical'` —— `horizontal` = 左右并排，`vertical` = 上下叠放
  - `export type PaneNode` —— `{ kind: 'leaf'; uid } | { kind: 'split'; axis; ratio; children: [PaneNode, PaneNode] }`
  - `export function leaves(node: PaneNode): string[]` —— DFS 序的叶子 uid
  - `export function paneCount(node: PaneNode): number`
  - `export function pathTo(node: PaneNode, uid: string): number[] | null` —— **叶子**的路径
  - `export function splitLeaf(node, uid, axis, newUid): PaneNode` —— 以 `uid` 为基准切分
  - `export function removeLeaf(node, uid): PaneNode | null` —— 摘叶 + 折叠
  - `export function setRatio(node, path, ratio): PaneNode` —— **path 指向分裂节点**
  - `export function clampRatio(ratio: number): number`
  - `export const MIN_RATIO = 0.15`

- [ ] **Step 1: 写失败的测试**

新建 `src/lib/splitTree.test.ts`：

```ts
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
    const tree = splitLeaf(splitLeaf(leaf('a'), 'a', 'horizontal', 'b'), 'b', 'vertical', 'c')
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
    const tree = splitLeaf(splitLeaf(leaf('a'), 'a', 'horizontal', 'b'), 'b', 'horizontal', 'c')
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
    const tree = splitLeaf(splitLeaf(leaf('a'), 'a', 'horizontal', 'b'), 'a', 'vertical', 'c')
    // a 的叶子路径是 [0, 0]，去掉最后一段 → 内层 split 的路径是 [0]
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
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run src/lib/splitTree.test.ts`
Expected: FAIL —— `Cannot find module './splitTree'`

- [ ] **Step 3: 写实现**

新建 `src/lib/splitTree.ts`：

```ts
/**
 * 分屏树 —— 一个标签内的面板排布。
 *
 * 树是二叉的：**叶子 = 一个会话**，**分裂节点 = 一次切分**。
 * 树里只存 `uid`（会话的稳定标识，跨重连不变），不存后端 `sessionId` ——
 * 重连会换 session id，用它会让终端实例重建、屏幕内容全丢。
 *
 * 这一层是**纯函数**，不依赖 React / store，所以能被 vitest 直接测。
 */

/** 切分方向。`horizontal` = 左右并排，`vertical` = 上下叠放。 */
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

/** 按 DFS 序收集全部叶子 uid —— 焦点移动的顺序依据。 */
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
 */
export function pathTo(node: PaneNode, uid: string): number[] | null {
  if (node.kind === 'leaf') return node.uid === uid ? [] : null
  for (let i = 0; i < 2; i++) {
    const p = pathTo(node.children[i], uid)
    // 空数组是 truthy，根叶子命中时不会被漏掉
    if (p) return [i, ...p]
  }
  return null
}

/**
 * 以 `uid` 为基准切分：新面板在原面板的**右边**（horizontal）或**下边**（vertical）。
 *
 * 树里没有这个 uid 时原样返回（不改别人的分支）。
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
 * 路径指向叶子是无效调用 —— 原样返回，绝不默默改错节点。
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
```

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run src/lib/splitTree.test.ts`
Expected: PASS —— 全部用例通过

- [ ] **Step 5: 提交**

```bash
git add src/lib/splitTree.ts src/lib/splitTree.test.ts
git commit -m "feat(split): 分屏树的纯函数"
```

---

### Task 2: store 扩展与焦点迁移

**Files:**
- Modify: `src/store/sessions.ts`（加 `tabs` / `activeTabId` / `activeUid` 与全部动作；`begin` 返回 uid；退役 `activeId`）
- Modify: `src/App.tsx`（所有 `activeId` / `setActive` 调用点；stage 暂时仍渲染会话，形态留到 T6）
- Modify: `src/components/SessionTabs.tsx`（暂时仍渲染会话，但焦点判定改 uid；标签形态留到 T5）
- Modify: `src/components/StatusBar.tsx`（`active()` 改按 uid 解析）
- Modify: `src/components/TerminalView.tsx`（`active` 判定改 uid）

**Interfaces:**
- Consumes: `src/lib/splitTree.ts` 的 `PaneNode` / `SplitAxis` / `splitLeaf` / `removeLeaf` / `setRatio` / `leaves` / `paneCount`
- Produces: store 新增下面这些字段与动作（签名**照抄**，实施时不要自己改形状）：

```ts
export interface TabLayout {
  /** 标签 id */
  id: string
  /** 标签标题 —— 独立于会话名 */
  title: string
  /** 组内的分屏树 */
  root: PaneNode
  /** 组内焦点所在的面板（会话 uid） */
  focusUid: string | null
}

interface SessionsStore {
  sessions: SessionState[]
  tabs: TabLayout[]
  /** 当前显示的标签 */
  activeTabId: string | null
  /** 当前获得键盘焦点的面板（会话 uid） */
  activeUid: string | null

  /** 新建连接。返回该会话的 uid。 */
  begin: (s: Omit<SessionState, 'status' | 'uid'>, opts?: { uid?: string }) => string
  /** 建一个只有单叶子的标签，并激活它。返回标签 id。 */
  openTab: (uid: string, title: string) => string
  activateTab: (tabId: string) => void
  renameTab: (tabId: string, title: string) => void
  renamePane: (uid: string, label: string) => void
  /** 关掉整组，返回该组所有会话的 uid（上层逐个走 closePane） */
  closeTab: (tabId: string) => string[]
  /** 以 uid 为基准切分出新面板 */
  splitPane: (uid: string, axis: SplitAxis, newUid: string) => void
  /** 关掉一个面板。唯一的会话移除入口。不弹确认框。 */
  closePane: (uid: string) => void
  /** 聚焦某个面板：置 activeUid 与所属标签的 focusUid，并激活所在标签 */
  focusPane: (uid: string) => void
  moveTab: (tabId: string, toIndex: number) => void
  setRatio: (tabId: string, path: number[], ratio: number) => void
  tabOf: (uid: string) => string | undefined
  sessionOf: (uid: string) => SessionState | undefined
}
```

- [ ] **Step 1: 在 store 里加类型与状态**

改 `src/store/sessions.ts`。文件头部加 import：

```ts
import type { PaneNode, SplitAxis } from '../lib/splitTree'
import {
  leaves,
  paneCount,
  removeLeaf,
  setRatio as setNodeRatio,
  splitLeaf,
} from '../lib/splitTree'
```

在 `SessionState` 之后加 `TabLayout` 接口（见上），并在 `SessionsStore` 里加 `tabs` / `activeTabId` / `activeUid` 与新动作。

- [ ] **Step 2: 改 `begin`：返回 uid、支持外部 uid**

现有的 `begin` 是 `(s) => void` 且内部自己生成 uid。改成：

```ts
  begin: (s, opts) => {
    const uid = opts?.uid ?? crypto.randomUUID()
    set((prev) => ({
      sessions: [
        ...prev.sessions,
        { ...s, uid, status: 'connecting' },
      ],
    }))
    return uid
  },
```

**注意**：`begin` 不再动 `activeId`（它已经退役），也不建标签 —— 标签由 `openTab` 建。

- [ ] **Step 3: 加 `openTab` 与 `focusPane`**

```ts
  openTab: (uid, title) => {
    const id = crypto.randomUUID()
    set((prev) => ({
      tabs: [
        ...prev.tabs,
        // focusUid 先留空，紧接着由 focusPane 填 —— focusUid 只由 focusPane 写
        { id, title, root: { kind: 'leaf', uid }, focusUid: null },
      ],
    }))
    get().focusPane(uid)
    return id
  },

  focusPane: (uid) => {
    set((prev) => {
      const tabIndex = prev.tabs.findIndex((t) => leaves(t.root).includes(uid))
      if (tabIndex < 0) return prev
      const tabs = [...prev.tabs]
      tabs[tabIndex] = { ...tabs[tabIndex], focusUid: uid }
      return { tabs, activeTabId: tabs[tabIndex].id, activeUid: uid }
    })
  },
```

- [ ] **Step 4: 加 `activateTab` / `renameTab` / `renamePane` / `moveTab` / `tabOf` / `sessionOf` / `setRatio`**

```ts
  activateTab: (tabId) =>
    set((prev) => {
      const tab = prev.tabs.find((t) => t.id === tabId)
      if (!tab) return prev
      const uid = tab.focusUid ?? leaves(tab.root)[0] ?? null
      return { activeTabId: tabId, activeUid: uid }
    }),

  renameTab: (tabId, title) =>
    set((prev) => ({
      tabs: prev.tabs.map((t) => (t.id === tabId ? { ...t, title } : t)),
    })),

  renamePane: (uid, label) =>
    set((prev) => ({
      sessions: prev.sessions.map((s) => (s.uid === uid ? { ...s, label } : s)),
    })),

  moveTab: (tabId, toIndex) =>
    set((prev) => {
      const from = prev.tabs.findIndex((t) => t.id === tabId)
      if (from < 0) return prev
      const tabs = [...prev.tabs]
      const [item] = tabs.splice(from, 1)
      tabs.splice(Math.max(0, Math.min(toIndex, tabs.length)), 0, item)
      return { tabs }
    }),

  tabOf: (uid) =>
    get().tabs.find((t) => leaves(t.root).includes(uid))?.id,

  sessionOf: (uid) =>
    get().sessions.find((s) => s.uid === uid),

  setRatio: (tabId, path, ratio) =>
    set((prev) => ({
      tabs: prev.tabs.map((t) =>
        t.id === tabId ? { ...t, root: setNodeRatio(t.root, path, ratio) } : t,
      ),
    })),
```

- [ ] **Step 5: 加 `splitPane` / `closePane` / `closeTab`**

```ts
  splitPane: (uid, axis, newUid) =>
    set((prev) => ({
      tabs: prev.tabs.map((t) =>
        leaves(t.root).includes(uid)
          ? { ...t, root: splitLeaf(t.root, uid, axis, newUid) }
          : t,
      ),
    })),

  closePane: (uid) =>
    set((prev) => {
      const tabIndex = prev.tabs.findIndex((t) => leaves(t.root).includes(uid))
      if (tabIndex < 0) return prev
      const tab = prev.tabs[tabIndex]
      // **移除前的**顺序 —— 用来定焦点该落到谁身上
      const order = leaves(tab.root)
      const idx = order.indexOf(uid)
      const nextRoot = removeLeaf(tab.root, uid)
      const tabs = [...prev.tabs]

      if (!nextRoot) {
        // 组空了 → 标签删掉，焦点落到相邻标签
        tabs.splice(tabIndex, 1)
        const fallback = tabs[Math.min(tabIndex, tabs.length - 1)]
        return {
          tabs,
          sessions: prev.sessions.filter((s) => s.uid !== uid),
          activeTabId: fallback?.id ?? null,
          activeUid: fallback
            ? (fallback.focusUid ?? leaves(fallback.root)[0] ?? null)
            : null,
        }
      }

      // 焦点转移：原来排在被关掉那块**后面**的那块；没有就取前面那块
      const survivors = leaves(nextRoot)
      const candidate = order[idx + 1] ?? order[idx - 1]
      const focusUid =
        candidate && survivors.includes(candidate)
          ? candidate
          : (survivors[0] ?? null)

      tabs[tabIndex] = { ...tab, root: nextRoot, focusUid }

      return {
        tabs,
        sessions: prev.sessions.filter((s) => s.uid !== uid),
        activeUid: prev.activeUid === uid ? focusUid : prev.activeUid,
      }
    }),

  closeTab: (tabId) => {
    const tab = get().tabs.find((t) => t.id === tabId)
    return tab ? leaves(tab.root) : []
  },
```

> `closeTab` 只**返回**该组的会话 uid，**不自己移除** —— 上层确认后逐个调 `closePane`（`closePane` 会顺带把标签删掉）。这样「关闭标签」= 一次确认框 + N 次 `closePane`，不会出现 N 个确认框。

- [ ] **Step 6: 退役 `activeId`**

把 `SessionsStore` 里的 `activeId: string | null` 与 `setActive` 删掉，`active()` 改成：

```ts
  active: () => get().sessions.find((s) => s.uid === get().activeUid),
```

`replace` 里跟随切换 `activeId` 的那行改成：uid 不变 → `activeUid` 天然不用动，但**若被替换的正是当前焦点会话**，仍要保证 `activeUid` 指向它（uid 没变，所以不用动）。`remove` 改成对外不再暴露（会话移除统一走 `closePane`）。

- [ ] **Step 7: 迁移所有调用点**

按规格 §4.3 的清单逐条改：

| 位置 | 改成 |
|---|---|
| `App.tsx` `switchToHostSession` | `focusPane(existing.uid)` |
| `App.tsx` `handleActivateHost` | `focusPane(existing.uid)` |
| `App.tsx` `handleOpenInWindow`（`switch` 分支） | 先由 `sessionId` 反查 uid，再 `focusPane(uid)` |
| `App.tsx` `handleCloneSession` | 建会话后 `focusPane(新 uid)` |
| `App.tsx` `events.onFocusSession` | 反查 uid → `activateTab(所在标签)` + `focusPane(uid)` |
| `App.tsx` 渲染 stage | `s.uid === activeUid` |
| `SessionTabs.tsx` | 焦点判定改 uid（标签形态在 T5 做） |
| `StatusBar.tsx` | `useSessions((s) => s.active())` 不用改（`active()` 已改） |
| `TerminalView.tsx` | `active` prop 的判定在调用处改成 uid 比较 |

`App.tsx` 里反查 uid 的小工具（放在 `App.tsx` 顶部）：

```ts
/** 由后端的 session id 找到会话的 uid（uid 才是 UI 层的身份）。 */
function uidOfSessionId(sessionId: string): string | undefined {
  return useSessions.getState().sessions.find((s) => s.id === sessionId)?.uid
}
```

- [ ] **Step 8: 跑类型检查**

Run: `npx tsc --noEmit`
Expected: 无错误 —— 若报 `activeId` 不存在，说明还有调用点没改完

- [ ] **Step 9: 提交**

```bash
git add src/store/sessions.ts src/App.tsx src/components/SessionTabs.tsx src/components/StatusBar.tsx src/components/TerminalView.tsx
git commit -m "refactor(sessions): 焦点从 activeId 改为 activeUid，引入分屏布局状态"
```

---

### Task 3: store 的测试重写与新用例

**Files:**
- Modify: `src/store/sessions.test.ts`

**Interfaces:**
- Consumes: T2 的 store 动作
- Produces: 无（只有测试）

- [ ] **Step 1: 重写 `beforeEach`**

```ts
beforeEach(() => {
  useSessions.setState({
    sessions: [],
    tabs: [],
    activeTabId: null,
    activeUid: null,
  })
})
```

- [ ] **Step 2: 重写依赖 `activeId` 的用例**

按规格 §10 的表逐条改：

| 原用例 | 改成 |
|---|---|
| `begin` 后断言 `activeId === 's1'` | 断言 `begin` **只建连接**（`tabs` 仍为空），再 `openTab` 后断言标签建起来、`activeUid` 指向该 uid |
| `remove` 后断言 `activeId` 的落点 | 改成 `closePane` 后焦点落到相邻面板 |
| `replace` 后断言 `activeId === 'real-1'` | 改成断言 `activeUid` 不变（uid 跨重连不变） |
| `describe('useSessions.setActive / active')` | 重写为 `focusPane` / `active()`（按 uid 解析） |
| `move` 相关用例 | 改成 `moveTab`（排序对象从会话变成标签） |

- [ ] **Step 3: 加新用例**

```ts
describe('useSessions.splitPane', () => {
  it('切分不新建标签，面板数 +1', () => {
    const { begin, openTab, splitPane } = useSessions.getState()
    const uid = begin(base)
    openTab(uid, '生产')
    const newUid = 'u2'
    splitPane(uid, 'horizontal', newUid)
    const { tabs } = useSessions.getState()
    expect(tabs).toHaveLength(1)
    expect(leaves(tabs[0].root)).toEqual([uid, newUid])
  })
})

describe('useSessions.closePane', () => {
  it('摘掉叶子，父节点折叠，幸存者占满', () => {
    const { begin, openTab, splitPane, closePane } = useSessions.getState()
    const uid = begin(base)
    openTab(uid, '生产')
    splitPane(uid, 'horizontal', 'u2')
    closePane('u2')
    const { tabs, sessions } = useSessions.getState()
    expect(leaves(tabs[0].root)).toEqual([uid])
    expect(sessions).toHaveLength(1)
  })

  it('关掉组里最后一块 → 标签被删', () => {
    const { begin, openTab, closePane } = useSessions.getState()
    const uid = begin(base)
    openTab(uid, '生产')
    closePane(uid)
    expect(useSessions.getState().tabs).toHaveLength(0)
    expect(useSessions.getState().sessions).toHaveLength(0)
  })

  it('焦点转移到相邻面板', () => {
    const { begin, openTab, splitPane, focusPane, closePane } = useSessions.getState()
    const uid = begin(base)
    openTab(uid, '生产')
    splitPane(uid, 'horizontal', 'u2')
    focusPane(uid)
    closePane(uid)
    expect(useSessions.getState().activeUid).toBe('u2')
  })
})

describe('克隆的凭据字段', () => {
  it('replace 之后 hostId 与 privateKeyPath 仍在', () => {
    const { begin, replace } = useSessions.getState()
    const uid = begin({ ...base, hostId: 'h1', privateKeyPath: '/k/id_ed25519' })
    replace(uid, {
      id: 'real-1',
      label: '生产服务器 · 副本',
      host: '10.0.0.1',
      port: 22,
      username: 'root',
      authType: 'password',
      status: 'connected',
      hostId: 'h1',
      privateKeyPath: '/k/id_ed25519',
    })
    const s = useSessions.getState().sessions[0]
    expect(s.id).toBe('real-1')
    expect(s.status).toBe('connected')
    expect(s.hostId).toBe('h1')
    expect(s.privateKeyPath).toBe('/k/id_ed25519')
  })

  it('id 与 status 都不会是 undefined（SessionInfo 直接展开的坑）', () => {
    const { begin, replace } = useSessions.getState()
    const uid = begin(base)
    replace(uid, {
      id: 'real-1', label: 'x', host: 'h', port: 22, username: 'u',
      authType: 'password', status: 'connected',
    })
    const s = useSessions.getState().sessions[0]
    expect(s.id).toBeTruthy()
    expect(s.status).toBe('connected')
  })
})
```

- [ ] **Step 4: 跑测试**

Run: `npx vitest run src/store/sessions.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/store/sessions.test.ts
git commit -m "test(sessions): 按新的焦点模型重写用例，补分屏与克隆凭据用例"
```

---

### Task 4: SplitStage / Pane / PaneHeader

**Files:**
- Create: `src/components/SplitStage.tsx`
- Create: `src/components/Pane.tsx`
- Create: `src/components/PaneHeader.tsx`

**Interfaces:**
- Consumes: `src/lib/splitTree.ts`；store 的 `setRatio` / `focusPane` / `splitPane`
- Produces:
  - `export default function SplitStage({ tabId }: { tabId: string })` —— 渲染该标签的分屏树

- [ ] **Step 1: 写 `PaneHeader.tsx`**

```tsx
import { useSettings } from '../store/settings'
import { useSessions } from '../store/sessions'
import { useUi } from '../store/ui'

import { Icon } from './Icons'

interface Props {
  uid: string
  label: string
  cwd?: string
  status: string
  active: boolean
  /** 切分按钮 */
  onSplit: (axis: 'horizontal' | 'vertical') => void
  onClose: () => void
  onRenameStart: () => void
  onMenu: (x: number, y: number) => void
}
```

内容：状态点 + 会话名（双击改名）+ cwd + 切分按钮（`⇔ 左右` / `⇕ 上下`，带 `title` 文字）+ 关闭按钮。聚焦时左侧一条 1px `--red` 竖条（CSS 类 `is-active`）。

- [ ] **Step 2: 写 `Pane.tsx`**

内容 = `PaneHeader` + `TerminalView` + 断线浮层：

```tsx
<TerminalView sessionId={session.id} active={active} cwd={session.cwd} />
{session.status !== 'connected' && (
  <SessionOverlay session={session} onReconnect={...} onClose={...} />
)}
```

**`TerminalView` 的 `key` 必须是 `session.uid`** —— 终端实例靠它存活。

- [ ] **Step 3: 写 `SplitStage.tsx`（递归 + 拖拽）**

核心结构：

```tsx
function renderNode(node: PaneNode, path: number[]): React.ReactNode {
  if (node.kind === 'leaf') return <Pane key={node.uid} uid={node.uid} path={path} />
  const [a, b] = node.children
  return (
    <div className={`pane-split is-${node.axis}`}>
      <div className="pane-split-child" style={{ flexGrow: node.ratio }}>
        {renderNode(a, [...path, 0])}
      </div>
      <div
        className="pane-divider"
        onPointerDown={(e) => startDrag(e, path)}
      />
      <div className="pane-split-child" style={{ flexGrow: 1 - node.ratio }}>
        {renderNode(b, [...path, 1])}
      </div>
    </div>
  )
}
```

**分隔线的 path 必须是分裂节点自己的路径** —— 也就是 `path` 本身（渲染时传进来的就是父节点的 path）。拖拽结束时写回：

```ts
// 可用宽度要扣掉分隔线自身的 6px，否则分隔线会跟指针漂
const usable = containerRect.width - DIVIDER_SIZE
const ratio = (e.clientX - containerRect.left - DIVIDER_SIZE / 2) / usable
setRatio(tabId, path, clampRatio(ratio))
```

拖拽要 `setPointerCapture` + `requestAnimationFrame` 节流；松手时解除光标锁定（复用 `src/lib/drag.ts` 的 `lockDragCursor`）。

- [ ] **Step 4: 类型检查**

Run: `npx tsc --noEmit`
Expected: 无错误

- [ ] **Step 5: 提交**

```bash
git add src/components/SplitStage.tsx src/components/Pane.tsx src/components/PaneHeader.tsx
git commit -m "feat(split): 分屏树的递归渲染与分隔线拖拽"
```

---

### Task 5: SessionTabs 渲染标签

**Files:**
- Modify: `src/components/SessionTabs.tsx`

**Interfaces:**
- Consumes: store 的 `tabs` / `activeTabId` / `activateTab` / `renameTab` / `moveTab`
- Produces: `onTabMenu?: (tabId: string, x: number, y: number) => void`（新增 prop，标签右键菜单）

- [ ] **Step 1: 改渲染目标**

把 `sessions.map(...)` 换成 `tabs.map(...)`。每个标签条目渲染：

- 标签标题（`tab.title`）
- **聚合状态点**：组内所有会话取「最差」状态（`failed` > `disconnected` > `reconnecting` > `connecting` > `connected`）
- **分屏徽标**：面板数 > 1 时显示 `▣2`（`paneCount(tab.root)`）

- [ ] **Step 2: 改交互**

- 点击 → `activateTab(tab.id)`
- 双击 → 改标签标题（走 `renameTab`；输入框那套照现有实现改）
- 关闭按钮 → `onCloseTab(tab.id)`（由 `App.tsx` 弹一次确认框后逐个 `closePane`）
- 右键 → `onTabMenu(tab.id, x, y)`
- 拖拽排序 → `moveTab`（把现有 `move` 改成 `moveTab`，落点算法不用改）

- [ ] **Step 3: 类型检查 + 提交**

```bash
npx tsc --noEmit
git add src/components/SessionTabs.tsx
git commit -m "feat(split): 标签栏改为渲染分屏组"
```

---

### Task 6: App.tsx 接线

**Files:**
- Modify: `src/App.tsx`

**Interfaces:**
- Consumes: T4 的 `SplitStage`、T5 的 `SessionTabs`、store 的全部动作
- Produces: 无

- [ ] **Step 1: stage 改成渲染标签的分屏树**

```tsx
<div className="stage">
  {tabs.length === 0 ? (
    <EmptyState hostCount={hosts.length} onConnect={...} />
  ) : (
    tabs.map((tab) => (
      <div
        key={tab.id}
        className={`tab-stage${tab.id === activeTabId ? ' is-active' : ''}`}
        // visibility 保留布局尺寸 —— 终端不会塌成 0×0，屏幕内容也不丢
        style={{ visibility: tab.id === activeTabId ? 'visible' : 'hidden' }}
      >
        <SplitStage tabId={tab.id} />
      </div>
    ))
  )}
</div>
```

- [ ] **Step 2: 接切分**

```ts
/** 切分：以某个面板为基准，切出一条新的连接。 */
const handleSplit = useCallback(async (uid: string, axis: 'horizontal' | 'vertical') => {
  const store = useSessions.getState()
  const src = store.sessionOf(uid)
  if (!src) return

  const newUid = `split-${crypto.randomUUID()}`
  const pendingId = `pending-${++pendingSeq}`

  // 先摆出面板（占位会话），再异步连
  store.begin(
    {
      id: pendingId,
      label: `${src.label} · 副本`,
      host: src.host,
      port: src.port,
      username: src.username,
      authType: src.authType,
      // 凭据字段必须带上 —— 否则克隆出来的面板断线后重连不了
      hostId: src.hostId,
      privateKeyPath: src.privateKeyPath,
    },
    { uid: newUid },
  )
  store.splitPane(uid, axis, newUid)
  store.focusPane(newUid)

  try {
    const info = await sessionApi.clone(src.id, src.label)
    // replace 是整体替换 —— 逐字段搬，别展开 info
    useSessions.getState().replace(pendingId, {
      id: info.sessionId,
      label: info.label,
      host: info.host,
      port: info.port,
      username: info.username,
      authType: info.authType,
      status: 'connected',
      handshakeMs: info.handshakeMs,
      hostId: src.hostId,
      privateKeyPath: src.privateKeyPath,
    })
  } catch (e) {
    // 失败也要走 closePane —— 直接删会话会在树上留一个死叶子
    useSessions.getState().closePane(newUid)
    reportError('切分失败', e as never)
  }
}, [reportError])
```

**注意**：`pendingId` 必须自己握住 —— `replace` 要用它定位占位会话。别指望 `begin` 给你回传。

- [ ] **Step 3: 接关闭**

- 面板头 ✕ / `SessionOverlay` ✕ / 面板右键「关闭面板」→ 确认框 → `closePane(uid)`
- 标签栏关闭 → **一次**确认框（文案说清会关掉几条连接）→ 逐个 `closePane(uid)`
- `closePane` 自己不弹框

- [ ] **Step 4: 接菜单**

把现有的会话右键菜单拆成两个：

- **面板菜单**（面板头右键）：重命名（`renamePane`）/ 克隆为新面板 / 断开连接 / 关闭面板 / 水平切分 / 垂直切分
- **标签菜单**（标签右键）：重命名标签（`renameTab`）/ 克隆为新标签 / 水平切分 / 垂直切分 / 关闭标签

- [ ] **Step 5: 接 `onFocusSession` 反查**

```ts
events.onCwd(...)  // 不变
events.onFocusSession((e) => {
  const uid = uidOfSessionId(e.sessionId)
  if (!uid) return
  const tabId = useSessions.getState().tabOf(uid)
  if (tabId) useSessions.getState().activateTab(tabId)
  useSessions.getState().focusPane(uid)
})
```

- [ ] **Step 6: `EmptyState` 条件**

`sessions.length === 0` → `tabs.length === 0`。

- [ ] **Step 7: 类型检查 + 提交**

```bash
npx tsc --noEmit
git add src/App.tsx
git commit -m "feat(split): 接通分屏的切分、关闭与焦点"
```

---

### Task 7: 快捷键

**Files:**
- Create: `src/hooks/useHotkeys.ts`

**Interfaces:**
- Consumes: store 的 `splitPane` / `closePane` / `focusPane` / `activeUid`
- Produces: `export function useHotkeys(): void`

- [ ] **Step 1: 写 hook**

```ts
/**
 * 全局快捷键。
 *
 * - ⌘D      垂直切分（上下叠放）
 * - ⌘⇧D     水平切分（左右并排）
 * - ⌘⇧W     关闭当前面板
 * - ⌘⌥←→   沿 DFS 序上一个 / 下一个面板
 * - ⌘⌥↑↓   空间导航（正上方 / 正下方的面板）
 *
 * **输入框里一律屏蔽** —— 改名字的时候按 ⌘D 不能把面板切了。
 */
export function useHotkeys(): void { ... }
```

要点：

- 用 `window.addEventListener('keydown', handler, true)`（与现有字号快捷键一致）。
- 判定 `e.metaKey`（macOS 的 ⌘；Windows / Linux 上 ⌘ 即 Ctrl）。**不要用 `e.ctrlKey`** —— 现有字号快捷键刻意避开了 macOS 的 `Cmd`，但分屏快捷键就该用 Cmd。
- 屏蔽条件：`INPUT` / `TEXTAREA` / `contentEditable` 目标，或 `useUi` 的 `renamingTarget` 非空。
- `⌘⇧W` 关闭面板：**先弹确认框**，再 `closePane`。
- `⌘⌥↑↓` 的空间导航：用 `getBoundingClientRect()` 量每块面板的矩形，取「中心点 y 在当前面板之上（或之下）**且**水平投影有重叠」的那些里中心点距离最近的一块。**不要用树的 `axis`/`ratio` 反推** —— 嵌套切分下那套推导不成立。

- [ ] **Step 2: 在 `App.tsx` 里挂上**

```ts
useHotkeys()
```

- [ ] **Step 3: 类型检查 + 提交**

```bash
npx tsc --noEmit
git add src/hooks/useHotkeys.ts src/App.tsx
git commit -m "feat(split): 分屏快捷键"
```

---

### Task 8: CSS

**Files:**
- Modify: `src/styles/components.css`

- [ ] **Step 1: 加样式**

```css
/* ── 分屏 ─────────────────────────────────── */

.tab-stage {
  position: absolute;
  inset: 0;
}

.pane-split {
  display: flex;
  width: 100%;
  height: 100%;
  min-height: 0;
}
.pane-split.is-horizontal { flex-direction: row; }
.pane-split.is-vertical { flex-direction: column; }

.pane-split-child {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

/* 分隔线：6px 占位（3px 拖拽热区），视觉上只画 1px */
.pane-divider {
  flex: 0 0 6px;
  cursor: col-resize;
  background: transparent;
  position: relative;
}
.pane-split.is-vertical > .pane-divider {
  cursor: row-resize;
}
.pane-divider::after {
  content: '';
  position: absolute;
  inset: 0;
  background: var(--line);
  transition: background 0.12s var(--ease);
}
.pane-divider:hover::after,
.pane-divider.is-dragging::after {
  background: var(--red);
}

.pane {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
  position: relative;
}

.pane-head {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 24px;
  flex: 0 0 24px;
  padding: 0 8px;
  background: var(--ink-800);
  border-bottom: 1px solid var(--line-soft);
  border-left: 1px solid transparent;
  font-family: var(--font-mono);
  font-size: var(--fs-meta);
  color: var(--cream-2);
}
.pane.is-active > .pane-head {
  border-left-color: var(--red);
  color: var(--cream);
}

.pane-head-cwd {
  color: var(--cream-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pane-head-actions {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 4px;
  opacity: 0;
  transition: opacity 0.12s var(--ease);
}
.pane:hover .pane-head-actions { opacity: 1; }

.tab-badge {
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--cream-3);
}
```

- [ ] **Step 2: 验证 + 提交**

```bash
npx tsc --noEmit
git add src/styles/components.css
git commit -m "feat(split): 分屏与面板头的样式"
```

---

### Task 9: TerminalView 的 resize 节流与 renamingTarget

**Files:**
- Modify: `src/components/TerminalView.tsx`
- Modify: `src/store/ui.ts`

**Interfaces:**
- Consumes: store 的 `renamingTarget`
- Produces: 无

- [ ] **Step 1: `ui.ts` 换掉 `renamingSessionId`**

```ts
/** 正在改名的目标。标签标题与会话名是两回事，所以要带 kind。 */
export interface RenamingTarget {
  kind: 'tab' | 'pane'
  id: string
}
```

`renamingSessionId: string | null` → `renamingTarget: RenamingTarget | null`，配套的 `setRenamingSession` → `setRenamingTarget`。

- [ ] **Step 2: `TerminalView.tsx` 跟着换**

`TerminalView.tsx:238` 读 `renamingSessionId`（改名时不抢焦点）→ 改成读 `renamingTarget`，非空就跳过聚焦。

- [ ] **Step 3: 给 `session_resize` 加节流**

`ResizeObserver` 回调里现在每次都发 `sessionApi.resize`。拖分隔线时这会每秒几十次 —— 远端 PTY 会被打爆。改成节流 ~80ms，**并保证尾调用**（松手那一刻的最终尺寸一定要发出去）：

```ts
/**
 * 尺寸上报的节流器。
 *
 * 拖分隔线时尺寸每帧都在变，逐次上报会把远端 PTY 打爆；
 * 但**尾调用必须保证** —— 不然松手后远端会停在倒数第二个尺寸上。
 */
function createResizeThrottle(fn: (cols: number, rows: number) => void, ms: number) {
  let last = 0
  let timer: number | null = null
  let pending: { cols: number; rows: number } | null = null
  return (cols: number, rows: number) => {
    pending = { cols, rows }
    const now = Date.now()
    const wait = Math.max(0, ms - (now - last))
    if (timer !== null) return
    timer = window.setTimeout(() => {
      timer = null
      last = Date.now()
      if (!pending) return
      fn(pending.cols, pending.rows)
      pending = null
    }, wait)
  }
}
```

把这个节流器抽到 `src/lib/resizeThrottle.ts`（可测），`TerminalView` 用它包住 `sessionApi.resize`。

> 顺带惠及「拖动文件面板改宽度」的既有场景 —— 那个路径今天也是逐次上报。

- [ ] **Step 4: 测试 + 提交**

给 `src/lib/resizeThrottle.ts` 写单测（用 `vi.useFakeTimers()`）：连续调用只发一次、尾调用一定发。

```bash
npx vitest run src/lib/resizeThrottle.test.ts
git add src/components/TerminalView.tsx src/store/ui.ts src/lib/resizeThrottle.ts src/lib/resizeThrottle.test.ts
git commit -m "perf(terminal): 尺寸上报节流，改名状态改为通用目标"
```

---

### Task 10: 克隆凭据修复

**Files:**
- Modify: `src/App.tsx`（`handleCloneSession`）
- Modify: `src/App.tsx`（`handleSplit`，T6 写的那个）

**Interfaces:**
- Consumes: 无

- [ ] **Step 1: 修 `handleCloneSession`**

现有代码建会话状态时只带了 `id/label/host/port/username/authType`，**没带 `hostId` 和 `privateKeyPath`** —— 克隆出来的会话断线后重连必然失败（缺陷 #43 家族）。改成从源会话抄过来。

- [ ] **Step 2: 确认切分克隆也带上了**

T6 的 `handleSplit` 已经带了 —— 但要**逐字段核对** `replace` 的入参：`id` / `label` / `host` / `port` / `username` / `authType` / `status` 一个都不能漏，`hostId` / `privateKeyPath` 要显式补上。

- [ ] **Step 3: 验证 + 提交**

```bash
npx tsc --noEmit
npx vitest run
git add src/App.tsx
git commit -m "fix(ssh): 克隆会话带上凭据字段，断线后能自动重连"
```

---

### Task 11: 走查、构建与文档

**Files:**
- Modify: `docs/使用手册.md`、`README.md`

- [ ] **Step 1: 全量验证**

```bash
npx tsc --noEmit
npx vitest run
npm run build
```

Expected: 全绿

- [ ] **Step 2: 手工走查清单**

| 场景 | 期望 |
|---|---|
| 连上一台机器 → 切标签 | 老行为不变，标签栏还是那台机器 |
| 面板头点「⇔ 左右」 | 出现两块面板，新面板在右 |
| 新面板的克隆 | 与源面板**同名不同连接**；断开后能自动重连 |
| 拖分隔线 | 两块面板宽度跟着变；远端 `stty size` 与之一致 |
| 关掉一块面板 | 另一块占满整块区域 |
| 关掉标签 | 一次确认框；组内所有连接一起断 |
| 切标签 | 恢复上次聚焦的面板 |
| `⌘D` / `⌘⇧D` / `⌘⇧W` / `⌘⌥←→` | 与面板头按钮行为一致 |
| 改名输入框里按 `⌘D` | **不切分**（快捷键被屏蔽） |
| 切到别的标签再切回来 | 终端屏幕内容还在（`visibility` 没塌尺寸） |
| 断网 → 恢复 | 两块面板各自自动重连，终端内容不丢 |

- [ ] **Step 3: 补文档**

`docs/使用手册.md` 与 `README.md` 补一节「分屏」：怎么切、怎么拖、快捷键表、克隆面板的重连行为。

- [ ] **Step 4: 提交**

```bash
git add docs/使用手册.md README.md
git commit -m "docs: 补分屏的用法说明"
```

---

## 验收标准

1. 一个标签里能同时显示多块面板，方向与比例都可调。
2. 每块面板是一条**独立**的 SSH 连接：各自的 PTY、行列数、cwd、状态互不干扰。
3. 克隆出来的面板断线后能自动重连（`hostId` / `privateKeyPath` 都在）。
4. 切标签 / 切面板不丢终端屏幕内容。
5. 关闭面板后剩余面板占满空间；关闭标签一次确认框断开全部连接。
6. 树上不残留死会话（任何移除会话的入口都走 `closePane`）。
7. `npm test` 与 `npm run build` 全绿；Rust 侧零改动。
