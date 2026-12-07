/**
 * The `fawkes` tool's views of other apps, through the binary's `--json` output. `fleet` is `fawkes status --all --json`:
 * the supervisor and every app of the Fawkes home. The binary puts the view together (`run_status_all` in
 * `src/main.rs`); this reads its one JSON document and says it in a line per app, as `render_fleet` in `src/render.rs`
 * does for a terminal. The status carries no commit, so the commit each app runs comes from its own daemon's `history`,
 * asked over the `socket` its status names. `appQuery` is one app's `status`, `history` or `log`, named as
 * `fawkes --manifest` names it.
 */
import { execFile } from 'node:child_process'
import { request } from './client.ts'
import { diskText } from './facts.ts'
import type { Disk, FawkesEvent, FleetApp, FleetView, History, Status } from './types.ts'

/**
 * Run `bin ...args` with `--json` among them; its one JSON document, or an error with Fawkes's own message (under
 * `--json` a failure is one error object, `{ code, message }`). `valid` says whether the document is the expected kind.
 */
function fawkesJson<T>(
  bin: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeout: number,
  valid: (answer: T) => boolean,
): Promise<T> {
  const command = `${bin} ${args.filter((arg) => arg !== '--json').join(' ')}`
  return new Promise((resolve, reject) => {
    execFile(bin, args, { env, timeout }, (error, stdout) => {
      let answer: unknown
      try {
        answer = JSON.parse(stdout)
      } catch {
        return reject(new Error(`${command} answered no JSON${error ? `: ${error.message}` : ''}`))
      }
      if (error) return reject(new Error((answer as { message?: string } | null)?.message ?? error.message))
      if (!valid(answer as T)) return reject(new Error(`${command} answered an unexpected document`))
      resolve(answer as T)
    })
  })
}

/** The environment without `FAWKES_SOCKET` and `FAWKES_MANIFEST`, which name the host's own daemon. */
function withoutOwnDaemon(env: NodeJS.ProcessEnv) {
  const other = { ...env }
  delete other.FAWKES_SOCKET
  delete other.FAWKES_MANIFEST
  return other
}

/**
 * Run `bin status --all --json`; its view, or an error with its message. A host's process inherits `FAWKES_SOCKET` and
 * `FAWKES_MANIFEST`, which name its own daemon; `--all` takes the whole Fawkes home instead, so neither is passed on.
 */
export function fleet(bin: string, env: NodeJS.ProcessEnv = process.env, timeout = 30_000): Promise<FleetView> {
  return fawkesJson<FleetView>(bin, ['status', '--all', '--json'], withoutOwnDaemon(env), timeout, (view) =>
    Array.isArray(view?.apps),
  )
}

/** One app's `status`, `history` or `log` (the newest `limit` events, or those after `since`), as the tool asks. */
export type AppQuery = { command: 'status' } | { command: 'history' } | { command: 'log'; limit?: number; since?: number }

export type AppAnswer<Q extends AppQuery> = Q extends { command: 'status' }
  ? Status
  : Q extends { command: 'history' }
    ? History
    : { events: FawkesEvent[] }

/**
 * Run `bin --manifest=<manifest> <command> --json`: `manifest` is an app name in the Fawkes home or a manifest's path,
 * as `--manifest` takes it, and then the host's own `FAWKES_SOCKET` and `FAWKES_MANIFEST` are not passed on. Without
 * it the binary finds the host's own daemon through them. Resolves the document as the client types read it.
 */
export function appQuery<Q extends AppQuery>(
  bin: string,
  manifest: string | undefined,
  query: Q,
  env: NodeJS.ProcessEnv = process.env,
  timeout = 30_000,
): Promise<AppAnswer<Q>> {
  const args = manifest === undefined ? [] : [`--manifest=${manifest}`]
  args.push(query.command)
  if (query.command === 'log') {
    if (query.limit !== undefined) args.push(`--limit=${query.limit}`)
    if (query.since !== undefined) args.push(`--since=${query.since}`)
  }
  args.push('--json')
  const valid = (answer: AppAnswer<Q>) => {
    const document = answer as Partial<Status & History & { events: unknown }> | null
    if (query.command === 'status') return typeof document?.name === 'string' && typeof document.process === 'object'
    if (query.command === 'history') return Array.isArray(document?.generations)
    return Array.isArray(document?.events)
  }
  return fawkesJson(bin, args, manifest === undefined ? env : withoutOwnDaemon(env), timeout, valid)
}

