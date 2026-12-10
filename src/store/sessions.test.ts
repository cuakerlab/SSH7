import { beforeEach, describe, expect, it } from 'vitest'

import { leaves, paneCount } from '../lib/splitTree'

import { buildReconnectRequest, RECONNECT_DELAYS, useSessions } from './sessions'

const base = {
  id: 's1',
  label: '生产服务器',
  host: '10.0.0.1',
  port: 22,
  username: 'root',
  authType: 'password' as const,
}

beforeEach(() => {
  useSessions.setState({
    sessions: [],
    tabs: [],
    activeTabId: null,
    activeUid: null,
  })
})

describe('useSessions.begin', () => {
  it('以 connecting 状态加入会话，并返回它的 uid', () => {
    const uid = useSessions.getState().begin(base)
    const { sessions } = useSessions.getState()
    expect(sessions).toHaveLength(1)
    expect(sessions[0].status).toBe('connecting')
    expect(sessions[0].uid).toBe(uid)
  })

  it('只建连接 —— 不建标签、不碰焦点', () => {
    useSessions.getState().begin(base)
    const { tabs, activeTabId, activeUid } = useSessions.getState()
    expect(tabs).toHaveLength(0)
    expect(activeTabId).toBeNull()
    expect(activeUid).toBeNull()
  })

  it('可以指定 uid（切分时要先把面板摆出来）', () => {
    const uid = useSessions.getState().begin(base, { uid: 'split-1' })
    expect(uid).toBe('split-1')
    expect(useSessions.getState().sessions[0].uid).toBe('split-1')
  })
})

describe('useSessions.openTab', () => {
  it('建一个只有单叶子的标签，并激活它', () => {
    const uid = useSessions.getState().begin(base)
    useSessions.getState().openTab(uid, '生产')

    const { tabs, activeTabId, activeUid } = useSessions.getState()
    expect(tabs).toHaveLength(1)
    expect(tabs[0].title).toBe('生产')
    expect(leaves(tabs[0].root)).toEqual([uid])
    expect(activeTabId).toBe(tabs[0].id)
    expect(activeUid).toBe(uid)
  })

  it('标签记住组内聚焦的面板', () => {
    const uid = useSessions.getState().begin(base)
    useSessions.getState().openTab(uid, '生产')
    expect(useSessions.getState().tabs[0].focusUid).toBe(uid)
  })
})

describe('useSessions.findByTarget', () => {
  it('命中同一 host/port/username 的活跃会话', () => {
    useSessions.getState().begin(base)
    useSessions.getState().patch('s1', { status: 'connected' })
    expect(useSessions.getState().findByTarget('10.0.0.1', 22, 'root')?.id).toBe('s1')
  })

  it('连接中的会话同样算作已存在，避免重复开新会话', () => {
    useSessions.getState().begin(base)
    expect(useSessions.getState().findByTarget('10.0.0.1', 22, 'root')?.id).toBe('s1')
  })

  it('端口或用户名不同时不算同一目标', () => {
    useSessions.getState().begin(base)
    expect(useSessions.getState().findByTarget('10.0.0.1', 2222, 'root')).toBeUndefined()
    expect(useSessions.getState().findByTarget('10.0.0.1', 22, 'ops')).toBeUndefined()
  })

  it('已断开或失败的会话不再阻挡新会话', () => {
    useSessions.getState().begin(base)
    useSessions.getState().patch('s1', { status: 'disconnected' })
    expect(useSessions.getState().findByTarget('10.0.0.1', 22, 'root')).toBeUndefined()

    useSessions.getState().patch('s1', { status: 'failed' })
    expect(useSessions.getState().findByTarget('10.0.0.1', 22, 'root')).toBeUndefined()
  })
})

