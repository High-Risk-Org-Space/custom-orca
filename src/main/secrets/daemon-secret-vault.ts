import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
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
import {
  writeDurableSecureJsonFile,
  writeSecureFile
} from '../../shared/secure-storage/secure-file'
import type { SecretStore } from '../../shared/secure-storage/secret-store'
import { createOrcadSecretStore } from '../orcad/credentials/orcad-secret-store'
import { SecretOfferStore } from './secret-offer-store'

const METADATA_FILE = 'metadata.json'
const CIPHERTEXT_DIR = 'ciphertexts'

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

  constructor(options: { vaultDir: string; secretStore: SecretStore; now?: () => number }) {
    this.vaultDir = resolve(options.vaultDir)
    this.ciphertextDir = join(this.vaultDir, CIPHERTEXT_DIR)
    this.metadataPath = join(this.vaultDir, METADATA_FILE)
    this.secretStore = options.secretStore
    this.now = options.now ?? (() => Date.now())
    this.offers = new SecretOfferStore({
      vaultDir: this.vaultDir,
      ensureDir: () => this.ensureDirs(),
      now: this.now
    })
  }

  private ensureDirs(): void {
    mkdirSync(this.vaultDir, { recursive: true, mode: 0o700 })
    mkdirSync(this.ciphertextDir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      chmodSync(this.vaultDir, 0o700)
      chmodSync(this.ciphertextDir, 0o700)
    }
  }

  private ciphertextPathFor(name: string): string {
    const validated = SecretNameSchema.parse(name)
    const target = resolve(this.ciphertextDir, `${validated}.enc`)
    if (!target.startsWith(`${this.ciphertextDir}${sep}`)) {
      throw new Error(`Invalid secret path for "${validated}".`)
    }
    return target
  }

  private readMetadataMap(): Record<string, SecretMetadata> {
    if (!existsSync(this.metadataPath)) {
      return {}
    }
    const raw: unknown = JSON.parse(readFileSync(this.metadataPath, 'utf8'))
    return { ...MetadataFileSchema.parse(raw).secrets }
  }

  private writeMetadataMap(secrets: Record<string, SecretMetadata>): void {
    this.ensureDirs()
    writeDurableSecureJsonFile(this.metadataPath, { version: 1, secrets })
  }

  private sealAndWriteValue(name: string, value: string): void {
    if (value.length === 0) {
      throw new Error('Secret value cannot be empty.')
    }
    if (!this.secretStore.isEncryptionAvailable()) {
      throw new Error(
        this.secretStore.describeProtectionGap() ?? 'Secret encryption is unavailable.'
      )
    }
    const sealed = this.secretStore.encryptString(value)
    this.ensureDirs()
    writeSecureFile(this.ciphertextPathFor(name), sealed, { durable: true })
  }

  private readAndOpenValue(name: string): string {
    const filePath = this.ciphertextPathFor(name)
    if (!existsSync(filePath)) {
      throw new SecretNotFoundError(name)
    }
    return this.secretStore.decryptString(readFileSync(filePath))
  }

  list(): SecretMetadata[] {
    return Object.values(this.readMetadataMap())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((entry) => ({ ...entry, allowedHosts: [...entry.allowedHosts] }))
  }

  getMetadata(name: string): SecretMetadata | null {
    const entry = this.readMetadataMap()[SecretNameSchema.parse(name)]
    return entry ? { ...entry, allowedHosts: [...entry.allowedHosts] } : null
  }

  set(input: SetSecretInput): SecretMetadata {
    const name = SecretNameSchema.parse(input.name)
    const allowedHosts = AllowedHostsSchema.parse(input.allowedHosts)
    const headerName = HeaderNameSchema.parse(input.headerName ?? DEFAULT_SECRET_HEADER_NAME)
    const headerScheme = HeaderSchemeSchema.parse(
      input.headerScheme ?? DEFAULT_SECRET_HEADER_SCHEME
    )
    const description = (input.description ?? '').trim().slice(0, 1000)

    this.sealAndWriteValue(name, input.value)

    const secrets = this.readMetadataMap()
    const existing = secrets[name]
    const timestamp = this.now()
    const metadata: SecretMetadata = {
      name,
      description: input.description === undefined && existing ? existing.description : description,
      allowedHosts,
      headerName,
      headerScheme,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
      lastUsedAt: existing?.lastUsedAt ?? null,
      useCount: existing?.useCount ?? 0
    }
    secrets[name] = metadata
    this.writeMetadataMap(secrets)
    return { ...metadata, allowedHosts: [...metadata.allowedHosts] }
  }

  updateMetadata(input: UpdateSecretMetadataInput): SecretMetadata {
    const name = SecretNameSchema.parse(input.name)
    const secrets = this.readMetadataMap()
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
    this.writeMetadataMap(secrets)
    return { ...next, allowedHosts: [...next.allowedHosts] }
  }

  rotateValue(name: string, value: string): SecretMetadata {
    const validated = SecretNameSchema.parse(name)
    const secrets = this.readMetadataMap()
    const existing = secrets[validated]
    if (!existing) {
      throw new SecretNotFoundError(validated)
    }
    this.sealAndWriteValue(validated, value)
    const next: SecretMetadata = { ...existing, updatedAt: this.now() }
    secrets[validated] = next
    this.writeMetadataMap(secrets)
    return { ...next, allowedHosts: [...next.allowedHosts] }
  }

  remove(name: string): boolean {
    const validated = SecretNameSchema.parse(name)
    const secrets = this.readMetadataMap()
    const hadMetadata = validated in secrets
    if (hadMetadata) {
      delete secrets[validated]
      this.writeMetadataMap(secrets)
    }
    const filePath = this.ciphertextPathFor(validated)
    if (existsSync(filePath)) {
      unlinkSync(filePath)
      return true
    }
    return hadMetadata
  }

  recordOffer(offer: SecretOffer): SecretOfferRecord {
    return this.offers.record(offer)
  }

  getOfferStatus(offerId: string): SecretOfferStatus | null {
    return this.offers.status(offerId)
  }

  markOfferSaved(offerId: string): SecretOfferRecord | null {
    return this.offers.resolve(offerId, 'saved')
  }

  dismissOffer(offerId: string): SecretOfferRecord | null {
    return this.offers.resolve(offerId, 'dismissed')
  }

  /** Internal broker hook only: never wire this directly to an RPC/CLI/UI endpoint. */
  async withSecretValue<T>(
    name: string,
    fn: (secret: { metadata: SecretMetadata; value: string }) => Promise<T>
  ): Promise<T> {
    const validated = SecretNameSchema.parse(name)
    const metadata = this.readMetadataMap()[validated]
    if (!metadata) {
      throw new SecretNotFoundError(validated)
    }
    const value = this.readAndOpenValue(validated)
    const result = await fn({
      metadata: { ...metadata, allowedHosts: [...metadata.allowedHosts] },
      value
    })
    const latest = this.readMetadataMap()
    const current = latest[validated]
    if (current) {
      latest[validated] = { ...current, lastUsedAt: this.now(), useCount: current.useCount + 1 }
      this.writeMetadataMap(latest)
    }
    return result
  }

  /** Internal broker hook only: used to scrub any leaked secret values from responses/errors. */
  allSecretValuesForRedaction(): string[] {
    const values: string[] = []
    for (const name of Object.keys(this.readMetadataMap())) {
      try {
        values.push(this.readAndOpenValue(name))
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
  const secretStore = createOrcadSecretStore()
  const ready = await secretStore.prepare({
    keyDir: options.keyDir ?? options.vaultDir,
    userDataPath: options.userDataPath
  })
  if (!ready) {
    throw new Error(
      secretStore.describeProtectionGap() ?? 'Failed to initialize daemon secret vault key.'
    )
  }
  return new DaemonSecretVault({ vaultDir: options.vaultDir, secretStore })
}
