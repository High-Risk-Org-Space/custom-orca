// Single-PR subject polling (`owner/repo#n`) across PR state, CI rollups, comments, reviews and events.
import type { GhViewerIdentity, GitHubTriggerApi } from './github-trigger-api-types'
import {
  parseGitHubRepoSlug,
  type GitHubEventCandidate,
  type GitHubRuleTarget
} from './github-trigger-match'
import { pullRequestCiCandidates, pullRequestStateCandidates } from './github-trigger-pr-events'
import {
  commentCandidates,
  issueEventCandidates,
  reviewCandidates
} from './github-trigger-repo-events'
import {
  recordSubjectCiEmitted,
  type GitHubSubjectCursorState,
  type GitHubTriggerState
} from './github-trigger-state'

export const CURSOR_OVERLAP_MS = 60_000

export type ScopePollContext = {
  api: GitHubTriggerApi
  state: GitHubTriggerState
  viewer: GhViewerIdentity
  now: number
  targetSince: (target: GitHubRuleTarget) => number
  dispatch: (
    target: GitHubRuleTarget,
    candidate: GitHubEventCandidate,
    sinceMs: number
  ) => Promise<boolean>
}

/** Polls a single PR subject scope (`owner/repo#n`). */
export async function pollSubjectScope(
  ctx: ScopePollContext,
  subject: string,
  targets: readonly GitHubRuleTarget[]
): Promise<void> {
  const firstScope = targets[0]!.scope
  if (firstScope.kind !== 'subject') {
    return
  }
  const { repoSlug, number } = firstScope
  const { api, state, viewer, now } = ctx
  const prior = state.subjects[subject]
  const minListenerSince = Math.min(...targets.map(ctx.targetSince))
  const sinceMs = prior
    ? Math.max(minListenerSince, prior.lastPolledAt - CURSOR_OVERLAP_MS)
    : minListenerSince
  const sinceIso = new Date(sinceMs).toISOString()
  const wanted = new Set(targets.map((t) => t.rule.event))

  const pr = await api.getPullRequest(repoSlug, number)
  if (!pr) {
    return
  }
  const headSha = pr.head?.sha?.trim()
  const nextCursor: GitHubSubjectCursorState = {
    lastPolledAt: now,
    headSha: headSha || prior?.headSha,
    headFirstSeenAt: headSha && headSha === prior?.headSha ? (prior.headFirstSeenAt ?? now) : now,
    draft: pr.draft ?? prior?.draft,
    mergeable: pr.mergeable ?? prior?.mergeable ?? null,
    ciEmitted: prior?.ciEmitted ? { ...prior.ciEmitted } : undefined
  }

  const candidates: GitHubEventCandidate[] = []
  if (
    wanted.has('pr_opened') ||
    wanted.has('pr_merged') ||
    wanted.has('pr_closed') ||
    wanted.has('pr_pushed') ||
    wanted.has('pr_ready') ||
    wanted.has('pr_conflicted')
  ) {
    candidates.push(
      ...pullRequestStateCandidates(
        repoSlug,
        pr,
        prior,
        minListenerSince,
        now,
        wanted.has('pr_conflicted')
      )
    )
  }

  let pendingCiHead: string | null = null
  let pendingCiKinds: ('ci_failed' | 'ci_passed' | 'ci_finished')[] = []
  if (
    (wanted.has('ci_failed') || wanted.has('ci_passed') || wanted.has('ci_finished')) &&
    headSha
  ) {
    const rollup = await api.getPRCheckRollup(repoSlug, headSha)
    if (rollup) {
      const ci = pullRequestCiCandidates({
        repoSlug,
        pr,
        rollup,
        headFirstSeenAt: nextCursor.headFirstSeenAt ?? now,
        emitted: nextCursor.ciEmitted?.[headSha] ?? [],
        now
      })
      pendingCiHead = headSha
      pendingCiKinds = ci.emittedKinds
      candidates.push(...ci.candidates)
    }
  }

  if (wanted.has('comment') || wanted.has('mentioned')) {
    for (const c of await api.listIssueComments(repoSlug, sinceIso, number)) {
      candidates.push(...commentCandidates(repoSlug, c, 'comment', sinceMs, viewer, number))
    }
  }
  if (wanted.has('review_comment') || wanted.has('mentioned')) {
    for (const c of await api.listReviewComments(repoSlug, sinceIso, number)) {
      candidates.push(...commentCandidates(repoSlug, c, 'review_comment', sinceMs, viewer, number))
    }
  }
  if (wanted.has('review') || wanted.has('mentioned')) {
    for (const r of await api.listPRReviews(repoSlug, number)) {
      candidates.push(...reviewCandidates(repoSlug, number, r, sinceMs, viewer))
    }
  }
  if (wanted.has('labeled') || wanted.has('assigned') || wanted.has('review_requested')) {
    for (const ev of await api.listIssueEvents(repoSlug, number)) {
      candidates.push(...issueEventCandidates(repoSlug, ev, sinceMs, viewer, number))
    }
  }

  const deliveredCiKinds = new Set<'ci_failed' | 'ci_passed' | 'ci_finished'>()
  for (const candidate of candidates) {
    for (const target of targets) {
      const delivered = await ctx.dispatch(target, candidate, ctx.targetSince(target))
      if (
        delivered &&
        (candidate.event === 'ci_failed' ||
          candidate.event === 'ci_passed' ||
          candidate.event === 'ci_finished')
      ) {
        deliveredCiKinds.add(candidate.event)
      }
    }
  }
  if (pendingCiHead && deliveredCiKinds.size > 0) {
    for (const kind of pendingCiKinds) {
      if (deliveredCiKinds.has(kind) || !wanted.has(kind)) {
        recordSubjectCiEmitted(nextCursor, pendingCiHead, kind)
      }
    }
  }
  state.subjects[subject] = nextCursor
}

