import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  emptyGitHubTriggerState,
  hasDeliveredKey,
  MAX_CI_EMITTED_SHAS,
  MAX_DELIVERED_KEYS,
  MAX_PULL_STATES_PER_REPO,
  pruneInactiveGitHubCursors,
  pruneRepoPullStates,
  readGitHubTriggerState,
  recordSubjectCiEmitted,
  rememberDeliveredKey,
  syncGitHubListeners,
  type GitHubPullCursorState,
  type GitHubSubjectCursorState
} from './github-trigger-state'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

describe('github trigger state helpers', () => {
  it('deduplicates delivered keys and evicts oldest entries past MAX_DELIVERED_KEYS', () => {
    const state = emptyGitHubTriggerState()
    rememberDeliveredKey(state, 'a1', 'ev:0')
    rememberDeliveredKey(state, 'a1', 'ev:0')
    expect(state.deliveredKeys).toHaveLength(1)
    expect(hasDeliveredKey(state, 'a1', 'ev:0')).toBe(true)

    for (let i = 1; i <= MAX_DELIVERED_KEYS + 4; i++) {
      rememberDeliveredKey(state, 'a1', `ev:${i}`)
    }
    expect(state.deliveredKeys).toHaveLength(MAX_DELIVERED_KEYS)
    expect(hasDeliveredKey(state, 'a1', 'ev:0')).toBe(false)
    expect(hasDeliveredKey(state, 'a1', 'ev:4')).toBe(false)
    expect(hasDeliveredKey(state, 'a1', 'ev:5')).toBe(true)
    expect(hasDeliveredKey(state, 'a1', `ev:${MAX_DELIVERED_KEYS + 4}`)).toBe(true)
  })

  it('keeps the newest pull states by updatedAt when exceeding MAX_PULL_STATES_PER_REPO', () => {
    const small: Record<string, GitHubPullCursorState> = {
      '1': { headSha: 'a', draft: false, updatedAt: 100, headFirstSeenAt: 100 }
    }
    expect(pruneRepoPullStates(small)).toBe(small)

    const many: Record<string, GitHubPullCursorState> = {}
    for (let i = 1; i <= MAX_PULL_STATES_PER_REPO + 5; i++) {
      many[String(i)] = {
        headSha: `sha-${i}`,
        draft: false,
        updatedAt: i * 10,
        headFirstSeenAt: i * 10
      }
    }
    const pruned = pruneRepoPullStates(many)
    expect(Object.keys(pruned)).toHaveLength(MAX_PULL_STATES_PER_REPO)
    expect(pruned['1']).toBeUndefined()
    expect(pruned['5']).toBeUndefined()
    expect(pruned['6']?.updatedAt).toBe(60)
    expect(pruned[String(MAX_PULL_STATES_PER_REPO + 5)]?.headSha).toBe(
      `sha-${MAX_PULL_STATES_PER_REPO + 5}`
    )
  })

  it('deduplicates CI kinds per SHA and evicts oldest SHAs past MAX_CI_EMITTED_SHAS', () => {
    const subject: GitHubSubjectCursorState = { lastPolledAt: 1000 }
    recordSubjectCiEmitted(subject, 'sha-0', 'ci_failed')
    recordSubjectCiEmitted(subject, 'sha-0', 'ci_failed')
    recordSubjectCiEmitted(subject, 'sha-0', 'ci_finished')
    expect(subject.ciEmitted?.['sha-0']).toEqual(['ci_failed', 'ci_finished'])

    for (let i = 1; i <= MAX_CI_EMITTED_SHAS + 2; i++) {
      recordSubjectCiEmitted(subject, `sha-${i}`, 'ci_passed')
    }
    const shas = Object.keys(subject.ciEmitted ?? {})
    expect(shas).toHaveLength(MAX_CI_EMITTED_SHAS)
    expect(subject.ciEmitted?.['sha-0']).toBeUndefined()
    expect(subject.ciEmitted?.['sha-2']).toBeUndefined()
    expect(subject.ciEmitted?.['sha-3']).toEqual(['ci_passed'])
    expect(subject.ciEmitted?.[`sha-${MAX_CI_EMITTED_SHAS + 2}`]).toEqual(['ci_passed'])
  })

  it('syncs listener cursors, falling back to now when createdAt is 0, and drops removed ones', () => {
    const state = emptyGitHubTriggerState()
    state.listeners['a1:r1'] = 1000
    state.listeners['stale:r9'] = 500

    syncGitHubListeners(
      state,
      [
        { automationId: 'a1', ruleId: 'r1', createdAt: 9999 },
        { automationId: 'a2', ruleId: 'r2', createdAt: 2500 },
        { automationId: 'a3', ruleId: 'r3', createdAt: 0 }
      ],
      4000
    )

    expect(state.listeners).toEqual({
      'a1:r1': 1000,
      'a2:r2': 2500,
      'a3:r3': 4000
    })
  })

  it('prunes inactive subjects, repos, and notifications cursor', () => {
    const state = emptyGitHubTriggerState()
    state.subjects = {
      'acme/widgets#1': { lastPolledAt: 10 },
      'acme/widgets#2': { lastPolledAt: 20 }
    }
    state.repos = {
      'acme/widgets': { lastPolledAt: 10 },
      'acme/old': { lastPolledAt: 20 }
    }
    state.notifications = { lastModified: 'etag', lastPolledAt: 30 }

    pruneInactiveGitHubCursors(state, new Set(['acme/widgets#1']), new Set(['acme/widgets']), true)
    expect(Object.keys(state.subjects)).toEqual(['acme/widgets#1'])
    expect(Object.keys(state.repos)).toEqual(['acme/widgets'])
    expect(state.notifications).toEqual({ lastModified: 'etag', lastPolledAt: 30 })

    pruneInactiveGitHubCursors(state, new Set(), new Set(), false)
    expect(state.subjects).toEqual({})
    expect(state.repos).toEqual({})
    expect(state.notifications).toBeUndefined()
  })

  it('returns empty state when persisted JSON fails schema validation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orca-gh-state-schema-'))
    tempDirs.push(dir)
    const statePath = join(dir, 'state.json')
    await writeFile(statePath, JSON.stringify({ deliveredKeys: 'not-an-array' }), 'utf-8')
    expect(await readGitHubTriggerState(statePath)).toEqual(emptyGitHubTriggerState())
  })
})
