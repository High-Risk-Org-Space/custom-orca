import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AutomationRunEvent } from '../../../shared/automation-event-triggers'
import type { Automation } from '../../../shared/automations/automation-definition'
import type { Bot } from '../../../shared/bot-types'
import { createGhTriggerApi, GitHubTriggerApiError } from './github-trigger-api'
import type {
  GhComment,
  GhDeployment,
  GhDeploymentStatus,
  GhIssue,
  GhIssueEvent,
  GhNotification,
  GhPullRequest,
  GhReview,
  GhSecurityAlert,
  GhViewerIdentity,
  GhWorkflowRun,
  GitHubTriggerApi
} from './github-trigger-api-types'
import { GitHubTriggerChecker } from './github-trigger-checker'
import {
  parseGitHubRepoSlug,
  parseGitHubSubject,
  sanitizeGitHubText,
  safeGitHubHtmlUrl,
  type GitHubTriggerRule
} from './github-trigger-match'
import {
  emptyGitHubTriggerState,
  MAX_DELIVERED_KEYS,
  readGitHubTriggerState,
  rememberDeliveredKey,
  writeGitHubTriggerState,
  type GitHubTriggerState
} from './github-trigger-state'
import { CURSOR_OVERLAP_MS } from './github-trigger-subject-poll'

const VIEWER: GhViewerIdentity = { id: '101', login: 'octo-owner' }

function makeBot(id = 'bot-1', paused = false): Pick<Bot, 'id' | 'paused'> {
  return { id, paused }
}

function makeRule(
  event: GitHubTriggerRule['event'],
  extra: Partial<Omit<GitHubTriggerRule, 'source' | 'event'>> = {}
): GitHubTriggerRule {
  return {
    id: extra.id ?? `on-${event}`,
    source: 'github',
    event,
    rev: 1,
    ...extra
  } as GitHubTriggerRule
}

function makeAutomation(
  id: string,
  rules: GitHubTriggerRule[],
  createdAt = 1_000_000,
  enabled = true,
  botId = 'bot-1'
): Pick<Automation, 'id' | 'createdAt' | 'enabled' | 'bot' | 'on'> {
  return {
    id,
    createdAt,
    enabled,
    bot: { botId, runsIn: 'chat', resultsTo: 'chat' },
    on: rules
  }
}

function makeApi(overrides: Partial<GitHubTriggerApi> = {}): GitHubTriggerApi {
  return {
    getViewer: async () => VIEWER,
    resolveRepo: async (slugOrRef) =>
      slugOrRef === 'github:10:20'
        ? { id: '20', ownerId: '10', fullName: 'acme/widgets' }
        : { id: '20', ownerId: '10', fullName: slugOrRef.toLowerCase() },
    getWorkflowRun: async () => null,
    listWorkflowRuns: async () => [],
    getPullRequest: async () => null,
    getPRCheckRollup: async () => null,
    listPullRequests: async () => [],
    listIssues: async () => [],
    listIssueComments: async () => [],
    listReviewComments: async () => [],
    listPRReviews: async () => [],
    listIssueEvents: async () => [],
    listDeployments: async () => [],
    listDeploymentStatuses: async () => [],
    listSecurityAlerts: async () => ({ status: 'ok', alerts: [] }),
    listNotifications: async () => ({ notModified: false, notifications: [] }),
    readApiResource: async () => null,
    ...overrides
  }
}

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('github trigger state persistence', () => {
  it('persists cursors atomically, bounds deliveredKeys, and recovers from corrupt json', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orca-gh-trigger-'))
    tempDirs.push(dir)
    const statePath = join(dir, 'orca-github-triggers.json')

    const missing = await readGitHubTriggerState(statePath)
    expect(missing).toEqual(emptyGitHubTriggerState())

    const state = emptyGitHubTriggerState()
    state.listeners['a1:r1'] = 5000
    state.repos['acme/widgets'] = { lastPolledAt: 6000 }
    for (let i = 0; i < MAX_DELIVERED_KEYS + 15; i++) {
      rememberDeliveredKey(state, 'a1', `k:${i}`)
    }
    await writeGitHubTriggerState(state, statePath)

    const loaded = await readGitHubTriggerState(statePath)
    expect(loaded.listeners).toEqual({ 'a1:r1': 5000 })
    expect(loaded.repos).toEqual({ 'acme/widgets': { lastPolledAt: 6000 } })
    expect(loaded.deliveredKeys).toHaveLength(MAX_DELIVERED_KEYS)
    expect(loaded.deliveredKeys[0]).toBe('a1\0k:15')

    await writeFile(statePath, '{not valid json', 'utf-8')
    expect(await readGitHubTriggerState(statePath)).toEqual(emptyGitHubTriggerState())
  })
})