describe('useSessions.patch', () => {
  it('只更新目标会话', () => {
    useSessions.getState().begin(base)
    useSessions.getState().begin({ ...base, id: 's2', label: '生产服务器 · 副本' })
    useSessions.getState().patch('s2', { status: 'connected', cwd: '/srv' })

    const { sessions } = useSessions.getState()
    expect(sessions.find((s) => s.id === 's1')?.status).toBe('connecting')
    expect(sessions.find((s) => s.id === 's2')).toMatchObject({
      status: 'connected',
      cwd: '/srv',
    })
  })
})

describe('useSessions.splitPane', () => {
  it('切分不新建标签，面板数 +1', () => {
    const uid = useSessions.getState().begin(base)
    useSessions.getState().openTab(uid, '生产')
    useSessions.getState().splitPane(uid, 'horizontal', 'u2')

    const { tabs } = useSessions.getState()
    expect(tabs).toHaveLength(1)
    expect(paneCount(tabs[0].root)).toBe(2)
    expect(leaves(tabs[0].root)).toEqual([uid, 'u2'])
  })

  it('新面板在原面板的右边（水平）/下边（垂直）', () => {
    const uid = useSessions.getState().begin(base)
    useSessions.getState().openTab(uid, '生产')
    useSessions.getState().splitPane(uid, 'horizontal', 'u2')
    expect(leaves(useSessions.getState().tabs[0].root)).toEqual([uid, 'u2'])

    const uid2 = useSessions.getState().begin({ ...base, id: 's9' })
    useSessions.getState().openTab(uid2, '测试')
    useSessions.getState().splitPane(uid2, 'vertical', 'u3')
    expect(leaves(useSessions.getState().tabs[1].root)).toEqual([uid2, 'u3'])
  })
})

describe('useSessions.closePane', () => {
  it('摘掉叶子，父节点折叠，幸存者占满', () => {
    const uid = useSessions.getState().begin(base)
    useSessions.getState().openTab(uid, '生产')
    useSessions.getState().splitPane(uid, 'horizontal', 'u2')
    useSessions.getState().closePane('u2')

    const { tabs, sessions } = useSessions.getState()
    expect(leaves(tabs[0].root)).toEqual([uid])
    expect(paneCount(tabs[0].root)).toBe(1)
    expect(sessions).toHaveLength(1)
  })

  it('关掉组里最后一块 → 标签被删', () => {
    const uid = useSessions.getState().begin(base)
    useSessions.getState().openTab(uid, '生产')
    useSessions.getState().closePane(uid)

    const { tabs, sessions, activeTabId, activeUid } = useSessions.getState()
    expect(tabs).toHaveLength(0)
    expect(sessions).toHaveLength(0)
    expect(activeTabId).toBeNull()
    expect(activeUid).toBeNull()
  })

  it('焦点转移到相邻面板', () => {
    const uid = useSessions.getState().begin(base)
    useSessions.getState().openTab(uid, '生产')
    useSessions.getState().splitPane(uid, 'horizontal', 'u2')
    useSessions.getState().focusPane(uid)
    useSessions.getState().closePane(uid)
    expect(useSessions.getState().activeUid).toBe('u2')
  })

  it('关掉组里非焦点的面板，焦点不动', () => {
    const u1 = useSessions.getState().begin(base)
    const u2 = useSessions.getState().begin({ ...base, id: 's2' })
    const u3 = useSessions.getState().begin({ ...base, id: 's3' })
    useSessions.getState().openTab(u1, '生产')
    useSessions.getState().splitPane(u1, 'horizontal', u2)
    useSessions.getState().splitPane(u2, 'horizontal', u3)
    useSessions.getState().focusPane(u1)

    useSessions.getState().closePane(u3)

    const { tabs, activeUid } = useSessions.getState()
    // 焦点一直在 u1 —— 关掉的是旁边那块，不该把焦点带走
    expect(activeUid).toBe(u1)
    expect(tabs[0].focusUid).toBe(u1)
  })

  it('关掉的正是焦点时，焦点落到相邻面板', () => {
    const u1 = useSessions.getState().begin(base)
    const u2 = useSessions.getState().begin({ ...base, id: 's2' })
    const u3 = useSessions.getState().begin({ ...base, id: 's3' })
    useSessions.getState().openTab(u1, '生产')
    useSessions.getState().splitPane(u1, 'horizontal', u2)
    useSessions.getState().splitPane(u2, 'horizontal', u3)
    useSessions.getState().focusPane(u2)

    useSessions.getState().closePane(u2)

    const { tabs, activeUid } = useSessions.getState()
    // 排在它后面的是 u3 —— 焦点跟过去
    expect(activeUid).toBe(u3)
    expect(tabs[0].focusUid).toBe(u3)
  })

  it('焦点在最后一块时，关掉它落到前一块', () => {
    const u1 = useSessions.getState().begin(base)
    const u2 = useSessions.getState().begin({ ...base, id: 's2' })
    useSessions.getState().openTab(u1, '生产')
    useSessions.getState().splitPane(u1, 'horizontal', u2)
    useSessions.getState().focusPane(u2)

    useSessions.getState().closePane(u2)

    expect(useSessions.getState().activeUid).toBe(u1)
  })

  it('树上不留死会话 —— 移除会话只有这一条路', () => {
    const uid = useSessions.getState().begin(base)
    useSessions.getState().openTab(uid, '生产')
    useSessions.getState().splitPane(uid, 'horizontal', 'u2')
    useSessions.getState().closePane('u2')

    // 树里剩下的每个叶子都必须对应一个真实存在的会话
    for (const leafUid of leaves(useSessions.getState().tabs[0].root)) {
      expect(useSessions.getState().sessionOf(leafUid)).toBeDefined()
    }
  })

  it('会话不在任何标签里时也能收掉，焦点不会悬空', () => {
    const uid = useSessions.getState().begin(base)
    // 没开标签 —— 焦点直接指向它
    useSessions.setState({ activeUid: uid })
    useSessions.getState().closePane(uid)

    expect(useSessions.getState().sessions).toHaveLength(0)
    expect(useSessions.getState().activeUid).toBeNull()
  })
})

