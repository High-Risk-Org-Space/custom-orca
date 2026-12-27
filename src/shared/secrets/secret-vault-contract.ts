import * as z from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import type {
  AgentJournalItemBody,
  AgentJournalPlainStatusItem
} from '../agent-session/journal/agent-session-journal-types'

export const DEFAULT_SECRET_HEADER_NAME = 'Authorization'
export const DEFAULT_SECRET_HEADER_SCHEME = 'Bearer'
export const SECRET_OFFER_PRESENTATION = 'secret-offer'
export const SECRET_REDACTED_PLACEHOLDER = '[REDACTED]'

const SECRET_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const HOST_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

export function isValidSecretName(name: string): boolean {
  return SECRET_NAME_PATTERN.test(name) && !name.includes('..')
}

export function normalizeHostPattern(raw: string): string {
  const trimmed = raw.trim().toLowerCase()
  if (trimmed.length === 0) {
    throw new Error('Allowed host cannot be empty.')
  }
  if (
    trimmed.includes('://') ||
    trimmed.includes('/') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    /\s/.test(trimmed)
  ) {
    throw new Error(`Invalid allowed host "${raw}": pass a hostname only (no scheme or path).`)
  }
  if (trimmed === '*' || trimmed === '*.') {
    throw new Error(`Invalid allowed host "${raw}": bare wildcards are not allowed.`)
  }
  if (
    trimmed === 'localhost' ||
    trimmed === '127.0.0.1' ||
    trimmed === '[::1]' ||
    trimmed === '::1'
  ) {
    return trimmed === '::1' ? '[::1]' : trimmed
  }
  const wildcard = trimmed.startsWith('*.')
  const base = wildcard ? trimmed.slice(2) : trimmed
  if (base.includes('*')) {
    throw new Error(
      `Invalid allowed host "${raw}": wildcard is only allowed as a leading "*." prefix.`
    )
  }
  if (base.includes(':')) {
    throw new Error(`Invalid allowed host "${raw}": ports are not allowed in host patterns.`)
  }
  const labels = base.split('.')
  if (wildcard && labels.length < 2) {
    throw new Error(
      `Invalid allowed host "${raw}": wildcard pattern must include a domain (e.g. *.example.com).`
    )
  }
  if (labels.some((label) => !HOST_LABEL_PATTERN.test(label))) {
    throw new Error(`Invalid allowed host "${raw}": contains invalid hostname labels.`)
  }
  return wildcard ? `*.${base}` : base
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.trim().toLowerCase())
}

export function normalizeHostnameForMatch(hostname: string): string {
  const normalized = hostname.trim().toLowerCase()
  return normalized === '::1' ? '[::1]' : normalized
}

export function hostMatchesPattern(hostname: string, pattern: string): boolean {
  const host = normalizeHostnameForMatch(hostname)
  const rule = normalizeHostPattern(pattern)
  if (!rule.startsWith('*.')) {
    return host === rule
  }
  const suffix = rule.slice(1)
  return host.endsWith(suffix) && host.length > suffix.length
}

export function hostMatchesAllowedList(hostname: string, allowedHosts: readonly string[]): boolean {
  const host = normalizeHostnameForMatch(hostname)
  return allowedHosts.some((pattern) => hostMatchesPattern(host, pattern))
}

export function validateSecretTargetUrl(
  rawUrl: string,
  allowedHosts: readonly string[],
  options: { allowLoopbackHttp?: boolean } = {}
): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`Invalid target URL: "${rawUrl}".`)
  }
  const loopback = isLoopbackHost(parsed.hostname)
  const allowLoopbackHttp = options.allowLoopbackHttp ?? true
  if (parsed.protocol === 'http:') {
    if (!(allowLoopbackHttp && loopback)) {
      throw new Error(`Refused non-HTTPS URL "${parsed.origin}": only https:// is allowed.`)
    }
  } else if (parsed.protocol !== 'https:') {
    throw new Error(`Refused URL scheme "${parsed.protocol}": only https:// is allowed.`)
  }
  if (!hostMatchesAllowedList(parsed.hostname, allowedHosts)) {
    throw new Error(
      `Host "${parsed.hostname}" is not in allowedHosts (${allowedHosts.join(', ')}).`
    )
  }
  return parsed
}

export function buildSecretHeaderValue(secretValue: string, headerScheme: string): string {
  const scheme = headerScheme.trim()
  return scheme.length > 0 ? `${scheme} ${secretValue}` : secretValue
}

export function formatSecretHeaderPreview(headerName: string, headerScheme: string): string {
  const scheme = headerScheme.trim()
  return scheme.length > 0 ? `${headerName}: ${scheme} <secret>` : `${headerName}: <secret>`
}

export function buildSecretRedactionVariants(secret: string): string[] {
  if (secret.length === 0) {
    return []
  }
  const raw = Buffer.from(secret, 'utf8')
  const b64 = raw.toString('base64')
  const enc = encodeURIComponent(secret)
  const set = new Set([
    secret,
    b64,
    b64.replace(/=+$/, ''),
    raw.toString('base64url'),
    enc,
    enc.replace(/%20/g, '+')
  ])
  set.delete('')
  return [...set].sort((a, b) => b.length - a.length)
}

