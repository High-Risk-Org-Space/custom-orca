import { createHash } from 'node:crypto'
import type { OrchestrationDb } from '../../db/orchestration-db'
import { runLifecycleWriteTransaction } from '../../db/lifecycle-write-transaction-runner'
import type { DispatchContextRow } from '../../db/orchestration-records'
import { replaceWrappedDispatchCapabilities } from '../../terminal-authority/views/worker-terminal-redaction'
import { dispatchReportMailbox } from '../reports/dispatch-report-mailbox'
import { escalateWorkerFailure } from '../reports/worker-failure-escalation'
import { recordedBackgroundWait } from './chat-worker-background-fallback'
import type { WorkerTurnStopReportDeps } from './worker-turn-stop-report'

export const DEFAULT_IDLE_DISPATCH_REMINDER_INTERVAL_MS = 20 * 60_000
export const DEFAULT_IDLE_DISPATCH_MAX_REMINDERS = 3
export const IDLE_DISPATCH_REMINDER_SUBJECT = 'Worker still idle without reporting'

const LAST_OUTPUT_SNIPPET_MAX_CHARS = 1_000

export type IdleDispatchMonitorConfig = {
  enabled: boolean
  /** Quiet period before the first reminder and between subsequent reminders. */
  intervalMs: number
  /** Hard cap on reminders sent for a single idle rest period. */
  maxReminders: number
  /** Optional exponential backoff multiplier applied after reminder 1 (default: 1 = fixed interval). */
  backoffFactor?: number
}

export function resolveIdleDispatchMonitorConfig(
  env: NodeJS.ProcessEnv = process.env
): IdleDispatchMonitorConfig {
  const toggle = env.ORCA_IDLE_DISPATCH_MONITOR?.trim().toLowerCase()
  const explicitlyDisabled =
    toggle === '0' || toggle === 'false' || toggle === 'off' || toggle === 'no'

  const rawMinutes = env.ORCA_IDLE_DISPATCH_REMINDER_MINUTES?.trim()
  const parsedMinutes =
    rawMinutes !== undefined && rawMinutes !== '' ? Number(rawMinutes) : Number.NaN
  const intervalMs =
    Number.isFinite(parsedMinutes) && parsedMinutes >= 0
      ? Math.round(parsedMinutes * 60_000)
      : DEFAULT_IDLE_DISPATCH_REMINDER_INTERVAL_MS

  const rawMax = env.ORCA_IDLE_DISPATCH_MAX_REMINDERS?.trim()
  const parsedMax = rawMax !== undefined && rawMax !== '' ? Number(rawMax) : Number.NaN
  const maxReminders =
    Number.isInteger(parsedMax) && parsedMax >= 0 ? parsedMax : DEFAULT_IDLE_DISPATCH_MAX_REMINDERS

  return {
    enabled: !explicitlyDisabled && intervalMs > 0 && maxReminders > 0,
    intervalMs,
    maxReminders,
    backoffFactor: 1
  }
}

export function idleReminderId(
  dispatchId: string,
  generation: number,
  reminderNumber: number
): string {
  const hash = createHash('sha256')
    .update(JSON.stringify([dispatchId, generation, reminderNumber]))
    .digest('hex')
    .slice(0, 24)
  return `msg_idle_${hash}`
}