/** Resolves a GitHub repo slug or `github:<ownerId>:<repoId>` ref, caching resolved mappings. */
export async function resolveGitHubPlaceSlug(
  api: GitHubTriggerApi,
  cache: Map<string, string>,
  place: string,
  slugHint?: string
): Promise<string | null> {
  const direct = parseGitHubRepoSlug(place)
  if (direct) {
    return direct
  }
  const cached = cache.get(place)
  if (cached) {
    return cached
  }
  if (slugHint) {
    const parsedHint = parseGitHubRepoSlug(slugHint)
    if (parsedHint) {
      cache.set(place, parsedHint)
      return parsedHint
    }
  }
  try {
    const identity = await api.resolveRepo(place)
    if (identity) {
      cache.set(place, identity.fullName)
      return identity.fullName
    }
  } catch {
    // Transient API error stays uncached for next tick retry.
  }
  return null
}

/** Groups active targets into coalesced workflow, subject, repository, and notification buckets. */
export async function groupGitHubRuleTargets(
  targets: readonly GitHubRuleTarget[],
  api: GitHubTriggerApi,
  repoCache: Map<string, string>
): Promise<{
  workflowTargets: GitHubRuleTarget[]
  subjectGroups: Map<string, GitHubRuleTarget[]>
  repoGroups: Map<string, GitHubRuleTarget[]>
  notificationTargets: GitHubRuleTarget[]
}> {
  const workflowTargets: GitHubRuleTarget[] = []
  const subjectGroups = new Map<string, GitHubRuleTarget[]>()
  const repoGroups = new Map<string, GitHubRuleTarget[]>()
  const notificationTargets: GitHubRuleTarget[] = []
  const pushRepo = (slug: string, t: GitHubRuleTarget) => {
    const list = repoGroups.get(slug) ?? []
    list.push(t)
    repoGroups.set(slug, list)
  }
  for (const target of targets) {
    if (target.scope.kind === 'workflow') {
      workflowTargets.push(target)
    } else if (target.scope.kind === 'subject') {
      const list = subjectGroups.get(target.scope.subject) ?? []
      list.push(target)
      subjectGroups.set(target.scope.subject, list)
    } else if (target.scope.kind === 'repos') {
      for (const place of target.scope.repoPlaces) {
        const slug = await resolveGitHubPlaceSlug(api, repoCache, place, target.scope.names[place])
        if (slug) {
          pushRepo(slug, target)
        }
      }
    } else {
      notificationTargets.push(target)
      for (const slug of target.scope.repoSlugs) {
        pushRepo(slug, target)
      }
    }
  }
  return { workflowTargets, subjectGroups, repoGroups, notificationTargets }
}
