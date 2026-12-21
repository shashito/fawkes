/**
 * A test run's environment comes from the generation's own preview helpers: a private user home with the rest linked
 * back, the git guard on a branch of the preview's prefix, and `ULTIMATE_INSTANCE_OWNER`. Runs against the clone in
 * `$ULTIMATE` (default ~/Code/ultimate), so a change there that breaks the isolation fails here.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { testEnv } from './test-env.ts'

const clone = process.env.ULTIMATE ?? join(homedir(), 'Code/ultimate')

test('a test run gets a private user home, the git guard and an owner, like a preview', async () => {
  const instance = await import(pathToFileURL(join(clone, 'extensions/instance/server.ts')).href)
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fawkes-ext-')))
  try {
    const userHome = join(root, 'me')
    mkdirSync(join(userHome, '.ultimate'), { recursive: true })
    writeFileSync(join(userHome, '.ultimate/settings.json'), '{"real": true}')
    mkdirSync(join(userHome, '.ssh'))
    const project = join(root, 'project')
    mkdirSync(project)
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: project })
    git('init', '-q', '-b', 'main')
    git('commit', '-q', '--allow-empty', '-m', 'first')
    const home = join(root, 'test-home')
    mkdirSync(home)

    const env = await testEnv(instance, {
      parent: { PATH: process.env.PATH, ULTIMATE_PORT: '4791', FAWKES_PHASE: 'test' },
      home,
      project,
      userHome,
    })

    const privateHome = join(home, 'user')
    assert.equal(env.HOME, privateHome)
    assert.equal(env.ULTIMATE_USER_HOME, privateHome)
    assert.equal(env.ULTIMATE_HOME, home)
    assert.equal(env.ULTIMATE_PORT, '4791')
    assert.equal(env.ULTIMATE_INSTANCE_OWNER, String(process.pid))
    // ~/.ultimate is a copy, so the test run's writes never reach the real one; the rest is linked back.
    assert.equal(lstatSync(join(privateHome, '.ultimate')).isSymbolicLink(), false)
    assert.equal(JSON.parse(readFileSync(join(privateHome, '.ultimate/settings.json'), 'utf8')).real, true)
    assert.equal(lstatSync(join(privateHome, '.ssh')).isSymbolicLink(), true)
    // The guard: pushes go nowhere, and only the preview's own branches move.
    const config = join(home, 'preview.gitconfig')
    assert.match(readFileSync(config, 'utf8'), /pushInsteadOf/)
    assert.match(readFileSync(config, 'utf8'), /reference-transaction/)
    // ...and git reads it in the project, through an include keyed on the project's real git directory.
    const includes = Object.entries(env).filter(([key, value]) => key.startsWith('GIT_CONFIG_VALUE_') && value === config)
    assert.ok(includes.length > 0)
    assert.equal(env.ULTIMATE_PREVIEW_BRANCH, instance.previewBranch(home))
    assert.ok(git('branch', '--list', env.ULTIMATE_PREVIEW_BRANCH!).toString().trim())
    // Fawkes's variables pass through; role.ts, not previewEnv, keeps an inheriting Ultimate inert.
    assert.equal(env.FAWKES_PHASE, 'test')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('copied user extensions load their own dependencies, and the test run stays off the tailnet', async () => {
  const instance = await import(pathToFileURL(join(clone, 'extensions/instance/server.ts')).href)
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fawkes-ext-')))
  try {
    const userHome = join(root, 'me')
    const extensions = join(userHome, '.ultimate/extensions')
    mkdirSync(extensions, { recursive: true })
    writeFileSync(
      join(userHome, '.ultimate/settings.json'),
      JSON.stringify({ model: 'x', extensions: { enable: ['parallel'], disable: ['sounds'] } }),
    )
    // ~/.ultimate/extensions/annotate links to a checkout elsewhere, the way ~/Code/ultimate-extensions is linked.
    const checkout = join(root, 'code/annotate')
    mkdirSync(join(checkout, 'node_modules/@pierre/diffs'), { recursive: true })
    writeFileSync(join(checkout, 'server.ts'), 'export {}')
    symlinkSync(checkout, join(extensions, 'annotate'))
    // An extension without dependencies gets no link.
    mkdirSync(join(extensions, 'plain'))
    writeFileSync(join(extensions, 'plain/server.ts'), 'export {}')
    // A project that enables tailscale itself: its settings layer over the user's.
    const project = join(root, 'project')
    mkdirSync(join(project, '.ultimate'), { recursive: true })
    writeFileSync(join(project, '.ultimate/settings.json'), '{"extensions":{"enable":["tailscale"]}}')
    const home = join(root, 'test-home')
    mkdirSync(home)

    const env = await testEnv(instance, { parent: { PATH: process.env.PATH }, home, project, userHome })

    const copies = join(home, 'user/.ultimate/extensions')
    assert.equal(lstatSync(join(copies, 'annotate')).isSymbolicLink(), false)
    assert.equal(readlinkSync(join(copies, 'annotate/node_modules')), join(checkout, 'node_modules'))
    assert.ok(existsSync(join(copies, 'annotate/node_modules/@pierre/diffs')))
    assert.equal(existsSync(join(copies, 'plain/node_modules')), false)
    // The private settings disable tailscale on top of the user's own; the real file stays as it was.
    const settings = JSON.parse(readFileSync(join(home, 'user/.ultimate/settings.json'), 'utf8'))
    assert.deepEqual(settings, { model: 'x', extensions: { enable: ['parallel'], disable: ['sounds', 'tailscale'] } })
    // ...and a missing CLI keeps it off the tailnet even where the project's enable wins.
    assert.equal(env.TAILSCALE_COMMAND, join(home, 'no-tailscale'))
    assert.equal(existsSync(env.TAILSCALE_COMMAND!), false)
    assert.equal(
      readFileSync(join(userHome, '.ultimate/settings.json'), 'utf8'),
      JSON.stringify({ model: 'x', extensions: { enable: ['parallel'], disable: ['sounds'] } }),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
