#!/usr/bin/env node
/**
 * The manifest's `health.command`: healthy once the page on `ULTIMATE_PORT` answers below 400 and, in a test run, the
 * fawkes extension has held the scheduler and finished its setup (it writes `fawkes-held` into the home once both
 * happened). A test run whose hold failed, whose extension never loaded or threw while it registered, never passes, so a
 * generation that breaks the hold or the extension never goes live.
 *
 * The page gets `fawkes.pageTimeout` seconds (`fetch.ts`) from the user's settings only, under `ULTIMATE_USER_HOME` or
 * the home directory as `start.ts` finds them: the manifest's environment does not name the project folder.
 *
 * Usage: `node <this file>`, with the manifest's `[env]` (`ULTIMATE_HOME`, `ULTIMATE_PORT`) and Fawkes's `FAWKES_PHASE`.
 */
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pageTimeout } from './fetch.ts'
import { HELD_MARKER } from './role.ts'

const { ULTIMATE_HOME: home, ULTIMATE_PORT: port, FAWKES_PHASE: phase } = process.env
if (!home || !port) {
  console.error('health.ts needs ULTIMATE_HOME and ULTIMATE_PORT')
  process.exit(2)
}
if (phase === 'test') {
  try {
    statSync(join(home, HELD_MARKER))
  } catch {
    console.error('The fawkes extension has not held the scheduler or finished its setup yet')
    process.exit(1)
  }
}
const timeout = await pageTimeout(process.env.ULTIMATE_USER_HOME || homedir())
const status = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(timeout) }).then(
  (response) => response.status,
  () => 0,
)
process.exit(status > 0 && status < 400 ? 0 : 1)
