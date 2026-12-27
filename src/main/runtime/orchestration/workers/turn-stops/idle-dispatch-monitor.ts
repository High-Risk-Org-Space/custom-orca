import type { OrchestrationDb } from '../../db/orchestration-db'
import {
  readWorkerPresence,
  readWorkerPresenceUpdatedAt
} from '../../db/worker-presence/worker-presence-store'
import type { DispatchContextRow } from '../../db/orchestration-records'
import {
  idleReminderId,
  resolveIdleDispatchMonitorConfig,
  sendIdleReminder,
  type IdleDispatchMonitorConfig
} from './idle-dispatch-reminder-wording'
import type { WorkerTurnStopReportDeps } from './worker-turn-stop-report'

export {
  DEFAULT_IDLE_DISPATCH_MAX_REMINDERS,
  DEFAULT_IDLE_DISPATCH_REMINDER_INTERVAL_MS,
  IDLE_DISPATCH_REMINDER_SUBJECT,
  describeIdleReminder,
  formatIdleDuration,
  idleReminderId,
  resolveIdleDispatchMonitorConfig,
  type IdleDispatchMonitorConfig
} from './idle-dispatch-reminder-wording'

// setTimeout's ceiling; a later deadline re-arms when it fires.
const MAX_TIMER_MS = 2 ** 31 - 1

type Timer = (run: () => unknown, delayMs: number) => { cancel: () => void }

export type IdleDispatchMonitorDeps = WorkerTurnStopReportDeps & {
  setTimer: Timer
  now: () => number
  config?: Partial<IdleDispatchMonitorConfig>
}

export type IdleDispatchInfo = {
  from: string
  lastOutput?: string
  idleSince?: number
}

export type IdleDispatchMonitorTimers = {
  /** Records an open Dispatch resting idle and arms its bounded reminder schedule. */
  noteIdle: (dispatchId: string, info: IdleDispatchInfo) => void
  /** Re-arms a resting open Dispatch after a restart from its persisted worker_presence row. */
  arm: (dispatchId: string) => void
  /** Resets and disarms a Dispatch when it starts working, receives new work, settles, or exits. */
  release: (dispatchId: string) => void
  /** Explicitly suppresses idle reminders for a Dispatch until released or unsuppressed. */
  suppress: (dispatchId: string) => void
  /** Re-enables idle reminders for a previously suppressed Dispatch. */
  unsuppress: (dispatchId: string) => void
  /** Cancels all armed timers (e.g. database close or reset). */
  dispose: () => void
}

type ArmedEntry = {
  generation: number
  from: string
  idleSince: number
  lastOutput?: string
  reminderNumber: number
  cancel: () => void
  owner: symbol
}

function isDispatchOpen(dispatch: DispatchContextRow | undefined): dispatch is DispatchContextRow {
  return dispatch?.status === 'pending' || dispatch?.status === 'dispatched'
}

function countSentReminders(
  db: OrchestrationDb,
  dispatchId: string,
  generation: number,
  maxReminders: number
): number {
  let count = 0
  for (let n = 1; n <= maxReminders; n += 1) {
    if (db.getMessageById(idleReminderId(dispatchId, generation, n)) !== undefined) {
      count = n
    }
  }
  return count
}

function intervalForReminder(config: IdleDispatchMonitorConfig, reminderNumber: number): number {
  const factor = Math.max(1, config.backoffFactor ?? 1)
  return Math.round(config.intervalMs * factor ** Math.max(0, reminderNumber - 1))
}

/** Bounded, configurable idle-dispatch monitor that reminds coordinators when an open Dispatch
 *  remains resting without sending worker_done (including after restarts or missed timers). */
export class IdleDispatchMonitor implements IdleDispatchMonitorTimers {
  private readonly armed = new Map<string, ArmedEntry>()
  private readonly suppressed = new Set<string>()
  private readonly config: IdleDispatchMonitorConfig

  constructor(private readonly deps: IdleDispatchMonitorDeps) {
    this.config = { ...resolveIdleDispatchMonitorConfig(), ...deps.config }
    if (this.config.intervalMs <= 0 || this.config.maxReminders <= 0) {
      this.config.enabled = false
    }
  }

  get size(): number {
    return this.armed.size
  }

  noteIdle = (dispatchId: string, info: IdleDispatchInfo): void => {
    if (!this.config.enabled || this.suppressed.has(dispatchId)) {
      return
    }
    try {
      const db = this.deps.getDb()
      const dispatch = db?.getDispatchContextById(dispatchId)
      if (!db || !isDispatchOpen(dispatch) || db.isWorkerStopRequested(dispatchId)) {
        this.release(dispatchId)
        return
      }
      const presence = readWorkerPresence(db, dispatchId)
      if (!presence || presence.presence !== 'resting') {
        this.release(dispatchId)
        return
      }
      const existing = this.armed.get(dispatchId)
      if (existing && existing.generation === presence.generation) {
        if (info.lastOutput !== undefined) {
          existing.lastOutput = info.lastOutput
        }
        return
      }
      this.releaseTimer(dispatchId)
      const sent = countSentReminders(db, dispatchId, presence.generation, this.config.maxReminders)
      if (sent >= this.config.maxReminders) {
        return
      }
      const idleSince = info.idleSince ?? this.deps.now()
      const nextNumber = sent + 1
      this.schedule(
        dispatchId,
        presence.generation,
        info.from,
        idleSince,
        info.lastOutput,
        nextNumber,
        idleSince + this.cumulativeDelayThrough(nextNumber)
      )
    } catch (error) {
      console.warn('[orchestration] arming an idle-dispatch reminder failed', dispatchId, error)
    }
  }

