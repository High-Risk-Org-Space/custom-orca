import { describe, expect, it, vi } from 'vitest'
import { GitHubTriggerApiError } from './github-trigger-http'
import { GitHubTriggerBackoff, isGitHubRateLimitError } from './github-trigger-backoff'

describe('isGitHubRateLimitError', () => {
  it('detects GitHubTriggerApiError rate-limited and 429 errors', () => {
    expect(isGitHubRateLimitError(new GitHubTriggerApiError('blocked', 403, true))).toBe(true)
    expect(isGitHubRateLimitError(new GitHubTriggerApiError('too many', 429, false))).toBe(true)
    expect(isGitHubRateLimitError(new GitHubTriggerApiError('not found', 404, false))).toBe(false)
  })

  it('detects 429 and rate limit wording from generic errors and stderr', () => {
    expect(isGitHubRateLimitError(new Error('HTTP 429 from upstream'))).toBe(true)
    expect(
      isGitHubRateLimitError(
        Object.assign(new Error('failed'), { stderr: 'secondary rate limit hit' })
      )
    ).toBe(true)
    expect(isGitHubRateLimitError(new Error('connection reset'))).toBe(false)
  })
})

describe('GitHubTriggerBackoff', () => {
  it('backs off exponentially for generic errors and caps at 30 minutes', () => {
    const backoff = new GitHubTriggerBackoff()
    const warn = vi.fn()
    const base = 1_000_000

    backoff.noteFailure('repo:a/b', new Error('boom'), base, warn)
    expect(backoff.isBackedOff('repo:a/b', base + 5 * 60_000 - 1)).toBe(true)
    expect(backoff.isBackedOff('repo:a/b', base + 5 * 60_000)).toBe(false)

    backoff.noteFailure('repo:a/b', new Error('boom'), base, warn)
    expect(backoff.isBackedOff('repo:a/b', base + 10 * 60_000 - 1)).toBe(true)
    expect(backoff.isBackedOff('repo:a/b', base + 10 * 60_000)).toBe(false)

    // Failures 3..5 grow to 20m, 30m (capped), 30m (capped).
    backoff.noteFailure('repo:a/b', new Error('boom'), base, warn)
    backoff.noteFailure('repo:a/b', new Error('boom'), base, warn)
    backoff.noteFailure('repo:a/b', new Error('boom'), base, warn)
    expect(backoff.isBackedOff('repo:a/b', base + 30 * 60_000 - 1)).toBe(true)
    expect(backoff.isBackedOff('repo:a/b', base + 30 * 60_000)).toBe(false)
    expect(warn).toHaveBeenLastCalledWith(
      'GitHub trigger poll failed; backing off scope',
      expect.objectContaining({ scope: 'repo:a/b', failures: 5, retryInMs: 30 * 60_000 })
    )
  })

  it('uses a 1-minute base delay for rate-limit errors and resets on clear', () => {
    const backoff = new GitHubTriggerBackoff()
    const base = 2_000_000
    const rateLimitErr = new GitHubTriggerApiError('rate limit', 429, true)

    backoff.noteFailure('notifications', rateLimitErr, base)
    expect(backoff.isBackedOff('notifications', base + 60_000 - 1)).toBe(true)
    expect(backoff.isBackedOff('notifications', base + 60_000)).toBe(false)

    backoff.clear('notifications')
    expect(backoff.isBackedOff('notifications', base)).toBe(false)

    // After clear, failure count starts fresh at 1x base delay.
    backoff.noteFailure('notifications', rateLimitErr, base)
    expect(backoff.isBackedOff('notifications', base + 60_000)).toBe(false)
  })

  it('supports explicit fixed delays via setDelay', () => {
    const backoff = new GitHubTriggerBackoff()
    backoff.setDelay('auth:gh', 5000, 12_000)
    expect(backoff.isBackedOff('auth:gh', 16_999)).toBe(true)
    expect(backoff.isBackedOff('auth:gh', 17_000)).toBe(false)
  })
})
