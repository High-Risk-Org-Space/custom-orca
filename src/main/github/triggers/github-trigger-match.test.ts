import { describe, expect, it } from 'vitest'
import type { GhViewerIdentity } from './github-trigger-api-types'
import {
  githubRuleTargets,
  isLoginMentioned,
  matchesGitHubRule,
  parseGitHubRepoRef,
  parseGitHubRepoSlug,
  parseGitHubSubject,
  type GitHubEventCandidate,
  type GitHubTriggerRule
} from './github-trigger-match'

const VIEWER: GhViewerIdentity = { id: '999', login: 'OwnerBot' }

function makeRule(
  event: GitHubTriggerRule['event'],
  extra: Partial<GitHubTriggerRule> = {}
): GitHubTriggerRule {
  return {
    id: `rule-${event}`,
    source: 'github',
    event,
    ...extra
  }
}

function makeCandidate(
  event: GitHubTriggerRule['event'],
  extra: Partial<GitHubEventCandidate> = {}
): GitHubEventCandidate {
  return {
    event,
    key: `github:${event}:1`,
    occurredAt: 1000,
    place: 'acme/widgets',
    actor: { id: '42', login: 'alice' },
    ...extra
  }
}

describe('github trigger parsers and mention matching', () => {
  it('parses valid repo refs and rejects malformed ones', () => {
    expect(parseGitHubRepoRef('  github:123:456  ')).toEqual({ ownerId: '123', repoId: '456' })
    expect(parseGitHubRepoRef('github:abc:456')).toBeNull()
    expect(parseGitHubRepoRef('acme/widgets')).toBeNull()
  })

  it('normalizes valid repo slugs and subjects while rejecting traversal or zero numbers', () => {
    expect(parseGitHubRepoSlug('  Acme/Widgets ')).toBe('acme/widgets')
    expect(parseGitHubRepoSlug('acme/..')).toBeNull()
    expect(parseGitHubRepoSlug('acme/widgets/extra')).toBeNull()
    expect(parseGitHubSubject('  Acme/Widgets#42  ')).toEqual({
      repoSlug: 'acme/widgets',
      number: 42,
      subject: 'acme/widgets#42'
    })
    expect(parseGitHubSubject('acme/widgets#0')).toBeNull()
    expect(parseGitHubSubject('acme/..#1')).toBeNull()
  })

  it('matches @login on word boundaries case-insensitively and escapes regex characters', () => {
    expect(isLoginMentioned('cc @Alice!', 'alice')).toBe(true)
    expect(isLoginMentioned('@alice-bot', 'alice')).toBe(false)
    expect(isLoginMentioned('user@alice', 'alice')).toBe(false)
    expect(isLoginMentioned('ping @a.b+c?', 'a.b+c')).toBe(true)
    expect(isLoginMentioned('ping @aXb+c?', 'a.b+c')).toBe(false)
    expect(isLoginMentioned(null, 'alice')).toBe(false)
    expect(isLoginMentioned('hi @alice', '')).toBe(false)
  })
})

