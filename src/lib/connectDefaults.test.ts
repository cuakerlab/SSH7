import { describe, expect, it } from 'vitest'

import { DEFAULT_PRIVATE_KEY_PATH, initialPrivateKeyPath } from './connectDefaults'

describe('私钥路径默认值', () => {
  it('默认值是 OpenSSH 现在的默认类型', () => {
    expect(DEFAULT_PRIVATE_KEY_PATH).toBe('~/.ssh/id_ed25519')
  })

  it('新建连接（没有原值）落到默认值', () => {
    expect(initialPrivateKeyPath()).toBe('~/.ssh/id_ed25519')
    expect(initialPrivateKeyPath(null)).toBe('~/.ssh/id_ed25519')
    expect(initialPrivateKeyPath('')).toBe('~/.ssh/id_ed25519')
  })

  it('只有空白字符也等于没填', () => {
    expect(initialPrivateKeyPath('   ')).toBe('~/.ssh/id_ed25519')
  })

  it('编辑已有主机时保留它自己的值', () => {
    expect(initialPrivateKeyPath('/home/me/.ssh/id_rsa')).toBe('/home/me/.ssh/id_rsa')
    expect(initialPrivateKeyPath('  ~/keys/work  ')).toBe('~/keys/work')
  })
})
