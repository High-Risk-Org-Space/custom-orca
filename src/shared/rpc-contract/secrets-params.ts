import * as z from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import {
  AllowedHostsSchema,
  HeaderNameSchema,
  HeaderSchemeSchema,
  SecretNameSchema
} from '../secrets/secret-vault-contract'

export const SecretsListParams = lazyZodSchema(() => z.object({}))

export const SecretsSetParams = lazyZodSchema(() =>
  z.object({
    name: SecretNameSchema,
    value: z.string().min(1, 'Secret value cannot be empty.'),
    allowedHosts: AllowedHostsSchema,
    description: z.string().max(1000).optional(),
    headerName: HeaderNameSchema.optional(),
    headerScheme: HeaderSchemeSchema.optional(),
    offerId: z.string().min(1).max(128).optional()
  })
)

export const SecretsUpdateMetadataParams = lazyZodSchema(() =>
  z.object({
    name: SecretNameSchema,
    allowedHosts: AllowedHostsSchema.optional(),
    description: z.string().max(1000).optional(),
    headerName: HeaderNameSchema.optional(),
    headerScheme: HeaderSchemeSchema.optional()
  })
)

export const SecretsRotateParams = lazyZodSchema(() =>
  z.object({
    name: SecretNameSchema,
    value: z.string().min(1, 'Secret value cannot be empty.')
  })
)

export const SecretsRemoveParams = lazyZodSchema(() =>
  z.object({
    name: SecretNameSchema
  })
)

export const SecretsFetchParams = lazyZodSchema(() =>
  z.object({
    name: SecretNameSchema,
    url: z.string().min(1),
    method: z.string().min(1).max(16).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.string().optional()
  })
)

export const SecretsOfferParams = lazyZodSchema(() =>
  z.object({
    name: SecretNameSchema,
    allowedHosts: AllowedHostsSchema,
    description: z.string().max(1000).optional(),
    headerName: HeaderNameSchema.optional(),
    headerScheme: HeaderSchemeSchema.optional(),
    callerSessionId: z.string().min(1).max(256).optional(),
    callerLabel: z.string().min(1).max(256).optional()
  })
)

export const SecretsOfferActionParams = lazyZodSchema(() =>
  z.object({
    offerId: z.string().min(1).max(128)
  })
)
