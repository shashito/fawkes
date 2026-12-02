/**
 * What the status-line item and its popover say and offer, decided from the `state` action alone. Two web facets lay it
 * out: `web.tsx` (React, for an Ultimate before 99960bb3) and `web.solid.tsx` (Solid, from 99960bb3), so the words and
 * the rules live here once. Browser-safe and free of any UI library, so a test can read it.
 */
import { causeText, diskText, gigabytes, lastSwitched, lowDisk, outcomeText, rollbackEvent, storageText } from './facts.ts'
import { itemOf, lastOutcome, running } from './item.ts'
import { releaseNote } from './release.ts'
import { allows, awaitingConfirm, diskRefusal, outdated, restoreFailed, rollbackNote, upgradeRefusal } from './step.ts'
import type { FawkesEvent, FawkesState, Generation } from './types.ts'

export type Supervised = Extract<FawkesState, { supervised: true }>
export type Item = ReturnType<typeof itemOf>

/** A colour of the theme, which each facet maps to its classes. */
export type Tone = 'muted' | 'foreground' | 'brand' | 'success' | 'warning' | 'error'

/** The icon beside a label, which each facet maps to its icon library. */
export type Icon = 'check' | 'alert' | 'timer' | 'loader' | 'down' | 'wrench'

/** An icon and words; `wide` is the part a narrow screen hides. */
export type Part = { icon: Icon; text: string; wide?: string }

/** What an item says, and beside it a second part in its own colour: a low disk beside new commits. */
export type Label = Part & { aside?: Part & { tone: Tone } }

/** The time left until `deadline`, as `mm:ss`. */
export const countdown = (deadline: string, now: number) => {
  const left = Math.max(0, Math.round((Date.parse(deadline) - now) / 1000))
  return `${String(Math.floor(left / 60)).padStart(2, '0')}:${String(left % 60).padStart(2, '0')}`
}

/** A time the daemon sent, as the user's clock shows it. */
export const clock = (iso: string) => new Date(iso).toLocaleTimeString()

/** How often to read `state` again: every 2 s while a switch, a step or an upgrade moves, else every 30 s. */
export const refreshEvery = (state: FawkesState | undefined) =>
  state?.supervised && (state.status?.pending || state.status?.busy || running(state.upgrade)) ? 2000 : 30_000

// ------------------------------------------------ the item

const errors: Item[] = ['failed', 'rolled_back', 'restore_failed', 'disconnected']
const warnings: Item[] = ['pending', 'outdated', 'disk_low']

/** Quiet while the generation is current, red when something failed, the warning colour when it needs the user. */
export const itemTone = (item: Item): Tone =>
  item === 'current' ? 'muted' : errors.includes(item) ? 'error' : warnings.includes(item) ? 'warning' : 'brand'

/** What the item says, for `item` (`itemOf(state)`) at `now`. */
export function itemLabel(state: Supervised, item: Item, now: number): Label {
  const { status } = state
  switch (item) {
    case 'disconnected':
      return { icon: 'alert', text: 'fawkes' }
    case 'pending': {
      const pending = awaitingConfirm(status)!
      const who = pending.generation === state.generation ? 'confirming' : pending.generation
      return { icon: 'timer', text: `${who} ${countdown(pending.deadline, now)}` }
    }
    case 'rolling_back':
      return { icon: 'loader', text: `rolling back ${status!.pending!.generation}` }
    case 'restore_failed':
      return { icon: 'alert', text: 'restore failed' }
    case 'outdated':
      return { icon: 'alert', text: 'fawkes too old' }
    case 'upgrading':
      return { icon: 'loader', text: state.upgrade?.state === 'fetching' ? 'fetching' : (status?.busy ?? 'upgrading') }
    case 'failed':
      return { icon: 'alert', text: 'upgrade failed' }
    case 'rolled_back':
      return { icon: 'alert', text: `${lastSwitched(state.generations)!.id} rolled back` }
    case 'disk_low':
      return { icon: 'alert', text: 'disk low', wide: ` · ${gigabytes(status!.disk!.free)} free` }
    case 'behind': {
      // New commits keep the item, and a low disk goes beside them: in its warning band an upgrade still runs, under
      // min_free the daemon refuses it, and the item no longer offers one.
      const disk = lowDisk(status)
      const refused = !!diskRefusal(status)
      return {
        icon: 'down',
        text: `${state.behind!.count} new`,
        wide: refused ? undefined : ' · upgrade',
        aside: disk && {
          icon: 'alert',
          text: 'disk low',
          wide: refused ? ' · upgrades refused' : ` · ${gigabytes(disk.free)} free`,
          tone: 'warning',
        },
      }
    }
    case 'current': {
      const release = releaseNote(state.release, status)
      return { icon: 'check', text: state.generation, wide: release && `· fawkes ${release.version}` }
    }
  }
}

