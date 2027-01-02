import { randomBytes } from 'node:crypto'
import { join, resolve, sep } from 'node:path'
import * as z from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import {
  AllowedHostsSchema,
  DEFAULT_SECRET_HEADER_NAME,
  DEFAULT_SECRET_HEADER_SCHEME,
  HeaderNameSchema,
  HeaderSchemeSchema,
  SecretMetadataSchema,
  SecretNameSchema,
  type SecretMetadata,
  type SecretOffer,
  type SecretOfferRecord,
  type SecretOfferStatus
} from '../../shared/secrets/secret-vault-contract'
import type { SecretStore } from '../../shared/secure-storage/secret-store'
import {
  ORCAD_MASTER_KEY_BYTES,
  openOrcadSecret,
  sealOrcadSecret
} from '../orcad/credentials/orcad-secret-sealing'
import { SecretOfferStore } from './secret-offer-store'
import {
  createWriteQueue,
  ensurePrivateDirectory,
  readOptionalFile,
  unlinkIfExists,
  writePrivateFileAtomic
} from './secret-vault-files'

const METADATA_FILE = 'metadata.json'
const CIPHERTEXT_DIR = 'ciphertexts'
const KEY_FILE = 'vault.key'

const MetadataFileSchema = lazyZodSchema(() =>
  z.object({
    version: z.literal(1),
    secrets: z.record(z.string(), SecretMetadataSchema)
  })
)

export type SetSecretInput = {
  name: string
  value: string
  allowedHosts: string[]
  description?: string
  headerName?: string
  headerScheme?: string
}

export type UpdateSecretMetadataInput = {
  name: string
  allowedHosts?: string[]
  description?: string
  headerName?: string
  headerScheme?: string
}

export class SecretNotFoundError extends Error {
  constructor(name: string) {
    super(`Secret "${name}" not found.`)
    this.name = 'SecretNotFoundError'
  }
}

export class DaemonSecretVault {
  private readonly vaultDir: string
  private readonly ciphertextDir: string
  private readonly metadataPath: string
  private readonly secretStore: SecretStore
  private readonly now: () => number
  private readonly offers: SecretOfferStore
  private readonly runWrite = createWriteQueue()

  constructor(options: { vaultDir: string; secretStore: SecretStore; now?: () => number }) {
    this.vaultDir = resolve(options.vaultDir)
    this.ciphertextDir = join(this.vaultDir, CIPHERTEXT_DIR)
    this.metadataPath = join(this.vaultDir, METADATA_FILE)
    this.secretStore = options.secretStore
    this.now = options.now ?? (() => Date.now())
    this.offers = new SecretOfferStore({
      vaultDir: this.vaultDir,
      now: this.now
    })
  }

  private ciphertextPathFor(name: string): string {
    const validated = SecretNameSchema.parse(name)
    const target = resolve(this.ciphertextDir, `${validated}.enc`)
    if (!target.startsWith(`${this.ciphertextDir}${sep}`)) {
      throw new Error(`Invalid secret path for "${validated}".`)
    }
    return target
  }

  private async readMetadataMap(): Promise<Record<string, SecretMetadata>> {
    const buffer = await readOptionalFile(this.metadataPath)
    if (!buffer) {
      return {}
    }
    const raw: unknown = JSON.parse(buffer.toString('utf8'))
    return { ...MetadataFileSchema.parse(raw).secrets }
  }

  private async writeMetadataMap(secrets: Record<string, SecretMetadata>): Promise<void> {
    await ensurePrivateDirectory(this.vaultDir)
    await writePrivateFileAtomic(
      this.metadataPath,
      JSON.stringify({ version: 1, secrets }, null, 2)
    )
  }

  private async sealAndWriteValue(name: string, value: string): Promise<void> {
    if (value.length === 0) {
      throw new Error('Secret value cannot be empty.')
    }
    if (!this.secretStore.isEncryptionAvailable()) {
      throw new Error(
        this.secretStore.describeProtectionGap() ?? 'Secret encryption is unavailable.'
      )
    }
    const sealed = this.secretStore.encryptString(value)
    await ensurePrivateDirectory(this.vaultDir)
    await ensurePrivateDirectory(this.ciphertextDir)
    await writePrivateFileAtomic(this.ciphertextPathFor(name), sealed)
  }

  private async readAndOpenValue(name: string): Promise<string> {
    const sealed = await readOptionalFile(this.ciphertextPathFor(name))
    if (!sealed) {
      throw new SecretNotFoundError(name)
    }
    return this.secretStore.decryptString(sealed)
  }

  async list(): Promise<SecretMetadata[]> {
    const secrets = await this.readMetadataMap()
    return Object.values(secrets)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((entry) => ({ ...entry, allowedHosts: [...entry.allowedHosts] }))
  }

  async getMetadata(name: string): Promise<SecretMetadata | null> {
    const entry = (await this.readMetadataMap())[SecretNameSchema.parse(name)]
    return entry ? { ...entry, allowedHosts: [...entry.allowedHosts] } : null
  }

  async set(input: SetSecretInput): Promise<SecretMetadata> {
    const name = SecretNameSchema.parse(input.name)
    const allowedHosts = AllowedHostsSchema.parse(input.allowedHosts)
    const headerName = HeaderNameSchema.parse(input.headerName ?? DEFAULT_SECRET_HEADER_NAME)
    const headerScheme = HeaderSchemeSchema.parse(
      input.headerScheme ?? DEFAULT_SECRET_HEADER_SCHEME
    )
    const description = (input.description ?? '').trim().slice(0, 1000)

    return this.runWrite(async () => {
      await this.sealAndWriteValue(name, input.value)

      const secrets = await this.readMetadataMap()
      const existing = secrets[name]
      const timestamp = this.now()
      const metadata: SecretMetadata = {
        name,
        description:
          input.description === undefined && existing ? existing.description : description,
        allowedHosts,
        headerName,
        headerScheme,
        createdAt: existing?.createdAt ?? timestamp,
        updatedAt: timestamp,
        lastUsedAt: existing?.lastUsedAt ?? null,
        useCount: existing?.useCount ?? 0
      }
      secrets[name] = metadata
      await this.writeMetadataMap(secrets)
      return { ...metadata, allowedHosts: [...metadata.allowedHosts] }
    })
  }

