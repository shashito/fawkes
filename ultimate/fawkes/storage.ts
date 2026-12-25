/**
 * Fawkes's storage hooks for Ultimate: `snapshot`, `restore` and `test-copy` of what the project's home keeps
 * between runs: the SQLite databases `state.sqlite` and `trace.sqlite`, `chapters.json` and `pending-chapter.json`,
 * and the same two databases of every chapter in `chapters/<name>/` (the first chapter lives in the home itself).
 * Run as `node storage.ts <command> <from> <to>`; exit 0 is success, 1 a failed step (the message on stderr says
 * which file and why), 2 a usage error.
 *
 * A database is copied with `VACUUM INTO`: one read transaction, so the copy is consistent and holds the rows that
 * are still only in the `-wal`, whether or not the app is running. A plain file copy of a live database loses them.
 * The two JSON files are plain files: Ultimate writes them by rename, so a file copy of a live one is whole.
 *
 * A restore also removes a chapter database that did not exist when the snapshot was taken, as it does for a
 * top-level file that was absent: a newer generation's data must not stay behind for the old one to open. So a file
 * counts as absent only when nothing is there (`ENOENT`, and no link whose target is gone) in a home that exists.
 * Anything else fails the command, or a later restore would delete a live file the snapshot could not read.
 */
