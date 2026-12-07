/**
 * The `fleet` action is one `fawkes status --all --json` call, without the host's `FAWKES_SOCKET` and `FAWKES_MANIFEST`,
 * read as the `FleetView` it prints. A stand-in binary records its arguments and environment and prints a view.
 */
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { appQuery, describeFleet, fleet, fleetCommits } from './fleet.ts'
import type { FleetView, History, Status } from './types.ts'

/** A binary that records its arguments and environment, prints `stdout` and exits `code`. */
function fakeFawkes(dir: string, stdout: string, code = 0) {
  const bin = join(dir, `fawkes-${code}`)
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > '${dir}/args'\nenv > '${dir}/env'\ncat <<'EOF'\n${stdout}\nEOF\nexit ${code}\n`)
  chmodSync(bin, 0o755)
  return bin
}

const status = (over: Partial<Status>): Status => ({
  name: 'fawkes',
  daemon_pid: 40,
  permanent: 'g6',
  current: 'g6',
  pending: null,
  step: null,
  busy: null,
  version: '0.4.0',
  process: { state: 'running', generation: 'g6', pid: 41, port: 4747, started_at: null, uptime: 9, restarts: 0, restart_at: null },
  ...over,
})

test('fleet runs status --all --json without the host socket and reads the view it prints', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fawkes-fleet-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const apps = [
    { name: 'fawkes', manifest: '/f/fawkes.toml', state: 'running', daemon_pid: 40, failures: 0 },
    { name: 'xana', manifest: '/f/xana.toml', state: 'backoff', restart_at: '2026-11-03T14:02:01Z', failures: 2 },
    { name: 'kept', manifest: '/f/kept.toml', state: 'down', failures: 0 },
  ] as const
  const view: FleetView = {
    supervisor: { pid: 7, version: '0.4.0', socket: '/f/supervisor.sock', apps: [...apps] },
    apps: [
      {
        name: 'fawkes',
        supervisor: apps[0],
        status: status({ pending: { generation: 'g7', previous: 'g6', deadline: 'd' }, step: 'rolling_back' }),
        error: null,
      },
      { name: 'xana', supervisor: apps[1], status: null, error: { code: 'no_answer', message: 'xana did not answer' } },
      { name: 'kept', supervisor: apps[2], status: null, error: { code: 'daemon_unreachable', message: 'no daemon answers' } },
      { name: 'old', supervisor: null, status: null, error: { code: 'daemon_unreachable', message: 'no daemon of old' } },
    ],
  }
  const env = { PATH: process.env.PATH, FAWKES_SOCKET: '/f/run/fawkes.sock', FAWKES_MANIFEST: '/f/fawkes.toml', FAWKES_HOME: '/f' }
  assert.deepEqual(await fleet(fakeFawkes(dir, JSON.stringify(view)), env), view)
  assert.deepEqual(readFileSync(join(dir, 'args'), 'utf8').trim().split('\n'), ['status', '--all', '--json'])
  const seen = readFileSync(join(dir, 'env'), 'utf8')
  assert.doesNotMatch(seen, /^FAWKES_(SOCKET|MANIFEST)=/m)
  assert.match(seen, /^FAWKES_HOME=\/f$/m)

  assert.equal(
    describeFleet(view, 'fawkes'),
    [
      'supervisor pid 7, fawkes 0.4.0, 3 apps',
      '- fawkes (this host): running, g6, pid 41, port 4747, fawkes 0.4.0, rolling back g7, supervised',
      '- xana: no answer, backoff after 2 failures, again at 2026-11-03T14:02:01Z, xana did not answer',
      '- kept: down, no daemon answers',
      '- old: no daemon, no daemon of old',
    ].join('\n'),
  )
  assert.match(describeFleet({ supervisor: null, apps: [] }), /^no supervisor runs; `fawkes service install`/)

  // Under --json a failure is one error object: its message is the error.
  const usage = { code: 'usage', message: '`fawkes status --all` takes the supervisor and every app' }
  await assert.rejects(fleet(fakeFawkes(dir, JSON.stringify(usage), 2), env), { message: usage.message })
  await assert.rejects(fleet(fakeFawkes(dir, 'thread main panicked', 101), env), /answered no JSON/)
})

test('the tool reads one app as fawkes --manifest <app> <command> --json prints it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fawkes-app-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = { PATH: process.env.PATH, FAWKES_SOCKET: '/f/run/fawkes.sock', FAWKES_MANIFEST: '/f/fawkes.toml', FAWKES_HOME: '/f' }
  const args = () => readFileSync(join(dir, 'args'), 'utf8').trim().split('\n')
  const seen = () => readFileSync(join(dir, 'env'), 'utf8')

  // Another app: named with --manifest, without the host's own daemon in the environment.
  const xana = status({ name: 'xana' })
  assert.deepEqual(await appQuery(fakeFawkes(dir, JSON.stringify(xana)), 'xana', { command: 'status' }, env), xana)
  assert.deepEqual(args(), ['--manifest=xana', 'status', '--json'])
  assert.doesNotMatch(seen(), /^FAWKES_(SOCKET|MANIFEST)=/m)

  const history: History = { generations: [], failed_install_tail: null }
  assert.deepEqual(await appQuery(fakeFawkes(dir, JSON.stringify(history)), '/f/xana.toml', { command: 'history' }, env), history)
  assert.deepEqual(args(), ['--manifest=/f/xana.toml', 'history', '--json'])

  // This host: no --manifest, so the binary finds its daemon through FAWKES_SOCKET.
  const events = { events: [{ seq: 4, at: 't', kind: 'confirmed', generation: 'g6', message: 'g6 confirmed' }] }
  const query = { command: 'log', limit: 5, since: 3 } as const
  assert.deepEqual(await appQuery(fakeFawkes(dir, JSON.stringify(events)), undefined, query, env), events)
  assert.deepEqual(args(), ['log', '--limit=5', '--since=3', '--json'])
  assert.match(seen(), /^FAWKES_SOCKET=\/f\/run\/fawkes\.sock$/m)

  // Fawkes's error object is the error; a document of another kind is refused.
  const unknown = { code: 'usage', message: 'no manifest named nope in /f' }
  await assert.rejects(appQuery(fakeFawkes(dir, JSON.stringify(unknown), 2), 'nope', { command: 'log' }, env), {
    message: unknown.message,
  })
  await assert.rejects(
    appQuery(fakeFawkes(dir, JSON.stringify(history)), 'xana', { command: 'log' }, env),
    /--manifest=xana log answered an unexpected document$/,
  )
})

test('the fleet says the free disk of each volume, and the commit each app runs from its daemon history', async (t) => {
  // Short, since a socket path has a length limit.
  const dir = mkdtempSync('/tmp/fk-')
  const answering = join(dir, 'a.sock')
  const server = createServer((connection) => {
    connection.on('data', () => {
      const generation = (id: string, commit: string) => ({ id, commit })
      const generations = [generation('g11', '1111111122222222'), generation('g12', '99960bb3c0ffee00')]
      connection.end(`${JSON.stringify({ ok: true, result: { generations } })}\n`)
    })
  })
  await new Promise<void>((resolve) => server.listen(answering, resolve))
  t.after(() => {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const disk = (free: number, total: number, low = false) => ({ free, total, low, min_free: 10e9 })
  const app = (name: string, over: Partial<Status>) => ({
    name,
    supervisor: null,
    status: status({ name, ...over }),
    error: null,
  })
  const process12 = { ...status({}).process, generation: 'g12' }
  const view: FleetView = {
    supervisor: null,
    apps: [
      app('a', { process: process12, socket: answering, disk: disk(11.5e9, 245e9, true) }),
      app('b', { process: process12, socket: answering, disk: disk(50e9, 245e9) }),
      // A dead socket and a generation the history lacks leave the commit out; no disk leaves the app out of the disk lines.
      app('dead', { process: process12, socket: join(dir, 'none.sock') }),
      app('lacking', { process: { ...process12, generation: 'g99' }, socket: answering }),
    ],
  }
  const commits = await fleetCommits(view, 2_000)
  assert.deepEqual(commits, { a: '99960bb3', b: '99960bb3' })

  // One volume: its free space once, the least free of its apps, `low` when any says so, no names.
  const lines = describeFleet(view, undefined, commits).split('\n')
  assert.equal(lines[1], 'disk: 11.5 GB free of 245.0 GB, low')
  assert.equal(lines.length, 6)
  assert.match(lines[2], /^- a: running, g12 99960bb3, pid 41, port 4747/)
  assert.match(lines[4], /^- dead: running, g12, pid 41/)
  assert.match(lines[5], /^- lacking: running, g99, pid 41/)

  // Two volumes: one line each, naming their apps.
  view.apps.push(app('c', { process: process12, disk: disk(400e9, 1000e9) }))
  assert.deepEqual(describeFleet(view, undefined, commits).split('\n').slice(1, 3), [
    'disk: 11.5 GB free of 245.0 GB, low (a, b)',
    'disk: 400.0 GB free of 1000.0 GB (c)',
  ])

  // No app with a disk, no disk line.
  assert.doesNotMatch(describeFleet({ supervisor: null, apps: [app('x', {})] }), /disk:/)
})