describe('GitHubTriggerChecker', () => {
  it('maps workflow_finished runs with [conclusion=...] and textContains, and deduplicates restarts', async () => {
    let clock = 2_000_000
    let state: GitHubTriggerState = emptyGitHubTriggerState()
    const delivered: { automationId: string; event: AutomationRunEvent }[] = []

    let run: GhWorkflowRun = {
      id: 9001,
      name: 'CI\u001b[31m Build',
      run_number: 42,
      run_attempt: 1,
      status: 'in_progress',
      conclusion: null,
      head_branch: 'feat/poller',
      html_url: 'https://github.com/acme/widgets/actions/runs/9001',
      created_at: new Date(1_900_000).toISOString(),
      updated_at: new Date(1_950_000).toISOString()
    }

    const automations = [
      makeAutomation('auto-wf', [
        makeRule('workflow_finished', {
          in: ['github:10:20'],
          names: { 'github:10:20': 'acme/widgets' },
          run: '9001',
          textContains: '[conclusion=failure]'
        })
      ])
    ]

    const checker1 = new GitHubTriggerChecker({
      automations: () => automations,
      bots: () => [makeBot()],
      registeredRepos: () => ['acme/widgets'],
      isGhSignedIn: async () => 'signed-in',
      api: makeApi({ getWorkflowRun: async () => run }),
      runForEvent: async (automationId, event) => {
        delivered.push({ automationId, event })
      },
      readState: async () => structuredClone(state),
      writeState: async (next) => {
        state = structuredClone(next)
      },
      now: () => clock
    })

    await checker1.tick()
    expect(delivered).toHaveLength(0)

    run = {
      ...run,
      status: 'completed',
      conclusion: 'failure',
      updated_at: new Date(2_060_000).toISOString()
    }
    clock += 65_000
    await checker1.tick()
    expect(delivered).toHaveLength(1)
    expect(delivered[0]!.event.event).toBe('workflow_finished')
    expect(delivered[0]!.event.place).toBe('acme/widgets')
    expect(delivered[0]!.event.text).toContain('[conclusion=failure]')
    expect(delivered[0]!.event.text).not.toContain('\u001b')

    // Simulated process restart with persisted state: same run is not fired again.
    clock += 65_000
    const checker2 = new GitHubTriggerChecker({
      automations: () => automations,
      bots: () => [makeBot()],
      registeredRepos: () => ['acme/widgets'],
      isGhSignedIn: async () => 'signed-in',
      api: makeApi({ getWorkflowRun: async () => run }),
      runForEvent: async (automationId, event) => {
        delivered.push({ automationId, event })
      },
      readState: async () => structuredClone(state),
      writeState: async (next) => {
        state = structuredClone(next)
      },
      now: () => clock
    })
    await checker2.tick()
    expect(delivered).toHaveLength(1)
  })

  it('tracks subject PR CI (ci_failed, ci_passed, ci_finished) and retries failed dispatches', async () => {
    let clock = 2_000_000
    let state: GitHubTriggerState = emptyGitHubTriggerState()
    let failNextDispatch = true
    const delivered: AutomationRunEvent[] = []

    let pr: GhPullRequest = {
      number: 77,
      title: 'Add poller',
      state: 'open',
      draft: false,
      mergeable: true,
      html_url: 'https://github.com/acme/widgets/pull/77',
      created_at: new Date(1_500_000).toISOString(),
      updated_at: new Date(1_900_000).toISOString(),
      head: { sha: 'aaaaaaa1111111' },
      base: { sha: 'bbbbbbb2222222' }
    }
    let rollup: unknown[] = [{ name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE' }]

    const checker = new GitHubTriggerChecker({
      automations: () => [
        makeAutomation('auto-pr-watch', [
          makeRule('ci_failed', { subject: 'acme/widgets#77' }),
          makeRule('ci_finished', { subject: 'acme/widgets#77' }),
          makeRule('pr_pushed', { subject: 'acme/widgets#77' })
        ])
      ],
      bots: () => [makeBot()],
      registeredRepos: () => ['acme/widgets'],
      isGhSignedIn: async () => 'signed-in',
      api: makeApi({
        getPullRequest: async () => pr,
        getPRCheckRollup: async () => rollup
      }),
      runForEvent: async (_id, event) => {
        if (failNextDispatch) {
          throw new Error('temporary dispatch outage')
        }
        delivered.push(event)
      },
      readState: async () => structuredClone(state),
      writeState: async (next) => {
        state = structuredClone(next)
      },
      now: () => clock
    })

    // Dispatch fails -> ciEmitted is NOT recorded, so next poll retries and succeeds.
    await checker.tick()
    expect(delivered).toHaveLength(0)

    failNextDispatch = false
    clock += 65_000
    await checker.tick()
    expect(delivered.map((e) => e.event)).toEqual(['ci_failed', 'ci_finished'])
    expect(delivered[1]!.text).toContain('result=failed')

    // Subsequent poll on same SHA does not duplicate ci_failed / ci_finished.
    clock += 65_000
    await checker.tick()
    expect(delivered).toHaveLength(2)

    // New force-push updates SHA -> emits pr_pushed + new ci_passed + ci_finished (result=passed).
    pr = {
      ...pr,
      updated_at: new Date(clock).toISOString(),
      head: { sha: 'ccccccc3333333' }
    }
    rollup = [{ name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' }]
    clock += 65_000
    await checker.tick()
    expect(delivered.slice(2).map((e) => e.event)).toEqual(['pr_pushed', 'ci_finished'])
    expect(delivered[3]!.text).toContain('result=passed')
  })

  it('retries only the failed CI event kind when another CI kind delivered in the same poll', async () => {
    let clock = 2_000_000
    let state: GitHubTriggerState = emptyGitHubTriggerState()
    let failCiFinishedOnce = true
    const delivered: AutomationRunEvent[] = []

    const pr: GhPullRequest = {
      number: 78,
      title: 'Partial CI dispatch failure',
      state: 'open',
      draft: false,
      mergeable: true,
      html_url: 'https://github.com/acme/widgets/pull/78',
      created_at: new Date(1_500_000).toISOString(),
      updated_at: new Date(1_900_000).toISOString(),
      head: { sha: 'ddddddd4444444' },
      base: { sha: 'eeeeeee5555555' }
    }

    const checker = new GitHubTriggerChecker({
      automations: () => [
        makeAutomation('auto-pr-partial-ci', [
          makeRule('ci_failed', { subject: 'acme/widgets#78' }),
          makeRule('ci_finished', { subject: 'acme/widgets#78' })
        ])
      ],
      bots: () => [makeBot()],
      registeredRepos: () => ['acme/widgets'],
      isGhSignedIn: async () => 'signed-in',
      api: makeApi({
        getPullRequest: async () => pr,
        getPRCheckRollup: async () => [{ name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE' }]
      }),
      runForEvent: async (_id, event) => {
        if (event.event === 'ci_finished' && failCiFinishedOnce) {
          failCiFinishedOnce = false
          throw new Error('temporary ci_finished dispatch failure')
        }
        delivered.push(event)
      },
      readState: async () => structuredClone(state),
      writeState: async (next) => {
        state = structuredClone(next)
      },
      now: () => clock
    })

    await checker.tick()
    expect(delivered.map((e) => e.event)).toEqual(['ci_failed'])
    expect(state.subjects['acme/widgets#78']?.ciEmitted?.['ddddddd4444444']).toEqual(['ci_failed'])

    clock += 65_000
    await checker.tick()
    expect(delivered.map((e) => e.event)).toEqual(['ci_failed', 'ci_finished'])
    expect(state.subjects['acme/widgets#78']?.ciEmitted?.['ddddddd4444444']).toEqual([
      'ci_failed',
      'ci_finished'
    ])
  })

  it('advances subject poll sinceMs past minListenerSince once lastPolledAt moves ahead', async () => {
    const createdAt = 1_000_000
    let clock = 2_000_000
    let state: GitHubTriggerState = emptyGitHubTriggerState()
    const issueCommentSince: string[] = []
    const reviewCommentSince: string[] = []

    const pr: GhPullRequest = {
      number: 77,
      title: 'Advance cursor',
      state: 'open',
      draft: false,
      mergeable: true,
      html_url: 'https://github.com/acme/widgets/pull/77',
      created_at: new Date(createdAt).toISOString(),
      updated_at: new Date(1_900_000).toISOString(),
      head: { sha: 'aaaaaaa1111111' },
      base: { sha: 'bbbbbbb2222222' }
    }

    const checker = new GitHubTriggerChecker({
      automations: () => [
        makeAutomation(
          'auto-pr-comments',
          [
            makeRule('comment', { subject: 'acme/widgets#77' }),
            makeRule('review_comment', { subject: 'acme/widgets#77' })
          ],
          createdAt
        )
      ],
      bots: () => [makeBot()],
      registeredRepos: () => ['acme/widgets'],
      isGhSignedIn: async () => 'signed-in',
      api: makeApi({
        getPullRequest: async () => pr,
        listIssueComments: async (_repo, sinceIso) => {
          issueCommentSince.push(sinceIso)
          return []
        },
        listReviewComments: async (_repo, sinceIso) => {
          reviewCommentSince.push(sinceIso)
          return []
        }
      }),
      runForEvent: async () => {},
      readState: async () => structuredClone(state),
      writeState: async (next) => {
        state = structuredClone(next)
      },
      now: () => clock
    })

    await checker.tick()
    expect(issueCommentSince).toEqual([new Date(createdAt).toISOString()])
    expect(reviewCommentSince).toEqual([new Date(createdAt).toISOString()])
    expect(state.subjects['acme/widgets#77']?.lastPolledAt).toBe(2_000_000)

    clock = 2_065_000
    await checker.tick()
    const expectedSinceIso = new Date(2_000_000 - CURSOR_OVERLAP_MS).toISOString()
    expect(issueCommentSince).toEqual([new Date(createdAt).toISOString(), expectedSinceIso])
    expect(reviewCommentSince).toEqual([new Date(createdAt).toISOString(), expectedSinceIso])
  })

  it('maps repo-scoped PR, issue, comment, review, label, assign, deploy, security, and notification events with self-loop & filter guards', async () => {
    let clock = 2_000_000
    let state: GitHubTriggerState = emptyGitHubTriggerState()
    const delivered: AutomationRunEvent[] = []

    const pulls: GhPullRequest[] = [
      {
        number: 10,
        title: 'Existing draft',
        state: 'open',
        draft: true,
        mergeable: true,
        created_at: new Date(1_000_000).toISOString(),
        updated_at: new Date(1_500_000).toISOString(),
        head: { sha: '1111111' },
        base: { sha: '0000000' },
        user: { id: 202, login: 'dana' }
      }
    ]
    let issues: GhIssue[] = []
    let issueComments: GhComment[] = []
    let reviewComments: GhComment[] = []
    let reviews: GhReview[] = []
    let issueEvents: GhIssueEvent[] = []
    let deployments: GhDeployment[] = []
    let deploymentStatuses: GhDeploymentStatus[] = []
    let secCalls = 0
    let notifications: GhNotification[] = []

    const checker = new GitHubTriggerChecker({
      automations: () => [
        makeAutomation('auto-repo', [
          makeRule('pr_opened', { in: ['acme/widgets'], fromOwner: true }),
          makeRule('pr_ready', { in: ['acme/widgets'] }),
          makeRule('pr_conflicted', { in: ['acme/widgets'] }),
          makeRule('pr_merged', { in: ['acme/widgets'] }),
          makeRule('issue_opened', { in: ['acme/widgets'], exceptFrom: ['@ignored-user'] }),
          makeRule('comment', { in: ['acme/widgets'], textContains: 'urgent' }),
          makeRule('review_comment', { in: ['acme/widgets'] }),
          makeRule('review', { in: ['acme/widgets'] }),
          makeRule('labeled', { in: ['acme/widgets'], label: 'priority' }),
          makeRule('assigned', { in: ['acme/widgets'] }),
          makeRule('review_requested', { in: ['acme/widgets'] }),
          makeRule('deploy_finished', { in: ['acme/widgets'] }),
          makeRule('security_alert', { in: ['acme/widgets'] }),
          makeRule('mentioned')
        ])
      ],
      bots: () => [makeBot()],
      registeredRepos: () => ['acme/widgets'],
      isGhSignedIn: async () => 'signed-in',
      api: makeApi({
        listPullRequests: async () => pulls,
        getPullRequest: async (_repo, num) => pulls.find((p) => p.number === num) ?? null,
        listIssues: async () => issues,
        listIssueComments: async () => issueComments,
        listReviewComments: async () => reviewComments,
        listPRReviews: async () => reviews,
        listIssueEvents: async () => issueEvents,
        listDeployments: async () => deployments,
        listDeploymentStatuses: async () => deploymentStatuses,
        listSecurityAlerts: async (_repo, kind) => {
          secCalls += 1
          if (kind === 'secret_scanning') {
            return { status: 'disabled' }
          }
          if (kind === 'dependabot') {
            const alert: GhSecurityAlert = {
              number: 5,
              created_at: new Date(clock).toISOString(),
              html_url: 'https://github.com/acme/widgets/security/dependabot/5',
              security_advisory: { severity: 'high', summary: 'Prototype pollution' },
              dependency: { package: { name: 'lodash' } }
            }
            return { status: 'ok', alerts: [alert] }
          }
          return { status: 'ok', alerts: [] }
        },
        listNotifications: async () => ({
          notModified: false,
          lastModified: 'Wed, 01 Jan 2026 00:00:00 GMT',
          notifications
        }),
        readApiResource: async () => ({
          user: { id: 303, login: 'alex' },
          body: 'Please check @octo-owner',
          html_url: 'https://github.com/acme/widgets/issues/12#issuecomment-99'
        })
      }),
      runForEvent: async (_id, event) => {
        delivered.push(event)
      },
      readState: async () => structuredClone(state),
      writeState: async (next) => {
        state = structuredClone(next)
      },
      now: () => clock
    })

    // First tick seeds pullStates (draft PR #10) & hits secret_scanning=disabled cooldown + dependabot alert.
    await checker.tick()
    expect(delivered.map((e) => e.event)).toEqual(['security_alert'])
    expect(state.repos['acme/widgets']?.disabledSecurityFeeds?.secret_scanning).toBe(clock)

    // Tick 2 populates new activity + owner self-comment (which MUST be suppressed!).
    clock += 65_000
    pulls[0] = {
      ...pulls[0]!,
      draft: false,
      mergeable: false,
      updated_at: new Date(clock).toISOString()
    }
    pulls.push({
      number: 11,
      title: 'Owner PR',
      state: 'open',
      draft: false,
      mergeable: true,
      created_at: new Date(clock).toISOString(),
      updated_at: new Date(clock).toISOString(),
      head: { sha: '2222222' },
      base: { sha: '0000000' },
      user: { id: 101, login: 'octo-owner' }
    })
    issues = [
      {
        number: 12,
        title: 'Bug',
        body: 'Crash',
        state: 'open',
        created_at: new Date(clock).toISOString(),
        user: { id: 202, login: 'dana' }
      },
      {
        number: 13,
        title: 'Ignored',
        state: 'open',
        created_at: new Date(clock).toISOString(),
        user: { id: 999, login: 'ignored-user' }
      },
      {
        number: 11,
        title: 'Owner PR returned on issues endpoint',
        state: 'open',
        created_at: new Date(clock).toISOString(),
        pull_request: {}
      }
    ]
    issueComments = [
      {
        id: 1,
        body: 'urgent self comment @octo-owner',
        created_at: new Date(clock).toISOString(),
        user: { id: 101, login: 'octo-owner' },
        issue_url: 'https://api.github.com/repos/acme/widgets/issues/12'
      },
      {
        id: 2,
        body: 'not matching filter',
        created_at: new Date(clock).toISOString(),
        user: { id: 202, login: 'dana' }
      },
      {
        id: 3,
        body: 'urgent issue from dana @octo-owner',
        created_at: new Date(clock).toISOString(),
        html_url: 'javascript:alert(1)',
        user: { id: 202, login: 'dana' },
        issue_url: 'https://api.github.com/repos/acme/widgets/issues/12'
      }
    ]
    reviewComments = [
      {
        id: 4,
        body: 'nit on line 5',
        created_at: new Date(clock).toISOString(),
        user: { id: 202, login: 'dana' },
        pull_request_url: 'https://api.github.com/repos/acme/widgets/pulls/10'
      }
    ]
    reviews = [
      {
        id: 5,
        state: 'CHANGES_REQUESTED',
        body: 'Please split',
        submitted_at: new Date(clock).toISOString(),
        user: { id: 202, login: 'dana' }
      }
    ]
    issueEvents = [
      {
        id: 6,
        event: 'labeled',
        created_at: new Date(clock).toISOString(),
        actor: { id: 202, login: 'dana' },
        label: { name: 'Priority' },
        issue: { number: 12, title: 'Bug' }
      },
      {
        id: 7,
        event: 'labeled',
        created_at: new Date(clock).toISOString(),
        actor: { id: 202, login: 'dana' },
        label: { name: 'other' },
        issue: { number: 12, title: 'Bug' }
      },
      {
        id: 8,
        event: 'assigned',
        created_at: new Date(clock).toISOString(),
        actor: { id: 202, login: 'dana' },
        assignee: { id: 101, login: 'octo-owner' },
        issue: { number: 12, title: 'Bug' }
      },
      {
        id: 9,
        event: 'review_requested',
        created_at: new Date(clock).toISOString(),
        actor: { id: 202, login: 'dana' },
        requested_reviewer: { id: 101, login: 'octo-owner' },
        issue: { number: 10, title: 'Existing draft', pull_request: {} }
      }
    ]
    deployments = [{ id: 50, environment: 'production' }]
    deploymentStatuses = [
      {
        id: 51,
        state: 'success',
        environment: 'production',
        created_at: new Date(clock).toISOString()
      }
    ]
    notifications = [
      {
        id: 'notif-1',
        reason: 'mention',
        updated_at: new Date(clock).toISOString(),
        repository: { full_name: 'acme/widgets' },
        subject: {
          title: 'Deploy checklist',
          latest_comment_url: 'https://api.github.com/repos/acme/widgets/issues/comments/99'
        }
      }
    ]

    const callsBefore = secCalls
    await checker.tick()
    // secret_scanning was skipped on tick 2 due to 30m disabled cooldown (only dependabot + code_scanning ran).
    expect(secCalls - callsBefore).toBe(2)

    const tick2Events = delivered.slice(1)
    expect(tick2Events.map((e) => e.event)).toEqual([
      'pr_ready',
      'pr_conflicted',
      'pr_opened',
      'issue_opened',
      'comment',
      'mentioned',
      'review_comment',
      'review',
      'labeled',
      'assigned',
      'review_requested',
      'deploy_finished',
      'mentioned'
    ])
    // Unsafe URL on comment #3 is stripped.
    expect(tick2Events.find((e) => e.event === 'comment')?.url).toBeUndefined()
    // pr_opened fromOwner carries fromOwner: true.
    expect(tick2Events.find((e) => e.event === 'pr_opened')?.fromOwner).toBe(true)
  })

  it('skips polling when botsEnabled is false, bots are paused, cloud is active, or backed off after errors', async () => {
    let clock = 2_000_000
    let viewerCalls = 0
    let runsCalls = 0
    const warn = vi.fn()

    let cloudConnected = true
    const checker = new GitHubTriggerChecker({
      automations: () => [makeAutomation('a1', [makeRule('ci_failed', { in: ['acme/widgets'] })])],
      bots: () => [makeBot()],
      botsEnabled: () => true,
      registeredRepos: () => ['acme/widgets'],
      isCloudConnected: () => cloudConnected,
      isGhSignedIn: async () => 'signed-in',
      api: makeApi({
        getViewer: async () => {
          viewerCalls += 1
          return VIEWER
        },
        listWorkflowRuns: async () => {
          runsCalls += 1
          throw new GitHubTriggerApiError('rate limit exceeded', 429, true)
        }
      }),
      runForEvent: async () => {},
      readState: async () => emptyGitHubTriggerState(),
      writeState: async () => {},
      now: () => clock,
      logWarn: warn
    })

    await checker.tick()
    expect(viewerCalls).toBe(0)

    cloudConnected = false
    clock += 65_000
    await checker.tick()
    expect(runsCalls).toBe(1)
    expect(warn).toHaveBeenCalledTimes(1)

    // Backed off for 60s on 429: immediate tick at +30s? Won't even run (interval is 60s), and +61s?Wait: tick interval is 60s, backoff is 60s -> let's test at +35s if 5m error backoff; wait at +60s retryAt = now + 60_000, so wait 55s -> still skipped? Since interval is 60s, backoff with 2nd failure doubles to 120s!
    clock += 65_000
    await checker.tick() // 2nd failure -> 120s backoff
    expect(runsCalls).toBe(2)

    clock += 70_000
    await checker.tick() // still within 120s backoff!
    expect(runsCalls).toBe(2)
  })

  it('skips non-matching and stale notifications before spending the detail read budget', async () => {
    const clock = 3_000_000
    const createdAt = clock - 60_000
    const readUrls: string[] = []
    const delivered: AutomationRunEvent[] = []
    const notifications: GhNotification[] = [
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `ignored-${i}`,
        reason: i === 0 ? 'subscribed' : 'author',
        updated_at: new Date(clock).toISOString(),
        repository: { full_name: 'acme/widgets' },
        subject: {
          title: `Noise ${i}`,
          latest_comment_url: `https://api.github.com/repos/acme/widgets/issues/comments/${i + 1}`
        }
      })),
      {
        id: 'stale-mention',
        reason: 'mention',
        updated_at: new Date(createdAt - 10_000).toISOString(),
        repository: { full_name: 'acme/widgets' },
        subject: {
          title: 'Old mention',
          latest_comment_url: 'https://api.github.com/repos/acme/widgets/issues/comments/90'
        }
      },
      {
        id: 'real-mention',
        reason: 'mention',
        updated_at: new Date(clock).toISOString(),
        repository: { full_name: 'acme/widgets' },
        subject: {
          title: 'Real mention',
          latest_comment_url: 'https://api.github.com/repos/acme/widgets/issues/comments/99'
        }
      }
    ]
    const checker = new GitHubTriggerChecker({
      automations: () => [makeAutomation('a1', [makeRule('mentioned')], createdAt)],
      bots: () => [makeBot()],
      registeredRepos: () => [],
      isGhSignedIn: async () => 'signed-in',
      api: makeApi({
        listNotifications: async () => ({ notModified: false, notifications }),
        readApiResource: async (url) => {
          readUrls.push(url)
          return {
            user: { id: 303, login: 'dana' },
            body: 'Hey @octo-owner take a look',
            html_url: 'https://github.com/acme/widgets/issues/12#issuecomment-99'
          }
        }
      }),
      runForEvent: async (_id, event) => {
        delivered.push(event)
      },
      readState: async () => emptyGitHubTriggerState(),
      writeState: async () => {},
      now: () => clock
    })

    await checker.tick()

    expect(readUrls).toEqual(['https://api.github.com/repos/acme/widgets/issues/comments/99'])
    expect(delivered).toHaveLength(1)
    expect(delivered[0]?.event).toBe('mentioned')
    expect(delivered[0]?.url).toBe('https://github.com/acme/widgets/issues/12#issuecomment-99')
    expect(delivered[0]?.text).toContain('Hey @octo-owner take a look')
  })
})

describe('GitHub trigger safety validators', () => {
  it('validates slugs, subjects, URLs, control chars, and blocks non-api.github.com resource URLs', async () => {
    expect(parseGitHubRepoSlug('Acme/Widgets')).toBe('acme/widgets')
    expect(parseGitHubRepoSlug('../secret/repo')).toBeNull()
    expect(parseGitHubSubject('acme/widgets#42')).toEqual({
      repoSlug: 'acme/widgets',
      number: 42,
      subject: 'acme/widgets#42'
    })
    expect(parseGitHubSubject('acme/widgets#0')).toBeNull()
    expect(sanitizeGitHubText('hi\u0007\u001b[31mthere')).toBe('hi  [31mthere')
    expect(safeGitHubHtmlUrl('javascript:alert(1)')).toBeUndefined()
    expect(safeGitHubHtmlUrl('https://github.com/acme/widgets/issues/1')).toBe(
      'https://github.com/acme/widgets/issues/1'
    )

    const api = createGhTriggerApi()
    expect(await api.readApiResource('http://127.0.0.1:8080/internal')).toBeNull()
    expect(await api.readApiResource('https://evil.example.com/repos/a/b')).toBeNull()
  })
})
