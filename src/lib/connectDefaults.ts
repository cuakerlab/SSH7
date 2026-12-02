/**
 * 私钥路径的默认值。
 *
 * OpenSSH 现在默认生成的就是 `id_ed25519`，绝大多数机器上都有这一把 ——
 * 预填上，用户直接就能连；不想要也能随时改。
 */
export const DEFAULT_PRIVATE_KEY_PATH = '~/.ssh/id_ed25519'

/**
 * 私钥路径的初值。
 *
 * - 新建连接（没有原值）→ 默认值；
 * - 编辑已有主机 → 保留它自己的值；原来没填的才回落到默认值。
 *
 * 存的是带 `~` 的写法，展开交给后端的 `expand_tilde` ——
 * 换个机器也不会失效。
 */
export function initialPrivateKeyPath(saved?: string | null): string {
  const trimmed = (saved ?? '').trim()
  return trimmed === '' ? DEFAULT_PRIVATE_KEY_PATH : trimmed
}
