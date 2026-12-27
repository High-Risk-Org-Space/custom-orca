import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createOrcaSessionId,
  formatOrcaSessionAddress
} from '../../../../../shared/agent-session/identity/orca-session-address'
import { OrchestrationDb } from '../../db/orchestration-db'
import '../../db/contract-constants'
import '../../db/messages/mailbox-routing-page'
import '../../db/dispatch-row-writer'
import '../../db/attempt-outcome-projection'
import {
  IDLE_DISPATCH_REMINDER_SUBJECT,
  IdleDispatchMonitor,
  formatIdleDuration,
  resolveIdleDispatchMonitorConfig
} from './idle-dispatch-monitor'
import { observeWorker } from './worker-presence-report'

const WORKER_SESSION = createOrcaSessionId(() => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
const COORDINATOR_SESSION = createOrcaSessionId(() => 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
const WORKER_ADDRESS = formatOrcaSessionAddress(WORKER_SESSION)
const COORDINATOR_ADDRESS = formatOrcaSessionAddress(COORDINATOR_SESSION)

const INTERVAL_MS = 20 * 60_000

type ScheduledTimer = { at: number; run: () => void; cancelled: boolean }

describe('IdleDispatchMonitor', () => {
  let db: OrchestrationDb
  let runId: string
  let taskId: string
  let dispatchId: string
  let now: number
  let timers: ScheduledTimer[]
  let notifications: { handle: string; type: string; id?: string }[]

  beforeEach(() => {
    now = Date.UTC(2026, 11, 27, 1, 0, 0)
    timers = []
    notifications = []
    db = new OrchestrationDb(':memory:')
    const run = db.createRun({
      objective: 'test idle dispatch reminders',
      coordinatorHandle: COORDINATOR_ADDRESS,
      coordinatorPaneKey: null,
      coordinatorOrcaSessionId: COORDINATOR_SESSION
    })
    runId = run.id
    taskId = db.createTask({ spec: 'run CI check and report back', runId }).id
    dispatchId = db.createDispatchContext({
      taskId,
      assigneeHandle: WORKER_ADDRESS,
      creator: {
        kind: 'session',
        orcaSessionId: COORDINATOR_SESSION
      },
      maxDepth: Number.MAX_SAFE_INTEGER
    }).id
  })

  afterEach(() => {
    db.close()
  })

  function setTimer(run: () => void, delayMs: number) {
    const entry: ScheduledTimer = { at: now + delayMs, run, cancelled: false }
    timers.push(entry)
    return {
      cancel: () => {
        entry.cancelled = true
      }
    }
  }

  function advanceBy(ms: number): void {
    const target = now + ms
    while (true) {
      const next = timers
        .filter((t) => !t.cancelled && t.at <= target)
        .sort((a, b) => a.at - b.at)[0]
      if (!next) {
        break
      }
      now = next.at
      next.cancelled = true
      next.run()
    }
    now = target
  }

  function createMonitor(overrides?: {
    enabled?: boolean
    intervalMs?: number
    maxReminders?: number
    backoffFactor?: number
    isWaitingForMail?: (mailbox: string) => boolean
  }) {
    return new IdleDispatchMonitor({
      getDb: () => db,
      isWaitingForMail: overrides?.isWaitingForMail ?? (() => false),
      notify: (handle, type, id) => {
        notifications.push({ handle, type, id })
      },
      setTimer,
      now: () => now,
      config: {
        enabled: overrides?.enabled ?? true,
        intervalMs: overrides?.intervalMs ?? INTERVAL_MS,
        maxReminders: overrides?.maxReminders ?? 3,
        backoffFactor: overrides?.backoffFactor ?? 1
      }
    })
  }

  function idleReminders() {
    return db.db
      .prepare(
        `SELECT id, subject, body, payload FROM messages
          WHERE to_handle = ? AND subject = ?
          ORDER BY sequence ASC`
      )
      .all(`run:${runId}`, IDLE_DISPATCH_REMINDER_SUBJECT)
      .map((row) => ({
        id: String(row.id),
        subject: String(row.subject),
        body: String(row.body),
        payload: typeof row.payload === 'string' ? row.payload : null
      }))
  }

  function markResting(
    monitor: IdleDispatchMonitor,
    opts?: { fence?: string; lastOutput?: string; reason?: 'finished' | 'background-wait' }
  ) {
    const dispatch = db.getDispatchContextById(dispatchId)!
    const reason = opts?.reason ?? 'finished'
    observeWorker(
      db,
      { kind: 'local', dispatch },
      {
        presence: 'at-rest',
        fence: opts?.fence ?? `turn:${now}`,
        legacyStopKey: opts?.fence ?? `turn:${now}`,
        rest: {
          from: WORKER_ADDRESS,
          reason,
          lastOutput: opts?.lastOutput ?? 'Waiting for GitHub Actions run to complete.',
          ...(reason === 'background-wait'
            ? { backgroundWait: { since: now, commands: ['gh run watch 12345'] } }
            : {})
        }
      },
      {
        getDb: () => db,
        isWaitingForMail: () => false,
        notify: () => {},
        idleDispatchMonitor: monitor
      }
    )
  }

  it('sends the first idle escalation after the threshold with duration, snippet, and task status', () => {
    const monitor = createMonitor()
    markResting(monitor, { lastOutput: 'Scheduled check for CI run 99.' })

    expect(monitor.size).toBe(1)
    advanceBy(INTERVAL_MS - 1_000)
    expect(idleReminders()).toHaveLength(0)

    advanceBy(1_000)
    const sent = idleReminders()
    expect(sent).toHaveLength(1)
    expect(sent[0].body).toContain('idle for 20m')
    expect(sent[0].body).toContain('Reminder 1/3')
    expect(sent[0].body).toContain('Scheduled check for CI run 99.')
    expect(sent[0].body).toContain('none tracked in Orca state')
    expect(notifications).toHaveLength(1)
    expect(notifications[0].handle).toBe(`run:${runId}`)
  })

  it('respects the quiet period before re-escalating and stops at maxReminders', () => {
    const monitor = createMonitor({ maxReminders: 3 })
    markResting(monitor)

    advanceBy(INTERVAL_MS)
    expect(idleReminders()).toHaveLength(1)

    // Quiet period: no reminder before the next full interval elapses.
    advanceBy(INTERVAL_MS - 1)
    expect(idleReminders()).toHaveLength(1)

    advanceBy(1)
    expect(idleReminders()).toHaveLength(2)
    expect(idleReminders()[1].body).toContain('Reminder 2/3')
    expect(idleReminders()[1].body).toContain('idle for 40m')

    advanceBy(INTERVAL_MS)
    expect(idleReminders()).toHaveLength(3)
    expect(idleReminders()[2].body).toContain('Reminder 3/3')
    expect(idleReminders()[2].body).toContain('final reminder')
    expect(monitor.size).toBe(0)

    // No further reminders past the cap (no infinite loop).
    advanceBy(INTERVAL_MS * 5)
    expect(idleReminders()).toHaveLength(3)
  })

  it('resets timer and reminder count when worker receives new work or runs a tool', () => {
    const monitor = createMonitor({ maxReminders: 2 })
    markResting(monitor, { fence: 'turn:1', lastOutput: 'Turn 1 done' })

    advanceBy(INTERVAL_MS)
    expect(idleReminders()).toHaveLength(1)

    // Worker starts working again (new turn / tool call / mail).
    const dispatch = db.getDispatchContextById(dispatchId)!
    observeWorker(
      db,
      { kind: 'local', dispatch },
      { presence: 'working', newTurn: true },
      {
        getDb: () => db,
        isWaitingForMail: () => false,
        notify: () => {},
        idleDispatchMonitor: monitor
      }
    )
    expect(monitor.size).toBe(0)

    // Advancing far while working emits nothing.
    advanceBy(INTERVAL_MS * 3)
    expect(idleReminders()).toHaveLength(1)

    // Next idle rest starts a fresh reminder count (1/2 again).
    markResting(monitor, { fence: 'turn:2', lastOutput: 'Turn 2 done' })
    advanceBy(INTERVAL_MS)
    const sent = idleReminders()
    expect(sent).toHaveLength(2)
    expect(sent[1].body).toContain('Reminder 1/2')
    expect(sent[1].body).toContain('Turn 2 done')
  })

  it('stops reminders when the dispatch completes (worker_done) or closes', () => {
    const monitor = createMonitor()
    markResting(monitor)
    expect(monitor.size).toBe(1)

    db.completeDispatch(dispatchId, 'done')
    advanceBy(INTERVAL_MS * 3)

    expect(idleReminders()).toHaveLength(0)
    expect(monitor.size).toBe(0)
  })

  it('reports tracked background wait when Orca holds a background-wait rest', () => {
    const monitor = createMonitor()
    markResting(monitor, { reason: 'background-wait', lastOutput: 'Watching CI run.' })

    advanceBy(INTERVAL_MS)
    const sent = idleReminders()
    expect(sent).toHaveLength(1)
    expect(sent[0].body).toContain('Orca tracks a running background wait')
    expect(sent[0].body).toContain('gh run watch 12345')
  })

  it('supports explicit suppression and disabled configuration', () => {
    const disabled = createMonitor({ enabled: false })
    markResting(disabled)
    expect(disabled.size).toBe(0)
    advanceBy(INTERVAL_MS * 3)
    expect(idleReminders()).toHaveLength(0)

    const monitor = createMonitor()
    monitor.suppress(dispatchId)
    markResting(monitor, { fence: 'turn:suppressed' })
    expect(monitor.size).toBe(0)
    advanceBy(INTERVAL_MS * 2)
    expect(idleReminders()).toHaveLength(0)

    monitor.unsuppress(dispatchId)
    markResting(monitor, { fence: 'turn:unsuppressed' })
    expect(monitor.size).toBe(1)
    advanceBy(INTERVAL_MS)
    expect(idleReminders()).toHaveLength(1)
  })

  it('restores reminders across restart without exceeding maxReminders', () => {
    const monitorA = createMonitor({ maxReminders: 2 })
    markResting(monitorA, { lastOutput: 'Before restart.' })
    const idleStartIso = new Date(now).toISOString().replace('T', ' ').slice(0, 19)
    db.db
      .prepare('UPDATE worker_presence SET updated_at = ? WHERE dispatch_id = ?')
      .run(idleStartIso, dispatchId)
    advanceBy(INTERVAL_MS)
    expect(idleReminders()).toHaveLength(1)
    monitorA.dispose()

    // New monitor instance simulating a server restart.
    const monitorB = createMonitor({ maxReminders: 2 })
    monitorB.arm(dispatchId)
    expect(monitorB.size).toBe(1)

    // Advances to reminder #2 (already sent #1 in DB, so does not duplicate #1).
    advanceBy(INTERVAL_MS)
    expect(idleReminders()).toHaveLength(2)
    expect(idleReminders()[1].body).toContain('Reminder 2/2')

    // Re-arming after cap reached does not arm another reminder.
    monitorB.dispose()
    const monitorC = createMonitor({ maxReminders: 2 })
    monitorC.arm(dispatchId)
    expect(monitorC.size).toBe(0)
  })

  it('parses env config and formats idle durations', () => {
    expect(resolveIdleDispatchMonitorConfig({})).toEqual({
      enabled: true,
      intervalMs: 20 * 60_000,
      maxReminders: 3,
      backoffFactor: 1
    })
    expect(resolveIdleDispatchMonitorConfig({ ORCA_IDLE_DISPATCH_MONITOR: 'false' }).enabled).toBe(
      false
    )
    expect(
      resolveIdleDispatchMonitorConfig({ ORCA_IDLE_DISPATCH_REMINDER_MINUTES: '0' }).enabled
    ).toBe(false)
    expect(
      resolveIdleDispatchMonitorConfig({
        ORCA_IDLE_DISPATCH_REMINDER_MINUTES: '15',
        ORCA_IDLE_DISPATCH_MAX_REMINDERS: '4'
      })
    ).toEqual({
      enabled: true,
      intervalMs: 15 * 60_000,
      maxReminders: 4,
      backoffFactor: 1
    })
    expect(formatIdleDuration(45_000)).toBe('45s')
    expect(formatIdleDuration(20 * 60_000)).toBe('20m')
    expect(formatIdleDuration(65 * 60_000)).toBe('1h 05m')
    expect(formatIdleDuration(120 * 60_000)).toBe('2h')
  })
})
