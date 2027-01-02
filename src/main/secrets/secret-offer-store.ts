import { join } from 'node:path'
import * as z from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import {
  SecretOfferSchema,
  SecretOfferStatusSchema,
  type SecretOffer,
  type SecretOfferRecord,
  type SecretOfferStatus
} from '../../shared/secrets/secret-vault-contract'
import { createWriteQueue, readOptionalFile, writePrivateFileAtomic } from './secret-vault-files'

const OFFERS_FILE = 'offers.json'

const OfferRecordSchema = lazyZodSchema(() =>
  SecretOfferSchema.extend({
    status: SecretOfferStatusSchema,
    resolvedAt: z.number().int().nonnegative().nullable()
  })
)

const OffersFileSchema = lazyZodSchema(() =>
  z.object({
    version: z.literal(1),
    offers: z.record(z.string(), OfferRecordSchema)
  })
)

export class SecretOfferStore {
  private readonly offersPath: string
  private readonly now: () => number
  private readonly runWrite = createWriteQueue()

  constructor(options: { vaultDir: string; now: () => number }) {
    this.offersPath = join(options.vaultDir, OFFERS_FILE)
    this.now = options.now
  }

  private async readOffersMap(): Promise<Record<string, SecretOfferRecord>> {
    const buffer = await readOptionalFile(this.offersPath)
    if (!buffer) {
      return {}
    }
    const raw: unknown = JSON.parse(buffer.toString('utf8'))
    return { ...OffersFileSchema.parse(raw).offers }
  }

  private async writeOffersMap(offers: Record<string, SecretOfferRecord>): Promise<void> {
    await writePrivateFileAtomic(this.offersPath, JSON.stringify({ version: 1, offers }, null, 2))
  }

  async record(offer: SecretOffer): Promise<SecretOfferRecord> {
    const validated = SecretOfferSchema.parse(offer)
    return this.runWrite(async () => {
      const offers = await this.readOffersMap()
      const existing = offers[validated.id]
      if (existing) {
        return existing
      }
      const record: SecretOfferRecord = {
        ...validated,
        status: 'pending',
        resolvedAt: null
      }
      offers[validated.id] = record
      await this.writeOffersMap(offers)
      return record
    })
  }

  async status(offerId: string): Promise<SecretOfferStatus | null> {
    const offers = await this.readOffersMap()
    return offers[offerId]?.status ?? null
  }

  resolve(
    offerId: string,
    status: Exclude<SecretOfferStatus, 'pending'>
  ): Promise<SecretOfferRecord | null> {
    return this.runWrite(async () => {
      const offers = await this.readOffersMap()
      const existing = offers[offerId]
      if (!existing) {
        return null
      }
      const next: SecretOfferRecord = {
        ...existing,
        status,
        resolvedAt: this.now()
      }
      offers[offerId] = next
      await this.writeOffersMap(offers)
      return next
    })
  }
}
