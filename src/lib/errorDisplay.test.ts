import { describe, expect, it } from 'vitest'

import { describeError } from './errorDisplay'

describe('describeError', () => {
  it('keeps the technical detail — 排查问题全靠它', () => {
    const d = describeError({
      code: 'CONNECTION_RESET',
      message: '连接被对端重置',
      hint: '确认主机地址与端口',
      detail: 'Connection reset by peer (os error 104)',
    })
    expect(d.title).toBe('连接被对端重置')
    expect(d.hint).toBe('确认主机地址与端口')
    expect(d.detail).toBe('Connection reset by peer (os error 104)')
  })

  it('falls back to a readable title when the message is empty', () => {
    const d = describeError({ code: 'INTERNAL', message: '   ' }, '连接失败')
    expect(d.title).toBe('连接失败')
  })

  it('treats blank hint and detail as absent', () => {
    const d = describeError({ code: 'INTERNAL', message: '内部错误', hint: '  ', detail: '' })
    expect(d.hint).toBeUndefined()
    expect(d.detail).toBeUndefined()
  })

  it('survives a missing payload', () => {
    const d = describeError(undefined, '连接失败')
    expect(d.title).toBe('连接失败')
    expect(d.detail).toBeUndefined()
  })
})
