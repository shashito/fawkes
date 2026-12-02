/**
 * What both web facets show, from the state alone: the item's words and colour, the popover's rows and which buttons it
 * offers. The facets only lay this out, so a test here covers React and Solid at once.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { itemOf } from './item.ts'
import type { FawkesState, Generation, Status } from './types.ts'
import {
  countdown,
  generationRows,
  itemLabel,
  itemTone,
  popupOf,
  refreshEvery,
  setupLabel,
  upgradeLine,
} from './view.ts'

type Supervised = Extract<FawkesState, { supervised: true }>

const status = (more: Partial<Status> = {}) =>
  ({
    name: 'fawkes',
    permanent: 'g6',
    current: 'g6',
    pending: null,
    step: null,
    busy: null,
    version: '0.1.9',
    actions: ['stage', 'rollback'],
    ...more,
  }) as Status

const generation = (id: string, more: Partial<Generation> = {}) =>
  ({ id, commit: `${id}0123456789abcdef`, state: 'retired', test: null, rollback_reason: null, ...more }) as Generation

const state = (more: Partial<Supervised> = {}): Supervised => ({
  supervised: true,
  generation: 'g6',
  connected: true,
  generations: [],
  events: [],
  status: status(),
  ...more,
})

const label = (from: Supervised, now = 0) => itemLabel(from, itemOf(from), now)

test('a current generation is quiet and names itself, and a newer Fawkes beside it on a wide screen', () => {
  const current = state()
  assert.equal(itemOf(current), 'current')
  assert.equal(itemTone('current'), 'muted')
  assert.deepEqual(label(current), { icon: 'check', text: 'g6', wide: undefined })
  const release = { latest: 'v0.2.0', installed: '0.1.9', command: 'curl', reexec: 'fawkes reexec --all', checkedAt: 1 }
  assert.equal(label(state({ release })).wide, '· fawkes 0.2.0')
})

test('a pending confirm, a lost daemon and a step under way say so in their colours', () => {

  const deadline = new Date(100_000).toISOString()
  const confirming = state({
    generation: 'g7',
    status: status({ pending: { generation: 'g7', previous: 'g6', deadline }, step: 'pending' }),
  })
  assert.deepEqual(label(confirming, 0), { icon: 'timer', text: 'confirming 01:40' })
  assert.equal(itemTone('pending'), 'warning')
  // Seen from the old generation, the pending one is named.
  assert.equal(label({ ...confirming, generation: 'g6' }, 0).text, 'g7 01:40')

  assert.equal(itemTone('disconnected'), 'error')
  assert.deepEqual(label(state({ connected: false })), { icon: 'alert', text: 'fawkes' })
  assert.deepEqual(label(state({ status: status({ busy: 'test g7' }) })), { icon: 'loader', text: 'test g7' })
  assert.equal(itemTone('upgrading'), 'brand')
})

test('the setup item says whether init.ts has run', () => {
  assert.equal(setupLabel(false).wide, ' · set up')
  assert.equal(setupLabel(true).wide, ' · ready')
})

test('the countdown never goes below zero', () => {
  assert.equal(countdown(new Date(61_000).toISOString(), 0), '01:01')
  assert.equal(countdown(new Date(0).toISOString(), 5_000), '00:00')
})

test('state is read every 2 s while something moves, else every 30 s', () => {
  assert.equal(refreshEvery(undefined), 30_000)
  assert.equal(refreshEvery({ supervised: false, setup: true, ready: false }), 30_000)
  assert.equal(refreshEvery(state()), 30_000)
  assert.equal(refreshEvery(state({ status: status({ busy: 'stage origin/main' }) })), 2000)
  assert.equal(refreshEvery(state({ upgrade: { ref: 'origin/main', state: 'fetching', since: 0, at: 0 } })), 2000)
})

test('the popover offers only what the daemon accepts', () => {
  const pending = { generation: 'g7', previous: 'g6', deadline: new Date(60_000).toISOString() }
  const waiting = popupOf(
    state({
      generation: 'g7',
      status: status({ pending, step: 'pending', actions: ['confirm g7', 'rollback'] }),
      behind: { ref: 'origin/main', count: 2, commits: [], checkedAt: 0 },
      confirming: { state: 'checking', detail: 'server facets failed to load: update' },
    }),
  )
  assert.equal(waiting.canConfirm, true)
  assert.equal(waiting.canRollback, true)
  assert.equal(waiting.canCheck, false)
  assert.equal(waiting.canUpgrade, false)
  // A pending switch hides what the ref brings and how the last switch ended.
  assert.equal(waiting.behind, undefined)
  assert.equal(waiting.pending?.checking, 'Confirms itself once its checks pass; server facets failed to load: update.')

  const behind = popupOf(state({ behind: { ref: 'origin/main', count: 2, commits: [], checkedAt: 5, fetchedAt: 4 } }))
  assert.equal(behind.canUpgrade, true)
  assert.equal(behind.canConfirm, false)
  assert.deepEqual(behind.freshness, { verb: 'fetched', at: 4 })
  assert.equal(behind.header, 'fawkes · running g6 · daemon 0.1.9')

})

// ------------------------------------------------ the disk beside new commits

const commits = { ref: 'origin/main', count: 3, commits: [{ sha: 'abcdef0', subject: 'x' }], checkedAt: 0 }
/** Low, in the warning band above min_free: the daemon still takes a stage. */
const band = { free: 11.4e9, total: 245e9, low: true, min_free: 10e9 }
/** Under min_free: the daemon drops stage from its actions. */
const under = { free: 9.2e9, total: 245e9, low: true, min_free: 10e9 }

