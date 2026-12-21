/**
 * A test run goes through the registration the live generation goes through, and passes its health check only once the
 * extension's whole setup ran: the Dec 1 generation called the removed `host.onRelease`, in the live role only, so its
 * test run passed and the live switch failed. Runs against the clone in `$ULTIMATE` (default ~/Code/ultimate), whose
 * packages `server.ts` imports.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import type { ExtensionHost } from 'ultimate/server/extensions.ts'
import { HELD_MARKER } from './role.ts'

const clone = process.env.ULTIMATE ?? join(homedir(), 'Code/ultimate')

// server.ts imports packages only the clone's node_modules has: a bare specifier this folder cannot resolve is
// resolved from the clone.
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context)
    } catch (error) {
      if (/^[./]|^node:/.test(specifier)) throw error
      return next(specifier, { ...context, parentURL: pathToFileURL(join(clone, 'package.json')).href })
    }
  },
})

const server = pathToFileURL(join(import.meta.dirname, 'server.ts')).href
const health = join(import.meta.dirname, 'health.ts')

type Registration = 'onOpen' | 'onClose' | 'onLoadError'
type Opener = (opened?: AsyncDisposableStack) => unknown

/** One `server.ts` instance per role: the role is read from the environment when the module loads. */
const instances = new Map<string, Promise<{ default: (host: ExtensionHost) => unknown }>>()

function load(phase: 'live' | 'test', home: string, socket: string) {
  Object.assign(process.env, {
    FAWKES_SOCKET: socket,
    FAWKES_GENERATION: 'g1',
    FAWKES_PHASE: phase,
    ULTIMATE_HOME: home,
    FAWKES_ULTIMATE_HOME: home,
  })
  if (!instances.has(phase)) instances.set(phase, import(`${server}?${phase}`))
  return instances.get(phase)!
}

/** A host that records the registrations in order, and throws a `TypeError` at call number `throwAt` (0-based). */
function stubHost(home: string, throwAt?: number) {
  const calls: Registration[] = []
  const openers: Opener[] = []
  const closers: Array<() => unknown> = []
  const register = (name: Registration, callback: (...args: never[]) => unknown) => {
    // Kept even when the call throws, so the cleanup can stop what the extension started in an opener.
    if (name === 'onOpen') openers.push(callback as Opener)
    if (name === 'onClose') closers.push(callback as () => unknown)
    if (calls.length === throwAt) throw new TypeError(`host.${name} is not a function`)
    calls.push(name)
  }
  const resources = new Map<string, unknown>()
  const host = {
    home,
    userHome: home,
    ultimateRoot: clone,
    projectRoot: home,
    resource: (name: string, create: () => unknown) => {
      if (!resources.has(name)) resources.set(name, create())
      return resources.get(name)
    },
    want: () => undefined,
    extensions: () => [],
    notice: () => undefined,
    system: () => ({}),
    harness: () => ({ hold: () => undefined, release: () => undefined }),
    onOpen: (callback: Opener) => register('onOpen', callback),
    onClose: (callback: () => unknown) => register('onClose', callback),
    onLoadError: (callback: () => unknown) => register('onLoadError', callback),
  } as unknown as ExtensionHost
  return { host, calls, openers, closers }
}

/** The exit code of `health.ts` for a test run whose page answers 200. */
async function healthExit(home: string) {
  const page = createServer((_request, response) => response.end('ok'))
  await new Promise<void>((resolve) => page.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = page.address() as { port: number }
    const env = {
      PATH: process.env.PATH,
      ULTIMATE_HOME: home,
      ULTIMATE_USER_HOME: home,
      ULTIMATE_PORT: String(port),
      FAWKES_PHASE: 'test',
    }
    return await new Promise<number | null>((resolve) => execFile(process.execPath, [health], { env }).on('close', resolve))
  } finally {
    page.close()
  }
}

/** Load the extension in `phase` into a stub host and open it; the scratch folder is gone when `check` returns. */
async function scenario<T>(
  phase: 'live' | 'test',
  options: { throwAt?: number; open?: boolean },
  check: (result: { calls: Registration[]; loadError?: unknown; home: string }) => Promise<T> | T,
) {
  const scratch = realpathSync(mkdtempSync('/tmp/fawkes-server-'))
  const home = join(scratch, 'home')
  mkdirSync(home)
  const stub = stubHost(home, options.throwAt)
  const opened = new AsyncDisposableStack()
  try {
    const { default: fawkesExtension } = await load(phase, home, join(scratch, 'fawkes.sock'))
    let loadError: unknown
    try {
      fawkesExtension(stub.host)
    } catch (error) {
      loadError = error
    }
    // A host that opens what a failed load registered anyway is the stricter case for the marker.
    if (options.open) for (const opener of stub.openers) await opener(opened)
    return await check({ calls: stub.calls, loadError, home })
  } finally {
    await opened.disposeAsync()
    for (const closer of stub.closers) await closer()
    rmSync(scratch, { recursive: true, force: true })
  }
}

test('a test run registers what the live role registers', async () => {
  // Both load: a live-only call after the last registration would throw in the live role alone.
  const registered = ({ calls, loadError }: { calls: Registration[]; loadError?: unknown }) => {
    assert.equal(loadError, undefined)
    return calls
  }
  const live = await scenario('live', {}, registered)
  const tested = await scenario('test', {}, registered)
  assert.ok(live.length > 2, `the live role registers ${live.join(', ')}`)
  assert.deepEqual(tested, live)
})

test('a registration that throws late in a test run leaves no marker and fails the health check', async () => {
  const live = await scenario('live', {}, ({ calls }) => calls)
  const exit = await scenario('test', { throwAt: live.length - 1, open: true }, async ({ calls, loadError, home }) => {
    assert.ok(loadError instanceof TypeError, 'the extension fails to load')
    assert.equal(calls.length, live.length - 1)
    assert.equal(existsSync(join(home, HELD_MARKER)), false)
    return healthExit(home)
  })
  assert.equal(exit, 1)
})

test('a test run whose setup finished writes the marker and passes the health check', async () => {
  const exit = await scenario('test', { open: true }, async ({ loadError, home }) => {
    assert.equal(loadError, undefined)
    assert.equal(existsSync(join(home, HELD_MARKER)), true)
    return healthExit(home)
  })
  assert.equal(exit, 0)
})
