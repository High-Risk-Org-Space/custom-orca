import {
  buildSecretHeaderValue,
  redactSecretHeaders,
  redactSecrets,
  validateSecretTargetUrl,
  type SecretFetchRequest,
  type SecretFetchResponse
} from '../../shared/secrets/secret-vault-contract'
import type { DaemonSecretVault } from './daemon-secret-vault'

const DEFAULT_MAX_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const REQUEST_BODY_HEADERS = new Set([
  'content-type',
  'content-length',
  'content-encoding',
  'content-language',
  'content-location',
  'transfer-encoding'
])

export type SecretHttpBrokerOptions = {
  fetchImpl?: typeof fetch
  allowLoopbackHttp?: boolean
  maxRedirects?: number
}

function headersWithoutNames(
  input: Record<string, string> | undefined,
  excludedNames: ReadonlySet<string>
): Record<string, string> {
  const out: Record<string, string> = {}
  if (!input) {
    return out
  }
  for (const [key, value] of Object.entries(input)) {
    if (excludedNames.has(key.toLowerCase())) {
      continue
    }
    out[key] = value
  }
  return out
}

function collectResponseHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {}
  headers.forEach((value, key) => {
    out[key] = value
  })
  return out
}

export async function fetchWithSecret(
  vault: DaemonSecretVault,
  request: SecretFetchRequest,
  options: SecretHttpBrokerOptions = {}
): Promise<SecretFetchResponse> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS

  return vault.withSecretValue(request.name, async ({ metadata, value }) => {
    const redactionValues = new Set<string>([value, ...(await vault.allSecretValuesForRedaction())])
    const secrets = [...redactionValues]

    let method = (request.method ?? 'GET').toUpperCase()
    let body = method === 'GET' || method === 'HEAD' ? undefined : request.body
    let baseHeaders = headersWithoutNames(
      request.headers,
      new Set([metadata.headerName.toLowerCase()])
    )

    try {
      let currentUrl = validateSecretTargetUrl(request.url, metadata.allowedHosts, {
        allowLoopbackHttp: options.allowLoopbackHttp
      })
      for (let hop = 0; hop <= maxRedirects; hop += 1) {
        const headers: Record<string, string> = {
          ...baseHeaders,
          [metadata.headerName]: buildSecretHeaderValue(value, metadata.headerScheme)
        }
        const response = await fetchImpl(currentUrl.toString(), {
          method,
          headers,
          body,
          redirect: 'manual'
        })

        const location = response.headers.get('location')
        if (REDIRECT_STATUSES.has(response.status) && location) {
          await response.body?.cancel().catch(() => undefined)
          if (hop >= maxRedirects) {
            throw new Error(`Exceeded maximum redirects (${maxRedirects}).`)
          }
          const nextUrl = new URL(location, currentUrl)
          // Strictly validate every redirect hop before sending the secret header again.
          currentUrl = validateSecretTargetUrl(nextUrl.toString(), metadata.allowedHosts, {
            allowLoopbackHttp: options.allowLoopbackHttp
          })
          const downgradeToGet =
            (response.status === 303 && method !== 'GET' && method !== 'HEAD') ||
            ((response.status === 301 || response.status === 302) && method === 'POST')
          if (downgradeToGet) {
            method = 'GET'
            body = undefined
            baseHeaders = headersWithoutNames(baseHeaders, REQUEST_BODY_HEADERS)
          }
          continue
        }

        const rawBody = await response.text()
        const rawHeaders = collectResponseHeaders(response.headers)
        return {
          status: response.status,
          statusText: redactSecrets(response.statusText, secrets),
          url: redactSecrets(currentUrl.toString(), secrets),
          headers: redactSecretHeaders(rawHeaders, secrets),
          body: redactSecrets(rawBody, secrets)
        }
      }
      throw new Error(`Exceeded maximum redirects (${maxRedirects}).`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(redactSecrets(message, secrets))
    }
  })
}