/**
 * The commit (8 characters) each answering app's running generation was built from, by app name. One `history` request
 * per app, in parallel and bounded by `timeout`; an app whose daemon does not answer, or whose history lacks the
 * generation, is left out.
 */
export async function fleetCommits(view: FleetView, timeout = 5_000): Promise<Record<string, string>> {
  const commits: Record<string, string> = {}
  await Promise.all(
    view.apps.map(async ({ name, status }) => {
      const generation = status?.process.generation
      if (!status?.socket || !generation) return
      try {
        const history = await request<History>(status.socket, 'history', undefined, { timeout })
        const found = history.generations.find((each) => each.id === generation)
        if (found?.commit) commits[name] = found.commit.slice(0, 8)
      } catch {
        // A daemon that does not answer shows no commit; its line says the rest.
      }
    }),
  )
  return commits
}

/**
 * What the tool says: the supervisor, a line of free disk per volume, then a line per app; `own` (this host's app name)
 * is marked, and `commits` (`fleetCommits`) sit beside each app's generation.
 */
export function describeFleet(view: FleetView, own?: string, commits: Record<string, string> = {}): string {
  const s = view.supervisor
  const head = s
    ? `supervisor pid ${s.pid}, fawkes ${s.version}, ${s.apps.length} app${s.apps.length === 1 ? '' : 's'}`
    : 'no supervisor runs; `fawkes service install` or `fawkes up --all` starts one'
  const lines = view.apps.map((app) => {
    const down = !app.status && app.supervisor?.state === 'down'
    const facts = app.status
      ? running(app.status, commits[app.name])
      : [down ? 'down' : app.error?.code === 'daemon_unreachable' ? 'no daemon' : 'no answer']
    if (app.supervisor && !down) facts.push(supervision(app.supervisor))
    if (!app.status && app.error) facts.push(app.error.message)
    return `- ${app.name}${app.name === own ? ' (this host)' : ''}: ${facts.join(', ')}`
  })
  return [head, ...diskLines(view), ...lines].join('\n')
}

/**
 * One line per volume (apps of the same `total` share one, as `fleet_disk_lines` in `src/render.rs` groups them): the
 * least free of them, `low` when any says so, and the apps' names only when there is more than one volume. Apps
 * without `disk` are left out.
 */
function diskLines(view: FleetView): string[] {
  const volumes = new Map<number, { disk: Disk; low: boolean; names: string[] }>()
  for (const { name, status } of view.apps) {
    const disk = status?.disk
    if (!disk) continue
    const volume = volumes.get(disk.total) ?? { disk, low: false, names: [] }
    if (disk.free < volume.disk.free) volume.disk = disk
    volume.low ||= disk.low
    volume.names.push(name)
    volumes.set(disk.total, volume)
  }
  const named = volumes.size > 1
  return [...volumes.values()].map(
    ({ disk, low, names }) => `disk: ${diskText(disk)}${low ? ', low' : ''}${named ? ` (${names.join(', ')})` : ''}`,
  )
}

/** A daemon that answers: its process, its build, and the switch or step under way. */
function running(status: Status, commit?: string): string[] {
  const p = status.process
  const facts = [p.state, p.generation ? (commit ? `${p.generation} ${commit}` : p.generation) : 'no generation']
  if (p.pid) facts.push(`pid ${p.pid}`)
  facts.push(`port ${p.port}`)
  if (status.version) facts.push(`fawkes ${status.version}`)
  if (status.step && status.pending) facts.push(`${status.step.replace('_', ' ')} ${status.pending.generation}`)
  if (status.busy) facts.push(`busy: ${status.busy}`)
  return facts
}

/** What the supervisor does with an app; a failing daemon says when it starts again. */
function supervision(app: FleetApp): string {
  if (app.state === 'running') return 'supervised'
  if (app.state === 'backoff')
    return `backoff after ${app.failures} failure${app.failures === 1 ? '' : 's'}${app.restart_at ? `, again at ${app.restart_at}` : ''}`
  return app.state
}
