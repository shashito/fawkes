/**
 * The storage hooks against real WAL databases in a temp home: a snapshot holds rows that are still only in the
 * `-wal`, a restore is whole or refused and can run again, modes survive, and a copy of a database being written is
 * consistent, and a snapshot holds every file Ultimate's layout stores, chapters included. The
 * script runs as a child process, as Fawkes runs it, so the exit code is what is checked.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

const script = join(import.meta.dirname, 'storage.ts')

const hook = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })

/** A temp world with a home, a snapshot directory and a test home, removed afterwards. */
async function world(body: (w: { home: string; snap: string; copy: string }) => void | Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'fawkes-storage-'))
  const w = { home: join(root, 'home'), snap: join(root, 'snap'), copy: join(root, 'copy') }
  for (const dir of Object.values(w)) mkdirSync(dir)
  try {
    await body(w)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

/** A WAL database whose writes stay in the `-wal` because the connection never checkpoints; keep it open. */
function walDatabase(path: string, rows: number) {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t (n INTEGER)')
  for (let n = 0; n < rows; n++) db.exec(`INSERT INTO t VALUES (${n})`)
  return db
}

const count = (path: string) => {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return (db.prepare('SELECT count(*) AS c FROM t').get() as { c: number }).c
  } finally {
    db.close()
  }
}

const mode = (path: string) => statSync(path).mode & 0o777

test('a snapshot holds the rows that are only in the -wal, and a restore brings back exactly those', async () => {
  await world(({ home, snap }) => {
    const live = walDatabase(join(home, 'state.sqlite'), 3)
    assert.ok(statSync(join(home, 'state.sqlite-wal')).size > 0)
    assert.equal(hook('snapshot', home, snap).status, 0)

    live.exec('INSERT INTO t VALUES (99)')
    const later = walDatabase(join(home, 'trace.sqlite'), 1)
    for (const suffix of ['-wal', '-shm']) assert.ok(existsSync(join(home, `trace.sqlite${suffix}`)))
    writeFileSync(join(home, 'trace.sqlite-journal'), 'x')

    const restored = hook('restore', snap, home)
    assert.equal(restored.status, 0, restored.stderr)
    assert.equal(count(join(home, 'state.sqlite')), 3)
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      assert.equal(existsSync(join(home, `trace.sqlite${suffix}`)), false, `trace.sqlite${suffix} survived`)
    }
    live.close()
    later.close()
  })
})

test('a restore without a usable snapshot fails and touches nothing; run again with the snapshot back, it succeeds', async () => {
  await world(({ home, snap }) => {
    const live = walDatabase(join(home, 'state.sqlite'), 3)
    assert.equal(hook('snapshot', home, snap).status, 0)
    live.exec('INSERT INTO t VALUES (99)')
    live.close()
    const before = { size: statSync(join(home, 'state.sqlite')).size, wal: existsSync(join(home, 'state.sqlite-wal')) }

    const aside = `${snap}.aside`
    renameSync(snap, aside)
    for (const missing of [snap, aside]) {
      if (missing === aside) {
        // No index: the directory exists, the index is not there.
        mkdirSync(snap)
        renameSync(join(aside, 'state.sqlite'), join(snap, 'state.sqlite'))
      }
      const failed = hook('restore', snap, home)
      assert.notEqual(failed.status, 0)
      assert.match(failed.stderr, /no usable snapshot/)
      assert.equal(statSync(join(home, 'state.sqlite')).size, before.size)
      assert.equal(existsSync(join(home, 'state.sqlite-wal')), before.wal)
    }
    rmSync(snap, { recursive: true })
    renameSync(aside, snap)

    // A corrupt index and a file that is not one of the two are refused too.
    writeFileSync(join(snap, 'index.json'), '{ nope')
    assert.notEqual(hook('restore', snap, home).status, 0)
    writeFileSync(join(snap, 'index.json'), JSON.stringify({ files: [{ name: '../x', present: false, mode: 0 }] }))
    assert.match(hook('restore', snap, home).stderr, /not one of/)
    assert.equal(statSync(join(home, 'state.sqlite')).size, before.size)
  })
})