describe('useSessions.closeTab', () => {
  it('报出整组的会话 uid，由上层逐个 closePane', () => {
    const uid = useSessions.getState().begin(base)
    useSessions.getState().openTab(uid, '生产')
    useSessions.getState().splitPane(uid, 'horizontal', 'u2')

    const tabId = useSessions.getState().tabs[0].id
    expect(useSessions.getState().closeTab(tabId).sort()).toEqual([uid, 'u2'].sort())
  })

  it('不存在的标签返回空数组', () => {
    expect(useSessions.getState().closeTab('nope')).toEqual([])
  })

  it('关掉后台标签不抢走当前标签的焦点', () => {
    const u1 = useSessions.getState().begin(base)
    const u2 = useSessions.getState().begin({ ...base, id: 's2' })
    const u3 = useSessions.getState().begin({ ...base, id: 's3' })
    const t1 = useSessions.getState().openTab(u1, '一')
    useSessions.getState().openTab(u2, '二')
    const t3 = useSessions.getState().openTab(u3, '三')
    useSessions.getState().activateTab(t1)

    // 关掉中间那个标签（不是当前标签）
    useSessions.getState().closePane(u2)

    const { tabs, activeTabId, activeUid } = useSessions.getState()
    expect(tabs.map((t) => t.id)).toEqual([t1, t3])
    // 人还留在原来那个标签里 —— 不该被踢走
    expect(activeTabId).toBe(t1)
    expect(activeUid).toBe(u1)
  })
})