/**
 * The item of a host not under Fawkes, muted like a current generation: it offers to be set up, and once `init.ts` has
 * run, says it is ready for the steps left, which its card lists (`setupSteps` in `init.ts`).
 */
export const setupLabel = (ready: boolean): Label & { title: string } => ({
  icon: 'wrench',
  text: 'fawkes',
  wide: ` · ${ready ? 'ready' : 'set up'}`,
  title: ready
    ? 'Set up for Fawkes: finish in a terminal with the steps on this card'
    : 'Run this Ultimate under the Fawkes supervisor',
})

// ------------------------------------------------ the popover

const generationTones: Partial<Record<Generation['state'], Tone>> = {
  permanent: 'success',
  current: 'brand',
  rolled_back: 'error',
  test_failed: 'error',
  tested: 'foreground',
}

/** The newest five generations, newest first, each with its state and a note: the cause of a rollback, or its test. */
export function generationRows(state: Supervised) {
  return state.generations
    .slice(-5)
    .reverse()
    .map((generation) => {
      const note =
        generation.state === 'rolled_back'
          ? causeText(generation.rollback_cause, generation.rollback_reason)
          : generation.id === state.generation
            ? 'this one'
            : generation.test
              ? `test ${generation.test.seconds.toFixed(1)}s`
              : ''
      return {
        id: generation.id,
        running: generation.id === state.generation,
        commit: generation.commit,
        short: generation.commit.slice(0, 8),
        state: generation.state.replace('_', ' '),
        tone: generationTones[generation.state] ?? 'muted',
        note,
        title: generation.rollback_reason ?? note,
      }
    })
}

/** The upgrade this process started: the step `fawkes upgrade` is on (the daemon's `busy`), or how it ended. */
export function upgradeLine(state: Supervised) {
  const { upgrade, status } = state
  if (!upgrade) return undefined
  const { error, result } = upgrade
  const failed = upgrade.state === 'failed'
  const text = failed
    ? `failed${error?.step ? ` at its ${error.step} step` : ''}`
    : upgrade.state === 'switched'
      ? `switched to ${result?.generation}${result?.existing ? ' (already built)' : ''}`
      : upgrade.state === 'fetching'
        ? 'fetching'
        : (status?.busy ?? 'starting')
  const progress = running(upgrade)
    ? state.events.findLast((event) => event.kind === 'progress' && event.seq > upgrade.since)?.message
    : undefined
  return {
    ref: upgrade.ref,
    failed,
    text,
    progress,
    error: error && `${error.code ? `${error.code}: ` : ''}${error.message}`,
    log: error?.log,
  }
}

/** How the latest switch ended, when it rolled back: its cause in words, where it went, what became of the storage. */
export function lastSwitchLine(state: Supervised) {
  const last = lastOutcome(state)
  if (!last || last.decided.state === 'permanent') return undefined
  const event = rollbackEvent(state.events, last.target.id)
  const details = [
    event?.to && `back to ${event.to}`,
    event?.storage && storageText(event.storage),
    last.target.rolled_back_at && clock(last.target.rolled_back_at),
  ].filter((detail): detail is string => !!detail)
  return { text: outcomeText(last.decided), details }
}

