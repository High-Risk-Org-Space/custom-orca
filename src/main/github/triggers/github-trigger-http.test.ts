import { describe, expect, it } from 'vitest'
import {
  GitHubTriggerApiError,
  parseIncludedHttpResponse,
  requireGitHubRepoParts,
  toGitHubApiError
} from './github-trigger-http'

describe('parseIncludedHttpResponse', () => {
  it('parses CRLF-delimited status, lowercased headers, and body with colons', () => {
    const raw =
      'HTTP/2.0 304 Not Modified\r\n' +
      'Last-Modified: Sun, 20 Dec 2026 00:00:00 GMT\r\n' +
      'X-Empty:\r\n\r\n[]'
    expect(parseIncludedHttpResponse(raw)).toEqual({
      status: 304,
      headers: {
        'last-modified': 'Sun, 20 Dec 2026 00:00:00 GMT',
        'x-empty': ''
      },
      body: '[]'
    })
  })

  it('uses the earliest separator when LF headers precede a body containing CRLFCRLF', () => {
    const raw = 'HTTP/1.1 200 OK\nContent-Type: text/plain\n\nhello\r\n\r\nworld'
    expect(parseIncludedHttpResponse(raw)).toEqual({
      status: 200,
      headers: { 'content-type': 'text/plain' },
      body: 'hello\r\n\r\nworld'
    })
  })

  it('defaults to status 200 with empty headers when no header separator is present', () => {
    expect(parseIncludedHttpResponse('[{"id":1}]')).toEqual({
      status: 200,
      headers: {},
      body: '[{"id":1}]'
    })
  })
})

describe('requireGitHubRepoParts', () => {
  it('normalizes valid owner/repo slugs to lowercase github.com identities', () => {
    expect(requireGitHubRepoParts('  Acme/Widgets  ')).toEqual({
      host: 'github.com',
      owner: 'acme',
      repo: 'widgets'
    })
  })

  it('rejects invalid slugs and path traversal segments with status 400', () => {
    for (const bad of ['', 'acme', 'acme/repo/extra', 'acme/..', '../repo']) {
      try {
        requireGitHubRepoParts(bad)
        expect.unreachable(`expected requireGitHubRepoParts(${JSON.stringify(bad)}) to throw`)
      } catch (error) {
        expect(error).toBeInstanceOf(GitHubTriggerApiError)
        if (error instanceof GitHubTriggerApiError) {
          expect(error.status).toBe(400)
          expect(error.rateLimited).toBe(false)
        }
      }
    }
  })
})

describe('toGitHubApiError', () => {
  it('returns existing GitHubTriggerApiError instances unchanged', () => {
    const original = new GitHubTriggerApiError('rate limited', 429, true)
    expect(toGitHubApiError(original)).toBe(original)
  })

  it('extracts HTTP status and rate-limit flags from exec stderr', () => {
    const execErr = Object.assign(new Error('Command failed'), {
      stderr: 'gh: API rate limit exceeded (HTTP 403)',
      stdout: ''
    })
    const parsed = toGitHubApiError(execErr)
    expect(parsed.status).toBe(403)
    expect(parsed.rateLimited).toBe(true)
    expect(parsed.message).toBe('gh: API rate limit exceeded (HTTP 403)')
  })

  it('marks HTTP 429 responses as rate-limited even without rate-limit wording', () => {
    const parsed = toGitHubApiError(new Error('upstream returned HTTP 429'))
    expect(parsed.status).toBe(429)
    expect(parsed.rateLimited).toBe(true)
  })

  it('handles non-Error values without throwing', () => {
    const parsed = toGitHubApiError('plain failure')
    expect(parsed.status).toBeNull()
    expect(parsed.rateLimited).toBe(false)
    expect(parsed.message).toBe('plain failure')
  })
})
