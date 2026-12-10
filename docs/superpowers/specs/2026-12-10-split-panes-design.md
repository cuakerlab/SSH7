# SSH7 — 会话分屏设计规格

> 状态：待评审 · 日期：2026-12-10 · 上游：[2026-11-24-ssh7-design.md](2026-11-24-ssh7-design.md)

---

## 1. 目标与非目标

### 目标

1. **同屏对比**：一条会话可以切成多个面板并排显示，方便在同一个页面里比对两台机器 / 同一台机器的两个状态。
2. **一个标签 = 一组分屏**：标签栏的语义从「一个标签 = 一条连接」升级为「一个标签 = 一组连接」，组内是一棵分屏树。
3. **每块面板 = 一条独立 SSH 连接**：各自有独立的 PTY、独立的行列数、独立的 cwd，互不干扰。
4. **可拖拽的分隔线**：默认对半，用户可调。
5. **后端零改动**：全部功能在前端完成，复用已有的 `session_clone` / `session_resize` / 事件机制。

### 非目标

- 不做分屏布局的持久化（重启后不恢复上次的面板排布）—— 会话本身就不持久化，布局持久化单独再议。
- 不做「把会话拖到另一个标签」这种跨组拖拽（只支持同组内调整分隔线比例）。
- 不做面板的任意拖拽重排（面板位置只由切分动作决定）。
- 不改 Rust 侧任何代码。

---

## 2. 现状与问题

当前模型（见 [App.tsx](../../src/App.tsx)、[store/sessions.ts](../../src/store/sessions.ts)）：

| 概念 | 现状 |
|---|---|
| 会话 | `sessions: SessionState[]`，扁平行，按后端 `sessionId` 索引 |
| 焦点 | `activeId: string \| null`，**全局唯一**的一个会话 |
| 显示 | `.stage` 里每个会话渲染成一个 `.stage-pane`（`position:absolute; inset:0`），非激活的用 `visibility:hidden` |
| 标签栏 | 一个标签 = 一个会话，显示状态点、名字、cwd |
| 终端 | 每会话一个 xterm 实例，`key` 用跨重连不变的 `uid`，重连时只换数据源不重建 |

这个模型**没有层级**：一个屏幕区域只能显示一个会话。要同屏对比，只能开两个窗口。

### 关键不变式（改造后必须守住）

1. **终端实例靠 `uid` 存活**：`uid` 跨重连不变，是 React `key` 与 xterm 实例的锚点。分屏树必须引用 `uid`，**不能引用后端 `sessionId`**（重连会变）。
2. **未激活的终端照样挂载**：用 `visibility:hidden` 而不是条件渲染 —— 前者保留布局尺寸（xterm 不会塌成 0×0），同时屏幕内容不丢。
3. **后端凭据不经过前端**：克隆会话走 `session_clone`，凭据在 Rust 侧复用。

---

## 3. 布局模型

### 3.1 分屏树

组内的排布是一棵**二叉树**：

```ts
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
```

- **叶子** = 一个会话（一条独立 SSH 连接）。
- **内部节点** = 一次切分。`axis` 决定两个孩子的排列方向，`ratio` 决定分隔线的位置。

### 3.2 方向约定

| 名称 | `axis` | 排法 | 分隔线 |
|---|---|---|---|
| **水平切分** | `horizontal` | 左右并排 | 竖线 |
| **垂直切分** | `vertical` | 上下叠放 | 横线 |

即：**分隔线与面板的排列方向互相垂直**。切分出来的第二个面板永远在原面板的**右边**（水平）或**下边**（垂直）。

### 3.3 树操作（`src/lib/splitTree.ts`，纯函数）

| 函数 | 语义 |
|---|---|
| `leaves(node): string[]` | 按 DFS 序收集全部叶子 uid —— 焦点移动的顺序依据 |
| `splitLeaf(node, uid, axis, newUid): PaneNode` | 把含 `uid` 的叶子换成 `split` 节点：`children = [原叶子, 新叶子]`，`ratio = 0.5` |
| `removeLeaf(node, uid): PaneNode \| null` | 摘掉叶子；父分裂节点只剩一个孩子时**折叠**（幸存孩子占满空间）；根是叶子时返回 `null`（组变空） |
| `setRatio(node, path, ratio): PaneNode` | 按路径改比例。**`path` 指向分裂节点本身**（见下方路径约定） |
| `findLeaf(node, uid): PaneNode \| null` | 反查叶子 |
| `pathTo(node, uid): number[] \| null` | 定位**叶子**的路径（从根起、每层一个子下标） |

