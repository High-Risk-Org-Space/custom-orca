// Repo-scoped and `/notifications` feed collectors for GitHubTriggerChecker.
import type { GhPullRequest, GhSecurityAlertKind } from './github-trigger-api-types'
import type { GitHubEventCandidate, GitHubRuleTarget } from './github-trigger-match'
import {
  parseIsoMs,
  pullRequestStateCandidates,
  workflowRunCiFailedCandidate
} from './github-trigger-pr-events'
import {
  commentCandidates,
  deploymentCandidate,
  issueCandidates,
  issueEventCandidates,
  notificationCandidate,
  reviewCandidates,
  securityAlertCandidate
} from './github-trigger-repo-events'
import {
  pruneRepoPullStates,
  type GitHubPullCursorState,
  type GitHubRepoCursorState
} from './github-trigger-state'
import { CURSOR_OVERLAP_MS, type ScopePollContext } from './github-trigger-subject-poll'

const SECURITY_DISABLED_COOLDOWN_MS = 30 * 60_000
const MAX_DETAIL_FANS_PER_TICK = 5

const SECURITY_ALERT_KINDS: GhSecurityAlertKind[] = [
  'dependabot',
  'code_scanning',
  'secret_scanning'
]

/** Polls a repository scope (`owner/repo`) for workflow failures, PRs, issues, comments, deploys and alerts. */
export async function pollRepoScope(
  ctx: ScopePollContext,
  repoSlug: string,
  targets: readonly GitHubRuleTarget[]
): Promise<void> {
  const { api, state, viewer, now } = ctx
  const prior = state.repos[repoSlug]
  const minListenerSince = Math.min(...targets.map(ctx.targetSince))
  const sinceMs = prior
    ? Math.max(minListenerSince, prior.lastPolledAt - CURSOR_OVERLAP_MS)
    : minListenerSince
  const sinceIso = new Date(sinceMs).toISOString()
  const wanted = new Set(targets.map((t) => t.rule.event))
  const nextCursor: GitHubRepoCursorState = {
    lastPolledAt: now,
    pullStates: prior?.pullStates ? { ...prior.pullStates } : {},
    ...(prior?.disabledSecurityFeeds
      ? { disabledSecurityFeeds: { ...prior.disabledSecurityFeeds } }
      : {})
  }
  const candidates: GitHubEventCandidate[] = []

  if (wanted.has('ci_failed')) {
    for (const run of await api.listWorkflowRuns(repoSlug)) {
      const c = workflowRunCiFailedCandidate(repoSlug, run, sinceMs)
      if (c) {
        candidates.push(c)
      }
    }
  }

  const wantsPulls =
    wanted.has('pr_opened') ||
    wanted.has('pr_merged') ||
    wanted.has('pr_closed') ||
    wanted.has('pr_pushed') ||
    wanted.has('pr_ready') ||
    wanted.has('pr_conflicted') ||
    wanted.has('review') ||
    wanted.has('mentioned')
  let listedPulls: GhPullRequest[] = []
  if (wantsPulls) {
    listedPulls = await api.listPullRequests(repoSlug)
    let conflictReads = 0
    const nextPullStates: Record<string, GitHubPullCursorState> = { ...nextCursor.pullStates }
    for (const listedPr of listedPulls) {
      let pr = listedPr
      const key = String(pr.number)
      const priorPr = prior?.pullStates?.[key]
      const prUpdatedAt = parseIsoMs(pr.updated_at) ?? now
      if (
        wanted.has('pr_conflicted') &&
        pr.state?.toLowerCase() === 'open' &&
        conflictReads < MAX_DETAIL_FANS_PER_TICK &&
        (prior === undefined || prUpdatedAt >= sinceMs)
      ) {
        conflictReads += 1
        pr = (await api.getPullRequest(repoSlug, pr.number)) ?? pr
      }
      candidates.push(
        ...pullRequestStateCandidates(
          repoSlug,
          pr,
          priorPr,
          sinceMs,
          now,
          Boolean(prior) && wanted.has('pr_conflicted')
        )
      )
      if (pr.state?.toLowerCase() === 'open' && pr.head?.sha) {
        const sha = pr.head.sha.trim()
        nextPullStates[key] = {
          headSha: sha,
          draft: Boolean(pr.draft),
          mergeable: pr.mergeable ?? priorPr?.mergeable ?? null,
          updatedAt: prUpdatedAt,
          headFirstSeenAt: priorPr?.headSha === sha ? priorPr.headFirstSeenAt : now
        }
      } else {
        delete nextPullStates[key]
      }
    }
    nextCursor.pullStates = pruneRepoPullStates(nextPullStates)
  }

  if (wanted.has('issue_opened') || wanted.has('issue_closed')) {
    for (const issue of await api.listIssues(repoSlug, sinceIso)) {
      candidates.push(...issueCandidates(repoSlug, issue, sinceMs))
    }
  }
  if (wanted.has('comment') || wanted.has('mentioned')) {
    for (const c of await api.listIssueComments(repoSlug, sinceIso)) {
      candidates.push(...commentCandidates(repoSlug, c, 'comment', sinceMs, viewer))
    }
  }
  if (wanted.has('review_comment') || wanted.has('mentioned')) {
    for (const c of await api.listReviewComments(repoSlug, sinceIso)) {
      candidates.push(...commentCandidates(repoSlug, c, 'review_comment', sinceMs, viewer))
    }
  }
  if (wanted.has('review') || wanted.has('mentioned')) {
    const activePrs = listedPulls
      .filter((pr) => (parseIsoMs(pr.updated_at) ?? 0) >= sinceMs)
      .slice(0, MAX_DETAIL_FANS_PER_TICK)
    for (const pr of activePrs) {
      for (const review of await api.listPRReviews(repoSlug, pr.number)) {
        candidates.push(...reviewCandidates(repoSlug, pr.number, review, sinceMs, viewer))
      }
    }
  }
  if (wanted.has('labeled') || wanted.has('assigned') || wanted.has('review_requested')) {
    for (const ev of await api.listIssueEvents(repoSlug)) {
      candidates.push(...issueEventCandidates(repoSlug, ev, sinceMs, viewer))
    }
  }
  if (wanted.has('deploy_finished')) {
    for (const dep of (await api.listDeployments(repoSlug)).slice(0, MAX_DETAIL_FANS_PER_TICK)) {
      for (const st of await api.listDeploymentStatuses(repoSlug, dep.id)) {
        const c = deploymentCandidate(repoSlug, dep, st, sinceMs)
        if (c) {
          candidates.push(c)
        }
      }
    }
  }
  if (wanted.has('security_alert')) {
    for (const kind of SECURITY_ALERT_KINDS) {
      const disabledAt = nextCursor.disabledSecurityFeeds?.[kind]
      if (disabledAt && now - disabledAt < SECURITY_DISABLED_COOLDOWN_MS) {
        continue
      }
      const res = await api.listSecurityAlerts(repoSlug, kind)
      if (res.status === 'disabled') {
        nextCursor.disabledSecurityFeeds = { ...nextCursor.disabledSecurityFeeds, [kind]: now }
        continue
      }
      if (nextCursor.disabledSecurityFeeds?.[kind]) {
        delete nextCursor.disabledSecurityFeeds[kind]
      }
      for (const alert of res.alerts) {
        const c = securityAlertCandidate(repoSlug, kind, alert, sinceMs)
        if (c) {
          candidates.push(c)
        }
      }
    }
  }

  for (const candidate of candidates) {
    for (const target of targets) {
      await ctx.dispatch(target, candidate, ctx.targetSince(target))
    }
  }
  state.repos[repoSlug] = nextCursor
}

