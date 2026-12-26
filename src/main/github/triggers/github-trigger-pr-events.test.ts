import { describe, expect, it } from 'vitest'
import type { GhPullRequest, GhWorkflowRun } from './github-trigger-api-types'
import {
  parseIsoMs,
  pullRequestCiCandidates,
  pullRequestStateCandidates,
  workflowFinishedCandidate,
  workflowRunCiFailedCandidate
} from './github-trigger-pr-events'

const NOW = 10_000_000
const SIX_HOURS_MS = 6 * 60 * 60_000
const ISO_NOW = new Date(NOW).toISOString()
const ISO_OLD = new Date(NOW - 120_000).toISOString()

describe('parseIsoMs', () => {
  it('returns finite timestamps and null for missing or invalid strings', () => {
    expect(parseIsoMs(ISO_NOW)).toBe(NOW)
    expect(parseIsoMs(null)).toBeNull()
    expect(parseIsoMs(undefined)).toBeNull()
    expect(parseIsoMs('')).toBeNull()
    expect(parseIsoMs('not-a-date')).toBeNull()
  })
})

describe('workflowFinishedCandidate', () => {
  it('maps only completed runs and preserves attempt and conclusion in the dedupe key', () => {
    const running: GhWorkflowRun = { id: 10, status: 'in_progress' }
    expect(workflowFinishedCandidate('acme/widgets', running, NOW)).toBeNull()

    const done: GhWorkflowRun = {
      id: 10,
      run_number: 42,
      run_attempt: 2,
      name: 'CI',
      status: 'COMPLETED',
      conclusion: 'FAILURE',
      head_branch: 'main',
      updated_at: ISO_NOW,
      html_url: 'https://github.com/acme/widgets/actions/runs/10'
    }
    const candidate = workflowFinishedCandidate('acme/widgets', done, NOW)
    expect(candidate?.event).toBe('workflow_finished')
    expect(candidate?.key).toBe('github:workflow_finished:acme/widgets:10:attempt:2:failure')
    expect(candidate?.text).toContain('CI #42 on main: completed [conclusion=failure]')
  })
})

describe('workflowRunCiFailedCandidate', () => {
  it('ignores passing, stale, or incomplete runs and attaches PR subject when present', () => {
    expect(
      workflowRunCiFailedCandidate(
        'acme/widgets',
        { id: 1, status: 'completed', conclusion: 'success', updated_at: ISO_NOW },
        NOW - 1_000
      )
    ).toBeNull()
    expect(
      workflowRunCiFailedCandidate(
        'acme/widgets',
        { id: 2, status: 'completed', conclusion: 'failure', updated_at: ISO_OLD },
        NOW - 1_000
      )
    ).toBeNull()

    const candidate = workflowRunCiFailedCandidate(
      'acme/widgets',
      {
        id: 3,
        name: 'Build',
        status: 'completed',
        conclusion: 'timed_out',
        head_sha: 'ABCDEF123456',
        updated_at: ISO_NOW,
        pull_requests: [{ number: 77 }]
      },
      NOW - 1_000
    )
    expect(candidate?.event).toBe('ci_failed')
    expect(candidate?.key).toBe('github:ci_failed:acme/widgets:abcdef123456')
    expect(candidate?.subject).toBe('acme/widgets#77')
  })
})

describe('pullRequestStateCandidates', () => {
  it('emits pr_merged instead of pr_closed when merged_at is set', () => {
    const merged: GhPullRequest = {
      number: 5,
      title: 'Fix bug',
      state: 'closed',
      merged_at: ISO_NOW,
      closed_at: ISO_NOW,
      created_at: ISO_OLD,
      merged_by: { id: 2, login: 'reviewer' },
      user: { id: 1, login: 'author' }
    }
    const events = pullRequestStateCandidates('acme/widgets', merged, undefined, NOW - 1_000, NOW)
    expect(events.map((e) => e.event)).toEqual(['pr_merged'])
    expect(events[0]?.actor?.login).toBe('reviewer')
  })

  it('emits ready, pushed, and conflict transitions only on real state changes', () => {
    const openPr: GhPullRequest = {
      number: 8,
      title: 'Feature',
      state: 'open',
      draft: false,
      mergeable: false,
      updated_at: ISO_NOW,
      head: { sha: '2222222' },
      base: { sha: 'base999' }
    }
    const events = pullRequestStateCandidates(
      'acme/widgets',
      openPr,
      { headSha: '1111111', draft: true, mergeable: true },
      NOW - 1_000,
      NOW,
      true
    )
    expect(events.map((e) => e.event)).toEqual(['pr_ready', 'pr_pushed', 'pr_conflicted'])
    expect(events[2]?.key).toBe('github:pr_conflicted:acme/widgets#8:2222222:base999')
  })
})

describe('pullRequestCiCandidates', () => {
  const pr: GhPullRequest = {
    number: 9,
    title: 'CI PR',
    state: 'open',
    head: { sha: 'deadbeef1234' },
    html_url: 'https://github.com/acme/widgets/pull/9'
  }

  it('returns empty when head sha or rollup is missing', () => {
    expect(
      pullRequestCiCandidates({
        repoSlug: 'acme/widgets',
        pr: { ...pr, head: undefined },
        rollup: [{ name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }],
        headFirstSeenAt: NOW,
        emitted: [],
        now: NOW
      })
    ).toEqual({ candidates: [], emittedKinds: [] })
    expect(
      pullRequestCiCandidates({
        repoSlug: 'acme/widgets',
        pr,
        rollup: [],
        headFirstSeenAt: NOW,
        emitted: [],
        now: NOW
      })
    ).toEqual({ candidates: [], emittedKinds: [] })
  })

  it('treats action_required as ci_failed and skips already-emitted kinds', () => {
    const res = pullRequestCiCandidates({
      repoSlug: 'acme/widgets',
      pr,
      rollup: [{ name: 'Approval', status: 'COMPLETED', conclusion: 'ACTION_REQUIRED' }],
      headFirstSeenAt: NOW,
      emitted: ['ci_finished'],
      now: NOW
    })
    expect(res.emittedKinds).toEqual(['ci_failed'])
    expect(res.candidates[0]?.text).toContain('Approval (waiting for approval)')
  })

  it('emits pending ci_finished only after 6 hours on the same head sha', () => {
    const pendingRollup = [{ name: 'test', status: 'IN_PROGRESS', conclusion: null }]
    expect(
      pullRequestCiCandidates({
        repoSlug: 'acme/widgets',
        pr,
        rollup: pendingRollup,
        headFirstSeenAt: NOW - SIX_HOURS_MS + 1,
        emitted: [],
        now: NOW
      }).emittedKinds
    ).toEqual([])

    const timedOut = pullRequestCiCandidates({
      repoSlug: 'acme/widgets',
      pr,
      rollup: pendingRollup,
      headFirstSeenAt: NOW - SIX_HOURS_MS,
      emitted: [],
      now: NOW
    })
    expect(timedOut.emittedKinds).toEqual(['ci_finished'])
    expect(timedOut.candidates[0]?.text).toContain('result=pending')
  })
})