test('a restore retried after a failure succeeds', async () => {
  await world(({ home, snap }) => {
    const live = walDatabase(join(home, 'state.sqlite'), 3)
    assert.equal(hook('snapshot', home, snap).status, 0)
    live.exec('INSERT INTO t VALUES (99)')
    live.close()
    const snapshotFile = join(snap, 'state.sqlite')
    const kept = `${snapshotFile}.kept`
    renameSync(snapshotFile, kept)

    const failed = hook('restore', snap, home)
    assert.notEqual(failed.status, 0)
    assert.match(failed.stderr, /incomplete: state\.sqlite is missing/)
    assert.equal(count(join(home, 'state.sqlite')), 4)

    renameSync(kept, snapshotFile)
    assert.equal(hook('restore', snap, home).status, 0)
    assert.equal(count(join(home, 'state.sqlite')), 3)
    assert.equal(hook('restore', snap, home).status, 0)
    assert.equal(existsSync(join(home, 'state.sqlite.tmp')), false)
  })
})

test('a file keeps its mode through snapshot and restore, a read-only one included', async () => {
  await world(({ home, snap }) => {
    const state = join(home, 'state.sqlite')
    const trace = join(home, 'trace.sqlite')
    walDatabase(state, 2).close()
    walDatabase(trace, 2).close()
    chmodSync(state, 0o600)
    chmodSync(trace, 0o444)
    assert.equal(hook('snapshot', home, snap).status, 0)
    assert.equal(mode(join(snap, 'state.sqlite')), 0o600)
    assert.equal(mode(join(snap, 'trace.sqlite')), 0o444)

    chmodSync(state, 0o644)
    chmodSync(trace, 0o644)
    for (const suffix of ['', '-wal', '-shm']) rmSync(trace + suffix, { force: true })
    walDatabase(trace, 1).close()
    const restored = hook('restore', snap, home)
    assert.equal(restored.status, 0, restored.stderr)
    assert.equal(mode(state), 0o600)
    assert.equal(mode(trace), 0o444)
    assert.equal(count(trace), 2)
    // A second snapshot over the first works even though its files are read-only.
    assert.equal(hook('snapshot', home, snap).status, 0)
  })
})