/** Polls `/notifications` for participating mentions, review requests, and assignments. */
export async function pollNotificationsScope(
  ctx: ScopePollContext,
  targets: readonly GitHubRuleTarget[]
): Promise<void> {
  const { api, state, now } = ctx
  const minListenerSince = Math.min(...targets.map(ctx.targetSince))
  const prior = state.notifications
  const sinceMs = prior?.lastPolledAt
    ? Math.max(minListenerSince, prior.lastPolledAt - CURSOR_OVERLAP_MS)
    : minListenerSince
  const response = await api.listNotifications(new Date(sinceMs).toISOString(), prior?.lastModified)
  state.notifications = {
    lastModified: response.lastModified ?? prior?.lastModified,
    lastPolledAt: now
  }
  if (response.notModified) {
    return
  }
  let detailReads = 0
  for (const notif of response.notifications) {
    const preview = notificationCandidate(notif, sinceMs)
    if (!preview) {
      continue
    }
    let detail:
      | {
          actor?: { id?: number | string; login?: string } | null
          body?: string | null
          html_url?: string | null
        }
      | undefined
    const detailUrl = notif.subject?.latest_comment_url ?? notif.subject?.url
    if (detailUrl && detailReads < MAX_DETAIL_FANS_PER_TICK) {
      detailReads += 1
      detail =
        (await api
          .readApiResource(detailUrl)
          .then((res) =>
            res
              ? { actor: res.user ?? res.actor, body: res.body, html_url: res.html_url }
              : undefined
          )
          .catch(() => undefined)) ?? undefined
    }
    const candidate = detail ? notificationCandidate(notif, sinceMs, detail) : preview
    if (!candidate) {
      continue
    }
    for (const target of targets) {
      await ctx.dispatch(target, candidate, ctx.targetSince(target))
    }
  }
}