**路径约定（必须写死，否则实现者会传错节点）：**

- 路径是从根出发、每层一个子下标（0 或 1）组成的数组。
- `pathTo(node, uid)` 返回**叶子**的路径，例如根是 split、叶子在左孩子里 → `[0]`。
- 比例挂在**分裂节点**上，不在叶子上。所以分隔线回写比例时：
  **分隔线的 path = `pathTo(leaf).slice(0, -1)`**（去掉叶子那一段，得到父分裂节点的路径），再交给 `setRatio`。
- 反过来，`setRatio` 收到的 path 若指向叶子，是**无效调用**（实现里要断言/忽略，不能默默改错节点）。

这些函数不依赖 React / store，**全部有单元测试**。

---

## 4. 状态模型

### 4.1 会话（连接）

`SessionState` **保持不变** —— `uid` / `id` / `status` / `cwd` / `cols` / `rows` 等字段一个不动。连接生命周期（连接、重连、断开）与分屏布局正交。

### 4.2 布局（标签 + 树）

在同一个 store（`src/store/sessions.ts`）里新增：

```ts
export interface TabLayout {
  /** 标签 id */
  id: string
  /** 标签标题 —— 独立于会话名，默认取组内首个会话的名字 */
  title: string
  /** 组内的分屏树 */
  root: PaneNode
  /** 组内焦点所在的面板（会话 uid）。组内还没有会话时为 null */
  focusUid: string | null
}
```

```ts
interface SessionsStore {
  sessions: SessionState[]
  tabs: TabLayout[]
  /** 当前显示的标签 */
  activeTabId: string | null
  /** 当前获得键盘焦点的面板（会话 uid）—— 全窗口唯一 */
  activeUid: string | null
}
```

**为什么放在同一个 store**：会话与面板是 1:1 的（一个叶子就是一个会话）。拆成两个 store 必然出现「树里还挂着叶子、会话已经没了」这类悬挂引用；放一起则「增删面板」永远是同一个原子操作。

**`focusUid` 为 null 时的兜底**：组内还没有面板时为 null；一旦组内出现面板，就取**第一个叶子**作为焦点（而不是留 null 让各处自己判空）。

### 4.3 `activeId` 的退役

`activeId`（后端 `sessionId`）退役。焦点一律用 `uid`：

- `TerminalView` 的 `active` prop → 比较 `session.uid === activeUid`
- `StatusBar` / `FilePanel` 的「当前会话」→ 由 `activeUid` 解析出 `SessionState`（store 提供 `sessionOf(uid)`）
- 后端事件（`onCwd` / `onClosed` / `onError`）仍按 `sessionId` 投递 → 那里用 `patch(sessionId, …)`（不变）

`SessionState.uid` 本来就存在，只是此前只用作 React `key`；现在它同时是**分屏树里的身份**。

**受影响的调用点（一个都不能漏）**：

| 位置 | 现状 | 改造后 |
|---|---|---|
| `store/sessions.ts` `begin` | 置 `activeId = s.id` | 建标签并置 `activeUid = 新会话 uid` |
| `store/sessions.ts` `replace` | 占位会话被真实会话替换时跟随切换 `activeId` | 改为跟随切换 `activeUid`（uid 不变，天然不变） |
| `store/sessions.ts` `remove` | 关闭当前会话时落到最后一个会话 | 改为：摘掉叶子 → 焦点落到相邻面板；标签空了就删标签 |
| `store/sessions.ts` `active()` | 按 `activeId` 找会话 | 改为按 `activeUid` 找 |
| `App.tsx` `switchToHostSession` | `setActive(existing.id)` | `focusPane(existing.uid)` |
| `App.tsx` `handleActivateHost` | `setActive(existing.id)` | `focusPane(existing.uid)` |
| `App.tsx` `handleOpenInWindow`（`switch` 分支） | `setActive(result.sessionId)` | 后端给的是 `sessionId` → 先反查 uid，再 `focusPane(uid)` |
| `App.tsx` `handleCloneSession` | `setActive(info.sessionId)` | 新建会话后 `focusPane(新 uid)` |
| `App.tsx` `events.onFocusSession` | `setActive(e.sessionId)` | 反查 uid → `activateTab(所在标签)` + `focusPane(uid)` |
| `App.tsx` 渲染 stage | `s.id === activeId` | `s.uid === activeUid`（且该面板所属标签是 `activeTabId`） |
| `SessionTabs.tsx` | 渲染 `sessions`、比较 `activeId` | 渲染 `tabs`、比较 `activeTabId` |
| `StatusBar.tsx` | `useSessions(s => s.active())` | 改为按 `activeUid` 解析 |
| `FilePanel.tsx` | `activeSession` | 改为按 `activeUid` 解析（文件面板属于**焦点面板**） |

