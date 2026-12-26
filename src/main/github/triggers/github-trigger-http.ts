// Guarded `gh api` HTTP transport, error parsing and rate-limit checking for GitHub trigger polling.
import type { GitHubRepositoryIdentity } from '../../../shared/github/repositories/repository-identity'
import { ghExecFileAsync } from '../../git/command-runner/hosted-cli/gh-exec-file'
import { extractExecError } from '../../git/command-runner/process-capture/exec-error'
import { noteRateLimitSpend, rateLimitGuard } from '../api/rate-limit'
import { parseGitHubRepoSlug } from './github-trigger-match'

export const GH_API_TIMEOUT_MS = 15_000

export class GitHubTriggerApiError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly rateLimited: boolean
  ) {
    super(message)
  }
}

function parseHttpStatus(text: string): number | null {
  const match = /\bHTTP\s+(\d{3})\b/i.exec(text)
  return match ? Number(match[1]) : null
}

function isRateLimitMessage(text: string, status: number | null): boolean {
  if (status === 429) {
    return true
  }
  const lower = text.toLowerCase()
  return (
    lower.includes('rate limit exceeded') ||
    lower.includes('secondary rate limit') ||
    lower.includes('gh_rate_limit_blocked')
  )
}

export function toGitHubApiError(error: unknown): GitHubTriggerApiError {
  if (error instanceof GitHubTriggerApiError) {
    return error
  }
  const { stderr, stdout } = extractExecError(error)
  const message = error instanceof Error ? error.message : String(error ?? 'GitHub API error')
  const combined = `${message}\n${stderr}\n${stdout}`
  const status = parseHttpStatus(combined)
  return new GitHubTriggerApiError(
    stderr.trim() || message,
    status,
    isRateLimitMessage(combined, status)
  )
}

export function requireGitHubRepoParts(repoSlug: string): GitHubRepositoryIdentity {
  const clean = parseGitHubRepoSlug(repoSlug)
  if (!clean) {
    throw new GitHubTriggerApiError(`Invalid GitHub repository slug: ${repoSlug}`, 400, false)
  }
  const [owner, repo] = clean.split('/')
  return { host: 'github.com', owner: owner!, repo: repo! }
}

export function parseIncludedHttpResponse(stdout: string): {
  status: number
  headers: Record<string, string>
  body: string
} {
  const crlfIdx = stdout.indexOf('\r\n\r\n')
  const lfIdx = stdout.indexOf('\n\n')
  let idx: number
  let separatorLength: number
  if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
    idx = crlfIdx
    separatorLength = 4
  } else if (lfIdx !== -1) {
    idx = lfIdx
    separatorLength = 2
  } else {
    return { status: 200, headers: {}, body: stdout }
  }
  const rawHead = stdout.slice(0, idx)
  const body = stdout.slice(idx + separatorLength)
  const lines = rawHead.split(/\r?\n/)
  const statusMatch = /^HTTP\/\S+\s+(\d{3})/.exec(lines[0] ?? '')
  const status = statusMatch ? Number(statusMatch[1]) : 200
  const headers: Record<string, string> = {}
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':')
    if (colon > 0) {
      headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim()
    }
  }
  return { status, headers, body }
}

export async function ghApiJson<T>(path: string): Promise<T> {
  const guard = rateLimitGuard('core')
  if (guard.blocked) {
    throw new GitHubTriggerApiError('GitHub API rate limit guard active', 429, true)
  }
  try {
    const { stdout } = await ghExecFileAsync(['api', path], {
      host: 'github.com',
      timeout: GH_API_TIMEOUT_MS,
      encoding: 'utf-8'
    })
    noteRateLimitSpend('core', 1)
    return JSON.parse(stdout) as T
  } catch (error) {
    throw toGitHubApiError(error)
  }
}
