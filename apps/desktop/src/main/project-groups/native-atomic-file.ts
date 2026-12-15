import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export async function writeNativeAtomic(path: string, bytes: Buffer, mode = 0o600, verify?: () => Promise<void>, expectMissing = false): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = join(dirname(path), `.superone-${randomUUID()}.tmp`)
  const file = await open(temporary, 'wx', mode)
  try {
    try { await file.writeFile(bytes); await file.sync() }
    finally { await file.close() }
    await verify?.()
    if (expectMissing) {
      const existing = await lstat(path).catch((error) => {
        if (error.code !== 'ENOENT') throw error
        return undefined
      })
      if (existing) throw Object.assign(new Error('Native destination already exists'), { code: 'EEXIST' })
    }
    await rename(temporary, path)
  } finally { await rm(temporary, { force: true }).catch(() => {}) }
}