### 4.4 store 的动作

| 动作 | 说明 |
|---|---|
| `begin(s, opts?)` | 新建连接。`opts.uid` 允许外部指定 uid（切分时要用占位 uid 建树），缺省仍由 store 生成。**它只管连接，不管标签** |
| `openTab(uid, title)` | 建一个只有单叶子的标签，并激活它。**建标签的唯一入口** |
| `activateTab(tabId)` | 切标签，并把焦点恢复到该标签的 `focusUid` |
| `renameTab(tabId, title)` | 改标签标题（不动会话） |
| `closeTab(tabId)` | 关掉整组：**返回该组所有会话的 uid**，由上层逐个走 `closePane`（见 §6.3） |
| `splitPane(uid, axis, newUid)` | 切分：以 `uid` 为基准切出新面板 |
| `closePane(uid)` | 关掉一个面板：摘叶子 + 折叠 + 焦点转移 + 从 `sessions` 移除（**唯一的会话移除入口**，见 §6.2） |
| `focusPane(uid)` | 聚焦某个面板（同时激活它所在的标签） |
| `moveTab(tabId, toIndex)` | 标签拖拽排序（沿用现有 `move` 的语义，只是对象从会话变成标签） |
| `setRatio(tabId, path, ratio)` | 拖拽分隔线回写比例（`path` 见 §3.3） |
| `tabOf(uid)` | 反查面板所在标签（供 `onFocusSession` 用） |
| `sessionOf(uid)` | 反查会话（供 `StatusBar` / `FilePanel` 解析焦点会话） |

**`begin` 与 `openTab` 的分工**：`begin` 只管「多了一条连接」，`openTab` 只管「多了一个标签」。普通建连走 `begin` + `openTab` 两步；切分走 `begin`（带占位 uid）+ `splitPane` 两步 —— **切分不会新建标签**。

**占位 id 的编号归谁管**：`pending-N` 计数目前是 `App.tsx` 的模块级 `pendingSeq`。切分也要造占位会话，所以这个计数器要提到 store 里（或另开一个 `nextPendingId()` 工具），避免两处各自编号撞号。

---

## 5. 渲染

### 5.1 组件结构

```
App.tsx
├─ SessionTabs            标签栏（渲染标签，不再渲染会话）
└─ .stage
   └─ 每个标签一个 .tab-stage（visibility 控制显隐）
      └─ SplitStage        递归渲染分屏树
         ├─ 叶子  → Pane（面板头 + TerminalView + SessionOverlay）
         └─ 分裂  → .pane-split（flex 行/列）+ PaneDivider
```

新增 / 改动的文件：

| 文件 | 职责 |
|---|---|
| `src/lib/splitTree.ts`（新） | 树的纯函数 |
| `src/components/SplitStage.tsx`（新） | 递归渲染树；分隔线拖拽 |
| `src/components/PaneHeader.tsx`（新） | 面板标题栏 |
| `src/components/Pane.tsx`（新） | 单块面板：面板头 + `TerminalView` + `SessionOverlay`（把叶子渲染的活儿从 `SplitStage` 里拆出来） |
| `src/hooks/useHotkeys.ts`（新） | 全局快捷键（切分 / 关面板 / 移焦） |
| `src/store/sessions.ts`（改） | 加 `tabs` / `activeTabId` / `activeUid` 与全部动作；退役 `activeId` |
| `src/store/ui.ts`（改） | `renamingSessionId` → 改成能指面板/标签的 `renamingTarget`（标签改名与面板改名是两回事） |
| `src/components/SessionTabs.tsx`（改） | 渲染标签（不再是渲染会话） |
| `src/App.tsx`（改） | 接线：切分 / 关闭 / 聚焦 / `onFocusSession` 反查 / `EmptyState` 条件 |
| `src/components/TerminalView.tsx`（改） | `active` 判定改用 uid；`session_resize` 节流 |
| `src/styles/components.css`（改） | 分隔线、面板头、徽标样式 |

