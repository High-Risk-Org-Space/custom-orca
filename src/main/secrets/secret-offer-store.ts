import { existsSync, readFileSync } from 'node:fs'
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
import { writeDurableSecureJsonFile } from '../../shared/secure-storage/secure-file'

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
  private readonly ensureDir: () => void
  private readonly now: () => number

  constructor(options: { vaultDir: string; ensureDir: () => void; now: () => number }) {
    this.offersPath = join(options.vaultDir, OFFERS_FILE)
    this.ensureDir = options.ensureDir
    this.now = options.now
  }

  private readOffersMap(): Record<string, SecretOfferRecord> {
    if (!existsSync(this.offersPath)) {
      return {}
    }
    const raw: unknown = JSON.parse(readFileSync(this.offersPath, 'utf8'))
    return { ...OffersFileSchema.parse(raw).offers }
  }

  private writeOffersMap(offers: Record<string, SecretOfferRecord>): void {
    this.ensureDir()
    writeDurableSecureJsonFile(this.offersPath, {
      version: 1,
      offers
    })
  }

  record(offer: SecretOffer): SecretOfferRecord {
    const validated = SecretOfferSchema.parse(offer)
    const offers = this.readOffersMap()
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
    this.writeOffersMap(offers)
    return record
  }

  status(offerId: string): SecretOfferStatus | null {
    return this.readOffersMap()[offerId]?.status ?? null
  }

  resolve(
    offerId: string,
    status: Exclude<SecretOfferStatus, 'pending'>
  ): SecretOfferRecord | null {
    const offers = this.readOffersMap()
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
    this.writeOffersMap(offers)
    return next
  }
}