test('normal: the current generation, no disk row and nothing to refuse', () => {
  const current = state({ behind: { ...commits, count: 0, commits: [] } })
  assert.deepEqual(label(current), { icon: 'check', text: 'g6', wide: undefined })
  const view = popupOf(current)
  assert.equal(view.disk, undefined)
  assert.equal(view.noUpgrade, undefined)
  assert.equal(view.canUpgrade, false)

  const behind = state({ behind: commits })
  assert.deepEqual(label(behind), { icon: 'down', text: '3 new', wide: ' · upgrade', aside: undefined })
  assert.equal(itemTone(itemOf(behind)), 'brand')
  assert.equal(popupOf(behind).canUpgrade, true)
})

test('new commits and a disk in its warning band: both shown, and Upgrade offered', () => {
  const both = state({ status: status({ disk: band }), behind: commits })
  assert.deepEqual(label(both), {
    icon: 'down',
    text: '3 new',
    wide: ' · upgrade',
    aside: { icon: 'alert', text: 'disk low', wide: ' · 11.4 GB free', tone: 'warning' },
  })
  assert.equal(itemTone(itemOf(both)), 'brand')
  const view = popupOf(both)
  assert.equal(view.canUpgrade, true)
  assert.equal(view.noUpgrade, undefined)
  assert.equal(
    view.disk,
    "Disk low: 11.4 GB free of 245.0 GB. Upgrades still run; under 10.0 GB (the manifest's min_free) they are refused.",
  )
})

test('new commits and a disk under min_free: Upgrade gone, and the popover says why', () => {
  const refused = state({ status: status({ disk: under, actions: ['rollback'] }), behind: commits })
  assert.deepEqual(label(refused), {
    icon: 'down',
    text: '3 new',
    wide: undefined,
    aside: { icon: 'alert', text: 'disk low', wide: ' · upgrades refused', tone: 'warning' },
  })
  const view = popupOf(refused)
  assert.equal(view.canUpgrade, false)
  assert.equal(view.noUpgrade, 'No upgrade until 10.0 GB is free.')
  assert.equal(
    view.disk,
    "Disk low: 9.2 GB free of 245.0 GB, under the manifest's min_free of 10.0 GB. Upgrades are refused until you free disk space.",
  )
})

test('a low disk with nothing new: the disk alone, in the warning colour', () => {
  for (const [disk, actions] of [
    [band, ['stage', 'rollback']],
    [under, ['rollback']],
  ] as const) {
    const low = state({ status: status({ disk, actions: [...actions] }), behind: { ...commits, count: 0, commits: [] } })
    assert.equal(itemOf(low), 'disk_low')
    assert.equal(itemTone('disk_low'), 'warning')
    assert.deepEqual(label(low), { icon: 'alert', text: 'disk low', wide: ` · ${disk === band ? '11.4' : '9.2'} GB free` })
    assert.equal(popupOf(low).noUpgrade, undefined)
  }
})

test('a rolled-back commit the ref still points at is named as a retry', () => {
  const rolled = generation('g7', {
    state: 'rolled_back',
    commit: 'abcdef0123',
    switched_at: '2026-11-18T10:00:00Z',
    rolled_back_at: new Date().toISOString(),
    rollback_cause: 'deadline',
  })
  const view = popupOf(
    state({
      generations: [generation('g6', { state: 'permanent' }), rolled],
      behind: { ref: 'origin/main', count: 1, commits: [{ sha: 'abcdef0', subject: 'x' }], checkedAt: 0 },
    }),
  )
  assert.equal(view.retry, 'That is the commit g7 rolled back from; an upgrade builds it again.')
  assert.equal(view.lastSwitch?.text, 'g7 rolled back: missed its confirm deadline')
})

test('generation rows: newest first, with the cause of a rollback or the test time', () => {
  const rows = generationRows(
    state({
      generations: [
        generation('g5', { state: 'retired', test: { seconds: 12.34 } as Generation['test'] }),
        generation('g6', { state: 'permanent' }),
        generation('g7', { state: 'rolled_back', rollback_cause: 'unhealthy', rollback_reason: 'health check failed' }),
      ],
    }),
  )
  assert.deepEqual(
    rows.map((row) => [row.id, row.state, row.tone, row.note, row.running]),
    [
      ['g7', 'rolled back', 'error', 'failed its health check', false],
      ['g6', 'permanent', 'success', 'this one', true],
      ['g5', 'retired', 'muted', 'test 12.3s', false],
    ],
  )
  assert.equal(rows[0].title, 'health check failed')
  assert.equal(rows[0].short, 'g7012345')
})

test('an upgrade line names its step, or where it failed', () => {
  assert.equal(upgradeLine(state()), undefined)
  const failed = upgradeLine(
    state({
      upgrade: {
        ref: 'origin/main',
        state: 'failed',
        since: 0,
        at: 0,
        error: { code: 'test_failed', message: 'health check failed', step: 'test', log: '/tmp/log' },
      },
    }),
  )
  assert.deepEqual(failed, {
    ref: 'origin/main',
    failed: true,
    text: 'failed at its test step',
    progress: undefined,
    error: 'test_failed: health check failed',
    log: '/tmp/log',
  })
  const progress = { seq: 3, at: '', kind: 'progress', generation: null, message: 'installing' }
  const running = upgradeLine(
    state({
      status: status({ busy: 'stage origin/main' }),
      events: [progress],
      upgrade: { ref: 'origin/main', state: 'running', since: 2, at: 0 },
    }),
  )
  assert.equal(running?.text, 'stage origin/main')
  assert.equal(running?.progress, 'installing')
})