  async updateMetadata(input: UpdateSecretMetadataInput): Promise<SecretMetadata> {
    const name = SecretNameSchema.parse(input.name)
    return this.runWrite(async () => {
      const secrets = await this.readMetadataMap()
      const existing = secrets[name]
      if (!existing) {
        throw new SecretNotFoundError(name)
      }
      const next: SecretMetadata = {
        ...existing,
        allowedHosts:
          input.allowedHosts === undefined
            ? [...existing.allowedHosts]
            : AllowedHostsSchema.parse(input.allowedHosts),
        description:
          input.description === undefined
            ? existing.description
            : input.description.trim().slice(0, 1000),
        headerName:
          input.headerName === undefined
            ? existing.headerName
            : HeaderNameSchema.parse(input.headerName),
        headerScheme:
          input.headerScheme === undefined
            ? existing.headerScheme
            : HeaderSchemeSchema.parse(input.headerScheme),
        updatedAt: this.now()
      }
      secrets[name] = next
      await this.writeMetadataMap(secrets)
      return { ...next, allowedHosts: [...next.allowedHosts] }
    })
  }

  async rotateValue(name: string, value: string): Promise<SecretMetadata> {
    const validated = SecretNameSchema.parse(name)
    return this.runWrite(async () => {
      const secrets = await this.readMetadataMap()
      const existing = secrets[validated]
      if (!existing) {
        throw new SecretNotFoundError(validated)
      }
      await this.sealAndWriteValue(validated, value)
      const next: SecretMetadata = { ...existing, updatedAt: this.now() }
      secrets[validated] = next
      await this.writeMetadataMap(secrets)
      return { ...next, allowedHosts: [...next.allowedHosts] }
    })
  }

  async remove(name: string): Promise<boolean> {
    const validated = SecretNameSchema.parse(name)
    return this.runWrite(async () => {
      const secrets = await this.readMetadataMap()
      const hadMetadata = validated in secrets
      if (hadMetadata) {
        delete secrets[validated]
        await this.writeMetadataMap(secrets)
      }
      const hadFile = await unlinkIfExists(this.ciphertextPathFor(validated))
      return hadMetadata || hadFile
    })
  }

  recordOffer(offer: SecretOffer): Promise<SecretOfferRecord> {
    return this.offers.record(offer)
  }

  getOfferStatus(offerId: string): Promise<SecretOfferStatus | null> {
    return this.offers.status(offerId)
  }

  markOfferSaved(offerId: string): Promise<SecretOfferRecord | null> {
    return this.offers.resolve(offerId, 'saved')
  }

  dismissOffer(offerId: string): Promise<SecretOfferRecord | null> {
    return this.offers.resolve(offerId, 'dismissed')
  }

  /** Internal broker hook only: never wire this directly to an RPC/CLI/UI endpoint. */
  async withSecretValue<T>(
    name: string,
    fn: (secret: { metadata: SecretMetadata; value: string }) => Promise<T>
  ): Promise<T> {
    const validated = SecretNameSchema.parse(name)
    const metadata = (await this.readMetadataMap())[validated]
    if (!metadata) {
      throw new SecretNotFoundError(validated)
    }
    const value = await this.readAndOpenValue(validated)
    const result = await fn({
      metadata: { ...metadata, allowedHosts: [...metadata.allowedHosts] },
      value
    })
    await this.runWrite(async () => {
      const latest = await this.readMetadataMap()
      const current = latest[validated]
      if (current) {
        latest[validated] = { ...current, lastUsedAt: this.now(), useCount: current.useCount + 1 }
        await this.writeMetadataMap(latest)
      }
    })
    return result
  }

  /** Internal broker hook only: used to scrub any leaked secret values from responses/errors. */
  async allSecretValuesForRedaction(): Promise<string[]> {
    const values: string[] = []
    for (const name of Object.keys(await this.readMetadataMap())) {
      try {
        values.push(await this.readAndOpenValue(name))
      } catch {
        // Skip unreadable entries during redaction rather than failing unrelated requests.
      }
    }
    return values
  }
}

export async function createPreparedDaemonSecretVault(options: {
  vaultDir: string
  keyDir?: string
  userDataPath?: string
}): Promise<DaemonSecretVault> {
  const keyPath = join(options.keyDir ?? options.vaultDir, KEY_FILE)
  const existing = await readOptionalFile(keyPath)
  if (existing && existing.length !== ORCAD_MASTER_KEY_BYTES) {
    throw new Error(
      `Vault key at "${keyPath}" has invalid length (${existing.length} bytes; expected ${ORCAD_MASTER_KEY_BYTES}). Refusing to overwrite it.`
    )
  }
  const key = existing ?? randomBytes(ORCAD_MASTER_KEY_BYTES)
  if (!existing) {
    await writePrivateFileAtomic(keyPath, key)
  }
  const secretStore: SecretStore = {
    isEncryptionAvailable: () => true,
    encryptString: (plainText) => sealOrcadSecret(key, plainText),
    decryptString: (cipher) => openOrcadSecret(key, cipher),
    describeProtectionGap: () => null
  }
  return new DaemonSecretVault({ vaultDir: options.vaultDir, secretStore })
}
