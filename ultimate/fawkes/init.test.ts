/**
 * `init.ts` run as a user runs it, on a fresh project in a throwaway home, against the Ultimate clone in `$ULTIMATE`
 * (`ultimate/check` sets it): all four pieces are written, and a second run changes nothing.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolveClone, setupSteps } from './init.ts'

const folder = realpathSync(dirname(fileURLToPath(import.meta.url)))
const checked = process.env.ULTIMATE ?? join(homedir(), 'Code/ultimate')

/**
 * The checked Ultimate may be a Fawkes generation (`ultimateCheck: live`), which init refuses as a clone, so init gets
 * a stand-in folder: the pieces init uses, linked to the checked Ultimate's.
 */
function standIn(root: string) {
  const clone = join(root, 'ultimate')
  mkdirSync(clone)
  for (const piece of ['bin', 'lib', 'node_modules']) symlinkSync(join(checked, piece), join(clone, piece))
  return clone
}

test('init refuses a Fawkes generation as the clone, and names the shared clone', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fkgen-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const ultimateLike = (path: string) => {
    mkdirSync(join(path, 'bin'), { recursive: true })
    mkdirSync(join(path, 'node_modules'))
    writeFileSync(join(path, 'bin/ultimate.ts'), '')
    return path
  }
  const stateDir = join(root, '.fawkes/mae-qt')
  const generation = ultimateLike(join(stateDir, 'generations/g4/code'))
  symlinkSync('generations/g4/code', join(stateDir, 'current'))
  const shared = ultimateLike(join(root, 'Code/ultimate'))
  const resolveFor = (option: string, env: NodeJS.ProcessEnv = {}) => () =>
    resolveClone({ option, env, userHome: root })

  const refusal = new RegExp(
    `^--ultimate names .*, a generation of the Fawkes app in ${stateDir}: .* Pass the shared Ultimate clone instead: --ultimate ${shared}\\.$`,
  )
  assert.throws(resolveFor(generation), { message: refusal })
  // The link Fawkes keeps to the live generation, and a folder inside one, are the generation too.
  assert.throws(resolveFor(join(stateDir, 'current')), { message: refusal })
  assert.throws(resolveFor(join(generation, 'bin')), { message: /a generation of the Fawkes app/ })
  assert.throws(() => resolveClone({ env: { ULTIMATE: generation }, userHome: root }), {
    message: /^\$ULTIMATE names .*, a generation of the Fawkes app/,
  })
  assert.equal(resolveFor(shared)(), shared)
})

test('init writes the manifest, the link, update off and the trust, and a second run changes nothing', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fkinit-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const project = join(root, 'proj')
  mkdirSync(home)
  // Only these reach the child: the variables an app under Fawkes or a running Ultimate exports must not.
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    ULTIMATE_USER_HOME: home,
    FAWKES_HOME: join(home, '.fawkes'),
    GIT_CONFIG_GLOBAL: '/dev/null',
  }
  execFileSync('git', ['init', '-q', project], { env })
  const clone = standIn(root)
  const init = () =>
    spawnSync(process.execPath, [join(folder, 'init.ts'), '--ultimate', clone, '--port', '24747', project], {
      env,
      encoding: 'utf8',
    })
  const files = () => {
    const manifests = readdirSync(env.FAWKES_HOME)
    return {
      manifests,
      manifest: readFileSync(join(env.FAWKES_HOME, manifests[0]), 'utf8'),
      link: readlinkSync(join(project, '.ultimate/extensions/fawkes')),
      settings: readFileSync(join(project, '.ultimate/settings.json'), 'utf8'),
      trust: readFileSync(join(home, '.ultimate/trust.json'), 'utf8'),
    }
  }

  const first = init()
  assert.equal(first.status, 0, first.stderr)
  assert.deepEqual(
    first.stdout.split('\n').filter((line) => line.startsWith('wrote ')).map((line) => line.split(' ')[1]),
    ['manifest', 'link', 'update', 'trust'],
  )
  const written = files()
  const { projectHome } = await import(pathToFileURL(join(clone, 'lib/project-paths.ts')).href)
  assert.equal(written.manifests.length, 1)
  assert.match(written.manifest, /^adopt = true$/m)
  assert.match(written.manifest, new RegExp(`^project = ${JSON.stringify(project)}$`, 'm'))
  assert.match(written.manifest, new RegExp(`^home = ${JSON.stringify(projectHome(project, home))}$`, 'm'))
  assert.match(written.manifest, /^port = 24747$/m)
  assert.equal(realpathSync(join(project, '.ultimate/extensions/fawkes')), folder)
  assert.deepEqual(JSON.parse(written.settings), { extensions: { disable: ['update'] } })
  assert.deepEqual(JSON.parse(written.trust), { [project]: true })

  const second = init()
  assert.equal(second.status, 0, second.stderr)
  assert.deepEqual(
    second.stdout.split('\n').filter((line) => /^(wrote|already) /.test(line)).map((line) => line.split(' ')[0]),
    ['already', 'already', 'already', 'already'],
  )
  assert.deepEqual(files(), written)
})

test('the steps end with installing the supervisor, or with what is left while one answers', async (t) => {
  // Under /tmp: the socket path must stay short.
  const fawkesHome = mkdtempSync('/tmp/fkst-')
  t.after(() => rmSync(fawkesHome, { recursive: true, force: true }))
  // `fawkes` on this PATH: no install step.
  symlinkSync(process.execPath, join(fawkesHome, 'fawkes'))
  const steps = (platform: NodeJS.Platform) =>
    setupSteps({ extension: folder, fawkesHome, init: 'node init.ts /p', path: fawkesHome, platform })

  const none = await steps('darwin')
  assert.deepEqual(
    none.map((step) => step.command),
    ['node init.ts /p', undefined, 'fawkes service install'],
  )
  assert.match(none[2].label, /launchd agent dev\.fawkes, which runs `fawkes up --all`/)
  assert.equal((await steps('linux'))[2].command, 'fawkes up --all')
  // Without fawkes on PATH it is installed first, from the Fawkes checkout this folder is in.
  const bare = await setupSteps({ extension: folder, fawkesHome, path: join(fawkesHome, 'none') })
  assert.match(bare[0].command ?? '', /^cargo install --path .* --locked$/)
  assert.equal(bare.length, 3)

  // A supervisor answers: installing the agent again would restart every app, so nothing is left to start, unless it
  // holds this project down.
  const app = { name: 'proj', manifest: join(fawkesHome, 'proj.toml'), state: 'running', failures: 0 }
  const supervisor = createServer((socket) =>
    socket.once('data', () => socket.end(`${JSON.stringify({ ok: true, result: { pid: 1, apps: [app] } })}\n`)),
  )
  await new Promise<void>((done) => supervisor.listen(join(fawkesHome, 'supervisor.sock'), done))
  t.after(() => supervisor.close())
  const running = await steps('darwin')
  assert.equal(running.length, 3)
  assert.equal(running[2].command, undefined)
  assert.match(running[2].label, /^Nothing to start: the Fawkes supervisor runs/)
  app.state = 'down'
  const held = await setupSteps({ extension: folder, fawkesHome, manifest: app.manifest, path: fawkesHome })
  assert.equal(held.at(-1)?.command, 'fawkes up --manifest proj')

  // The README lists the same commands.
  const readme = readFileSync(join(folder, 'README.md'), 'utf8')
  for (const command of ['fawkes service install', 'fawkes up --all', 'cargo install --path'])
    assert.ok(readme.includes(command), command)
})