### 5.2 尺寸

- 分裂容器用 flex：`axis=horizontal` → `flex-direction: row`，`axis=vertical` → `column`。
- 两个孩子的 `flex-grow` 分别为 `ratio` 与 `1 - ratio`，`flex-basis: 0`。
- 分隔线占位固定 6px（水平切分时是竖条 6px 宽，垂直切分时是横条 6px 高），视觉上只画 1px 线，其余留作拖拽热区。

**分隔线宽度的换算必须写死**：容器宽度 `W` 里要扣掉分隔线的 6px，所以比例是相对 **`W - 6`** 而不是 `W`：

```
可用宽度 = 容器宽 - 6
ratio    = (指针位置 - 容器左边缘 - 3) / 可用宽度     // 3 = 分隔线自身宽度的一半
```

不扣这 6px，分隔线会跟指针差几个像素，拖久了会漂。

### 5.3 「非激活标签也要挂载」

`.tab-stage` 用 `position:absolute; inset:0` + `visibility:hidden`（非激活时）。`visibility` 不影响布局，容器尺寸保持不变 —— xterm 的 `ResizeObserver` 不会收到 0×0，终端实例与屏幕内容都保住。

### 5.4 面板头

每块面板顶部一条 24px 高的窄栏：

```
┌──────────────────────────────────────────┐
│ ● root@prod · 副本    /srv/app   ⇔ ⇕  ✕ │
└──────────────────────────────────────────┘
```

- 左：8px 状态点（复用现有 `status-dot`）+ 会话名。
- 中：cwd（`--cream-3`，等宽）。
- 右：切分按钮（水平 / 垂直）、关闭按钮 —— 平时隐藏，hover 时淡入。
- **点击面板头 = 聚焦该面板**（焦点与「当前活动会话」是同一件事）。
- 聚焦的面板：名字用 `--cream`，左侧一条 1px `--red` 竖条标示。

### 5.5 标签栏

标签条目渲染的是**标签**，不是会话：

- 标签标题（独立字段）。
- **聚合状态点**：组内所有会话里取「最差」的那个（`failed` > `disconnected` > `reconnecting` > `connecting` > `connected`）。
- **分屏徽标**：面板数 > 1 时显示 `▣2`（`--cream-3`，等宽小字）。
- 关闭按钮 → 关闭**整组**。**一次**确认框，文案说清会关掉几条连接（例：「关闭标签「生产」？该标签下的 3 条连接会一并断开。」），确认后逐个走 `closePane`（不再逐个弹框，见 §6.3）。
- 双击 → 改标签标题。
- 右键菜单：重命名标签 / 水平切分 / 垂直切分 / 关闭标签。
- 拖拽排序沿用现有实现，只是排序对象从会话变成标签。

---

## 6. 交互流程

### 6.1 切分

触发：面板头按钮 / 右键菜单 / `⌘D` / `⌘⇧D`。

```
1. 同步：生成新 uid U2
         sessions.begin({ id: 'pending-N', uid: U2, status: 'connecting',
                          hostId: 源会话的 hostId,
                          privateKeyPath: 源会话的 privateKeyPath }, { uid: U2 })
         树上 splitLeaf(root, uid, axis, U2)     ← 面板立刻出现
         activeUid = U2
2. 异步：sessionApi.clone(源会话的 sessionId)   ← Rust 侧复用凭据开第二条连接
3. 成功：sessions.replace('pending-N', next)    ← uid 沿用 U2，树完全不动
4. 失败：移除占位会话 + 提示条报错
```

`uid` 沿用是关键：树的引用不变，终端实例不重建，屏幕内容不丢。

**必须带上 `hostId` 与 `privateKeyPath`（这是硬要求，不是可选优化）**