export function redactSecrets(text: string, secrets: readonly string[]): string {
  if (text.length === 0 || secrets.length === 0) {
    return text
  }
  const allVariants = new Set<string>()
  for (const secret of secrets) {
    for (const variant of buildSecretRedactionVariants(secret)) {
      allVariants.add(variant)
    }
  }
  const ordered = [...allVariants].sort((a, b) => b.length - a.length)
  let output = text
  for (const variant of ordered) {
    if (output.includes(variant)) {
      output = output.split(variant).join(SECRET_REDACTED_PLACEHOLDER)
    }
  }
  return output
}

export function redactSecretHeaders(
  headers: Record<string, string>,
  secrets: readonly string[]
): Record<string, string> {
  const redacted: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    redacted[key] = redactSecrets(value, secrets)
  }
  return redacted
}

export const SecretNameSchema = lazyZodSchema(() =>
  z.string().trim().refine(isValidSecretName, {
    message:
      'Secret name must be a lowercase slug (letters, digits, dot, underscore, hyphen; max 64 chars; no "..").'
  })
)

export const AllowedHostSchema = lazyZodSchema(() =>
  z
    .string()
    .trim()
    .transform((value, ctx) => {
      try {
        return normalizeHostPattern(value)
      } catch (error) {
        ctx.addIssue({
          code: 'custom',
          message: error instanceof Error ? error.message : 'Invalid allowed host.'
        })
        return z.NEVER
      }
    })
)

export const AllowedHostsSchema = lazyZodSchema(() =>
  z
    .array(AllowedHostSchema)
    .min(1, 'At least one allowed host is required.')
    .max(50, 'At most 50 allowed hosts are supported.')
    .transform((hosts) => [...new Set(hosts)])
)

export const HeaderNameSchema = lazyZodSchema(() =>
  z
    .string()
    .trim()
    .min(1, 'Header name is required.')
    .max(128)
    .regex(HEADER_NAME_PATTERN, 'Header name contains invalid HTTP header characters.')
)

export const HeaderSchemeSchema = lazyZodSchema(() =>
  z
    .string()
    .trim()
    .max(64)
    .refine((value) => !/[\r\n]/.test(value), 'Header scheme cannot contain newlines.')
)

export const SecretMetadataSchema = lazyZodSchema(() =>
  z.object({
    name: SecretNameSchema,
    description: z.string().max(1000),
    allowedHosts: AllowedHostsSchema,
    headerName: HeaderNameSchema,
    headerScheme: HeaderSchemeSchema,
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    lastUsedAt: z.number().int().nonnegative().nullable(),
    useCount: z.number().int().nonnegative()
  })
)

export type SecretMetadata = z.infer<typeof SecretMetadataSchema>

export const SecretOfferStatusSchema = lazyZodSchema(() =>
  z.enum(['pending', 'saved', 'dismissed'])
)
export type SecretOfferStatus = z.infer<typeof SecretOfferStatusSchema>

export const StoredSecretOfferSchema = lazyZodSchema(() =>
  z.object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
    allowedHosts: z.array(z.string()),
    headerName: z.string(),
    headerScheme: z.string(),
    callerSessionId: z.string().optional(),
    callerLabel: z.string().optional(),
    createdAt: z.number()
  })
)

export const SecretOfferSchema = lazyZodSchema(() =>
  z.object({
    id: z.string().min(1).max(128),
    name: SecretNameSchema,
    description: z.string().max(1000),
    allowedHosts: AllowedHostsSchema,
    headerName: HeaderNameSchema,
    headerScheme: HeaderSchemeSchema,
    callerSessionId: z.string().min(1).max(256).optional(),
    callerLabel: z.string().min(1).max(256).optional(),
    createdAt: z.number().int().nonnegative()
  })
)

export type SecretOffer = z.infer<typeof SecretOfferSchema>

export type SecretOfferRecord = SecretOffer & {
  status: SecretOfferStatus
  resolvedAt: number | null
}

export function secretOfferFallbackText(offer: SecretOffer): string {
  const caller = offer.callerLabel ?? 'An agent'
  const header = formatSecretHeaderPreview(offer.headerName, offer.headerScheme)
  return `${caller} asks to save secret "${offer.name}" for ${offer.allowedHosts.join(', ')} (${header}). Save it in Orca desktop Settings → Secrets or on the card in Orca.`
}

export function secretOfferBody(
  offer: SecretOffer
): AgentJournalPlainStatusItem & { secretOffer: SecretOffer } {
  return {
    kind: 'status',
    text: secretOfferFallbackText(offer),
    presentation: SECRET_OFFER_PRESENTATION,
    secretOffer: offer
  }
}

export function secretOfferOf(body: AgentJournalItemBody): SecretOffer | null {
  if (!('secretOffer' in body)) {
    return null
  }
  const parsed = SecretOfferSchema.safeParse(body.secretOffer)
  return parsed.success ? parsed.data : null
}

export type SecretFetchRequest = {
  name: string
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
}

export type SecretFetchResponse = {
  status: number
  statusText: string
  url: string
  headers: Record<string, string>
  body: string
}