describe('useSessions.moveTab', () => {
  beforeEach(() => {
    const u1 = useSessions.getState().begin(base)
    const u2 = useSessions.getState().begin({ ...base, id: 's2' })
    const u3 = useSessions.getState().begin({ ...base, id: 's3' })
    useSessions.getState().openTab(u1, '一')
    useSessions.getState().openTab(u2, '二')
    useSessions.getState().openTab(u3, '三')
  })

  const titles = () => useSessions.getState().tabs.map((t) => t.title)

  it('往后拖：拖到最后', () => {
    useSessions.getState().moveTab(useSessions.getState().tabs[0].id, 2)
    expect(titles()).toEqual(['二', '三', '一'])
  })

  it('往前拖：插到最前面', () => {
    useSessions.getState().moveTab(useSessions.getState().tabs[2].id, 0)
    expect(titles()).toEqual(['三', '一', '二'])
  })

  it('拖到中间', () => {
    useSessions.getState().moveTab(useSessions.getState().tabs[0].id, 1)
    expect(titles()).toEqual(['二', '一', '三'])
  })

  it('下标超出范围时夹到末尾', () => {
    useSessions.getState().moveTab(useSessions.getState().tabs[0].id, 99)
    expect(titles()).toEqual(['二', '三', '一'])
  })

  it('拖到自己原来的位置不动', () => {
    useSessions.getState().moveTab(useSessions.getState().tabs[1].id, 1)
    expect(titles()).toEqual(['一', '二', '三'])
  })

  it('不存在的标签不报错', () => {
    useSessions.getState().moveTab('nope', 0)
    expect(titles()).toEqual(['一', '二', '三'])
  })
})

describe('useSessions.focusPane / active', () => {
  it('聚焦面板：置全局焦点与标签记住的焦点', () => {
    const uid = useSessions.getState().begin(base)
    const u2 = useSessions.getState().begin({ ...base, id: 's2' })
    useSessions.getState().openTab(uid, '生产')
    useSessions.getState().splitPane(uid, 'horizontal', u2)
    useSessions.getState().focusPane(u2)

    const { activeUid, active, tabs } = useSessions.getState()
    expect(activeUid).toBe(u2)
    expect(active()?.uid).toBe(u2)
    expect(tabs[0].focusUid).toBe(u2)
  })

  it('切标签时恢复到该标签上次聚焦的面板', () => {
    const u1 = useSessions.getState().begin(base)
    const u2 = useSessions.getState().begin({ ...base, id: 's2' })
    const t1 = useSessions.getState().openTab(u1, '一')
    useSessions.getState().openTab(u2, '二')
    useSessions.getState().activateTab(t1)
    expect(useSessions.getState().activeUid).toBe(u1)
  })
})

describe('useSessions.replace', () => {
  it('用真实会话原地替换占位会话，标签页不闪', () => {
    useSessions.getState().begin({ ...base, id: 'pending-1' })
    useSessions.getState().replace('pending-1', { ...base, id: 'real-1', status: 'connected' })

    const { sessions } = useSessions.getState()
    expect(sessions).toHaveLength(1)
    expect(sessions[0]).toMatchObject({ id: 'real-1', status: 'connected' })
  })

  it('uid 不变 —— 重连时终端实例与分屏树都靠它', () => {
    const uid = useSessions.getState().begin({ ...base, id: 'pending-1' })
    useSessions.getState().replace('pending-1', { ...base, id: 'real-1', status: 'connected' })
    expect(useSessions.getState().sessions[0].uid).toBe(uid)
  })

  it('占位会话不在了就不动', () => {
    useSessions.getState().begin(base)
    useSessions.getState().replace('pending-x', { ...base, id: 'real-1', status: 'connected' })

    const { sessions } = useSessions.getState()
    expect(sessions).toHaveLength(1)
    expect(sessions[0].id).toBe('s1')
  })
})

/**
 * 克隆出来的会话必须能重连。
 *
 * `SessionInfo`（后端返回）里只有 `host_id`，**没有 `private_key_path`**，
 * 而 `replace` 又是整体替换 —— 不显式补回去，字段就没了，
 * 克隆出来的会话连上能、一断就再也重连不了。
 */