test('a copy of a database that is being written is consistent and has the rows from before', async () => {
  await world(async ({ home, copy }) => {
    const path = join(home, 'state.sqlite')
    const live = walDatabase(path, 0)
    live.exec(`WITH RECURSIVE s(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM s WHERE n < 2000)
      INSERT INTO t SELECT n FROM s`)
    const before = count(path)
    // A writer in another process, as the running app is.
    const writer = spawn(
      process.execPath,
      [
        '-e',
        `const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]);
         db.exec('PRAGMA busy_timeout=5000; PRAGMA wal_autocheckpoint=0');
         setInterval(() => db.exec('INSERT INTO t VALUES (-1)'), 2)`,
        path,
      ],
      { stdio: 'ignore' },
    )
    try {
      await new Promise((resolve) => setTimeout(resolve, 300))
      const copied = hook('test-copy', home, copy)
      assert.equal(copied.status, 0, copied.stderr)
    } finally {
      writer.kill()
    }
    const db = new DatabaseSync(join(copy, 'state.sqlite'), { readOnly: true })
    assert.equal((db.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok')
    db.close()
    assert.ok(count(join(copy, 'state.sqlite')) >= before)
    assert.equal(existsSync(join(copy, 'trace.sqlite')), false)
    live.close()
  })
})

// ------------------------------------------------ chapters

/** The path of a chapter's file in a home, its directory made. */
function chapterFile(home: string, chapter: string, name: string) {
  mkdirSync(join(home, 'chapters', chapter), { recursive: true })
  return join(home, 'chapters', chapter, name)
}

const chaptersJson = (active: string) => JSON.stringify({ active, chapters: ['the-beginning', active] })

test('a restore brings back every chapter database and chapters.json as the snapshot found them', async () => {
  await world(({ home, snap }) => {
    const top = walDatabase(join(home, 'state.sqlite'), 1)
    const chapterPath = chapterFile(home, 'fleet-and-release', 'state.sqlite')
    const chapter = walDatabase(chapterPath, 3)
    writeFileSync(join(home, 'chapters.json'), chaptersJson('fleet-and-release'))
    assert.ok(statSync(`${chapterPath}-wal`).size > 0)
    const snapshotted = hook('snapshot', home, snap)
    assert.equal(snapshotted.status, 0, snapshotted.stderr)

    // A newer generation writes to the chapter and moves the active chapter.
    chapter.exec('INSERT INTO t VALUES (99)')
    writeFileSync(join(home, 'chapters.json'), chaptersJson('later'))
    top.close()
    chapter.close()

    const restored = hook('restore', snap, home)
    assert.equal(restored.status, 0, restored.stderr)
    assert.equal(count(chapterPath), 3)
    assert.equal(readFileSync(join(home, 'chapters.json'), 'utf8'), chaptersJson('fleet-and-release'))

    // Replacing the whole chapter database is undone too, and a second restore changes nothing.
    for (const suffix of ['', '-wal', '-shm']) rmSync(chapterPath + suffix, { force: true })
    walDatabase(chapterPath, 7).close()
    assert.equal(hook('restore', snap, home).status, 0)
    assert.equal(count(chapterPath), 3)
    assert.equal(hook('restore', snap, home).status, 0)
    assert.equal(count(chapterPath), 3)
  })
})

test('test-copy carries every chapter database and chapters.json into the test home', async () => {
  await world(({ home, copy }) => {
    const chapter = walDatabase(chapterFile(home, 'fleet-and-release', 'state.sqlite'), 3)
    walDatabase(chapterFile(home, 'other', 'trace.sqlite'), 2).close()
    writeFileSync(join(home, 'chapters.json'), chaptersJson('fleet-and-release'))
    writeFileSync(join(home, 'pending-chapter.json'), '{"to":"next"}')
    // Not chapters: a file, a bad name and a seed are left behind.
    writeFileSync(join(home, 'chapters', 'notes.txt'), 'x')
    walDatabase(chapterFile(home, 'Bad', 'state.sqlite'), 1).close()
    writeFileSync(join(home, 'chapters/other/seed.json'), '{}')

    const copied = hook('test-copy', home, copy)
    assert.equal(copied.status, 0, copied.stderr)
    assert.equal(count(join(copy, 'chapters/fleet-and-release/state.sqlite')), 3)
    assert.equal(count(join(copy, 'chapters/other/trace.sqlite')), 2)
    assert.equal(readFileSync(join(copy, 'chapters.json'), 'utf8'), chaptersJson('fleet-and-release'))
    assert.equal(readFileSync(join(copy, 'pending-chapter.json'), 'utf8'), '{"to":"next"}')
    assert.equal(existsSync(join(copy, 'chapters/Bad')), false)
    assert.equal(existsSync(join(copy, 'chapters/notes.txt')), false)
    assert.equal(existsSync(join(copy, 'chapters/other/seed.json')), false)
    chapter.close()
  })
})

test('a restore removes a chapter database that appeared after the snapshot, and only its databases', async () => {
  await world(({ home, snap }) => {
    walDatabase(join(home, 'state.sqlite'), 1).close()
    assert.equal(hook('snapshot', home, snap).status, 0)

    const appearedPath = chapterFile(home, 'new-chapter', 'state.sqlite')
    const appeared = walDatabase(appearedPath, 2)
    writeFileSync(chapterFile(home, 'new-chapter', 'trace.sqlite-journal'), 'x')
    writeFileSync(chapterFile(home, 'new-chapter', 'seed.json'), '{}')
    const restored = hook('restore', snap, home)
    assert.equal(restored.status, 0, restored.stderr)
    for (const suffix of ['', '-wal', '-shm']) {
      assert.equal(existsSync(appearedPath + suffix), false, `state.sqlite${suffix} survived`)
    }
    assert.equal(existsSync(join(home, 'chapters/new-chapter/trace.sqlite-journal')), false)
    assert.equal(readFileSync(join(home, 'chapters/new-chapter/seed.json'), 'utf8'), '{}')
    assert.equal(hook('restore', snap, home).status, 0)
    appeared.close()
  })
})

test('a restore recreates a chapter that disappeared, and puts pending-chapter.json as it was', async () => {
  await world(({ home, snap }) => {
    walDatabase(chapterFile(home, 'gone', 'state.sqlite'), 4).close()
    writeFileSync(join(home, 'pending-chapter.json'), '{"to":"next"}')
    assert.equal(hook('snapshot', home, snap).status, 0)

    rmSync(join(home, 'chapters'), { recursive: true })
    writeFileSync(join(home, 'pending-chapter.json'), '{"to":"other"}')
    assert.equal(hook('restore', snap, home).status, 0)
    assert.equal(count(join(home, 'chapters/gone/state.sqlite')), 4)
    assert.equal(readFileSync(join(home, 'pending-chapter.json'), 'utf8'), '{"to":"next"}')

    // Absent at the snapshot: removed by a restore.
    rmSync(snap, { recursive: true })
    mkdirSync(snap)
    rmSync(join(home, 'pending-chapter.json'))
    assert.equal(hook('snapshot', home, snap).status, 0)
    writeFileSync(join(home, 'pending-chapter.json'), '{"to":"late"}')
    assert.equal(hook('restore', snap, home).status, 0)
    assert.equal(existsSync(join(home, 'pending-chapter.json')), false)
  })
})

test('an index naming a path outside the chapter layout is refused and the storage is untouched', async () => {
  await world(({ home, snap }) => {
    const chapter = chapterFile(home, 'a', 'state.sqlite')
    walDatabase(chapter, 3).close()
    assert.equal(hook('snapshot', home, snap).status, 0)
    walDatabase(join(home, 'state.sqlite'), 5).close()
    const before = statSync(chapter).size
    const bad = [
      'chapters/Bad/state.sqlite',
      'chapters/a/b/state.sqlite',
      'chapters/a/other.sqlite',
      'chapters/../state.sqlite',
    ]
    for (const name of bad) {
      writeFileSync(join(snap, 'index.json'), JSON.stringify({ files: [{ name, present: false, mode: 0 }] }))
      const refused = hook('restore', snap, home)
      assert.notEqual(refused.status, 0, name)
      assert.match(refused.stderr, /corrupt snapshot index.*not one of/)
      assert.equal(statSync(chapter).size, before)
      assert.equal(count(join(home, 'state.sqlite')), 5)
    }
  })
})

test('an index that does not name every fixed file is refused, so it cannot delete the chapters', async () => {
  await world(({ home, snap }) => {
    const chapter = chapterFile(home, 'a', 'state.sqlite')
    walDatabase(join(home, 'state.sqlite'), 1).close()
    walDatabase(chapter, 3).close()
    assert.equal(hook('snapshot', home, snap).status, 0)
    // The index the hooks wrote before they covered chapters: the two databases of the home only.
    const files = [
      { name: 'state.sqlite', present: true, mode: 0o644 },
      { name: 'trace.sqlite', present: false, mode: 0 },
    ]
    writeFileSync(join(snap, 'index.json'), JSON.stringify({ files }))
    const refused = hook('restore', snap, home)
    assert.notEqual(refused.status, 0)
    assert.match(refused.stderr, /corrupt snapshot index.*does not name chapters\.json, pending-chapter\.json/)
    assert.equal(count(chapter), 3)
  })
})

// ------------------------------------------------ unreadable storage

/** For the tests that make a directory unreadable by its mode, which does not stop root. */
const modes = { skip: process.getuid?.() === 0 && 'root reads a directory whatever its mode' }

/** Run `body` while the directory `path` has mode `locked`, then give it back 0700, so the world can be removed. */
function whileMode<T>(path: string, locked: number, body: () => T) {
  chmodSync(path, locked)
  try {
    return body()
  } finally {
    chmodSync(path, 0o700)
  }
}

test('an unreadable chapters directory fails the snapshot and the test copy: it never counts as no chapters', modes, async () => {
  await world(({ home, snap, copy }) => {
    const chapter = chapterFile(home, 'first', 'state.sqlite')
    walDatabase(chapter, 3).close()
    // The index of an earlier snapshot must not survive the failed one either.
    assert.equal(hook('snapshot', home, snap).status, 0)

    const chapters = join(home, 'chapters')
    // Traversable but not listable: its files are there, and only the listing fails.
    const [snapshotted, copied] = whileMode(chapters, 0o100, () => [
      hook('snapshot', home, snap),
      hook('test-copy', home, copy),
    ])
    for (const failed of [snapshotted, copied]) {
      assert.equal(failed.status, 1, failed.stderr)
      assert.ok(failed.stderr.includes(chapters), failed.stderr)
    }
    assert.equal(existsSync(join(snap, 'index.json')), false)
    assert.match(hook('restore', snap, home).stderr, /no usable snapshot/)
    assert.equal(count(chapter), 3)
  })
})

test('a state.sqlite that cannot be looked up fails the snapshot and the test copy: it never counts as absent', modes, async () => {
  await world(({ home, snap, copy }) => {
    // Behind a link, so that only the lookup of this file fails and not the listing of the chapters too.
    const elsewhere = join(home, 'elsewhere')
    mkdirSync(elsewhere)
    const state = join(home, 'state.sqlite')
    symlinkSync(join(elsewhere, 'state.sqlite'), state)
    walDatabase(join(elsewhere, 'state.sqlite'), 3).close()
    assert.equal(hook('snapshot', home, snap).status, 0)

    const [snapshotted, copied] = whileMode(elsewhere, 0o600, () => [
      hook('snapshot', home, snap),
      hook('test-copy', home, copy),
    ])
    for (const failed of [snapshotted, copied]) {
      assert.equal(failed.status, 1, failed.stderr)
      assert.ok(failed.stderr.includes(state), failed.stderr)
    }
    assert.equal(existsSync(join(snap, 'index.json')), false)
    assert.match(hook('restore', snap, home).stderr, /no usable snapshot/)
    assert.equal(count(state), 3)
  })
})

test('a home that is gone, as on an unmounted volume, fails the snapshot and the test copy', async () => {
  await world(({ home, snap, copy }) => {
    walDatabase(join(home, 'state.sqlite'), 3).close()
    const away = `${home}.away`
    renameSync(home, away)
    for (const failed of [hook('snapshot', home, snap), hook('test-copy', home, copy)]) {
      assert.equal(failed.status, 1, failed.stderr)
      assert.ok(failed.stderr.includes(home), failed.stderr)
    }
    renameSync(away, home)
    assert.match(hook('restore', snap, home).stderr, /no usable snapshot/)
    assert.equal(count(join(home, 'state.sqlite')), 3)
  })
})

test('a link whose target is gone fails the snapshot and the test copy: the link is there, so its data is not absent', async () => {
  for (const name of ['state.sqlite', 'chapters']) {
    await world(({ home, snap, copy }) => {
      const volume = join(home, 'volume')
      const database = name === 'chapters' ? 'chapters/first/state.sqlite' : name
      mkdirSync(dirname(join(volume, database)), { recursive: true })
      walDatabase(join(volume, database), 3).close()
      symlinkSync(join(volume, name), join(home, name))
      assert.equal(hook('snapshot', home, snap).status, 0)

      renameSync(volume, `${volume}.away`)
      for (const failed of [hook('snapshot', home, snap), hook('test-copy', home, copy)]) {
        assert.equal(failed.status, 1, `${name}: ${failed.stderr}`)
        assert.ok(failed.stderr.includes(join(home, name)), failed.stderr)
      }
      renameSync(`${volume}.away`, volume)
      assert.match(hook('restore', snap, home).stderr, /no usable snapshot/)
      assert.equal(count(join(home, database)), 3)
    })
  }
})

test('a chapter folder that is a link is refused by name, never skipped', async () => {
  await world(({ home, snap, copy }) => {
    const state = join(home, 'state.sqlite')
    walDatabase(state, 1).close()
    assert.equal(hook('snapshot', home, snap).status, 0)
    walDatabase(join(home, 'trace.sqlite'), 1).close()

    const real = join(home, 'elsewhere')
    mkdirSync(real)
    walDatabase(join(real, 'state.sqlite'), 3).close()
    mkdirSync(join(home, 'chapters'))
    const link = join(home, 'chapters', 'first')
    symlinkSync(real, link)
    // The restore first: the snapshots that follow remove the index it needs.
    for (const args of [['restore', snap, home], ['snapshot', home, snap], ['test-copy', home, copy]]) {
      const refused = hook(...args)
      assert.equal(refused.status, 1, `${args[0]}: ${refused.stderr}`)
      assert.ok(refused.stderr.includes(link), refused.stderr)
    }
    assert.equal(existsSync(join(snap, 'index.json')), false)
    assert.equal(count(join(real, 'state.sqlite')), 3)
    assert.ok(existsSync(join(home, 'trace.sqlite')), 'the refused restore removed a file')
  })
})

test('a link to a plain file under chapters/ is not a chapter and is ignored, as the file itself would be', async () => {
  await world(({ home, snap, copy }) => {
    const chapter = chapterFile(home, 'first', 'state.sqlite')
    walDatabase(chapter, 3).close()
    writeFileSync(join(home, 'notes.txt'), 'x')
    symlinkSync(join(home, 'notes.txt'), join(home, 'chapters', 'notes'))
    for (const args of [['snapshot', home, snap], ['test-copy', home, copy], ['restore', snap, home]]) {
      const done = hook(...args)
      assert.equal(done.status, 0, `${args[0]}: ${done.stderr}`)
    }
    assert.equal(count(chapter), 3)
    assert.equal(readFileSync(join(home, 'chapters', 'notes'), 'utf8'), 'x')

    // With its target gone, nothing says it was not a chapter.
    rmSync(join(home, 'notes.txt'))
    const refused = hook('snapshot', home, snap)
    assert.equal(refused.status, 1)
    assert.ok(refused.stderr.includes(join(home, 'chapters', 'notes')), refused.stderr)
  })
})

test('a restore into a home whose chapters cannot be listed fails before it changes a file', modes, async () => {
  await world(({ home, snap }) => {
    const state = join(home, 'state.sqlite')
    const chapter = chapterFile(home, 'first', 'state.sqlite')
    walDatabase(state, 1).close()
    walDatabase(chapter, 1).close()
    writeFileSync(join(home, 'chapters.json'), chaptersJson('first'))
    assert.equal(hook('snapshot', home, snap).status, 0)

    // What the failed generation left: each differs from the snapshot, and one file is new.
    for (const path of [state, chapter]) {
      rmSync(path)
      walDatabase(path, 5).close()
    }
    writeFileSync(join(home, 'chapters.json'), chaptersJson('later'))
    writeFileSync(join(home, 'pending-chapter.json'), '{"to":"next"}')

    const chapters = join(home, 'chapters')
    const failed = whileMode(chapters, 0o300, () => hook('restore', snap, home))
    assert.equal(failed.status, 1, failed.stderr)
    assert.ok(failed.stderr.includes(chapters), failed.stderr)
    assert.equal(count(state), 5)
    assert.equal(count(chapter), 5)
    assert.equal(readFileSync(join(home, 'chapters.json'), 'utf8'), chaptersJson('later'))
    assert.equal(readFileSync(join(home, 'pending-chapter.json'), 'utf8'), '{"to":"next"}')

    // Readable again, the same restore goes through.
    assert.equal(hook('restore', snap, home).status, 0)
    assert.equal(count(state), 1)
    assert.equal(count(chapter), 1)
    assert.equal(existsSync(join(home, 'pending-chapter.json')), false)
  })
})

// ------------------------------------------------ Ultimate's layout

/**
 * Ultimate's chapter layout, as `lib/chapters.ts` had it before v2 (66653524): v2 deletes that file and keeps only the
 * home's two databases, while a kept generation from before still has chapters, so the layout is mirrored here.
 */
const CHAPTERS_FILE = 'chapters.json'
const PENDING_CHAPTER = 'pending-chapter.json'
const FIRST_CHAPTER = 'the-beginning'
const chapterFiles = (home: string, name: string) => {
  const dir = name === FIRST_CHAPTER ? home : join(home, 'chapters', name)
  return [join(dir, 'state.sqlite'), join(dir, 'trace.sqlite')]
}

test("a snapshot holds every file Ultimate's layout stores, before v2 and since", async () => {
  await world(({ home, snap }) => {
    const stored: string[] = [join(home, CHAPTERS_FILE), join(home, PENDING_CHAPTER)]
    for (const name of [FIRST_CHAPTER, 'a-later-chapter']) stored.push(...chapterFiles(home, name))
    for (const file of stored) {
      mkdirSync(dirname(file), { recursive: true })
      if (file.endsWith('.sqlite')) walDatabase(file, 1).close()
      else writeFileSync(file, '{}')
    }
    const snapshotted = hook('snapshot', home, snap)
    assert.equal(snapshotted.status, 0, snapshotted.stderr)
    const index: { files: { name: string; present: boolean }[] } = JSON.parse(
      readFileSync(join(snap, 'index.json'), 'utf8'),
    )
    const held = index.files.filter((entry) => entry.present).map((entry) => entry.name)
    assert.deepEqual(held.sort(), stored.map((file) => relative(home, file)).sort())
  })
})

test('wrong arguments print the usage and exit 2', () => {
  for (const args of [[], ['snapshot', 'a'], ['nope', 'a', 'b'], ['constructor', 'a', 'b'], ['restore', 'a', 'b', 'c']]) {
    const result = hook(...args)
    assert.equal(result.status, 2)
    assert.match(result.stderr, /usage: node storage\.ts/)
  }
})
