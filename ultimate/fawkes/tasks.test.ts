/**
 * The after-upgrade tasks and autofix: the settings, the claims and locks every host shares, the review watermark on a
 * real repository, the autofix decision, the facts a failure's investigation gets, and who owns an extension's folder.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { claim, installedAt, lock, ownerOf, reviewDecision, STALE, unlock, withLock } from './store.ts'
import {
  AUTOFIX_WAIT,
  autofixBrief,
  autofixStep,
  diskLowText,
  diskStep,
  FAILURE_WINDOW,
  failingSince,
  failures,
  failureTask,
  giveUpText,
  parseTaskSettings,
  successTask,
} from './tasks.ts'
import type { FawkesEvent, Generation, History, Status } from './types.ts'

const scratch = (t: test.TestContext) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'fktasks-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const gitIn = (root: string) => {
  const env = { PATH: process.env.PATH ?? '', HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  return (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim()
}

test('afterUpgrade and autofix: defaults, false, instructions as text, and a value they do not allow', () => {
  assert.deepEqual(parseTaskSettings({}), { success: true, failure: true, autofix: [] })
  assert.deepEqual(parseTaskSettings({ afterUpgrade: false, autofix: ['phone'] }), {
    success: false,
    failure: false,
    autofix: ['phone'],
  })
  assert.deepEqual(parseTaskSettings({ afterUpgrade: { project: 'fawkes', success: false, failure: 'Look at it.' } }), {
    project: 'fawkes',
    success: false,
    failure: 'Look at it.',
    autofix: [],
  })
  assert.deepEqual(parseTaskSettings({ afterUpgrade: { success: true } }), {
    success: true,
    failure: true,
    autofix: [],
  })
  for (const afterUpgrade of [true, 'off', null, [], { sucess: false }])
    assert.throws(
      () => parseTaskSettings({ afterUpgrade }),
      /^Error: fawkes\.afterUpgrade in .* must be false or an object/,
    )
  assert.throws(() => parseTaskSettings({ afterUpgrade: { project: '' } }), /fawkes\.afterUpgrade\.project .* must be/)
  assert.throws(
    () => parseTaskSettings({ afterUpgrade: { failure: 1 } }),
    /fawkes\.afterUpgrade\.failure .* must be true, false/,
  )
  assert.throws(() => parseTaskSettings({ afterUpgrade: { success: ' ' } }), /fawkes\.afterUpgrade\.success/)
  for (const autofix of ['phone', [1], ['../x'], {}])
    assert.throws(() => parseTaskSettings({ autofix }), /fawkes\.autofix .* must be a list of extension names/)
})

test('of five hosts claiming one key at once exactly one wins, and a stale lock is taken over', async (t) => {
  const dir = scratch(t)
  const key = join(dir, 'failure-abc')
  const won = await Promise.all(Array.from({ length: 5 }, () => claim(key)))
  assert.equal(won.filter(Boolean).length, 1)
  assert.equal(await claim(key), false, 'a claim stays')

  // A write that fails (a full disk) leaves no empty claim that would hold the task for good.
  const failed = join(dir, 'disk-short')
  await assert.rejects(claim(failed, 42 as unknown as string))
  assert.equal(existsSync(failed), false)
  assert.equal(await claim(failed), true)

  const held = join(dir, 'review.lock')
  const locks = await Promise.all(Array.from({ length: 5 }, () => lock(held)))
  assert.equal(locks.filter(Boolean).length, 1)
  assert.equal(await withLock(held, async () => assert.fail('another host holds it')), false)
  const old = new Date(Date.now() - STALE - 60_000)
  utimesSync(held, old, old)
  const takeovers = await Promise.all(Array.from({ length: 5 }, () => lock(held)))
  assert.equal(takeovers.filter(Boolean).length, 1, 'one host takes the stale lock over')
  await unlock(held, locks.find(Boolean)!)
  assert.ok(existsSync(held), 'a holder that lost its lock to a takeover leaves the new one alone')
  await unlock(held, takeovers.find(Boolean)!)
  assert.ok(!existsSync(held))
  let ran = false
  assert.equal(await withLock(held, async () => void (ran = true)), true)
  assert.ok(ran && !existsSync(held), 'the lock is released after the work')
})

test('the install time is the first host\'s, kept by every later one', async (t) => {
  const dir = scratch(t)
  const first = await installedAt(dir)
  const old = new Date(first - 60_000)
  utimesSync(join(dir, 'installed'), old, old)
  assert.equal(await installedAt(dir), old.getTime())
  assert.equal(failingSince(old.getTime(), old.getTime() + 2 * FAILURE_WINDOW), old.getTime() + FAILURE_WINDOW)
  assert.equal(failingSince(old.getTime(), old.getTime() + 60_000), old.getTime(), 'nothing from before the install')
})

test('the reviewed tips: a commit they hold brings nothing, a newer one is reviewed, a branch never holds the main line', async (t) => {
  const repo = scratch(t)
  const git = gitIn(repo)
  git(repo, 'init', '-q', '-b', 'main')
  const commit = (message: string) => (
    git(repo, 'commit', '-q', '--allow-empty', '-m', message),
    git(repo, 'rev-parse', 'HEAD')
  )
  const one = commit('one')
  const two = commit('two')
  const three = commit('three')
  assert.deepEqual(await reviewDecision(repo, [three], three), { state: 'skip' })
  assert.deepEqual(await reviewDecision(repo, [three], one), { state: 'skip' }, 'a host on an older commit')
  assert.deepEqual(await reviewDecision(repo, [one], three), { state: 'review', from: one, count: 2, tips: [three] })
  // A branch off three is reviewed and kept beside it; the main line after it is reviewed from three, and the
  // branch stays a tip, so going back to it brings nothing.
  git(repo, 'checkout', '-q', '-b', 'side', three)
  const side = commit('side')
  assert.deepEqual(await reviewDecision(repo, [three], side), { state: 'review', from: three, count: 1, tips: [side] })
  git(repo, 'checkout', '-q', 'main')
  const four = commit('four')
  assert.deepEqual(await reviewDecision(repo, [side], four), {
    state: 'review',
    from: three,
    count: 1,
    tips: [four, side],
  })
  assert.deepEqual(await reviewDecision(repo, [four, side], side), { state: 'skip' })
  assert.deepEqual(await reviewDecision(repo, [four, side], two), { state: 'skip' })
})

test('autofix tries, waits, tries once more, gives up once, and forgets the record when the extension loads', () => {
  const now = 10 * AUTOFIX_WAIT
  const record = (tries: number, ago: number, gaveUp?: boolean) => ({
    error: 'e',
    tries,
    lastTry: now - ago,
    host: 'xana',
    gaveUp,
  })
  const step = (each: ReturnType<typeof record> | undefined, failing: boolean, host = 'xana') =>
    autofixStep(each, failing, now, host)
  assert.equal(step(undefined, true), 'try')
  assert.equal(step(record(1, AUTOFIX_WAIT - 1), true), 'wait')
  assert.equal(step(record(1, AUTOFIX_WAIT), true), 'try')
  assert.equal(step(record(2, AUTOFIX_WAIT - 1), true), 'wait')
  assert.equal(step(record(2, AUTOFIX_WAIT), true), 'give-up')
  assert.equal(step(record(2, AUTOFIX_WAIT * 5, true), true), 'idle')
  assert.equal(step(record(2, 0, true), false), 'recovered')
  assert.equal(step(record(1, 0), false), 'recovered')
  assert.equal(step(undefined, false), 'idle')
  // A host that never reloaded the extension since it broke elsewhere keeps the other host's record.
  assert.equal(step(record(1, 0), false, 'forge'), 'idle')
})

const generation = (id: string, more: Partial<Generation>): Generation => ({
  id,
  ref: 'origin/main',
  commit: `${id}c0ffee0000`,
  state: 'retired',
  dir: `/f/generations/${id}/code`,
  staged_at: 't',
  test: null,
  switched_at: null,
  confirmed_at: null,
  rolled_back_at: null,
  rollback_reason: null,
  rollback_cause: null,
  failed_starts: 0,
  ...more,
})

test('a rollback is investigated with its cause, reason, storage, confirm report and log tail', () => {
  const now = Date.parse('2026-11-03T12:00:00Z')
  const status = { name: 'fawkes', permanent: 'g7', pending: null, step: null, busy: null } as Status
  const rolled = {
    state: 'rolled_back' as const,
    switched_at: '2026-11-03T11:00:00Z',
    rolled_back_at: '2026-11-03T11:02:00Z',
    rollback_cause: 'deadline' as const,
    rollback_reason: 'missed confirm deadline',
  }
  const tail = Array.from({ length: 30 }, (_, n) => `line ${n + 1}`).join('\n') + '\n'
  const history: History = {
    generations: [
      generation('g7', { state: 'permanent', switched_at: '2026-11-02T10:00:00Z' }),
      { ...generation('g8', rolled), log_tail: tail },
    ],
    failed_install_tail: null,
  }
  const event = (seq: number, kind: string, more: Partial<FawkesEvent>): FawkesEvent => ({
    seq,
    at: '2026-11-03T11:01:00Z',
    kind,
    generation: 'g8',
    message: 'm',
    ...more,
  })
  const events = [
    event(1, 'reported', { info: { url: 'u', confirm: 'waiting: the page answers 502' } }),
    event(2, 'reported', { info: { url: 'u', confirm: 'waiting: server facets failed to load: update' } }),
    event(3, 'rolled_back', { to: 'g7', reason: 'missed confirm deadline', cause: 'deadline', storage: 'restored' }),
  ]
  const found = failures('fawkes', status, history.generations, events, now - FAILURE_WINDOW)
  assert.deepEqual(found, [{ kind: 'rollback', generation: 'g8', commit: 'g8c0ffee0000', key: 'failure-g8c0ffee0000' }])
  assert.deepEqual(failures('fawkes', status, history.generations, events, now), [], 'before the install')

  const text = failureTask(true, { host: 'fawkes', manifest: '/h/.fawkes/fawkes.toml' }, found[0], {
    status,
    history,
    events,
  })
  assert.match(text, /^Fawkes: on fawkes, g8 rolled back: missed its confirm deadline; back to g7; storage restored\./)
  assert.match(text, /Investigate it now/)
  assert.match(text, /^- Cause: deadline$/m)
  assert.match(text, /^- Reason: missed confirm deadline$/m)
  assert.match(text, /^- Storage: storage restored$/m)
  assert.match(text, /^- Its last confirm report: waiting: server facets failed to load: update$/m)
  assert.match(text, /^- The Ultimate commits it brought over g7: g7c0ffee0000\.\.g8c0ffee0000$/m)
  assert.match(text, /`fawkes history --manifest \/h\/\.fawkes\/fawkes\.toml --json`/)
  assert.match(text, /The last 20 lines of g8's logs\/app\.log:\n```text\nline 11\n[^]*\nline 30\n```$/)
  assert.doesNotMatch(text, /line 10\n/)
  assert.equal(
    failureTask('Only look.', { host: 'fawkes', manifest: 'm' }, found[0], { status, history, events }).split(
      '\n\n',
    )[1],
    'Only look.',
  )
})

test('a failed test and a failed stage are failures too; a requested rollback is not', () => {
  // A failed stage is told by the daemon's words alone: this fails when they change.
  const daemon = readFileSync(join(import.meta.dirname, '../../src/daemon/transactions.rs'), 'utf8')
  assert.match(daemon, /"stage of \{git_ref\} failed: /)
  const now = Date.parse('2026-11-03T12:00:00Z')
  const status = { name: 'xana', permanent: 'g7', pending: null, step: null, busy: null } as Status
  const generations = [
    generation('g7', { state: 'permanent' }),
    generation('g8', { state: 'test_failed' }),
    generation('g9', {
      state: 'rolled_back',
      switched_at: 't',
      rolled_back_at: '2026-11-03T11:00:00Z',
      rollback_cause: 'requested',
    }),
  ]
  const at = '2026-11-03T11:30:00Z'
  const events: FawkesEvent[] = [
    { seq: 1, at, kind: 'test_failed', generation: 'g8', message: 'm', port: 4791, seconds: 3 },
    { seq: 2, at, kind: 'test_failed', generation: 'g8', message: 'm', port: 4791, seconds: 3 },
    {
      seq: 3,
      at,
      kind: 'error',
      generation: 'g10',
      message: 'stage of main failed: install',
      error_code: 'install_failed',
    },
    { seq: 4, at, kind: 'error', generation: 'g7', message: 'spare port taken', error_code: 'port_in_use' },
    { seq: 5, at, kind: 'error', generation: 'g11', message: 'prune: cannot remove', error_code: 'internal' },
  ]
  assert.deepEqual(
    failures('xana', status, generations, events, now - FAILURE_WINDOW).map(({ kind, generation, key }) => ({ kind, generation, key })),
    [
      { kind: 'test', generation: 'g8', key: 'failure-g8c0ffee0000' },
      { kind: 'stage', generation: 'g10', key: 'failure-xana-g10' },
    ],
  )
})

test('the review names its range, its procedure and every extension with its owner; a brief names its try and rules', () => {
  const host = { host: 'fawkes', manifest: '/h/.fawkes/fawkes.toml' }
  const review = successTask(true, '/f/ultimate/fawkes', {
    ...host,
    generation: 'g9',
    ref: 'origin/main',
    clone: '/h/Code/ultimate',
    from: 'aaaa1111',
    to: 'bbbb2222cccc',
    reviewed: ['aaaa1111', 'dddd3333'],
    count: 12,
    inventory: [
      {
        name: 'fawkes',
        source: 'project',
        path: '/h/Code/fawkes/ultimate/fawkes',
        repo: '/h/Code/fawkes',
        project: 'fawkes',
      },
      { name: 'phone', source: 'user', path: '/h/Code/ultimate-extensions/phone', repo: '/h/Code/ultimate-extensions' },
    ],
  })
  assert.match(review, /^Fawkes: fawkes now runs Ultimate bbbb2222 as g9, 12 commits since the last review\./)
  assert.match(review, /follow `\/f\/ultimate\/fawkes\/review\.md`/)
  assert.match(review, /change nothing without the user's go/)
  assert.match(review, /^- Commits to review \(<range>\): `bbbb2222cccc \^aaaa1111 \^dddd3333`, 12 commits$/m)
  assert.match(review, /^- Base of their diff \(<from>\.\.<to>\): `aaaa1111\.\.bbbb2222cccc`$/m)
  assert.match(review, /^ {2}- fawkes \(project\): \/h\/Code\/fawkes\/ultimate\/fawkes, project fawkes$/m)
  assert.match(
    review,
    /^ {2}- phone \(user\): .*, the repository \/h\/Code\/ultimate-extensions, which no Ultimate project has$/m,
  )

  const brief = autofixBrief({
    ...host,
    name: 'phone',
    path: '/h/Code/ultimate-extensions/phone',
    repo: '/h/Code/ultimate-extensions',
    error: 'Cannot find module ultimate/lib/gone.ts',
    attempt: 2,
    previous: 'SyntaxError',
    clone: '/h/Code/ultimate',
  })
  assert.match(
    brief,
    /^Fawkes autofix, try 2 of 2: the extension `phone` fails to load on fawkes\. Repair it hands-off/,
  )
  assert.match(
    brief,
    /No Ultimate project owns this folder .* Route this goal, word for word, to whoever owns \/h\/Code\/ultimate-extensions/,
  )
  assert.match(brief, /^- Error:\n```text\nCannot find module ultimate\/lib\/gone\.ts\n```$/m)
  assert.match(brief, /^- The first try did not fix it\. It failed then with:\n```text\nSyntaxError\n```$/m)
  assert.match(brief, /Never merge, pull or reset in the clone/)
  assert.match(brief, /commit in \/h\/Code\/ultimate-extensions and push it/)
  assert.match(brief, /this is the last try/)
  assert.match(
    giveUpText({ ...host, name: 'phone', path: '/p', error: 'E\n  at x', tries: 2 }),
    /after 2 tries[^]*- Error:\n```text\nE\n {2}at x\n```/,
  )
  // A personal extension in no repository: its own folder is the one place in ~/.ultimate it may edit, in place.
  const loose = autofixBrief({
    ...host,
    name: 'mine',
    path: '/h/.ultimate/extensions/mine',
    error: 'E',
    attempt: 1,
    clone: '/h/Code/ultimate',
  })
  assert.match(loose, /Edit only the extension's folder, \/h\/\.ultimate\/extensions\/mine\. Leave everything else alone/)
  assert.match(loose, /in no repository: copy it aside first/)
  assert.doesNotMatch(loose, /lander/)
})

test('an extension belongs to the project whose root is its repository; one in another repository to none', async (t) => {
  const root = scratch(t)
  const git = gitIn(root)
  const [project, other] = ['project', 'other'].map((name) => join(root, name))
  for (const repo of [project, other]) {
    mkdirSync(join(repo, 'ext'), { recursive: true })
    writeFileSync(join(repo, 'ext', 'server.ts'), '')
    git(repo, 'init', '-q')
  }
  symlinkSync(join(project, 'ext'), join(root, 'link'))
  const projects = [{ name: 'other-home' }, { name: 'project', root: project }]
  assert.deepEqual(await ownerOf(join(root, 'link'), projects), {
    path: join(project, 'ext'),
    repo: project,
    project: 'project',
  })
  assert.deepEqual(await ownerOf(join(other, 'ext'), projects), { path: join(other, 'ext'), repo: other })
  mkdirSync(join(root, 'loose'))
  assert.deepEqual(await ownerOf(join(root, 'loose'), projects), { path: join(root, 'loose') })
})

test('a low disk is told once per episode: claim while low and unclaimed, escalate once below min_free + 1 GB, clear once min_free + 5 GB is free, idle without a measurement', async (t) => {
  const quiet = { free: 11.5e9, total: 245e9, low: true, min_free: 10e9 }
  const short = { free: 10.5e9, total: 245e9, low: true, min_free: 10e9 }
  const room = { free: 80e9, total: 245e9, low: false, min_free: 10e9 }
  const [a, b] = ['/h/.fawkes/a.toml', '/h/.fawkes/b.toml']
  assert.equal(diskStep(quiet, undefined, false, a), 'claim')
  assert.equal(diskStep(short, undefined, false, a), 'claim')
  assert.equal(diskStep(quiet, a, false, a), 'idle')
  // An episode that began quiet and then runs short asks once, for whichever host sees it first.
  assert.equal(diskStep(short, a, false, a), 'escalate')
  assert.equal(diskStep(short, a, false, b), 'escalate')
  assert.equal(diskStep(short, a, true, a), 'idle')
  assert.equal(diskStep(short, a, true, b), 'idle')
  assert.equal(diskStep(room, a, true, a), 'clear')
  assert.equal(diskStep(room, a, false, a), 'clear')
  assert.equal(diskStep(room, undefined, false, a), 'idle')
  // The daemon recovers at min_free + 3 GB, but builds swing the disk past that line: the episode lasts to min_free + 5 GB.
  const recovered = { free: 14e9, total: 245e9, low: false, min_free: 10e9 }
  assert.equal(diskStep(recovered, a, false, a), 'idle')
  assert.equal(diskStep(recovered, a, true, a), 'idle')
  assert.equal(diskStep({ ...recovered, free: 15e9 }, a, false, a), 'clear')
  // With the checks off there is no line to rise above: the daemon's own word ends it.
  assert.equal(diskStep({ free: 1e9, total: 245e9, low: false, min_free: 0 }, a, false, a), 'clear')
  // Hosts that disagree (b has min_free = 0, or another volume) keep one episode: b neither ends a's claim nor claims.
  assert.equal(diskStep(room, a, false, b), 'idle')
  assert.equal(diskStep(quiet, a, false, b), 'idle')
  // min_free = 0 turns the checks off: never short, so never an escalation.
  assert.equal(diskStep({ free: 0.5e9, total: 245e9, low: true, min_free: 0 }, a, false, b), 'idle')
  // An older daemon or a failed measurement says nothing, so an episode in progress stays told.
  for (const disk of [null, undefined])
    for (const claimer of [undefined, a]) assert.equal(diskStep(disk, claimer, false, a), 'idle')

  // Of two hosts that see the disk low at once, one claims; once its claim is removed (a failed delivery) the next tick claims.
  const file = join(scratch(t), 'disk-low')
  // Either open may reach the file system first, so only the count of winners is fixed.
  assert.deepEqual((await Promise.all([claim(file), claim(file)])).sort(), [false, true])
  rmSync(file)
  assert.equal(diskStep(quiet, existsSync(file) ? a : undefined, false, b), 'claim')
})

test('the disk-low message is one quiet line from min_free + 1 GB up, and below it asks for an investigation', () => {
  const facts = { host: 'ultimate', manifest: '/m/fawkes.toml', stateDir: '/Users/a/.fawkes/ultimate' }
  const quiet = diskLowText({ ...facts, disk: { free: 11.5e9, total: 245e9, low: true, min_free: 10e9 } })
  assert.equal(
    quiet,
    "Fawkes: the disk on ultimate is getting low: 11.5 GB free of 245.0 GB. Upgrades still run (they are refused below 10.0 GB, the manifest's min_free). No action is needed; Fawkes tells you again if it drops below 11.0 GB.",
  )
  const edge = diskLowText({ ...facts, disk: { free: 11e9, total: 245e9, low: true, min_free: 10e9 } })
  assert.doesNotMatch(edge, /\n|Find what takes the space|Facts:/)
  const asked = diskLowText({ ...facts, disk: { free: 10.9e9, total: 245e9, low: true, min_free: 10e9 } })
  assert.match(asked, /^Fawkes: the disk is low on ultimate: 10\.9 GB free/)
  assert.match(asked, /Find what takes the space/)
  assert.match(asked, /\nFacts:\n/)
})

test('the disk-low message names the volume, the space and the rules, and its facts', () => {
  const text = diskLowText({
    host: 'ultimate',
    manifest: '/m/fawkes.toml',
    disk: { free: 9.2e9, total: 245e9, low: true, min_free: 10e9 },
    stateDir: '/Users/a/.fawkes/ultimate',
  })
  assert.match(
    text,
    /^Fawkes: the disk is low on ultimate: 9\.2 GB free of 245\.0 GB \(the volume of \/Users\/a\/\.fawkes\/ultimate\)\. Upgrades are refused below 10\.0 GB \(the manifest's min_free\)\./,
  )
  // The user's standing order: four things go without asking below 10 GB, measured in GB; everything else gets a card.
  assert.match(text, /^- Measure with `df -H` \(GB, as Fawkes reports it\)/m)
  assert.match(text, /`~\/Code\/fawkes\/\.ultimate\/skills\/free-disk\/free-disk\.sh --report`/)
  assert.match(text, /^- Below 10 GB free, delete these without asking/m)
  const allowed = [
    'vm_bundles',
    'claude-code-vm',
    '`docker image prune -a`, then `colima ssh -- sudo fstrim -a`',
    '`uv cache clean`',
    '`$TMPDIR/tmp.*` folders older than a day that no process has open',
  ]
  for (const each of allowed) assert.ok(text.includes(each), each)
  assert.match(text, /tell the user what you freed, with sizes/)
  assert.match(text, /^- Everything else .* goes to the user on a card with sizes; delete it only with their go\.$/m)
  assert.doesNotMatch(text, /delete nothing/)
  assert.match(text, /- Host: ultimate, manifest \/m\/fawkes\.toml/)
  assert.match(text, /- Free: 9200000000 bytes of 245000000000/)
  assert.match(text, /asks again only after the disk has had 15\.0 GB free\.$/)
})
