import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type RequestListener,
  type Server
} from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WEB_CLIENT_FILES_FILENAME } from '../../../../../shared/web-client/bundled-web-client-manifest'
import { answerWithoutWebClient, createStaticWebClientHandler } from './static-web-client-handler'

type HttpResponseResult = {
  statusCode: number
  headers: IncomingHttpHeaders
  body: string
}

let scratch: string
const activeServers: Server[] = []

async function startServer(listener: RequestListener): Promise<{ port: number }> {
  const server = createServer(listener)
  activeServers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Expected TCP server address')
  }
  return { port: address.port }
}

function sendRawRequest(port: number, method: string, path: string): Promise<HttpResponseResult> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk)
        })
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8')
          })
        })
      }
    )
    req.on('error', reject)
    req.end()
  })
}

function expectSecurityHeaders(headers: IncomingHttpHeaders): void {
  expect(headers['x-content-type-options']).toBe('nosniff')
  expect(headers['x-frame-options']).toBe('DENY')
  expect(headers['referrer-policy']).toBe('no-referrer')
  expect(headers['content-security-policy']).toContain("default-src 'self'")
  expect(headers['content-security-policy']).toContain("frame-ancestors 'none'")
}

function createBundleFixture(root: string): void {
  mkdirSync(join(root, 'assets'), { recursive: true })
  mkdirSync(join(root, 'wasm'), { recursive: true })
  writeFileSync(
    join(root, 'web-index.html'),
    '<!doctype html><html><body>app</body></html>',
    'utf8'
  )
  writeFileSync(join(root, 'assets', 'app.js'), 'console.log("ok")\n', 'utf8')
  writeFileSync(join(root, 'assets', 'style.css'), 'body { color: #000; }\n', 'utf8')
  writeFileSync(join(root, 'assets', 'unlisted.js'), 'console.log("unlisted")\n', 'utf8')
  writeFileSync(join(root, 'wasm', 'core.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d]))
  writeFileSync(join(root, 'secret.txt'), 'top-secret', 'utf8')
  writeFileSync(
    join(root, WEB_CLIENT_FILES_FILENAME),
    JSON.stringify(['web-index.html', 'assets/app.js', 'assets/style.css', 'wasm/core.wasm']),
    'utf8'
  )
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'orca-static-web-client-handler-'))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(async () => {
  await Promise.all(
    activeServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
        })
    )
  )
  rmSync(scratch, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('static-web-client-handler /api/health', () => {
  it('handles GET, HEAD, and 405 on /api/health without a web client', async () => {
    const { port } = await startServer(answerWithoutWebClient)

    const getRes = await sendRawRequest(port, 'GET', '/api/health')
    expect(getRes.statusCode).toBe(200)
    expect(getRes.headers['content-type']).toBe('application/json; charset=utf-8')
    expect(getRes.headers['content-length']).toBe(String(Buffer.byteLength('{"status":"ok"}')))
    expect(getRes.headers['cache-control']).toBe('no-store')
    expectSecurityHeaders(getRes.headers)
    expect(JSON.parse(getRes.body)).toEqual({ status: 'ok' })

    const headRes = await sendRawRequest(port, 'HEAD', '/api/health')
    expect(headRes.statusCode).toBe(200)
    expect(headRes.headers['content-type']).toBe('application/json; charset=utf-8')
    expect(headRes.headers['content-length']).toBe(String(Buffer.byteLength('{"status":"ok"}')))
    expect(headRes.headers['cache-control']).toBe('no-store')
    expectSecurityHeaders(headRes.headers)
    expect(headRes.body).toBe('')

    const postRes = await sendRawRequest(port, 'POST', '/api/health')
    expect(postRes.statusCode).toBe(405)
    expect(postRes.headers.allow).toBe('GET, HEAD')
    expectSecurityHeaders(postRes.headers)

    const missingRes = await sendRawRequest(port, 'GET', '/web-index.html')
    expect(missingRes.statusCode).toBe(404)
    expectSecurityHeaders(missingRes.headers)
  })

  it('answers /api/health when renderer bundle is missing or manifest is invalid', async () => {
    const rendererDir = join(scratch, 'renderer')
    mkdirSync(rendererDir, { recursive: true })
    writeFileSync(join(rendererDir, 'web-index.html'), '<html></html>', 'utf8')

    const { port: missingManifestPort } = await startServer(
      createStaticWebClientHandler(rendererDir)
    )
    const healthWhenMissing = await sendRawRequest(missingManifestPort, 'GET', '/api/health')
    expect(healthWhenMissing.statusCode).toBe(200)
    expect(healthWhenMissing.headers['cache-control']).toBe('no-store')
    expect(JSON.parse(healthWhenMissing.body)).toEqual({ status: 'ok' })
    expect((await sendRawRequest(missingManifestPort, 'GET', '/')).statusCode).toBe(404)

    const damagedDir = join(scratch, 'damaged')
    mkdirSync(damagedDir, { recursive: true })
    writeFileSync(join(damagedDir, WEB_CLIENT_FILES_FILENAME), '{not-valid-json', 'utf8')

    const { port: damagedPort } = await startServer(createStaticWebClientHandler(damagedDir))
    const healthWhenDamaged = await sendRawRequest(damagedPort, 'GET', '/api/health')
    expect(healthWhenDamaged.statusCode).toBe(200)
    expect(healthWhenDamaged.headers['cache-control']).toBe('no-store')
    expect(JSON.parse(healthWhenDamaged.body)).toEqual({ status: 'ok' })
    expect((await sendRawRequest(damagedPort, 'GET', '/web-index.html')).statusCode).toBe(404)
  })

  it('handles GET, HEAD, query strings, and 405 on /api/health with a bundle', async () => {
    const bundleDir = join(scratch, 'bundle')
    createBundleFixture(bundleDir)
    const { port } = await startServer(createStaticWebClientHandler(bundleDir))

    const getRes = await sendRawRequest(port, 'GET', '/api/health')
    expect(getRes.statusCode).toBe(200)
    expect(getRes.headers['content-type']).toBe('application/json; charset=utf-8')
    expect(getRes.headers['cache-control']).toBe('no-store')
    expectSecurityHeaders(getRes.headers)
    expect(JSON.parse(getRes.body)).toEqual({ status: 'ok' })

    const queryRes = await sendRawRequest(port, 'GET', '/api/health?probe=1')
    expect(queryRes.statusCode).toBe(200)
    expect(queryRes.headers['cache-control']).toBe('no-store')
    expect(JSON.parse(queryRes.body)).toEqual({ status: 'ok' })

    const headRes = await sendRawRequest(port, 'HEAD', '/api/health')
    expect(headRes.statusCode).toBe(200)
    expect(headRes.headers['cache-control']).toBe('no-store')
    expect(headRes.headers['content-length']).toBe(String(Buffer.byteLength('{"status":"ok"}')))
    expect(headRes.body).toBe('')

    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await sendRawRequest(port, method, '/api/health')
      expect(res.statusCode).toBe(405)
      expect(res.headers.allow).toBe('GET, HEAD')
      expectSecurityHeaders(res.headers)
    }

    const prefixedHealth = await sendRawRequest(port, 'GET', '/proxy/api/health')
    expect(prefixedHealth.statusCode).toBe(404)
  })
})

