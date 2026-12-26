import { describe, expect, it } from 'vitest'
import type { GhViewerIdentity } from './github-trigger-api-types'
import {
  commentCandidates,
  deploymentCandidate,
  issueCandidates,
  issueEventCandidates,
  notificationCandidate,
  reviewCandidates,
  securityAlertCandidate
} from './github-trigger-repo-events'

const NOW = 20_000_000
const SINCE = NOW - 10_000
const ISO_NOW = new Date(NOW).toISOString()
const ISO_OLD = new Date(SINCE - 1).toISOString()
const VIEWER: GhViewerIdentity = { id: '101', login: 'OctoOwner' }

describe('issueCandidates', () => {
  it('ignores pull requests returned on the issues endpoint', () => {
    expect(
      issueCandidates(
        'acme/widgets',
        { number: 1, state: 'open', created_at: ISO_NOW, pull_request: {} },
        SINCE
      )
    ).toEqual([])
  })

  it('emits issue_opened and issue_closed when within the window', () => {
    const out = issueCandidates(
      'acme/widgets',
      {
        number: 2,
        title: 'Crash',
        body: 'Details',
        state: 'closed',
        created_at: ISO_NOW,
        closed_at: ISO_NOW
      },
      SINCE
    )
    expect(out.map((e) => e.event)).toEqual(['issue_opened', 'issue_closed'])
  })
})

describe('commentCandidates and reviewCandidates', () => {
  it('extracts subject from pull_request_url and emits mentioned when viewer is tagged', () => {
    const out = commentCandidates(
      'acme/widgets',
      {
        id: 10,
        body: 'cc @octoowner',
        created_at: ISO_NOW,
        pull_request_url: 'https://api.github.com/repos/acme/widgets/pulls/42'
      },
      'review_comment',
      SINCE,
      VIEWER
    )
    expect(out.map((e) => e.event)).toEqual(['review_comment', 'mentioned'])
    expect(out[0]?.subject).toBe('acme/widgets#42')
  })

  it('skips pending or stale reviews and emits mentioned for submitted reviews', () => {
    expect(
      reviewCandidates(
        'acme/widgets',
        7,
        { id: 1, state: 'PENDING', submitted_at: ISO_NOW, body: '@octoowner' },
        SINCE,
        VIEWER
      )
    ).toEqual([])
    const out = reviewCandidates(
      'acme/widgets',
      7,
      { id: 2, state: 'approved', submitted_at: ISO_NOW, body: 'LGTM @octoowner' },
      SINCE,
      VIEWER
    )
    expect(out.map((e) => e.event)).toEqual(['review', 'mentioned'])
    expect(out[0]?.text).toBe('[APPROVED] LGTM @octoowner')
  })
})

describe('issueEventCandidates', () => {
  it('matches viewer login case-insensitively for assigned and review_requested only', () => {
    const assigned = issueEventCandidates(
      'acme/widgets',
      {
        id: 1,
        event: 'assigned',
        created_at: ISO_NOW,
        assignee: { login: 'octoowner' },
        issue: { number: 3, title: 'Bug' }
      },
      SINCE,
      VIEWER
    )
    expect(assigned.map((e) => e.event)).toEqual(['assigned'])

    const otherReviewer = issueEventCandidates(
      'acme/widgets',
      {
        id: 2,
        event: 'review_requested',
        created_at: ISO_NOW,
        requested_reviewer: { login: 'someone-else' },
        issue: { number: 3, title: 'Bug' }
      },
      SINCE,
      VIEWER
    )
    expect(otherReviewer).toEqual([])
  })
})

describe('deploymentCandidate and securityAlertCandidate', () => {
  it('emits only terminal deployment statuses within the window', () => {
    expect(
      deploymentCandidate(
        'acme/widgets',
        { id: 1, environment: 'prod' },
        { id: 2, state: 'pending', created_at: ISO_NOW },
        SINCE
      )
    ).toBeNull()
    expect(
      deploymentCandidate(
        'acme/widgets',
        { id: 1, environment: 'prod' },
        { id: 3, state: 'failure', created_at: ISO_NOW, description: 'boom' },
        SINCE
      )?.text
    ).toContain('Deployment to prod finished (failure) — boom')
  })

  it('formats dependabot, code_scanning, and secret_scanning alerts', () => {
    expect(
      securityAlertCandidate(
        'acme/widgets',
        'dependabot',
        {
          number: 4,
          created_at: ISO_NOW,
          dependency: { package: { name: 'lodash' } },
          security_advisory: { severity: 'high', summary: 'Prototype pollution' }
        },
        SINCE
      )?.text
    ).toContain('Dependabot alert (high): lodash')
    expect(
      securityAlertCandidate(
        'acme/widgets',
        'code_scanning',
        { number: 5, created_at: ISO_NOW, rule: { severity: 'warning', id: 'js/eval' } },
        SINCE
      )?.text
    ).toContain('Code scanning alert (warning): js/eval')
    expect(
      securityAlertCandidate(
        'acme/widgets',
        'secret_scanning',
        { number: 6, created_at: ISO_NOW, secret_type_display_name: 'API token' },
        SINCE
      )?.text
    ).toContain('Secret scanning alert: API token')
  })
})

describe('notificationCandidate', () => {
  it('filters unsupported reasons and stale timestamps and prefers detail fields', () => {
    expect(
      notificationCandidate(
        {
          id: 'n1',
          reason: 'subscribed',
          updated_at: ISO_NOW,
          repository: { full_name: 'acme/widgets' }
        },
        SINCE
      )
    ).toBeNull()
    expect(
      notificationCandidate(
        {
          id: 'n2',
          reason: 'mention',
          updated_at: ISO_OLD,
          repository: { full_name: 'acme/widgets' }
        },
        SINCE
      )
    ).toBeNull()

    const candidate = notificationCandidate(
      {
        id: 'n3',
        reason: 'team_mention',
        updated_at: ISO_NOW,
        repository: { full_name: 'Acme/Widgets', html_url: 'https://github.com/acme/widgets' },
        subject: { title: 'Alert', url: 'https://api.github.com/repos/acme/widgets/issues/19' }
      },
      SINCE,
      {
        actor: { login: 'dana' },
        body: 'Needs review',
        html_url: 'https://github.com/acme/widgets/issues/19#issuecomment-5'
      }
    )
    expect(candidate?.event).toBe('mentioned')
    expect(candidate?.subject).toBe('acme/widgets#19')
    expect(candidate?.url).toBe('https://github.com/acme/widgets/issues/19#issuecomment-5')
    expect(candidate?.text).toBe('Alert\nNeeds review')
  })
})