/** The latest events that changed something, newest first. */
export const recentEvents = (state: Supervised): FawkesEvent[] =>
  state.events.filter((event) => event.kind !== 'progress').slice(-4).reverse()

/** Everything the popover shows above its generations, and which buttons it offers. */
export function popupOf(state: Supervised) {
  const { status, upgrade, behind, confirming } = state
  const pending = awaitingConfirm(status)
  const rollback = rollbackNote(status)
  const old = outdated(status)
  const disk = lowDisk(status)
  const refused = diskRefusal(status)
  // The ref still points at the commit the latest switch rolled back from (`behind` has short shas, newest first).
  const last = lastOutcome(state)
  const head = behind?.commits[0]?.sha
  const retry = last?.decided.state === 'rolled_back' && head && last.target.commit.startsWith(head) ? last : undefined
  return {
    header: [
      `${status?.name ?? 'ultimate'} · running ${state.generation}`,
      status?.permanent && status.permanent !== state.generation && ` · permanent ${status.permanent}`,
      status?.version && ` · daemon ${status.version}`,
    ]
      .filter(Boolean)
      .join(''),
    disconnected: state.connected ? undefined : `The Fawkes daemon does not answer${state.error ? `: ${state.error}` : ''}. Retrying.`,
    outdated: old ? `${old}.` : undefined,
    // In the warning band an upgrade still runs; only under min_free does the daemon refuse it.
    disk: refused
      ? `Disk low: ${diskText(refused)}, under the manifest's min_free of ${gigabytes(refused.min_free)}. Upgrades are refused until you free disk space.`
      : disk &&
        `Disk low: ${diskText(disk)}. Upgrades still run; under ${gigabytes(disk.min_free)} (the manifest's min_free) they are refused.`,
    rollback: rollback ? { text: `${rollback}.`, failed: restoreFailed(status) } : undefined,
    pending: pending && {
      ...pending,
      checking:
        pending.generation === state.generation && confirming?.state === 'checking'
          ? `Confirms itself once its checks pass${confirming.detail ? `; ${confirming.detail}` : ''}.`
          : undefined,
      refused: confirming?.state === 'refused' ? confirming.reason : undefined,
    },
    lastSwitch: pending || rollback ? undefined : lastSwitchLine(state),
    upgrade: upgradeLine(state),
    behind: pending ? undefined : behind,
    retry: retry && `That is the commit ${retry.target.id} rolled back from; an upgrade builds it again.`,
    // Said under the commits, where the Upgrade button would be.
    noUpgrade:
      !pending && behind?.count && refused ? `No upgrade until ${gigabytes(refused.min_free)} is free.` : undefined,
    // Only what the daemon would accept right now (`status.actions`). An older daemon sends no actions: its pending
    // switch keeps both ways out, as the server actions accept them.
    canCheck: !pending,
    canConfirm: !!pending && (old ? true : allows(status, `confirm ${pending.generation}`)),
    canRollback: old ? !!pending || restoreFailed(status) : allows(status, 'rollback'),
    canUpgrade: !!behind?.count && !running(upgrade) && !upgradeRefusal(status),
    // The comparison runs every minute; when the clone was last fetched is what says how fresh it is.
    freshness: behind?.fetchedAt
      ? { verb: 'fetched', at: behind.fetchedAt }
      : behind
        ? { verb: 'checked', at: behind.checkedAt }
        : undefined,
  }
}

/** `<ref> has 3 commits this generation lacks`. */
export const behindText = (behind: NonNullable<Supervised['behind']>) =>
  `${behind.ref} has ${behind.count} ${behind.count === 1 ? 'commit' : 'commits'} this generation lacks`
