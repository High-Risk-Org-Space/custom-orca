import { backgroundWaitReportDeps } from './worker-background-wait-rows'
import {
  ChatWorkerUsageLimitStalls,
  type UsageLimitStallTimers
} from './chat-worker-usage-limit-stall'
import { IdleDispatchMonitor, type IdleDispatchMonitorTimers } from './idle-dispatch-monitor'
import type { WorkerTurnStopReportDeps } from './worker-turn-stop-report'

/** The report deps this host adds: background waits read from its status rows, and its timers for
 *  held workers' usage-limit stalls and idle-dispatch reminders. */
export function hostWorkerTurnStopDeps(
  deps: () => WorkerTurnStopReportDeps
): Pick<
  WorkerTurnStopReportDeps,
  | 'chatWaitsOnBackground'
  | 'backgroundStopRequestedSince'
  | 'usageLimitStall'
  | 'idleDispatchMonitor'
> {
  return {
    ...backgroundWaitReportDeps(),
    usageLimitStall: usageLimitStallTimers(deps),
    idleDispatchMonitor: idleDispatchMonitorTimers(deps)
  }
}

function unrefTimer(run: () => unknown, delayMs: number): { cancel: () => void } {
  const timer = setTimeout(run, delayMs)
  timer.unref?.()
  return { cancel: () => clearTimeout(timer) }
}

/** This process's stall timers; `deps` is read once, at the first arm. */
export function usageLimitStallTimers(deps: () => WorkerTurnStopReportDeps): UsageLimitStallTimers {
  const startedAt = Date.now()
  let stalls: ChatWorkerUsageLimitStalls | undefined
  const get = () =>
    (stalls ??= new ChatWorkerUsageLimitStalls({
      ...deps(),
      setTimer: unrefTimer,
      now: Date.now,
      startedAt
    }))
  return {
    arm: (dispatchId) => get().arm(dispatchId),
    reported: (dispatchId, facts) => {
      if (facts?.orcaContinues === true) {
        get().arm(dispatchId)
      }
    },
    release: (dispatchId) => stalls?.release(dispatchId),
    retire: (dispatchId) => stalls?.retire(dispatchId),
    rescanLater: () => get().rescanLater(),
    dispose: () => stalls?.dispose()
  }
}

/** This process's idle-dispatch monitor timers; `deps` is read once, at the first arm. */
export function idleDispatchMonitorTimers(
  deps: () => WorkerTurnStopReportDeps
): IdleDispatchMonitorTimers {
  let monitor: IdleDispatchMonitor | undefined
  const get = () =>
    (monitor ??= new IdleDispatchMonitor({
      ...deps(),
      setTimer: unrefTimer,
      now: Date.now
    }))
  return {
    noteIdle: (dispatchId, info) => get().noteIdle(dispatchId, info),
    arm: (dispatchId) => get().arm(dispatchId),
    release: (dispatchId) => monitor?.release(dispatchId),
    suppress: (dispatchId) => get().suppress(dispatchId),
    unsuppress: (dispatchId) => monitor?.unsuppress(dispatchId),
    dispose: () => monitor?.dispose()
  }
}