`session_clone` 返回的 `SessionInfo`（Rust `types.rs`）只有 `host_id`，**没有 `private_key_path`**。而重连请求 `buildReconnectRequest` 恰恰靠这两个字段取回凭据：

- 少了 `hostId` → Rust 从凭据库取不到密码 → `AuthFailed`；
- 少了 `privateKeyPath` → 私钥认证的主机连私钥都找不到 → `InvalidInput`。

所以克隆出来的面板**能连上，但一断就再也重连不了**。切分时必须从源会话把这两个字段抄过来，让克隆面板的重连能力与源会话**完全一致**。

> 顺带修一个现存的同类缺陷：现有「克隆为新会话」（`App.tsx` 的 `handleCloneSession`）建会话状态时同样只带了 `id/label/host/port/username/authType`，**没带 `hostId` 和 `privateKeyPath`** —— 克隆出来的会话同样断线即废（缺陷 #43 家族）。本次一并修掉。

### 6.2 关闭面板

```
1. 确认框（沿用现有 ConfirmDialog 文案）
2. closePane(uid)：摘叶子 → 父节点塌成一个孩子 → 该孩子占满空间
3. 从 sessions 移除  →  App 现有的 effect 会断开 SSH 连接
4. 焦点转移到相邻面板（DFS 序的下一个叶子）
5. 若该标签已经没有面板 → 删除标签
```

**所有「移除会话」的入口都必须走 `closePane`** —— 这是防止「树上挂着死会话」的硬约束。现有四个入口全部要改：

| 入口 | 现状 | 改造后 |
|---|---|---|
| 面板头 ✕ | 不存在 | `closePane(uid)` |
| `SessionOverlay` 的关闭按钮（`App.tsx:839`） | `removeSession(s.id)` | `closePane(uid)` |
| 会话右键菜单「关闭会话」（`App.tsx` 菜单） | `removeSession(s.id)` | `closePane(uid)` |
| 标签栏关闭按钮 | `removeSession(s.id)` | `closeTab(tabId)` → 逐个 `closePane` |

`closePane` 是**唯一**从 `sessions` 里移除会话的路径（`store/sessions.ts` 的 `remove` 不再对外暴露）。

### 6.3 关闭标签

**一次**确认框 → 文案说清会关掉几条连接 → 确认后对该组每个会话调用 `closePane(uid)`（内部不再弹框）→ 标签空了自动删除 → 焦点落到相邻标签。

### 6.4 拖拽分隔线

```
pointerdown  → setPointerCapture，记录起始 ratio
pointermove  → rAF 节流：按分隔线在容器内的相对位置算新 ratio
               （扣除分隔线自身 6px，见 §5.2）
               夹取到 [0.15, 0.85]（每块面板至少 15%）
               → setRatio(tabId, 分隔线 path, ratio)
               → 布局实时变化 → xterm 的 ResizeObserver 自动 refit
pointerup    → 结束拖拽，解除光标锁定
```

**IPC 节流是必须的**：`session_resize` 会触发远端 PTY 重新排版，拖一次发几百个请求会把远端打爆。做法是在 `TerminalView` 的 `ResizeObserver` 回调里把 `sessionApi.resize` 节流到 ~80ms。这个改动同时惠及「拖动文件面板改宽度」的既有场景。

**尾调用必须保证**：节流后松手那一刻的最终尺寸一定要发出去 —— 否则远端 PTY 会停在倒数第二个尺寸上（肉眼看是「终端内容对不齐」）。分隔线代码拿不到 `TerminalView` 实例，所以尾调用只能做在 `TerminalView` 内部（节流器自己保证 trailing edge），**不能**指望分隔线在 `pointerup` 时补发。

### 6.5 焦点

- 点击面板 / 面板头 → 聚焦该面板。
- `⌘⌥←→` → 在**当前标签**的 DFS 序里上一个 / 下一个叶子（线性顺序，与树的形状无关）。
- `⌘⌥↑↓` → **空间导航**：找几何上位于当前面板正上方 / 正下方、且水平投影有重叠的那个面板；没有就不动。
- 切换标签 → 恢复到该标签上次聚焦的面板。

---

## 7. 快捷键

