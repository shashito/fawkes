/**
 * What the daemon's status allows a client to do. `pending` stays set while a switch is rolled back or its restore
 * failed, so only `step` says whether a confirm can still happen, and `actions` names every command the daemon would
 * accept right now. Browser-safe.
 */
import { diskText, lowDisk } from './facts.ts'
import type { Status } from './types.ts'

/** The switch that awaits its confirm. An older daemon sends no `step`, and its `pending` does. */
export function awaitingConfirm(status: Status | undefined) {
  return status?.pending && (!status.step || status.step === 'pending') ? status.pending : null
}

/** Whether the app waits for `rollback` to retry a failed storage restore. */
export const restoreFailed = (status: Status | undefined) => !!status?.pending && status.step === 'restore_failed'

/** Plain words for a switch that is being rolled back or whose restore failed; nothing otherwise. */
export function rollbackNote(status: Status | undefined) {
  const { pending, step } = status ?? {}
  if (!pending) return undefined
  if (step === 'rolling_back') return `${pending.generation} is being rolled back to ${pending.previous ?? 'nothing'}`
  if (step === 'restore_failed')
    return `${pending.generation}'s storage could not be restored and the app is stopped; rolling back retries it`
  return undefined
}

/**
 * Why the daemon is older than this extension expects, or nothing. Every daemon that reports `version` also sends what
 * the extension reads: `step`, `actions`, the event fields and `rollback_cause`.
 */
export function outdated(status: Status | undefined) {
  if (!status || (status.version && status.actions)) return undefined
  return 'The Fawkes daemon is older than this extension expects: its status has no version. Upgrade Fawkes and restart its daemon (a pending switch rolls back); until then this generation still confirms itself, but upgrades are off'
}

/**
 * Whether a switch is under way: `busy` names it (`switch g3`) from its start, and `step` from when its intent is
 * saved. The switch stops the live app's process group, an `upgrade` run from here with it.
 */
export const switching = (status: Status | undefined) =>
  status?.step === 'switching' || !!status?.busy?.startsWith('switch ')

/** A transaction's steps as the `projectProgress` action counts them (`stage → test → switch → confirm`). */
const PROGRESS: Partial<Record<string, { label: string; index: number }>> = {
  switching: { label: 'switch', index: 2 },
  pending: { label: 'confirm', index: 3 },
  rolling_back: { label: 'rollback', index: 3 },
  restore_failed: { label: 'restore failed', index: 3 },
}

/**
 * Where the transaction is, for Ultimate's `status` extension (`projectProgress`), or null outside one. Only the typed
 * `step` counts: `busy` is a sentence for people, and a step this extension does not know shows nothing.
 */
export function progress(status: Status | undefined): { label: string; index: number; total: number } | null {
  const step = status?.step ? PROGRESS[status.step] : undefined
  return step ? { ...step, total: 4 } : null
}

/** Whether the daemon accepts `command` (`rollback`, `confirm g3`) right now, from `status.actions`. */
export const allows = (status: Status | undefined, command: string) => !!status?.actions?.includes(command)

/**
 * The low disk while it is what refuses a stage: under `min_free` the daemon drops `stage` from `actions`. `low` also
 * covers a warning band above `min_free`, where a stage is still taken; nothing there.
 */
export function diskRefusal(status: Status | undefined) {
  const disk = lowDisk(status)
  return disk && disk.free < disk.min_free && !allows(status, 'stage') ? disk : undefined
}

/**
 * Why `fawkes upgrade` cannot run now, or nothing. `actions` lists `stage` while a switch is pending, but that switch
 * refuses the next one, so an upgrade would stage and test only to be refused at its end.
 */
export function upgradeRefusal(status: Status | undefined) {
  if (!status) return 'The Fawkes daemon has not answered yet'
  const old = outdated(status)
  if (old) return old
  if (status.pending) return rollbackNote(status) ?? `${status.pending.generation} still awaits its confirm`
  if (status.step === 'switching') return 'A switch is under way'
  if (!allows(status, 'stage')) {
    if (status.busy) return `Fawkes is busy: ${status.busy}`
    const disk = diskRefusal(status)
    return disk ? `The disk is low (${diskText(disk)}): free disk space first` : 'Fawkes does not take a stage now'
  }
  return undefined
}