  arm = (dispatchId: string): void => {
    if (!this.config.enabled || this.suppressed.has(dispatchId)) {
      return
    }
    try {
      const db = this.deps.getDb()
      const dispatch = db?.getDispatchContextById(dispatchId)
      if (!db || !isDispatchOpen(dispatch) || db.isWorkerStopRequested(dispatchId)) {
        return
      }
      const presence = readWorkerPresence(db, dispatchId)
      if (!presence || presence.presence !== 'resting') {
        return
      }
      this.noteIdle(dispatchId, {
        from: dispatch.assignee_handle ?? `dispatch:${dispatchId}`,
        lastOutput: this.readStoredLastOutput(presence.report),
        idleSince: readWorkerPresenceUpdatedAt(db, dispatchId)
      })
    } catch (error) {
      console.warn('[orchestration] restoring an idle-dispatch reminder failed', dispatchId, error)
    }
  }

  release = (dispatchId: string): void => {
    this.releaseTimer(dispatchId)
  }

  suppress = (dispatchId: string): void => {
    this.suppressed.add(dispatchId)
    this.releaseTimer(dispatchId)
  }

  unsuppress = (dispatchId: string): void => {
    this.suppressed.delete(dispatchId)
  }

  dispose = (): void => {
    for (const entry of this.armed.values()) {
      entry.cancel()
    }
    this.armed.clear()
    this.suppressed.clear()
  }

  private releaseTimer(dispatchId: string): void {
    const existing = this.armed.get(dispatchId)
    if (existing) {
      existing.cancel()
      this.armed.delete(dispatchId)
    }
  }

  private cumulativeDelayThrough(reminderNumber: number): number {
    let total = 0
    for (let n = 1; n <= reminderNumber; n += 1) {
      total += intervalForReminder(this.config, n)
    }
    return total
  }

  private readStoredLastOutput(report: string | null): string | undefined {
    if (!report) {
      return undefined
    }
    try {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only observeWorker writes worker_presence.report.
      const parsed = JSON.parse(report) as { lastOutput?: unknown } | null
      return typeof parsed?.lastOutput === 'string' ? parsed.lastOutput : undefined
    } catch {
      return undefined
    }
  }

  private schedule(
    dispatchId: string,
    generation: number,
    from: string,
    idleSince: number,
    lastOutput: string | undefined,
    reminderNumber: number,
    at: number
  ): void {
    this.releaseTimer(dispatchId)
    const owner = Symbol(dispatchId)
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, at - this.deps.now()))
    const timer = this.deps.setTimer(() => this.fire(dispatchId, owner), delay)
    this.armed.set(dispatchId, {
      generation,
      from,
      idleSince,
      lastOutput,
      reminderNumber,
      cancel: timer.cancel,
      owner
    })
  }

  private fire(dispatchId: string, owner: symbol): void {
    const entry = this.armed.get(dispatchId)
    if (!entry || entry.owner !== owner) {
      return
    }
    const db = this.deps.getDb()
    const dispatch = db?.getDispatchContextById(dispatchId)
    const presence = db ? readWorkerPresence(db, dispatchId) : null
    if (
      !this.config.enabled ||
      this.suppressed.has(dispatchId) ||
      !db ||
      !isDispatchOpen(dispatch) ||
      db.isWorkerStopRequested(dispatchId) ||
      presence?.presence !== 'resting' ||
      presence.generation !== entry.generation
    ) {
      this.armed.delete(dispatchId)
      return
    }
    const now = this.deps.now()
    const due = entry.idleSince + this.cumulativeDelayThrough(entry.reminderNumber)
    if (due > now) {
      this.schedule(
        dispatchId,
        entry.generation,
        entry.from,
        entry.idleSince,
        entry.lastOutput,
        entry.reminderNumber,
        due
      )
      return
    }
    if (
      countSentReminders(db, dispatchId, entry.generation, this.config.maxReminders) >=
      this.config.maxReminders
    ) {
      this.armed.delete(dispatchId)
      return
    }
    const id = idleReminderId(dispatchId, entry.generation, entry.reminderNumber)
    const sent = sendIdleReminder(
      db,
      dispatch,
      {
        id,
        from: entry.from,
        idleDurationMs: Math.max(0, now - entry.idleSince),
        reminderNumber: entry.reminderNumber,
        maxReminders: this.config.maxReminders,
        lastOutput: entry.lastOutput
      },
      this.deps
    )
    if (this.armed.get(dispatchId)?.owner !== owner) {
      return
    }
    const nextNumber = entry.reminderNumber + 1
    if (sent && nextNumber <= this.config.maxReminders) {
      this.schedule(
        dispatchId,
        entry.generation,
        entry.from,
        entry.idleSince,
        entry.lastOutput,
        nextNumber,
        now + intervalForReminder(this.config, nextNumber)
      )
    } else {
      this.armed.delete(dispatchId)
    }
  }
}
