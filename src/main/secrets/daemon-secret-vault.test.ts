import { randomBytes } from 'node:crypto'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  hostMatchesAllowedList,
  redactSecrets,
  secretOfferBody,
  secretOfferOf,
  SecretOfferSchema,
  validateSecretTargetUrl
} from '../../shared/secrets/secret-vault-contract'
import type { SecretStore } from '../../shared/secure-storage/secret-store'
import { openOrcadSecret, sealOrcadSecret } from '../orcad/credentials/orcad-secret-sealing'
import { createPreparedDaemonSecretVault, DaemonSecretVault } from './daemon-secret-vault'
import { fetchWithSecret } from './secret-http-broker'
import { writePrivateFileAtomic } from './secret-vault-files'

function makeTestSecretStore(key: Buffer): SecretStore {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plainText) => sealOrcadSecret(key, plainText),
    decryptString: (cipher) => openOrcadSecret(key, cipher),
    describeProtectionGap: () => null
  }
}

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orca-secret-vault-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('DaemonSecretVault & secret-http-broker', () => {
  it('encrypts at rest with AES-256-GCM, round-trips with right key, fails with wrong key, and writes no plaintext to disk', async () => {
    const vaultDir = makeTempDir()
    const key = randomBytes(32)
    const wrongKey = randomBytes(32)
    const secretValue = 'sk_live_super_secret_token+abc/123='

    const vault = new DaemonSecretVault({
      vaultDir,
      secretStore: makeTestSecretStore(key),
      now: () => 1_700_000_000_000
    })

    const saved = await vault.set({
      name: 'stripe-api',
      value: secretValue,
      allowedHosts: ['api.stripe.com'],
      description: 'Billing API token',
      headerName: 'Authorization',
      headerScheme: 'Bearer'
    })

    expect(saved.name).toBe('stripe-api')
    expect(saved.allowedHosts).toEqual(['api.stripe.com'])
    expect(saved.useCount).toBe(0)
    expect(saved.lastUsedAt).toBeNull()

    const metadataRaw = readFileSync(join(vaultDir, 'metadata.json'), 'utf8')
    const ciphertextRaw = readFileSync(join(vaultDir, 'ciphertexts', 'stripe-api.enc'))
    expect(metadataRaw).not.toContain(secretValue)
    expect(ciphertextRaw.toString('utf8')).not.toContain(secretValue)
    expect(ciphertextRaw.includes(Buffer.from(secretValue, 'utf8'))).toBe(false)

    const opened = await vault.withSecretValue('stripe-api', async ({ value }) => value)
    expect(opened).toBe(secretValue)

    const wrongVault = new DaemonSecretVault({
      vaultDir,
      secretStore: makeTestSecretStore(wrongKey)
    })
    await expect(
      wrongVault.withSecretValue('stripe-api', async ({ value }) => value)
    ).rejects.toThrow()
  })

  it('never includes secret values in metadata listing', async () => {
    const vaultDir = makeTempDir()
    const secretValue = 'ghp_NeverLeakThisTokenValue987654321'
    const vault = new DaemonSecretVault({
      vaultDir,
      secretStore: makeTestSecretStore(randomBytes(32))
    })

    await vault.set({
      name: 'github-token',
      value: secretValue,
      allowedHosts: ['api.github.com'],
      description: 'GitHub REST API'
    })

    const listJson = JSON.stringify(await vault.list())
    expect(listJson).toContain('github-token')
    expect(listJson).toContain('api.github.com')
    expect(listJson).toContain('GitHub REST API')
    expect(listJson).not.toContain(secretValue)
  })

  it('enforces strict allowedHosts matching, scheme checks, and rejects redirects to disallowed hosts', async () => {
    expect(hostMatchesAllowedList('api.example.com', ['api.example.com'])).toBe(true)
    expect(hostMatchesAllowedList('evil.api.example.com', ['api.example.com'])).toBe(false)
    expect(hostMatchesAllowedList('api.example.com.evil.com', ['api.example.com'])).toBe(false)
    expect(hostMatchesAllowedList('api.example.com', ['*.example.com'])).toBe(true)
    expect(hostMatchesAllowedList('sub.api.example.com', ['*.example.com'])).toBe(true)
    expect(hostMatchesAllowedList('example.com', ['*.example.com'])).toBe(false)
    expect(hostMatchesAllowedList('evilexample.com', ['*.example.com'])).toBe(false)

    expect(() => validateSecretTargetUrl('http://api.example.com/v1', ['api.example.com'])).toThrow(
      /non-HTTPS/i
    )
    expect(validateSecretTargetUrl('http://127.0.0.1:4567/test', ['127.0.0.1']).hostname).toBe(
      '127.0.0.1'
    )

    const vault = new DaemonSecretVault({
      vaultDir: makeTempDir(),
      secretStore: makeTestSecretStore(randomBytes(32))
    })
    await vault.set({
      name: 'scoped-api',
      value: 'tok_redirect_guard',
      allowedHosts: ['api.allowed.example']
    })

    const seenUrls: string[] = []
    const fakeFetch: typeof fetch = async (input) => {
      seenUrls.push(String(input))
      return new Response(null, {
        status: 302,
        headers: { location: 'https://evil.attacker.example/steal' }
      })
    }

    await expect(
      fetchWithSecret(
        vault,
        { name: 'scoped-api', url: 'https://api.allowed.example/start' },
        { fetchImpl: fakeFetch }
      )
    ).rejects.toThrow(/not in allowedHosts/i)
    expect(seenUrls).toEqual(['https://api.allowed.example/start'])
  })

  it('scrubs plaintext, base64, and URL-encoded secret values from response body, headers, and errors', async () => {
    const secretValue = 'sec+ret/val ue=42!'
    const base64 = Buffer.from(secretValue, 'utf8').toString('base64')
    const urlEncoded = encodeURIComponent(secretValue)

    const scrubbed = redactSecrets(`raw=${secretValue} b64=${base64} url=${urlEncoded}`, [
      secretValue
    ])
    expect(scrubbed).not.toContain(secretValue)
    expect(scrubbed).not.toContain(base64)
    expect(scrubbed).not.toContain(urlEncoded)

    const vault = new DaemonSecretVault({
      vaultDir: makeTempDir(),
      secretStore: makeTestSecretStore(randomBytes(32)),
      now: () => 1_700_000_001_000
    })
    await vault.set({
      name: 'echo-api',
      value: secretValue,
      allowedHosts: ['api.echo.example']
    })

    const echoFetch: typeof fetch = async (_input, init) => {
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${secretValue}`)
      return new Response(JSON.stringify({ raw: secretValue, b64: base64, url: urlEncoded }), {
        status: 200,
        headers: { 'x-echo-secret': `${secretValue}|${base64}|${urlEncoded}` }
      })
    }

    const response = await fetchWithSecret(
      vault,
      {
        name: 'echo-api',
        url: 'https://api.echo.example/whoami',
        headers: { authorization: 'Bearer spoofed' }
      },
      { fetchImpl: echoFetch }
    )
    expect(response.body).not.toContain(secretValue)
    expect(response.body).not.toContain(base64)
    expect(response.body).not.toContain(urlEncoded)
    expect(response.headers['x-echo-secret']).not.toContain(secretValue)
    expect(response.headers['x-echo-secret']).not.toContain(base64)
    expect(response.headers['x-echo-secret']).not.toContain(urlEncoded)

    const meta = await vault.getMetadata('echo-api')
    expect(meta?.useCount).toBe(1)
    expect(meta?.lastUsedAt).toBe(1_700_000_001_000)

    const failingFetch: typeof fetch = async () => {
      throw new Error(`network failure carrying ${secretValue} and ${base64} and ${urlEncoded}`)
    }
    await expect(
      fetchWithSecret(
        vault,
        { name: 'echo-api', url: 'https://api.echo.example/fail' },
        { fetchImpl: failingFetch }
      )
    ).rejects.toThrow(/\[REDACTED\]/)
  })

  it('validates offer payload and preserves visible whitelist, description, and header metadata', async () => {
    const offer = SecretOfferSchema.parse({
      id: 'secret-offer:123',
      name: 'openai-key',
      description: 'Used to call the OpenAI Responses API',
      allowedHosts: ['API.OpenAI.com', 'api.openai.com'],
      headerName: 'Authorization',
      headerScheme: 'Bearer',
      callerLabel: 'Research Bot',
      createdAt: 1_700_000_002_000
    })

    expect(offer.allowedHosts).toEqual(['api.openai.com'])
    expect(offer.description).toBe('Used to call the OpenAI Responses API')
    expect(offer.headerName).toBe('Authorization')
    expect(offer.headerScheme).toBe('Bearer')

    const body = secretOfferBody(offer)
    expect(body.text).toContain('openai-key')
    expect(body.text).toContain('api.openai.com')
    expect(body.text).toContain('Authorization: Bearer <secret>')
    expect(secretOfferOf(body)).toEqual(offer)

    const vault = new DaemonSecretVault({
      vaultDir: makeTempDir(),
      secretStore: makeTestSecretStore(randomBytes(32))
    })
    await vault.recordOffer(offer)
    expect(await vault.getOfferStatus(offer.id)).toBe('pending')
    await vault.markOfferSaved(offer.id)
    expect(await vault.getOfferStatus(offer.id)).toBe('saved')
  })

  it('redacts secret values from initial target URL validation errors', async () => {
    const secretValue = 'sk_initial_url_leak_guard_99'
    const vault = new DaemonSecretVault({
      vaultDir: makeTempDir(),
      secretStore: makeTestSecretStore(randomBytes(32))
    })
    await vault.set({
      name: 'url-guard-api',
      value: secretValue,
      allowedHosts: ['api.allowed.example']
    })

    const fakeFetch: typeof fetch = async () => {
      throw new Error('fetch should not be called for invalid initial URL')
    }

    let caughtMessage = ''
    try {
      await fetchWithSecret(
        vault,
        { name: 'url-guard-api', url: `not-a-url/${secretValue}` },
        { fetchImpl: fakeFetch }
      )
    } catch (error) {
      caughtMessage = error instanceof Error ? error.message : String(error)
    }
    expect(caughtMessage).toContain('[REDACTED]')
    expect(caughtMessage).not.toContain(secretValue)
  })

  it('follows allowed redirects, downgrades 302 POST to GET without body, and enforces maxRedirects', async () => {
    const secretValue = 'tok_redirect_allowed_42'
    const vault = new DaemonSecretVault({
      vaultDir: makeTempDir(),
      secretStore: makeTestSecretStore(randomBytes(32))
    })
    await vault.set({
      name: 'redirect-api',
      value: secretValue,
      allowedHosts: ['api.allowed.example', 'cdn.allowed.example']
    })

    const calls: { url: string; method: string; body: unknown; auth: string | null }[] = []
    const redirectFetch: typeof fetch = async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        body: init?.body,
        auth: new Headers(init?.headers).get('authorization')
      })
      if (calls.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://cdn.allowed.example/final' }
        })
      }
      return new Response('ok', { status: 200 })
    }

    const res = await fetchWithSecret(
      vault,
      {
        name: 'redirect-api',
        url: 'https://api.allowed.example/start',
        method: 'POST',
        body: '{"hello":"world"}'
      },
      { fetchImpl: redirectFetch, maxRedirects: 1 }
    )
    expect(res.status).toBe(200)
    expect(res.body).toBe('ok')
    expect(calls).toEqual([
      {
        url: 'https://api.allowed.example/start',
        method: 'POST',
        body: '{"hello":"world"}',
        auth: `Bearer ${secretValue}`
      },
      {
        url: 'https://cdn.allowed.example/final',
        method: 'GET',
        body: undefined,
        auth: `Bearer ${secretValue}`
      }
    ])

    let hopCount = 0
    const loopFetch: typeof fetch = async () => {
      hopCount += 1
      return new Response(null, {
        status: 302,
        headers: { location: 'https://api.allowed.example/loop' }
      })
    }
    await expect(
      fetchWithSecret(
        vault,
        { name: 'redirect-api', url: 'https://api.allowed.example/loop' },
        { fetchImpl: loopFetch, maxRedirects: 1 }
      )
    ).rejects.toThrow(/Exceeded maximum redirects \(1\)/)
    expect(hopCount).toBe(2)
  })

  it('removes temporary files when atomic write fails during rename', async () => {
    const dir = makeTempDir()
    const targetDir = join(dir, 'existing-dir')
    mkdirSync(targetDir)

    await expect(writePrivateFileAtomic(targetDir, 'secret-payload')).rejects.toThrow()
    expect(readdirSync(dir)).toEqual(['existing-dir'])
  })

  it('serializes concurrent metadata and offer updates without losing writes', async () => {
    const vaultDir = makeTempDir()
    const vault = new DaemonSecretVault({
      vaultDir,
      secretStore: makeTestSecretStore(randomBytes(32)),
      now: () => 1_700_000_010_000
    })

    await Promise.all([
      vault.set({ name: 'alpha', value: 'val-alpha', allowedHosts: ['alpha.example'] }),
      vault.set({ name: 'beta', value: 'val-beta', allowedHosts: ['beta.example'] }),
      vault.set({ name: 'gamma', value: 'val-gamma', allowedHosts: ['gamma.example'] })
    ])
    expect((await vault.list()).map((entry) => entry.name)).toEqual(['alpha', 'beta', 'gamma'])

    let inFlight = 0
    let release!: () => void
    const allEntered = new Promise<void>((resolve) => {
      release = resolve
    })
    const holdUntilAllEntered = async (label: string) => {
      inFlight += 1
      if (inFlight === 3) {
        release()
      }
      await allEntered
      return label
    }

    const results = await Promise.all([
      vault.withSecretValue('alpha', () => holdUntilAllEntered('ok-1')),
      vault.withSecretValue('alpha', () => holdUntilAllEntered('ok-2')),
      vault.withSecretValue('alpha', () => holdUntilAllEntered('ok-3'))
    ])
    expect(results).toEqual(['ok-1', 'ok-2', 'ok-3'])
    expect((await vault.getMetadata('alpha'))?.useCount).toBe(3)

    await Promise.all([
      vault.recordOffer({
        id: 'offer-1',
        name: 'alpha',
        description: 'first',
        allowedHosts: ['alpha.example'],
        headerName: 'Authorization',
        headerScheme: 'Bearer',
        createdAt: 1_700_000_010_000
      }),
      vault.recordOffer({
        id: 'offer-2',
        name: 'beta',
        description: 'second',
        allowedHosts: ['beta.example'],
        headerName: 'Authorization',
        headerScheme: 'Bearer',
        createdAt: 1_700_000_010_000
      })
    ])
    expect(await vault.getOfferStatus('offer-1')).toBe('pending')
    expect(await vault.getOfferStatus('offer-2')).toBe('pending')
  })

  it('refuses to overwrite a corrupted vault key file', async () => {
    const vaultDir = makeTempDir()
    const keyPath = join(vaultDir, 'vault.key')
    const corrupted = Buffer.from('corrupt-short-key')
    writeFileSync(keyPath, corrupted)

    await expect(createPreparedDaemonSecretVault({ vaultDir })).rejects.toThrow(/invalid length/i)
    expect(readFileSync(keyPath)).toEqual(corrupted)
  })

  it('converges concurrent createPreparedDaemonSecretVault calls on a single key file', async () => {
    const vaultDir = makeTempDir()
    const [vaultA, vaultB] = await Promise.all([
      createPreparedDaemonSecretVault({ vaultDir }),
      createPreparedDaemonSecretVault({ vaultDir })
    ])

    await vaultA.set({
      name: 'shared-key-test',
      value: 'tok_converged_key',
      allowedHosts: ['api.example.com']
    })
    const opened = await vaultB.withSecretValue('shared-key-test', async ({ value }) => value)
    expect(opened).toBe('tok_converged_key')
    expect(readdirSync(vaultDir).sort()).toEqual(['ciphertexts', 'metadata.json', 'vault.key'])
  })

  it('does not overwrite ciphertext or create orphans when metadata.json is corrupt on set', async () => {
    const vaultDir = makeTempDir()
    const vault = new DaemonSecretVault({
      vaultDir,
      secretStore: makeTestSecretStore(randomBytes(32))
    })
    await vault.set({
      name: 'existing',
      value: 'original-value',
      allowedHosts: ['api.example.com']
    })
    const cipherPath = join(vaultDir, 'ciphertexts', 'existing.enc')
    const originalCipher = readFileSync(cipherPath)

    writeFileSync(join(vaultDir, 'metadata.json'), '{not-valid-json')

    await expect(
      vault.set({
        name: 'existing',
        value: 'replacement-value',
        allowedHosts: ['api.example.com']
      })
    ).rejects.toThrow()
    expect(readFileSync(cipherPath)).toEqual(originalCipher)

    await expect(
      vault.set({
        name: 'orphan-candidate',
        value: 'should-not-write',
        allowedHosts: ['api.example.com']
      })
    ).rejects.toThrow()
    expect(readdirSync(join(vaultDir, 'ciphertexts'))).toEqual(['existing.enc'])
  })

  it('strips body headers on redirect downgrade to GET, keeps HEAD on 303, and cancels redirect bodies', async () => {
    const vault = new DaemonSecretVault({
      vaultDir: makeTempDir(),
      secretStore: makeTestSecretStore(randomBytes(32))
    })
    await vault.set({
      name: 'redirect-headers-api',
      value: 'tok_redirect_headers',
      allowedHosts: ['api.allowed.example']
    })

    const calls: { method: string; headers: Headers; body: unknown }[] = []
    let canceled = 0
    const redirectFetch: typeof fetch = async (_input, init) => {
      calls.push({
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
        body: init?.body
      })
      if (calls.length === 1) {
        const stream = new ReadableStream({
          cancel() {
            canceled += 1
          }
        })
        return new Response(stream, {
          status: 302,
          headers: { location: 'https://api.allowed.example/final' }
        })
      }
      return new Response('ok', { status: 200 })
    }

    const res = await fetchWithSecret(
      vault,
      {
        name: 'redirect-headers-api',
        url: 'https://api.allowed.example/start',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': '17',
          'Content-Encoding': 'identity',
          'X-Trace': 'keep-me'
        },
        body: '{"hello":"world"}'
      },
      { fetchImpl: redirectFetch }
    )
    expect(res.status).toBe(200)
    expect(canceled).toBe(1)
    expect(calls[1].method).toBe('GET')
    expect(calls[1].body).toBeUndefined()
    expect(calls[1].headers.get('content-type')).toBeNull()
    expect(calls[1].headers.get('content-length')).toBeNull()
    expect(calls[1].headers.get('content-encoding')).toBeNull()
    expect(calls[1].headers.get('x-trace')).toBe('keep-me')
    expect(calls[1].headers.get('authorization')).toBe('Bearer tok_redirect_headers')

    const headMethods: string[] = []
    const headRedirectFetch: typeof fetch = async (_input, init) => {
      headMethods.push(init?.method ?? 'GET')
      if (headMethods.length === 1) {
        return new Response(null, {
          status: 303,
          headers: { location: 'https://api.allowed.example/head-final' }
        })
      }
      return new Response(null, { status: 200 })
    }
    await fetchWithSecret(
      vault,
      {
        name: 'redirect-headers-api',
        url: 'https://api.allowed.example/head-start',
        method: 'HEAD'
      },
      { fetchImpl: headRedirectFetch }
    )
    expect(headMethods).toEqual(['HEAD', 'HEAD'])
  })
})