describe('static-web-client-handler static serving and security boundaries', () => {
  it('serves SPA entrypoints, proxy-prefixed paths, and allowed static assets', async () => {
    const bundleDir = join(scratch, 'bundle')
    createBundleFixture(bundleDir)
    const { port } = await startServer(createStaticWebClientHandler(bundleDir))

    for (const entryPath of ['/', '/index.html', '/web-index.html', '/proxy/web-index.html']) {
      const res = await sendRawRequest(port, 'GET', entryPath)
      expect(res.statusCode).toBe(200)
      expect(res.headers['content-type']).toBe('text/html; charset=utf-8')
      expect(res.headers['cache-control']).toBe('no-cache')
      expectSecurityHeaders(res.headers)
      expect(res.body).toBe('<!doctype html><html><body>app</body></html>')
    }

    const jsRes = await sendRawRequest(port, 'GET', '/assets/app.js')
    expect(jsRes.statusCode).toBe(200)
    expect(jsRes.headers['content-type']).toBe('text/javascript; charset=utf-8')
    expect(jsRes.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    expect(jsRes.body).toBe('console.log("ok")\n')

    const proxiedAssetRes = await sendRawRequest(port, 'GET', '/prefix/sub/assets/style.css')
    expect(proxiedAssetRes.statusCode).toBe(200)
    expect(proxiedAssetRes.headers['content-type']).toBe('text/css; charset=utf-8')
    expect(proxiedAssetRes.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    expect(proxiedAssetRes.body).toBe('body { color: #000; }\n')

    const wasmHeadRes = await sendRawRequest(port, 'HEAD', '/wasm/core.wasm')
    expect(wasmHeadRes.statusCode).toBe(200)
    expect(wasmHeadRes.headers['content-type']).toBe('application/wasm')
    expect(wasmHeadRes.headers['cache-control']).toBe('no-cache')
    expect(wasmHeadRes.headers['content-length']).toBe('4')
    expect(wasmHeadRes.body).toBe('')

    const postStaticRes = await sendRawRequest(port, 'POST', '/web-index.html')
    expect(postStaticRes.statusCode).toBe(405)
    expect(postStaticRes.headers.allow).toBe('GET, HEAD')
  })

  it('rejects path traversal, backslash, non-normalized, and null-byte URLs', async () => {
    const bundleDir = join(scratch, 'bundle')
    createBundleFixture(bundleDir)
    const { port } = await startServer(createStaticWebClientHandler(bundleDir))

    const badRequestPaths = [
      '/assets/..%2fsecret.txt',
      '/assets/%2e%2e%2fsecret.txt',
      '/api/health/%2e%2e%2fother',
      '/assets/..%5csecret.txt',
      '/assets/%5capp.js',
      '/assets//app.js',
      '/assets/app.js%00.png',
      '/web-index.html%00',
      '/api/health%00',
      '/%E0%A4%A'
    ]

    for (const path of badRequestPaths) {
      const res = await sendRawRequest(port, 'GET', path)
      expect(res.statusCode).toBe(400)
      expectSecurityHeaders(res.headers)
    }

    const normalizedTraversalPaths = [
      '/assets/../secret.txt',
      '/../secret.txt',
      '/assets/%2e%2e/secret.txt',
      '/assets/%252e%252e/secret.txt',
      '/api/health/../secret.txt',
      '/api/health/%2e%2e/other'
    ]

    for (const path of normalizedTraversalPaths) {
      const res = await sendRawRequest(port, 'GET', path)
      expect(res.statusCode).toBe(404)
      expectSecurityHeaders(res.headers)
    }
  })

  it('enforces the prefix allowlist and bundled file manifest', async () => {
    const bundleDir = join(scratch, 'bundle')
    createBundleFixture(bundleDir)
    const { port } = await startServer(createStaticWebClientHandler(bundleDir))

    const blockedPaths = [
      '/secret.txt',
      `/${WEB_CLIENT_FILES_FILENAME}`,
      '/assets/unlisted.js',
      '/other/app.js',
      '/assets/',
      '/assets'
    ]

    for (const path of blockedPaths) {
      const res = await sendRawRequest(port, 'GET', path)
      expect(res.statusCode).toBe(404)
      expectSecurityHeaders(res.headers)
    }
  })
})