describe('githubRuleTargets', () => {
  const bot = { id: 'bot-1', paused: false }
  const automation = (on: GitHubTriggerRule[], enabled = true) => ({
    id: 'auto-1',
    createdAt: 1000,
    enabled,
    bot: { botId: 'bot-1', runsIn: 'chat' as const, resultsTo: 'chat' as const },
    on
  })

  it('returns empty when botsEnabled is false, bot is paused, or automation is disabled', () => {
    const auto = automation([makeRule('pr_opened')])
    expect(githubRuleTargets([auto], [bot], false, ['acme/widgets'])).toEqual([])
    expect(
      githubRuleTargets([auto], [{ id: 'bot-1', paused: true }], true, ['acme/widgets'])
    ).toEqual([])
    expect(
      githubRuleTargets([automation([makeRule('pr_opened')], false)], [bot], true, ['acme/widgets'])
    ).toEqual([])
  })

  it('scopes workflow_finished only with valid numeric run id and repo place', () => {
    const valid = makeRule('workflow_finished', {
      in: ['github:1:2'],
      run: '12345',
      names: { 'github:1:2': 'acme/widgets' }
    })
    const missingRun = makeRule('workflow_finished', { in: ['acme/widgets'] })
    const badRun = makeRule('workflow_finished', { in: ['acme/widgets'], run: 'not-a-number' })

    const targets = githubRuleTargets([automation([valid, missingRun, badRun])], [bot], true, [
      'acme/widgets'
    ])
    expect(targets.map((t) => t.scope)).toEqual([
      {
        kind: 'workflow',
        repoPlace: 'github:1:2',
        repoSlugHint: 'acme/widgets',
        runId: '12345'
      }
    ])
  })

  it('scopes notification events without in/subject to notifications-and-repos and drops invalid scopes', () => {
    const targets = githubRuleTargets(
      [
        automation([
          makeRule('mentioned'),
          makeRule('pr_opened'),
          makeRule('comment', { subject: 'acme/widgets#0' }),
          makeRule('comment', { in: ['not a repo'] })
        ])
      ],
      [bot],
      true,
      ['Acme/Widgets', 'acme/widgets']
    )
    expect(targets.map((t) => t.scope)).toEqual([
      { kind: 'notifications-and-repos', repoSlugs: ['acme/widgets'] },
      { kind: 'repos', repoPlaces: ['acme/widgets'], names: {} }
    ])
    expect(githubRuleTargets([automation([makeRule('pr_opened')])], [bot], true, [])).toEqual([])
  })
})

describe('matchesGitHubRule', () => {
  it('enforces self-loop guard while allowing owner PR opens with fromOwner and system events', () => {
    const viewerActor = { id: '999', login: 'ownerbot' }
    expect(
      matchesGitHubRule(
        makeRule('comment'),
        makeCandidate('comment', { actor: viewerActor }),
        VIEWER
      )
    ).toBe(false)
    expect(
      matchesGitHubRule(
        makeRule('pr_opened'),
        makeCandidate('pr_opened', { actor: viewerActor }),
        VIEWER
      )
    ).toBe(false)
    expect(
      matchesGitHubRule(
        makeRule('pr_opened', { fromOwner: true }),
        makeCandidate('pr_opened', { actor: viewerActor }),
        VIEWER
      )
    ).toBe(true)
    expect(
      matchesGitHubRule(
        makeRule('ci_failed'),
        makeCandidate('ci_failed', { actor: viewerActor }),
        VIEWER
      )
    ).toBe(true)
  })

  it('applies exceptFrom precedence, @login/id/names matching, label filter, and searchableText', () => {
    const rule = makeRule('comment', {
      from: ['alias-alice'],
      exceptFrom: ['@ALICE'],
      names: { 'alias-alice': '@alice' }
    })
    expect(matchesGitHubRule(rule, makeCandidate('comment'), VIEWER)).toBe(false)

    const allowed = makeRule('comment', {
      from: ['42'],
      textContains: 'deploy now'
    })
    expect(
      matchesGitHubRule(
        allowed,
        makeCandidate('comment', { text: 'summary', searchableText: 'Please DEPLOY NOW.' }),
        VIEWER
      )
    ).toBe(true)
    expect(
      matchesGitHubRule(allowed, makeCandidate('comment', { text: 'unrelated' }), VIEWER)
    ).toBe(false)

    expect(
      matchesGitHubRule(
        makeRule('labeled', { label: 'Bug' }),
        makeCandidate('labeled', { labelName: 'bug' }),
        VIEWER
      )
    ).toBe(true)
    expect(
      matchesGitHubRule(
        makeRule('labeled', { label: 'Bug' }),
        makeCandidate('labeled', { labelName: 'enhancement' }),
        VIEWER
      )
    ).toBe(false)
  })
})