import {
  chmodSync,
  closeSync,
  copyFileSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** The files of Ultimate's home outside `chapters/`; the index of a snapshot names these and chapter databases only. */
const FILES = ['state.sqlite', 'trace.sqlite', 'chapters.json', 'pending-chapter.json']

/** Which chapter directories count: Ultimate's own rule for a chapter name. */
const CHAPTER_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/

/** The databases of a chapter. */
const CHAPTER_DATABASES = ['state.sqlite', 'trace.sqlite']

/** A copy gives up on a locked database after this long (SQLite's busy timeout, in milliseconds). */
const BUSY_MS = 10_000

const USAGE = `usage: node storage.ts snapshot <home> <snapshot-dir>
       node storage.ts restore <snapshot-dir> <home>
       node storage.ts test-copy <home> <test-home>`

/** One file of a snapshot's `index.json`: its path in the home, whether it existed there, and the mode it had. */
type Entry = { name: string; present: boolean; mode: number }

/** What the index says, checked: a snapshot counts only through it. */
type Plan = Entry[]

// ------------------------------------------------ files

/** The file with its `-wal`, `-shm` and `-journal`: SQLite's companions, which belong to one database file only. */
const withCompanions = (path: string) => ['', '-wal', '-shm', '-journal'].map((suffix) => path + suffix)

const isDatabase = (name: string) => name.endsWith('.sqlite')

/** The file `name` of the storage at `path`, with its companions when it is a database. */
const filesOf = (name: string, path: string) => (isDatabase(name) ? withCompanions(path) : [path])

/** Delete a file; one that is not there is fine. */
const remove = (path: string) => rmSync(path, { force: true })

const modeOf = (path: string) => statSync(path).mode & 0o777

const isMissing = (error: unknown) => (error as { code?: unknown } | null)?.code === 'ENOENT'

/** Whether `path` itself is a link, wherever it points. */
function isLink(path: string) {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch (error) {
    if (isMissing(error)) return false
    throw error
  }
}

/**
 * What `read` finds at `path`, or `absent` when nothing is there; any other error is thrown, naming the path. A link
 * whose target is gone (on an unmounted volume, say) is an error too: its data may come back.
 */
function unlessAbsent<T>(path: string, absent: T, read: () => T): T {
  try {
    return read()
  } catch (error) {
    if (isMissing(error) && !isLink(path)) return absent
    throw new Error(`cannot read ${path}: ${message(error)}`)
  }
}

const pathExists = (path: string) =>
  unlessAbsent(path, false, () => {
    statSync(path)
    return true
  })

const isFile = (path: string) => unlessAbsent(path, false, () => statSync(path).isFile())

const isDirectory = (path: string) => unlessAbsent(path, false, () => statSync(path).isDirectory())

/** Sync the directory of `path`, so a rename into it survives a power loss too. */
function syncDirectory(path: string) {
  const fd = openSync(dirname(path), 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** Write a file durably: a temp file beside it, flushed, then renamed, so it is whole or not there. */
function writeAtomic(path: string, text: string) {
  const temp = `${path}.tmp`
  remove(temp)
  const fd = openSync(temp, 'w', 0o600)
  try {
    writeSync(fd, text)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(temp, path)
  syncDirectory(path)
}

/**
 * Copy the database `source` to `target`: `VACUUM INTO` a temp file beside the target, give it the mode of the
 * source (a read-only database stays read-only, and a restore gives the mode back), then rename it into place. An
 * earlier failed run's temp is removed first, since `VACUUM INTO` refuses a file that exists.
 */
function copyDatabase(source: string, target: string) {
  const temp = `${target}.tmp`
  const mode = modeOf(source)
  for (const leftover of withCompanions(temp)) remove(leftover)
  try {
    const db = new DatabaseSync(source)
    try {
      db.exec(`PRAGMA busy_timeout = ${BUSY_MS}`)
      db.exec(`VACUUM INTO '${temp.replaceAll("'", "''")}'`)
    } finally {
      db.close()
    }
    chmodSync(temp, mode)
    renameSync(temp, target)
  } catch (error) {
    for (const leftover of withCompanions(temp)) remove(leftover)
    throw new Error(`cannot copy ${source} to ${target}: ${message(error)}`)
  }
}

/**
 * Copy the plain file `source` to `target`: a temp file beside it with `mode`, flushed, then renamed, so the target
 * is whole or untouched. `beforeRename` runs once the copy is complete, right before it replaces the target.
 */
function copyPlain(source: string, target: string, mode: number, beforeRename?: () => void) {
  const temp = `${target}.tmp`
  for (const leftover of withCompanions(temp)) remove(leftover)
  try {
    const made = mkdirSync(dirname(target), { recursive: true })
    copyFileSync(source, temp)
    chmodSync(temp, mode)
    const fd = openSync(temp, 'r')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    beforeRename?.()
    renameSync(temp, target)
    syncDirectory(target)
    // A folder made here (a chapter that disappeared) survives a power loss only once each parent is synced too.
    if (made) for (let dir = dirname(target); dir !== dirname(made) && dir !== dirname(dir); dir = dirname(dir)) {
      syncDirectory(dir)
    }
  } catch (error) {
    remove(temp)
    throw new Error(`cannot copy ${source} to ${target}: ${message(error)}`)
  }
}

/** Copy the storage file `name` from `from` to `to`, a database as a consistent copy, a JSON file as it is. */
function copyStorage(name: string, from: string, to: string) {
  const source = join(from, name)
  mkdirSync(dirname(join(to, name)), { recursive: true })
  if (isDatabase(name)) copyDatabase(source, join(to, name))
  else copyPlain(source, join(to, name), modeOf(source))
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

// ------------------------------------------------ chapters

/**
 * The chapter directories of `home`: those under `chapters/` with a valid name; anything else there is not ours. A
 * link to a folder is refused: Ultimate opens the chapter behind it, so skipping it would lose it silently.
 */
function chapterNames(home: string) {
  const chapters = join(home, 'chapters')
  const entries = unlessAbsent(chapters, [], () => readdirSync(chapters, { withFileTypes: true })).filter((entry) =>
    CHAPTER_NAME.test(entry.name),
  )
  const link = entries.find((entry) => entry.isSymbolicLink() && isDirectory(join(chapters, entry.name)))
  if (link) {
    throw new Error(`${join(chapters, link.name)} is a link; a chapter must be a folder of its own, so move it there`)
  }
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
}

/** The chapter databases a home may hold, present or not, for every chapter directory that exists. */
const chapterDatabases = (home: string) =>
  chapterNames(home).flatMap((chapter) => CHAPTER_DATABASES.map((file) => `chapters/${chapter}/${file}`))

/** Every storage file the home may hold, present or not. The home must be there: without it, all would look absent. */
function storageNames(home: string) {
  if (!pathExists(home)) throw new Error(`the home ${home} does not exist`)
  return [...FILES, ...chapterDatabases(home)]
}

/** A relative name the index may hold: a fixed file, or a database of one chapter. */
function isStorageName(name: string) {
  const [folder, chapter, file, ...rest] = name.split('/')
  if (chapter === undefined) return FILES.includes(name)
  return (
    folder === 'chapters' && CHAPTER_NAME.test(chapter) && CHAPTER_DATABASES.includes(file ?? '') && !rest.length
  )
}

// ------------------------------------------------ commands

/** Copy each storage file present in `home` into `dir`, then write the index: last, so the snapshot counts once whole. */
function snapshot(home: string, dir: string) {
  const index = join(dir, 'index.json')
  remove(index)
  const entries: Entry[] = storageNames(home).map((name) => {
    const source = join(home, name)
    const present = pathExists(source)
    if (present) copyStorage(name, home, dir)
    else for (const stale of filesOf(name, join(dir, name))) remove(stale)
    return { name, present, mode: present ? modeOf(join(dir, name)) : 0 }
  })
  try {
    writeAtomic(index, JSON.stringify({ files: entries }, null, 2))
  } catch (error) {
    remove(index)
    throw error
  }
}

/** Read and check the whole snapshot, so that a restore touches nothing unless it can finish. */
function plan(dir: string): Plan {
  const index = join(dir, 'index.json')
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(index, 'utf8'))
  } catch (error) {
    throw new Error(`no usable snapshot in ${dir}: ${index}: ${message(error)}; the storage was left as it is`)
  }
  const corrupt = (why: string) =>
    new Error(`corrupt snapshot index ${index}: ${why}; the storage was left as it is`)
  const files = (parsed as { files?: unknown } | null)?.files
  if (!Array.isArray(files)) throw corrupt('no "files" list')
  const entries: Entry[] = []
  for (const item of files) {
    const { name, present, mode } = (item ?? {}) as Record<string, unknown>
    if (typeof name !== 'string' || !isStorageName(name)) {
      const allowed = `${FILES.join(', ')} or chapters/<name>/(state|trace).sqlite`
      throw corrupt(`${JSON.stringify(name)} is not one of ${allowed}`)
    }
    if (typeof present !== 'boolean') throw corrupt(`"present" of ${name} is not true or false`)
    if (present && (!Number.isInteger(mode) || (mode as number) < 0 || (mode as number) > 0o777)) {
      throw corrupt(`"mode" of ${name} is not a file mode`)
    }
    if (present && !isFile(join(dir, name))) {
      throw new Error(`snapshot ${dir} is incomplete: ${name} is missing; the storage was left as it is`)
    }
    entries.push({ name, present, mode: present ? (mode as number) : 0 })
  }
  // A restore removes every chapter database the index does not name, so an index that does not account for each
  // fixed file (one written before the hooks covered chapters) would delete every chapter: refuse it instead.
  const missing = FILES.filter((name) => !entries.some((entry) => entry.name === name))
  if (missing.length > 0) throw corrupt(`it does not name ${missing.join(', ')}`)
  return entries
}

/**
 * Put the storage of `home` back as the snapshot found it. Each file is whole before the live one is touched (a
 * temp copy beside it, then a rename), and the whole restore can run again after a failure.
 */
function restore(dir: string, home: string) {
  const entries = plan(dir)
  // A chapter database the snapshot did not know was made by the generation being rolled back. Listed before the
  // first change, since a home whose chapters cannot be listed fails the restore.
  const known = new Set(entries.map((entry) => entry.name))
  const appeared = chapterDatabases(home).filter((name) => !known.has(name))
  for (const { name, present, mode } of entries) {
    const live = join(home, name)
    if (!present) {
      for (const path of filesOf(name, live)) remove(path)
      continue
    }
    // The snapshot file is a finished copy with no companions: a file copy of it is consistent.
    // The failed generation's log would replay onto the restored pages.
    copyPlain(join(dir, name), live, mode, () => {
      for (const stale of filesOf(name, live).slice(1)) remove(stale)
    })
  }
  for (const name of appeared) for (const path of withCompanions(join(home, name))) remove(path)
}

/** Copy each storage file present in `home` to `dest`, while the app may be writing. */
function testCopy(home: string, dest: string) {
  for (const name of storageNames(home)) {
    if (pathExists(join(home, name))) copyStorage(name, home, dest)
  }
}

// ------------------------------------------------ main

const [command, from, to, ...rest] = process.argv.slice(2)
const commands: Record<string, (from: string, to: string) => void> = {
  snapshot,
  restore,
  'test-copy': testCopy,
}
const run = command !== undefined && Object.hasOwn(commands, command) ? commands[command] : undefined
if (!run || !from || !to || rest.length > 0) {
  console.error(USAGE)
  process.exit(2)
}
try {
  run(from, to)
} catch (error) {
  console.error(`storage ${command}: ${message(error)}`)
  process.exit(1)
}