describe('克隆的凭据字段', () => {
  it('replace 之后 hostId 与 privateKeyPath 仍在', () => {
    useSessions.getState().begin({
      ...base,
      id: 'pending-1',
      hostId: 'h-123',
      privateKeyPath: '/Users/me/.ssh/id_ed25519',
    })
    useSessions.getState().replace('pending-1', {
      id: 'real-1',
      label: '生产服务器 · 副本',
      host: '10.0.0.1',
      port: 22,
      username: 'root',
      authType: 'password',
      status: 'connected',
      hostId: 'h-123',
      privateKeyPath: '/Users/me/.ssh/id_ed25519',
    })

    const s = useSessions.getState().sessions[0]
    expect(s.hostId).toBe('h-123')
    expect(s.privateKeyPath).toBe('/Users/me/.ssh/id_ed25519')
  })

  it('id 与 status 都不会是 undefined（SessionInfo 直接展开的坑）', () => {
    useSessions.getState().begin({ ...base, id: 'pending-1' })
    useSessions.getState().replace('pending-1', {
      id: 'real-1',
      label: 'x',
      host: '10.0.0.1',
      port: 22,
      username: 'root',
      authType: 'password',
      status: 'connected',
    })

    const s = useSessions.getState().sessions[0]
    expect(s.id).toBeTruthy()
    expect(s.status).toBe('connected')
  })
})

/**
 * 缺陷 #43 的回归测试。
 *
 * 旧的「重试」按钮没带 `hostId` 和 `privateKeyPath` —— 后端取不到凭据，
 * 所以**每次重连都是失败的**。
 */
describe('buildReconnectRequest', () => {
  const withCreds = {
    ...base,
    status: 'disconnected' as const,
    hostId: 'h-123',
    privateKeyPath: '/Users/me/.ssh/id_ed25519',
  }

  it('带上凭据来源 —— 否则后端取不回密码', () => {
    const req = buildReconnectRequest(withCreds)
    expect(req.hostId).toBe('h-123')
    expect(req.privateKeyPath).toBe('/Users/me/.ssh/id_ed25519')
  })

  it('连接参数原样带过去', () => {
    const req = buildReconnectRequest(withCreds)
    expect(req.host).toBe('10.0.0.1')
    expect(req.port).toBe(22)
    expect(req.username).toBe('root')
    expect(req.authType).toBe('password')
    expect(req.label).toBe('生产服务器')
  })

  it('重连不重新保存主机', () => {
    expect(buildReconnectRequest(withCreds).save).toBe(false)
  })

  it('没记下 hostId 时也不会瞎编一个', () => {
    const req = buildReconnectRequest({ ...base, status: 'disconnected' })
    expect(req.hostId).toBeUndefined()
  })
})

describe('RECONNECT_DELAYS', () => {
  it('第一次立刻试，之后逐步退避', () => {
    expect(RECONNECT_DELAYS[0]).toBe(0)
    for (let i = 1; i < RECONNECT_DELAYS.length; i++) {
      expect(RECONNECT_DELAYS[i]).toBeGreaterThan(RECONNECT_DELAYS[i - 1])
    }
  })
})

describe('状态条要的会话信息', () => {
  it('能记下终端尺寸、建连耗时与连接时刻', () => {
    useSessions.getState().begin(base)
    useSessions.getState().patch('s1', {
      cols: 120,
      rows: 32,
      handshakeMs: 128,
      connectedAt: 1_700_000_000_000,
    })

    const s = useSessions.getState().sessions[0]
    expect(s.cols).toBe(120)
    expect(s.rows).toBe(32)
    expect(s.handshakeMs).toBe(128)
    expect(s.connectedAt).toBe(1_700_000_000_000)
  })

  it('没量到的字段就缺着，不填零', () => {
    useSessions.getState().begin(base)

    const s = useSessions.getState().sessions[0]
    expect(s.cols).toBeUndefined()
    expect(s.rows).toBeUndefined()
    expect(s.handshakeMs).toBeUndefined()
    expect(s.connectedAt).toBeUndefined()
  })
})
