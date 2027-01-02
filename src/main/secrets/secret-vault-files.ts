import { randomBytes } from 'node:crypto'
import { chmod, link, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'

export async function ensurePrivateDirectory(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    await chmod(dirPath, 0o700)
  }
}

async function writePrivateTempFile(filePath: string, data: string | Buffer): Promise<string> {
  const dir = dirname(filePath)
  await ensurePrivateDirectory(dir)
  const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    const handle = await open(tempPath, 'w', 0o600)
    try {
      await handle.writeFile(data)
      await handle.sync()
    } finally {
      await handle.close()
    }
    if (process.platform !== 'win32') {
      await chmod(tempPath, 0o600)
    }
    return tempPath
  } catch (error) {
    await unlinkIfExists(tempPath).catch(() => false)
    throw error
  }
}

export async function writePrivateFileAtomic(
  filePath: string,
  data: string | Buffer
): Promise<void> {
  const tempPath = await writePrivateTempFile(filePath, data)
  try {
    await rename(tempPath, filePath)
  } catch (error) {
    await unlinkIfExists(tempPath).catch(() => false)
    throw error
  }
}

export async function writePrivateFileIfAbsent(
  filePath: string,
  data: string | Buffer
): Promise<boolean> {
  const tempPath = await writePrivateTempFile(filePath, data)
  try {
    await link(tempPath, filePath)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') {
      return false
    }
    throw error
  } finally {
    await unlinkIfExists(tempPath).catch(() => false)
  }
}

function assertKeyLength(key: Buffer, keyPath: string, expectedBytes: number): Buffer {
  if (key.length !== expectedBytes) {
    throw new Error(
      `Vault key at "${keyPath}" has invalid length (${key.length} bytes; expected ${expectedBytes}). Refusing to overwrite it.`
    )
  }
  return key
}

export async function readOrCreateVaultKey(
  keyPath: string,
  expectedBytes: number
): Promise<Buffer> {
  const existing = await readOptionalFile(keyPath)
  if (existing) {
    return assertKeyLength(existing, keyPath, expectedBytes)
  }
  const candidate = randomBytes(expectedBytes)
  if (await writePrivateFileIfAbsent(keyPath, candidate)) {
    return candidate
  }
  const raced = await readOptionalFile(keyPath)
  if (!raced) {
    throw new Error(`Vault key at "${keyPath}" vanished during initialization.`)
  }
  return assertKeyLength(raced, keyPath, expectedBytes)
}

export async function readOptionalFile(filePath: string): Promise<Buffer | null> {
  try {
    return await readFile(filePath)
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return null
    }
    throw error
  }
}

export async function unlinkIfExists(filePath: string): Promise<boolean> {
  try {
    await unlink(filePath)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return false
    }
    throw error
  }
}

export function createWriteQueue(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<void> = Promise.resolve()
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn)
    tail = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }
}