| 快捷键 | 动作 |
|---|---|
| `⌘D` | **垂直切分**（上下叠放） |
| `⌘⇧D` | **水平切分**（左右并排） |
| `⌘⇧W` | 关闭当前面板 |
| `⌘⌥←` `⌘⌥→` | 沿 DFS 序上一个 / 下一个面板 |
| `⌘⌥↑` `⌘⌥↓` | 空间导航：正上方 / 正下方的面板 |

- macOS 用 `⌘`，Windows / Linux 上 `⌘` 即 `Ctrl`。
- 现有 `Ctrl +/-/0` 调整终端字号**保持不变**（它刻意避开了 macOS 的 `Cmd`）。
- `⌘W` 不占用（会关窗口），关闭面板用 `⌘⇧W`。
- 快捷键处理放在新 hook `src/hooks/useHotkeys.ts`，不继续往已 914 行的 `App.tsx` 里堆。

**注意 `⌘D` 的方向与常见约定相反**：多数终端（iTerm2、Windows Terminal、VS Code）里 `⌘D` 意味的是**左右**切分，本设计里 `⌘D` 是**上下**切分（遵循 §3.2 的方向约定）。这是有意为之，但要在界面上说清楚 —— 面板头的切分按钮会带文字提示（`⇔ 左右` / `⇕ 上下`），避免用户按错。

---

## 8. 后端影响

**Rust 侧零改动。** 逐条核对：

| 后端能力 | 现状 | 是否需要改 |
|---|---|---|
| `session_clone` | Rust 侧复用凭据建新连接，标签为「X · 副本」 | 否 |
| `session_resize` | 按 `sessionId` 设置 PTY 行列数 | 否 |
| `session_disconnect` / `session_attach` | 按 `sessionId` | 否 |
| 事件投递 | 按 `sessionId` + 窗口标签定向 | 否 |
| 凭据复用 | 克隆时复用源会话内存里的 `credential`，前端不碰明文 | 否 |

「零改动」的依据是上表：**分屏流程只用到 `session_clone` / `session_resize` / `session_disconnect` 这些既有命令**，没有一条新命令是必需的。

`session_open_in_window` 与分屏无关（分屏走的是 `session_clone`），但有一个**已知无害**的副作用值得记一笔：`live_session_in_window` 按 `target_key` 匹配后返回 `HashMap` 迭代顺序里的**第一条**，所以同一扇窗内有两块同主机面板时，「在新窗口打开」定位到哪一块是任意的。不影响正确性（都在本窗内），但要知道自己有这个行为。

### 前端需要改的逻辑（清单）

| 位置 | 改什么 |
|---|---|
| `App.tsx` `events.onFocusSession` | 现在只做 `setActive(sessionId)`（切标签）。改造后：反查 uid → `activateTab(所在标签)` + `focusPane(uid)`。因为跨窗口定位过来时，目标会话可能在某个**非活动标签**里，也可能不是该标签当前聚焦的面板 |
| `App.tsx` 全部 `setActive` 调用点 | 见 §4.3 的完整清单 |
| `App.tsx` `EmptyState` 条件 | `sessions.length === 0` → `tabs.length === 0` |
| `App.tsx` 会话移除入口 | 见 §6.2 的四个入口 |

---

## 9. 视觉规范

沿用现有令牌（`--ink-*` / `--cream-*` / `--red` / `--line`），不引入新色：

| 元素 | 规格 |
|---|---|
| 分隔线 | 1px `--line`；hover → `--red`；拖动中 → `--red` + 加粗到 2px |
| 面板头 | 高 24px，底色 `--ink-800`，下边框 1px `--line-soft` |
| 面板头文字 | 会话名 `--cream-2`，聚焦时 `--cream`；cwd `--cream-3` 等宽 |
| 聚焦标记 | 面板左侧 1px `--red` 竖条 |
| 标签徽标 | `▣2`，`--cream-3`，等宽 10px |
| 聚合状态点 | 复用现有 `status-dot` 的 5 种状态色 |

---

## 10. 测试策略