export function formatIdleDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1_000))
  const hours = Math.floor(totalSeconds / 3_600)
  const minutes = Math.floor((totalSeconds % 3_600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${String(minutes).padStart(2, '0')}m` : `${hours}h`
  }
  if (minutes > 0) {
    return `${minutes}m`
  }
  return `${seconds}s`
}

export function describeTrackedIdleActivity(
  db: OrchestrationDb,
  dispatchId: string,
  deps: Pick<WorkerTurnStopReportDeps, 'isWaitingForMail'>
): string {
  const wait = recordedBackgroundWait(db, dispatchId)
  if (wait) {
    const command = wait.commands?.[0]
    const named = command ? ` (\`${replaceWrappedDispatchCapabilities(command).value}\`)` : ''
    const more =
      wait.commands && wait.commands.length > 1 ? ` and ${wait.commands.length - 1} more` : ''
    return `Active timer/background task: Orca tracks a running background wait${named}${more} since ${new Date(wait.since).toISOString()}.`
  }
  if (deps.isWaitingForMail(`dispatch:${dispatchId}`)) {
    return 'Active timer/background task: waiting for mail (`check --wait`).'
  }
  if (db.hasOpenHelperDispatch(dispatchId)) {
    return 'Active timer/background task: has open helper dispatch(es).'
  }
  return 'Active timer/background task: none tracked in Orca state (agent-internal timers are not persisted here).'
}

function formatSnippet(lastOutput: string | undefined): string | undefined {
  const redacted = lastOutput ? replaceWrappedDispatchCapabilities(lastOutput).value.trim() : ''
  if (!redacted) {
    return undefined
  }
  return redacted.length > LAST_OUTPUT_SNIPPET_MAX_CHARS
    ? `…${redacted.slice(-LAST_OUTPUT_SNIPPET_MAX_CHARS)}`
    : redacted
}

export function describeIdleReminder(params: {
  from: string
  task: string
  dispatchId: string
  idleDurationMs: number
  reminderNumber: number
  maxReminders: number
  activeTaskNote: string
  lastOutput?: string
}): string {
  const snippet = formatSnippet(params.lastOutput)
  const remaining = params.maxReminders - params.reminderNumber
  const capLine =
    remaining > 0
      ? `Reminder ${params.reminderNumber}/${params.maxReminders} — ${remaining} more will be sent if it stays idle.`
      : `Reminder ${params.reminderNumber}/${params.maxReminders} — final reminder for this idle period.`
  return [
    `Worker ${params.from} has been idle for ${formatIdleDuration(params.idleDurationMs)} without sending worker_done for task ${params.task}.`,
    capLine,
    params.activeTaskNote,
    `Check it with \`orchestration worker-read --dispatch ${params.dispatchId}\`, message it with \`orchestration send --to dispatch:${params.dispatchId} --subject "<topic>" --body "<guidance>"\`, or stop it with \`orchestration worker-stop --dispatch ${params.dispatchId}\`.`,
    ...(snippet ? ['Last output:', snippet] : [])
  ].join('\n')
}

export function sendIdleReminder(
  db: OrchestrationDb,
  dispatch: DispatchContextRow,
  params: {
    id: string
    from: string
    idleDurationMs: number
    reminderNumber: number
    maxReminders: number
    lastOutput?: string
  },
  deps: Pick<WorkerTurnStopReportDeps, 'isWaitingForMail' | 'notify'>
): boolean {
  const activeTaskNote = describeTrackedIdleActivity(db, dispatch.id, deps)
  const woken: [string, string][] = []
  let sent = false
  try {
    sent = runLifecycleWriteTransaction(db.db, 'idle_dispatch_reminder', () => {
      escalateWorkerFailure(
        db,
        dispatch,
        {
          id: params.id,
          from: params.from,
          mailbox: () => dispatchReportMailbox(db, dispatch),
          describe: (task) => ({
            subject: IDLE_DISPATCH_REMINDER_SUBJECT,
            body: describeIdleReminder({
              from: params.from,
              task,
              dispatchId: dispatch.id,
              idleDurationMs: params.idleDurationMs,
              reminderNumber: params.reminderNumber,
              maxReminders: params.maxReminders,
              activeTaskNote,
              lastOutput: params.lastOutput
            })
          }),
          payload: {
            taskId: dispatch.task_id,
            dispatchId: dispatch.id,
            handle: params.from,
            stopReason: 'idle-reminder',
            idleDurationMs: params.idleDurationMs,
            reminderNumber: params.reminderNumber,
            maxReminders: params.maxReminders
          }
        },
        (handle, type) => woken.push([handle, type])
      )
      return db.getMessageById(params.id) !== undefined
    })
  } catch (error) {
    console.warn('[orchestration] sending an idle-dispatch reminder failed', dispatch.id, error)
  }
  for (const [handle, type] of woken) {
    try {
      deps.notify(handle, type, params.id)
    } catch (error) {
      console.warn('[orchestration] waking for an idle-dispatch reminder failed', handle, error)
    }
  }
  return sent
}
