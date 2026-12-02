/**
 * What the status line shows: a low disk shows when nothing more urgent does, and never hides a pending confirm, a
 * rollback, a failed upgrade or new commits (whose label shows the disk beside them).
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { itemOf } from './item.ts'
import { diskRefusal, upgradeRefusal } from './step.ts'
import type { FawkesState, Status } from './types.ts'

type Supervised = Extract<FawkesState, { supervised: true }>

const low = { free: 9.2e9, total: 245e9, low: true, min_free: 10e9 }

const status = (more: Partial<Status> = {}) =>
  ({ name: 'u', permanent: 'g6', current: 'g6', pending: null, step: null, busy: null, version: '0.4.0', actions: [], ...more }) as Status

const state = (more: Partial<Supervised> = {}): Supervised => ({
  supervised: true,
  generation: 'g6',
  connected: true,
  generations: [],
  events: [],
  status: status({ disk: low }),
  ...more,
})

test('a low disk shows in the status line, below whatever is more urgent', () => {
  assert.equal(itemOf(state()), 'disk_low')
  assert.equal(itemOf(state({ status: status({ disk: { ...low, low: false } }) })), 'current')
  assert.equal(itemOf(state({ status: status() })), 'current')
  // New commits keep the item whether or not the disk refuses the upgrade; the label adds the disk beside them.
  const behind = { ref: 'origin/main', count: 2, commits: [], checkedAt: 0 }
  assert.equal(itemOf(state({ behind })), 'behind')
  assert.equal(itemOf(state({ behind, status: status({ disk: { ...low, free: 11.4e9 }, actions: ['stage'] }) })), 'behind')
  assert.equal(itemOf(state({ behind: { ...behind, count: 0 } })), 'disk_low')

  const pending = { generation: 'g7', previous: 'g6', deadline: 'd' }
  assert.equal(itemOf(state({ status: status({ disk: low, pending, step: 'pending' }) })), 'pending')
  assert.equal(itemOf(state({ status: status({ disk: low, pending, step: 'rolling_back' }) })), 'rolling_back')
  assert.equal(itemOf(state({ status: status({ disk: low, pending, step: 'restore_failed' }) })), 'restore_failed')
  assert.equal(itemOf(state({ status: status({ disk: low, busy: 'stage origin/main' }) })), 'upgrading')
  assert.equal(itemOf(state({ connected: false })), 'disconnected')
  assert.equal(
    itemOf(state({ upgrade: { ref: 'origin/main', state: 'failed', since: 0, at: Date.now() } })),
    'failed',
  )
})

test('without a stage, a low disk is why an upgrade is refused', () => {
  assert.match(upgradeRefusal(status({ disk: low }))!, /^The disk is low \(9\.2 GB free of 245\.0 GB\)/)
  assert.equal(upgradeRefusal(status({ disk: low, actions: ['stage'] })), undefined)
})

test('the disk refuses a stage only under min_free, and only while the daemon drops stage', () => {
  assert.equal(diskRefusal(status({ disk: low })), low)
  // The warning band: low, but above min_free, and stage still taken.
  const band = { ...low, free: 11.4e9 }
  assert.equal(diskRefusal(status({ disk: band, actions: ['stage'] })), undefined)
  // Without stage for another reason (a step under way), the disk is not the cause.
  assert.equal(diskRefusal(status({ disk: band })), undefined)
  assert.equal(upgradeRefusal(status({ disk: band })), 'Fawkes does not take a stage now')
  // The daemon's own measurement may lag ours: while it still takes stage, nothing is refused.
  assert.equal(diskRefusal(status({ disk: low, actions: ['stage'] })), undefined)
  assert.equal(diskRefusal(status()), undefined)
})