| 层 | 覆盖 |
|---|---|
| `src/lib/splitTree.test.ts`（新） | `splitLeaf` 的树形与方向；`removeLeaf` 后父节点折叠；折叠后幸存者占满；`leaves` 的 DFS 序；`setRatio` 的路径寻址（嵌套）；**分隔线 path = `pathTo(leaf).slice(0,-1)`**；空组返回 `null` |
| `src/store/sessions.test.ts`（扩展 + **重写**） | 见下方说明 |
| 回归 | `settings.test.ts` / `transfers.test.ts` / `statusBar.test.ts` / `connectDefaults.test.ts` 等不受影响 |
| 手工 | 两台机器并排对比；嵌套切分；拖分隔线后远端 `stty size` 正确；关掉一个面板后另一个占满；**克隆面板断线后能自动重连**（验证 `hostId` / `privateKeyPath` 被抄过去了） |

**`sessions.test.ts` 必须重写，不能只扩展** —— 现有用例断言的正是被退役的字段：

| 现有用例 | 处置 |
|---|---|
| `beforeEach` 里的 `useSessions.setState({ sessions: [], activeId: null })` | 改成同时清空 `tabs` / `activeTabId` / `activeUid` |
| `begin` 后断言 `activeId === 's1'` | 改成断言标签被建起来、`activeUid` 指向新会话的 uid |
| `remove` 后断言 `activeId` 的落点 | 改成断言焦点面板的转移 |
| `replace` 后断言 `activeId === 'real-1'` | 改成断言 `activeUid` 不变（uid 跨重连不变） |
| `describe('useSessions.setActive / active')` 整块 | 重写为 `focusPane` / `active()`（按 uid 解析） |
| `move` 相关用例 | 改成 `moveTab`（排序对象从会话变成标签） |

新增用例：`splitPane` 后标签数不变、面板数 +1；`closePane` 后叶子移除且父节点折叠；`closeTab` 后标签与全部会话消失；克隆时 `hostId` / `privateKeyPath` 被带到新会话。

---

## 11. 实施顺序

1. **`src/lib/splitTree.ts` + 单测** —— 纯函数，无 UI，先把树算对。
2. **store 扩展** —— `tabs` / `activeTabId` / `activeUid` / 全部动作；`begin` 支持外部 uid；退役 `activeId`；**同步重写 `sessions.test.ts`**。
3. **`SplitStage` + `Pane` + `PaneHeader`** —— 递归渲染与分隔线拖拽。
4. **`SessionTabs` 改造** —— 渲染标签、聚合状态点、徽标、关闭整组。
5. **`App.tsx` 接线** —— 切分 / 关闭 / 聚焦 / `onFocusSession` 反查 / `EmptyState` 条件。
6. **快捷键** —— `src/hooks/useHotkeys.ts`。
7. **CSS** —— 分隔线、面板头、徽标。
8. **resize 节流** —— `TerminalView` 的 `ResizeObserver`（含尾调用保证）。
9. **顺带修克隆的凭据缺失** —— 切分克隆与「克隆为新会话」都带上 `hostId` / `privateKeyPath`（见 §6.1）。
10. **验证** —— `npm test` + `npm run build` + 手工走查。

每一步都是可独立验证的：第 1 步就能用单测证明树的正确性，第 2 步能证明状态机自洽。

---

## 12. 已知取舍

| 取舍 | 说明 |
|---|---|
| 标签语义变了 | 从「一标签一连接」变成「一标签一组连接」。靠徽标 + 聚合状态点说清楚，但确实是最大的行为变化。 |
| 布局不持久化 | 会话本身就不持久化，布局持久化单独再议。 |
| 不支持跨组拖拽 | 面板只能在组内靠切分动作产生位置，不支持把会话拖到另一个标签。 |
| 嵌套不限深度 | 树模型天然支持任意嵌套，不设上限（iTerm2 也不限）。 |
| 内存占用上升 | 一个标签内多块面板 = 多个 xterm 同时挂载。与今天「所有会话都挂载」同量级，不算新增问题。 |
| IPC 节流有延迟 | 拖分隔线过程中，远端 PTY 的尺寸更新最多滞后 ~80ms。肉眼不可见。 |
| 克隆的重连能力取决于源会话 | 克隆面板抄走源会话的 `hostId` / `privateKeyPath`，所以它的重连能力**与源会话完全一致** —— 源会话本身重连不了的（比如临时手输密码、没存进凭据库），克隆出来的也一样重连不了。这是既有重连机制的固有限制，不是分屏引入的。 |
| `⌘D` 与多数终端相反 | 本设计里 `⌘D` = 上下切分，多数终端是左右切分。靠面板头按钮的文字提示兜住。 |
