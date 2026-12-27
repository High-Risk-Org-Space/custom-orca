import { readInjectedAgentSessionId } from '../../shared/agent-session/lifecycle/launch/agent-session-caller-env'
import {
  DEFAULT_SECRET_HEADER_NAME,
  DEFAULT_SECRET_HEADER_SCHEME,
  formatSecretHeaderPreview,
  type SecretFetchResponse,
  type SecretMetadata,
  type SecretOffer
} from '../../shared/secrets/secret-vault-contract'
import type { CommandHandler } from '../dispatch/dispatch'
import {
  getOptionalStringFlag,
  getOptionalStringFlagAllowingEmpty,
  getRepeatedStringFlag,
  getRequiredStringFlag
} from '../arguments/flags'
import { printResult } from '../output/command-result-output'
import { RuntimeClientError } from '../runtime/connection/types'

async function readStdinUtf8(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function parseHeaderFlags(entries: readonly string[]): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const entry of entries) {
    const colon = entry.indexOf(':')
    if (colon <= 0) {
      throw new RuntimeClientError(
        'invalid_argument',
        `Invalid --header "${entry}": expected "Name: Value".`
      )
    }
    const key = entry.slice(0, colon).trim()
    const value = entry.slice(colon + 1).trim()
    if (!key) {
      throw new RuntimeClientError(
        'invalid_argument',
        `Invalid --header "${entry}": header name cannot be empty.`
      )
    }
    headers[key] = value
  }
  return headers
}

function formatTimestamp(ms: number | null): string {
  return ms === null ? 'never' : new Date(ms).toISOString()
}

function formatSecretList(result: { secrets: SecretMetadata[] }): string {
  if (result.secrets.length === 0) {
    return 'No secrets stored.'
  }
  return result.secrets
    .map((secret) => {
      const header = formatSecretHeaderPreview(secret.headerName, secret.headerScheme)
      const lines = [
        `${secret.name}  [${secret.allowedHosts.join(', ')}]  (${header})`,
        ...(secret.description ? [`  description: ${secret.description}`] : []),
        `  created: ${formatTimestamp(secret.createdAt)}  lastUsed: ${formatTimestamp(secret.lastUsedAt)}  uses: ${secret.useCount}`
      ]
      return lines.join('\n')
    })
    .join('\n')
}

export const SECRET_HANDLERS: Record<string, CommandHandler> = {
  'secret list': async ({ client, json }) => {
    const result = await client.call<{ secrets: SecretMetadata[] }>('secrets.list', {})
    printResult(result, json, formatSecretList)
  },

  'secret set': async ({ flags, client, json }) => {
    const name = getRequiredStringFlag(flags, 'name')
    if (flags.get('value-stdin') !== true) {
      throw new RuntimeClientError(
        'invalid_argument',
        'Pass --value-stdin to pipe the secret value safely over stdin.'
      )
    }
    const allowedHosts = getRepeatedStringFlag(flags, 'allow-host')
    if (allowedHosts.length === 0) {
      throw new RuntimeClientError('invalid_argument', 'Provide at least one --allow-host.')
    }
    const rawValue = await readStdinUtf8()
    const value = rawValue.replace(/\r?\n$/, '')
    if (value.length === 0) {
      throw new RuntimeClientError('invalid_argument', 'No secret value received on stdin.')
    }
    const description = getOptionalStringFlagAllowingEmpty(flags, 'description')
    const headerName = getOptionalStringFlag(flags, 'header') ?? DEFAULT_SECRET_HEADER_NAME
    const headerScheme =
      getOptionalStringFlagAllowingEmpty(flags, 'scheme') ?? DEFAULT_SECRET_HEADER_SCHEME
    const result = await client.call<{ secret: SecretMetadata }>('secrets.set', {
      name,
      value,
      allowedHosts,
      ...(description !== undefined ? { description } : {}),
      headerName,
      headerScheme
    })
    printResult(
      result,
      json,
      ({ secret }) =>
        `Saved secret "${secret.name}" for ${secret.allowedHosts.join(', ')} (${formatSecretHeaderPreview(secret.headerName, secret.headerScheme)}).`
    )
  },

  'secret rm': async ({ flags, client, json }) => {
    const name = getRequiredStringFlag(flags, 'name')
    const result = await client.call<{ removed: boolean }>('secrets.remove', { name })
    printResult(result, json, ({ removed }) =>
      removed ? `Removed secret "${name}".` : `Secret "${name}" was not found.`
    )
  },

  'secret offer': async ({ flags, client, json }) => {
    const name = getRequiredStringFlag(flags, 'name')
    const allowedHosts = getRepeatedStringFlag(flags, 'allow-host')
    if (allowedHosts.length === 0) {
      throw new RuntimeClientError('invalid_argument', 'Provide at least one --allow-host.')
    }
    const description = getOptionalStringFlagAllowingEmpty(flags, 'description') ?? ''
    const headerName = getOptionalStringFlag(flags, 'header') ?? DEFAULT_SECRET_HEADER_NAME
    const headerScheme =
      getOptionalStringFlagAllowingEmpty(flags, 'scheme') ?? DEFAULT_SECRET_HEADER_SCHEME
    const callerSessionId = readInjectedAgentSessionId()
    const result = await client.call<{ offer: SecretOffer; shown: boolean }>('secrets.offer', {
      name,
      allowedHosts,
      description,
      headerName,
      headerScheme,
      ...(callerSessionId ? { callerSessionId } : {})
    })
    printResult(result, json, ({ offer, shown }) => {
      const header = formatSecretHeaderPreview(offer.headerName, offer.headerScheme)
      return shown
        ? `Prompted user to save secret "${offer.name}" for ${offer.allowedHosts.join(', ')} (${header}).`
        : `Created secret offer "${offer.id}" for "${offer.name}" (${offer.allowedHosts.join(', ')}, ${header}). Open Orca Settings → Secrets to save it.`
    })
  },

  'secret fetch': async ({ flags, client, json }) => {
    const name = getRequiredStringFlag(flags, 'name')
    const url = getRequiredStringFlag(flags, 'url')
    const method = (getOptionalStringFlag(flags, 'method') ?? 'GET').toUpperCase()
    const headerFlags = getRepeatedStringFlag(flags, 'header')
    const headers = headerFlags.length > 0 ? parseHeaderFlags(headerFlags) : undefined
    const body = flags.get('body-stdin') === true ? await readStdinUtf8() : undefined
    const result = await client.call<SecretFetchResponse>('secrets.fetch', {
      name,
      url,
      method,
      ...(headers ? { headers } : {}),
      ...(body !== undefined ? { body } : {})
    })
    printResult(result, json, (res) => res.body)
  }
}
