import { execFile } from 'node:child_process'
import { existsSync, realpathSync, writeFileSync } from 'node:fs'
import { access, mkdir, readFile, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { int, obj, oneOf, opt, str } from '@earendil-works/pi-schema'
import {
  defineDoc,
  defineExtension,
  defineTool,
  GenerationTask,
  hook,
  ROOT_CONVERSATION_ID,
  section,
} from '@earendil-works/pi-durable'
import type { ConversationId, Tx } from '@earendil-works/pi-durable'
// Types only: at runtime this folder must not load code from a clone other than the generation it runs in.
import type { ExtensionHost } from 'ultimate/server/extensions.ts'
import type { MessagesApi as MessagesApiType } from 'ultimate/extensions/messages/api.ts'
import type { PauseApi as PauseApiType } from 'ultimate/extensions/pause/api.ts'
import type { SubagentsApi as SubagentsApiType } from 'ultimate/extensions/subagents/api.ts'
import type { ProjectInfo } from 'ultimate/server/project.ts'
import { request, subscribe } from './client.ts'
import { facetRefusal, failedFacets, ignoredText, mayConfirm } from './confirm.ts'
import {
  attentionText,
  causeText,
  eventLine,
  lastSwitched,
  outcome,
  outcomeText,
  rollbackEvent,
  storageText,
} from './facts.ts'
import { cloneGitDir, fawkesSettings, fetchDue, fetchEvery, fetchRemote, lastFetch } from './fetch.ts'
import { appQuery, describeFleet, fleet, fleetCommits } from './fleet.ts'
import type { AppQuery } from './fleet.ts'
import { deferRelease, releaseHold } from './hold.ts'
import { extensionFolder, inspect, resolveClone, setupSteps } from './init.ts'
import { parseVersion, reexecCommand, RELEASES, releaseText, tagOf, upgradeCommand } from './release.ts'
import { INTERVAL, reportInfo, reporter } from './report.ts'
import { HELD_MARKER, role } from './role.ts'
import { shellWord } from './setup.ts'
import { awaitingConfirm, outdated, progress, restoreFailed, rollbackNote, switching, upgradeRefusal } from './step.ts'
import {
  claim,
  installedAt,
  ownerOf,
  readJson,
  readReviewed,
  reviewDecision,
  sharedFolder,
  withLock,
  writeAtomic,
} from './store.ts'
import {
  AUTOFIX_TRIES,
  autofixBrief,
  autofixStep,
  DISK_LOW,
  DISK_SHORT,
  diskLowText,
  diskShort,
  diskStep,
  failureName,
  failingSince,
  failures,
  failureTask,
  giveUpText,
  parseTaskSettings,
  successTask,
} from './tasks.ts'
import type { AutofixRecord, Failure, HostFacts, Owned, Owner } from './tasks.ts'
import type {
  Confirming,
  FawkesEvent,
  FawkesState,
  Generation,
  History,
  Release,
  SetupPreview,
  Status,
  Upgrade,
} from './types.ts'
import { upgrade as runUpgrade, UpgradeFailure } from './upgrade.ts'

const run = promisify(execFile)
/** The pause extension's service, looked up by its name like any `want`. */
const PauseApi = { name: 'pause' } as typeof PauseApiType

/** What this process is to Fawkes, from its environment, which never changes while it runs. */
const fawkes = role(process.env)

/**
 * First-time setup is offered by a real host that does not run under Fawkes. A preview or a test server Ultimate starts
 * carries `ULTIMATE_INSTANCE_OWNER` and is never set up.
 */
const canSetup = fawkes.kind === 'inert' && !process.env.ULTIMATE_INSTANCE_OWNER

/** The ref an upgrade stages unless it names another. */
const DEFAULT_REF = 'origin/main'

/** A ref given by the UI or an agent: plain ref characters only; git also gets `--end-of-options` before it. */
function validRef(ref: unknown): string {
  if (ref === undefined) return DEFAULT_REF
  if (typeof ref !== 'string' || !/^[\w./@^~-]+$/.test(ref)) throw new Error('ref must be a git ref')
  return ref
}

type Shared = {
  connected: boolean
  error?: string
  status?: Status
  generations: Generation[]
  events: FawkesEvent[]
  upgrade?: Upgrade
  confirming?: Confirming
  behind?: Extract<FawkesState, { supervised: true }>['behind']
  release?: Omit<Release, 'reexec'>
  releaseRun?: Promise<void>
  /** When a scheduled fetch was last tried: a failed one (offline) is retried an interval later, not every tick. */
  fetchTried?: number
  /** A scheduled check is under way: a slow fetch never overlaps the next tick's. */
  checking?: boolean
  /** The scheduler is held by this extension until its generation is confirmed. */
  holding: boolean
  /** The last notice about failed facets that do not block the confirm, so each set is told once. */
  ignored?: string
  /** The after-upgrade tasks and autofix run (`followUp`); `followAgain` when another run was asked for meanwhile. */
  following?: boolean
  followAgain?: boolean
  /** What the last run of the tasks failed with, so each message is a notice once. */
  taskProblems?: string[]
  stop?: () => void
  confirmRun?: Promise<void>
  upgradeRun?: Promise<void>
}

const shared = (host: ExtensionHost) =>
  host.resource<Shared>('fawkes.state', () => ({ connected: false, generations: [], events: [], holding: false }))

/** The state of a process that runs under a Fawkes daemon. */
function state(host: ExtensionHost): Extract<FawkesState, { supervised: true }> {
  if (fawkes.kind === 'inert') throw new Error('This Ultimate does not run under Fawkes')
  const s = shared(host)
  return {
    supervised: true,
    generation: fawkes.generation,
    connected: s.connected,
    error: s.error,
    status: s.status,
    generations: s.generations,
    events: s.events,
    upgrade: s.upgrade,
    confirming: s.confirming,
    behind: s.behind,
    release: s.release && s.status && { ...s.release, reexec: reexecCommand(process.env.FAWKES_BIN, shellWord) },
  }
}

/**
 * Hold the scheduler; in a test run a hold that cannot be taken ends the process before the server resumes scheduling,
 * since the copied storage's work must never start there.
 */
function hold(host: ExtensionHost) {
  const s = shared(host)
  try {
    const harness = host.harness()
    harness.hold()
    s.holding = true
    deferRelease(harness, () => shared(host).holding)
  } catch (error) {
    if (fawkes.kind !== 'test') throw error
    console.error(`fawkes: cannot hold the scheduler in a test run, exiting: ${String(error)}`)
    process.exit(1)
  }
}

/**
 * End a test run whose built-in facets failed to load, before it holds the scheduler and passes its health check:
 * once live it could never confirm itself, and would cost a switch, a missed deadline and a storage restore. The line
 * goes to the generation's `app.log`, which `fawkes history` shows.
 */
function endBrokenTest(host: ExtensionHost) {
  const refusal = facetRefusal(host.extensions())
  if (!refusal) return
  console.error(`fawkes: ${refusal}; ending the test run, since this generation could not confirm itself`)
  process.exit(1)
}

/** Release the hold this extension took, unless the user's pause holds the scheduler too (`hold.ts`). */
function release(host: ExtensionHost) {
  const s = shared(host)
  if (!s.holding) return
  s.holding = false
  releaseHold(host.harness(), host.want(PauseApi)?.paused() ?? false)
}

/**
 * Confirm this generation once it is pending and proves it works here, then let the scheduler run. It stops only when
 * the daemon reports this generation is no longer pending (permanent: release; rolled back: this process is stopped);
 * a refused or lost confirm just goes round again on the next status. While the switch is being rolled back it is
 * still pending but no longer confirmable, and the hold stays until the rollback is done.
 *
 * Each new reason it waits or was refused for is a notice (the status line, and the generation's `app.log`, whose
 * tail `fawkes history` keeps after a rollback) and the `confirm` key of its report (a `reported` event in the
 * daemon's log).
 */
async function confirmWhenReady(host: ExtensionHost, socket: string, generation: string) {
  const s = shared(host)
  while (s.stop) {
    const status = s.status
    if (status && status.pending?.generation !== generation) {
      if (status.permanent === generation) s.confirming = { state: 'confirmed' }
      release(host)
      return
    }
    // Confirmed already: wait for the status that says so, rather than confirm again and be refused.
    if (status && awaitingConfirm(status) && s.confirming?.state !== 'confirmed') {
      const verdict = await mayConfirm(host)
      const ignored = ignoredText(failedFacets(host.extensions()).ignored)
      if (ignored && ignored !== s.ignored) host.notice(ignored)
      s.ignored = ignored
      const before = s.confirming
      if (verdict.ok) {
        try {
          await request(socket, 'confirm', { generation })
          s.confirming = { state: 'confirmed' }
          host.notice(`Fawkes: ${generation} confirmed itself and is now permanent`)
        } catch (error) {
          const reason = (error as Error).message
          s.confirming = { state: 'refused', reason }
          if (before?.state !== 'refused' || before.reason !== reason)
            host.notice(`Fawkes: the daemon refused ${generation}'s confirm: ${reason}`)
        }
      } else {
        s.confirming = { state: 'checking', detail: verdict.reason }
        if (before?.state !== 'checking' || before.detail !== verdict.reason)
          host.notice(
            `Fawkes: ${generation} does not confirm itself yet: ${verdict.reason}; unless that clears, it rolls back at its deadline`,
          )
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 2000))
  }
}

/** The remote a ref like `origin/main` names, if the clone has that remote; nothing to fetch otherwise. */
async function remoteOf(repo: string, ref: string) {
  const { stdout } = await run('git', ['remote'], { cwd: repo, timeout: 10_000 })
  return stdout.split('\n').find((remote) => remote && ref.startsWith(`${remote}/`))
}

/**
 * Count the commits on `ref` that the running generation lacks, fetching its remote first when `fetch` is `true`, or
 * when it is `'due'` and nobody fetched the clone within `fawkes.fetchEvery` (`fetch.ts`). A failure is kept for the
 * popover and rethrown, so an upgrade never stages a ref it could not fetch.
 */
async function check(host: ExtensionHost, fetch: boolean | 'due', ref = DEFAULT_REF) {
  const s = shared(host)
  const repo = host.ultimateRoot
  let gitDir: string | undefined
  try {
    gitDir = await cloneGitDir(repo)
    if (fetch === 'due') {
      const every = await fetchEvery(host.userHome)
      const last = Math.max((await lastFetch(gitDir)) ?? 0, s.fetchTried ?? 0)
      fetch = fetchDue(last || undefined, every, Date.now())
      if (fetch) s.fetchTried = Date.now()
    }
    if (fetch) {
      const remote = await remoteOf(repo, ref)
      if (remote) await fetchRemote(gitDir, remote)
    }
    const range = `HEAD..${ref}`
    const { stdout } = await run(
      'git',
      ['log', '--format=%h\t%s', '--max-count=20', '--end-of-options', range],
      { cwd: repo, timeout: 10_000 },
    )
    const { stdout: count } = await run('git', ['rev-list', '--count', '--end-of-options', range], {
      cwd: repo,
      timeout: 10_000,
    })
    s.behind = {
      ref,
      count: Number(count.trim()),
      commits: stdout
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [sha, ...subject] = line.split('\t')
          return { sha, subject: subject.join('\t') }
        }),
      checkedAt: Date.now(),
      fetchedAt: await lastFetch(gitDir),
    }
  } catch (error) {
    s.behind = {
      ref,
      count: s.behind?.count ?? 0,
      commits: s.behind?.commits ?? [],
      checkedAt: Date.now(),
      fetchedAt: gitDir ? await lastFetch(gitDir) : s.behind?.fetchedAt,
      error: (error as Error).message.split('\n')[0],
    }
    throw error
  }
}

/** How often GitHub is asked for the newest release. */
const RELEASE_EVERY = 24 * 3_600_000

/** The release check is off with `FAWKES_NO_UPDATE_CHECK` set, in the daemon's environment or the manifest's `[env]`. */
const releaseCheck = !process.env.FAWKES_NO_UPDATE_CHECK

/**
 * Read the installed binary's version, and once a day (or when `force`d) ask GitHub for the newest release. The
 * daemon's `FAWKES_BIN` is the path it was started from, where `install.sh` renames the new binary into place, so
 * `--version` there says what a daemon restart would run. A check GitHub does not answer keeps the last answer and
 * is retried at the next tick. It never throws: a timer runs it, and a rejection nobody handles would end the host.
 */
function checkRelease(host: ExtensionHost, force = false): Promise<void> {
  const s = shared(host)
  // A forced check that finds an hourly one under way runs after it, so Check now always asks GitHub.
  if (force && s.releaseRun) return s.releaseRun.then(() => checkRelease(host, true))
  s.releaseRun ??= (async () => {
    const bin = process.env.FAWKES_BIN
    const printed = bin
      ? await run(bin, ['--version'], { timeout: 5_000 }).then(
          ({ stdout }) => stdout.trim().replace(/^fawkes /, ''),
          () => undefined,
        )
      : undefined
    // Only a version it can compare: anything else would hide a newer release behind it.
    const installed = printed && parseVersion(printed) ? printed : undefined
    const repo = dirname(dirname(extensionFolder()))
    const command = upgradeCommand(existsSync(join(repo, 'Cargo.toml')) ? repo : undefined, shellWord)
    let latest = s.release?.latest ?? null
    let checkedAt = s.release?.checkedAt ?? 0
    if (force || Date.now() - checkedAt >= RELEASE_EVERY) {
      try {
        const answer = await fetch(`${RELEASES}/latest`, {
          method: 'HEAD',
          redirect: 'manual',
          signal: AbortSignal.timeout(10_000),
        })
        latest = tagOf(answer.status, answer.headers.get('location'))
        checkedAt = Date.now()
      } catch {
        // Offline, or GitHub answered something else: the last answer stands until the next tick asks again.
      }
    }
    s.release = { latest, installed, command, checkedAt }
  })()
    // The extension's folder can vanish for a moment (install.sh swaps it in two renames): the next tick tries again.
    .catch(() => undefined)
    .finally(() => (s.releaseRun = undefined))
  return s.releaseRun
}

/**
 * Fetch `ref`, then `fawkes upgrade` it: one call that stages, tests and switches. Runs in the background. In the live app
 * the switch stops this process, and the new generation confirms itself after its boot or is rolled back.
 */
function upgrade(host: ExtensionHost, socket: string, ref: string) {
  const s = shared(host)
  if (s.upgradeRun) throw new Error(`An upgrade to ${s.upgrade?.ref} is already running`)
  const refusal = upgradeRefusal(s.status)
  if (refusal) throw new Error(refusal)
  const bin = process.env.FAWKES_BIN
  if (!bin) throw new Error('FAWKES_BIN is not set, though Fawkes sets it for every app it starts')
  const upgrade: Upgrade = { ref, state: 'fetching', since: s.events.at(-1)?.seq ?? 0, at: Date.now() }
  const set = (next: Partial<Upgrade>) => (s.upgrade = Object.assign(upgrade, next, { at: Date.now() }))
  s.upgrade = upgrade
  s.upgradeRun = (async () => {
    try {
      await check(host, true, ref)
    } catch (error) {
      set({ state: 'failed', error: { message: `cannot check ${ref}: ${(error as Error).message.split('\n')[0]}` } })
      return
    }
    set({ state: 'running' })
    try {
      set({ state: 'switched', result: await runUpgrade(bin, socket, ref) })
    } catch (error) {
      // The switch stopped this process's group and `upgrade` with it, before its answer: no failure, this process ends too.
      if (error instanceof UpgradeFailure && error.signal && switching(s.status)) return
      set({ state: 'failed', error: error instanceof UpgradeFailure ? error.error : { message: String(error) } })
    }
  })().finally(() => (s.upgradeRun = undefined))
}

const text = (value: string) => ({ output: [{ type: 'text' as const, text: value }] })

/** The upgrade this process started, in one line. */
function upgradeLine({ ref, state, result, error }: Upgrade, status: Status | undefined) {
  if (state === 'fetching') return `Upgrade to ${ref}: fetching it.`
  if (state === 'running') return `Upgrade to ${ref}: fawkes upgrade runs${status?.busy ? ` (${status.busy})` : ''}.`
  if (state === 'switched' && result)
    return `Upgrade to ${ref}: switched to ${result.generation}${result.existing ? ' (already built)' : ''}; it confirms itself by ${result.deadline}.`
  const at = error?.step ? ` at its ${error.step} step` : ''
  return `Upgrade to ${ref} failed${at}: ${error?.code ? `${error.code}: ` : ''}${error?.message ?? 'no reason'}${error?.log ? ` (log: ${error.log})` : ''}`
}

/** How the latest switch ended, with where it went and what became of the storage when it rolled back. */
function lastSwitchLine(state: Extract<FawkesState, { supervised: true }>) {
  const target = lastSwitched(state.generations)
  const decided = target && outcome(state.status, state.generations, target.id)
  if (!decided || decided.state === 'waiting') return undefined
  const event = rollbackEvent(state.events, decided.generation)
  const more = [event?.to && `back to ${event.to}`, event?.storage && storageText(event.storage)].filter(Boolean)
  return `Last switch: ${outcomeText(decided)}${more.length ? `; ${more.join('; ')}` : ''}.`
}

function describe(state: FawkesState) {
  if (!state.supervised) return 'This Ultimate does not run under Fawkes.'
  const { status, generations } = state
  if (!status) return `This Ultimate runs as ${state.generation}; the Fawkes daemon has not answered yet.`
  const pending = awaitingConfirm(status)
  const lines = [
    `Running ${state.generation} (permanent ${status.permanent ?? 'none'}${status.version ? `, daemon ${status.version}` : ''}).`,
    outdated(status),
    pending && `${pending.generation} awaits its confirm by ${pending.deadline}, or rolls back to ${pending.previous ?? 'nothing'}.`,
    rollbackNote(status),
    status.busy && `In progress: ${status.busy}.`,
    status.actions && `Fawkes accepts now: ${status.actions.join(', ') || 'nothing'}.`,
    lastSwitchLine(state),
    state.upgrade && upgradeLine(state.upgrade, status),
  ].filter((line): line is string => !!line)
  for (const g of generations.slice(-6).reverse())
    lines.push(
      `${g.id} ${g.ref}@${g.commit.slice(0, 8)} ${g.state}${g.state === 'rolled_back' ? ` (${causeText(g.rollback_cause, g.rollback_reason)})` : ''}`,
    )
  const recent = state.events.filter((event) => event.kind !== 'progress').slice(-5)
  if (recent.length) lines.push('Recent events:', ...recent.map((event) => `  ${event.at} ${eventLine(event)}`))
  if (state.behind) lines.push(`${state.behind.ref} has ${state.behind.count} commits this generation lacks.`)
  const release = releaseText(state.release, status)
  if (release) lines.push(release)
  return lines.join('\n')
}

/**
 * What an agent must know right now: a pending confirm, a rollback of the last hour, an old daemon, and beside any of
 * them a low disk, as a sentence of its own. Nothing otherwise.
 */
function attention(state: FawkesState) {
  if (!state.supervised || !state.status) return undefined
  return attentionText(upgradeAttention(state), state.status)
}

/** The sentence for what concerns upgrades: a pending confirm, an old daemon, a rollback under way or of the last hour. */
function upgradeAttention(state: Extract<FawkesState, { supervised: true }>) {
  const pending = awaitingConfirm(state.status)
  if (pending) return `${pending.generation} awaits its confirm by ${pending.deadline}.`
  const target = lastSwitched(state.generations)
  const decided = target && outcome(state.status, state.generations, target.id)
  const recent = Date.now() - Date.parse(target?.rolled_back_at ?? '') < 3_600_000
  const failed = recent && (decided?.state === 'rolled_back' || decided?.state === 'storage_failed')
  return outdated(state.status) ?? rollbackNote(state.status) ?? (failed ? lastSwitchLine(state) : undefined)
}

/** What a conversation last heard from `attention`, so a note comes only when it changed. */
const Seen = defineDoc<{ text?: string }>({
  kind: 'fawkes.seen',
  checkpointWhen: () => false,
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({}),
})

/**
 * A per-input note when what needs an agent's attention changed since its conversation last heard; a prompt section
 * stays the same between turns, so the prompt stays cached. Once it no longer applies, one note says so.
 */
async function attentionNote(host: ExtensionHost, tx: Tx, conversationId: ConversationId) {
  const current = state(host)
  const now = attention(current) ?? ''
  const seen = await tx.doc(Seen, conversationId)
  if ((seen.text ?? '') === now) return undefined
  seen.text = now
  const running = current.generation
  return {
    entries: [
      {
        kind: 'fawkes.note',
        data: {},
        model: [
          {
            role: 'user' as const,
            content: now ? `Fawkes: ${now}` : `Fawkes: ${running} runs; nothing needs attention.`,
            timestamp: Date.now(),
          },
        ],
      },
    ],
  }
}

/** The live generation's socket; every action that moves the app refuses elsewhere (a test run, an inert process). */
function liveSocket() {
  if (fawkes.kind !== 'live') throw new Error('This Ultimate is not the live generation of a Fawkes daemon')
  return fawkes.socket
}

// ------------------------------------------------ after upgrades and autofix

/** Core services, looked up by name like `PauseApi`. */
const MessagesApi = { name: 'messages' } as typeof MessagesApiType
const SubagentsApi = { name: 'subagents' } as typeof SubagentsApiType

/** What one run of the tasks knows: the daemon's status, the shared folder and who receives what. */
type TaskRun = {
  host: ExtensionHost
  socket: string
  status: Status
  folder: string
  projects: ProjectInfo[]
  /** This host's own project, which `tell` refuses: its @ultimate is reached with `send`. */
  own: string
  /** Who gets the upgrade tasks and the autofix give-ups (`afterUpgrade.project`). */
  coordinator: string
  /** When the tasks first ran on this machine: what happened before is the state they found. */
  installed: number
  /** The Ultimate clone every generation comes from. */
  clone: string
  facts: HostFacts
}

/** A one-way message to `project`'s @ultimate. `requestId` keeps `send` from delivering one twice. */
async function deliver(run: TaskRun, project: string, text: string, requestId: string) {
  const messages = run.host.need(MessagesApi)
  try {
    if (project === run.own) {
      await messages.send(ROOT_CONVERSATION_ID, { to: '@ultimate', text, reply: false }, requestId, BACKGROUND_CONTEXT)
      return
    }
    const from = await run.host.need(SubagentsApi).standing('ultimate', BACKGROUND_CONTEXT)
    await messages.tell(from, { project, text, reply: false }, BACKGROUND_CONTEXT)
  } catch (error) {
    throw new Error(`cannot reach ${project}'s @ultimate, retrying at the next tick: ${(error as Error).message}`)
  }
}

/** The extensions this host loads beyond the built-in ones, with who owns each folder. */
const inventory = (run: TaskRun): Promise<Owned[]> =>
  Promise.all(
    run.host
      .extensions()
      .filter((extension) => extension.enabled && extension.source !== 'builtin')
      .map(async ({ name, source, path }) => ({
        name,
        source,
        ...(await ownerOf(path, run.projects).catch(() => ({ path }))),
      })),
  )

/**
 * Review what the commits not yet reviewed offer every extension, once for all hosts: under `review.lock`, the first
 * run only records this commit, a commit the reviewed tips already cover brings nothing, and a delivered review records
 * the new tips. A generation confirmed before the extension was installed is the state it found, not an upgrade.
 */
async function review(run: TaskRun, running: Generation, instructions: string | true) {
  const to = running.commit
  await withLock(join(run.folder, 'review.lock'), async () => {
    const mark = join(run.folder, 'reviewed')
    const reviewed = await readReviewed(mark)
    if (!reviewed) return writeAtomic(mark, `${to}\n`)
    if (!(Date.parse(running.confirmed_at ?? '') >= run.installed)) return
    const decision = await reviewDecision(run.host.ultimateRoot, reviewed, to)
    if (decision.state === 'skip') return
    const facts = {
      ...run.facts,
      generation: running.id,
      ref: running.ref,
      clone: run.clone,
      from: decision.from,
      to,
      reviewed,
      count: decision.count,
      inventory: await inventory(run),
    }
    await deliver(run, run.coordinator, successTask(instructions, extensionFolder(), facts), `fawkes-review-${to}`)
    await writeAtomic(mark, decision.tips.map((tip) => `${tip}\n`).join(''))
    const commits = decision.count === 1 ? 'the new Ultimate commit' : `the ${decision.count} new Ultimate commits`
    run.host.notice(`Fawkes: asked ${run.coordinator}'s @ultimate to review ${commits} up to ${to.slice(0, 8)}`)
  })
}

/** Ask for an investigation of `failure`, once for all hosts: its claim, dropped again when the delivery fails. */
async function investigate(run: TaskRun, failure: Failure, instructions: string | true) {
  const claimed = join(run.folder, failure.key)
  if (!(await claim(claimed))) return
  try {
    // The log tails are in the `history` result, and the events of the generation may be older than the stream kept.
    const [history, log] = await Promise.all([
      request<History>(run.socket, 'history'),
      request<{ events: FawkesEvent[] }>(run.socket, 'log', { limit: 1000 }),
    ])
    const text = failureTask(instructions, run.facts, failure, { status: run.status, history, events: log.events })
    await deliver(run, run.coordinator, text, `fawkes-${failure.key}`)
  } catch (error) {
    await rm(claimed, { force: true })
    throw error
  }
  run.host.notice(`Fawkes: asked ${run.coordinator}'s @ultimate to investigate ${failureName(failure)}`)
}

/**
 * Tell the coordinator about a low disk, once per episode for all hosts: the first to claim `disk-low` delivers, and the
 * file, naming its manifest, stays until that host's daemon says the disk is not low and has `min_free` + 5 GB free
 * (`diskStep`), so a disk that swings across the daemon's recovery line is told once. Above `min_free` + 1 GB the
 * message is a quiet line; an episode that starts below it, or runs below it later, asks once for an investigation, under
 * a second claim, `disk-short`, which the claimer removes with `disk-low` at the end. Each claim comes before the
 * delivery, since a full disk may take the write after it, and goes again when the delivery fails, so the next tick
 * retries. The whole step runs under `disk.lock`, so one host's claim, removal of a stale `disk-short` or failed
 * delivery never interleaves with another's escalation.
 */
async function diskLow(run: TaskRun) {
  const { disk } = run.status
  if (!disk) return
  const file = join(run.folder, DISK_LOW)
  const shortFile = join(run.folder, DISK_SHORT)
  const me = run.facts.manifest
  await withLock(join(run.folder, 'disk.lock'), async () => {
    const claimer = await readFile(file, 'utf8').then(
      (text) => text.trim(),
      () => undefined,
    )
    const shortTold = await access(shortFile).then(
      () => true,
      () => false,
    )
    const step = diskStep(disk, claimer, shortTold, me)
    if (step === 'clear') {
      await rm(shortFile, { force: true })
      return rm(file, { force: true })
    }
    if (step === 'idle') return
    const at = new Date().toISOString()
    const taken: string[] = []
    const urgent = diskShort(disk)
    try {
      if (step === 'claim') {
        if (!(await claim(file, `${me}\n`))) return
        taken.push(file)
        // A `disk-short` left by an episode whose end was cut short is not this episode's.
        await rm(shortFile, { force: true })
      }
      if (urgent) {
        if (!(await claim(shortFile, `${me}\n`))) return
        taken.push(shortFile)
      }
      const stateDir = run.status.state_dir ?? 'its state directory'
      await deliver(run, run.coordinator, diskLowText({ ...run.facts, disk, stateDir }), `fawkes-disk-low-${at}`)
    } catch (error) {
      await Promise.all(taken.map((path) => rm(path, { force: true })))
      throw error
    }
    run.host.notice(
      urgent
        ? `Fawkes: asked ${run.coordinator}'s @ultimate to find what takes the disk space`
        : `Fawkes: told ${run.coordinator}'s @ultimate the disk is getting low (no action needed)`,
    )
  })
}

/**
 * Keep listed extension `name` loading: a try goes to the project that owns its folder (else to the coordinator, to
 * route it), the next one 30 minutes later, then the coordinator tells the user. One record for all hosts, under its
 * lock. A host that does not load the extension leaves it to those that do.
 */
async function autofix(run: TaskRun, name: string) {
  const extension = run.host
    .extensions()
    .find((each) => each.name === name && each.enabled && each.source !== 'builtin')
  if (!extension) return
  const error = failedFacets([extension]).ignored.length ? extension.server?.error : undefined
  await withLock(join(run.folder, `autofix-${name}.lock`), async () => {
    const file = join(run.folder, `autofix-${name}.json`)
    const record = await readJson<AutofixRecord>(file)
    const now = Date.now()
    const step = autofixStep(record, error !== undefined, now, run.facts.host)
    // The record is written before the delivery and put back when it fails: a delivered message whose record was
    // never written would be sent again at every tick.
    const send = async (project: string, text: string, next: AutofixRecord, requestId: string) => {
      await writeAtomic(file, JSON.stringify(next))
      try {
        await deliver(run, project, text, requestId)
      } catch (failure) {
        if (record) await writeAtomic(file, JSON.stringify(record))
        else await rm(file, { force: true })
        throw failure
      }
    }
    if (step === 'recovered') {
      await rm(file, { force: true })
      run.host.notice(`Fawkes: ${name} loads again`)
    } else if (step === 'try' && error !== undefined) {
      const attempt = (record?.tries ?? 0) + 1
      const owner = await ownerOf(extension.path, run.projects).catch((): Owner => ({ path: extension.path }))
      const target = owner.project ?? run.coordinator
      const brief = autofixBrief({
        ...run.facts,
        ...owner,
        name,
        error,
        attempt,
        previous: record?.error,
        clone: run.clone,
      })
      const next = { error, tries: attempt, lastTry: now, host: run.facts.host }
      await send(target, brief, next, `fawkes-autofix-${name}-${attempt}-${now}`)
      run.host.notice(`Fawkes: asked ${target}'s @ultimate to repair ${name} (try ${attempt} of ${AUTOFIX_TRIES})`)
    } else if (step === 'give-up' && record && error !== undefined) {
      const { path } = await ownerOf(extension.path, run.projects).catch((): Owner => ({ path: extension.path }))
      const text = giveUpText({ ...run.facts, name, path, error, tries: record.tries })
      await send(run.coordinator, text, { ...record, gaveUp: true }, `fawkes-autofix-${name}-gave-up-${record.lastTry}`)
      run.host.notice(
        `Fawkes: autofix gave up on ${name} after ${record.tries} tries; asked ${run.coordinator}'s @ultimate to tell the user`,
      )
    }
  })
}

/** One run of every task, in the live generation once it is permanent. Returns what failed, one message each. */
async function runTasks(host: ExtensionHost, socket: string, generation: string): Promise<string[]> {
  const s = shared(host)
  const status = s.status
  const running = s.generations.find((g) => g.id === generation)
  if (!status || status.permanent !== generation || !running) return []
  const settings = parseTaskSettings(await fawkesSettings(host.userHome))
  const folder = sharedFolder(host.userHome)
  await mkdir(folder, { recursive: true })
  const installed = await installedAt(folder)
  const projects = await host.projects()
  const own = projects.find((project) => project.current)?.name ?? basename(host.projectRoot)
  const run: TaskRun = {
    host,
    socket,
    status,
    folder,
    projects,
    own,
    coordinator: settings.project ?? own,
    installed,
    clone: dirname(await cloneGitDir(host.ultimateRoot)),
    facts: { host: status.name, manifest: status.manifest ?? status.name },
  }
  // Each task on its own: a review that cannot be delivered never holds up an investigation or a repair.
  const problems: string[] = []
  const collect = (work: () => Promise<void>) =>
    work().catch((error: unknown) => void problems.push((error as Error).message.split('\n')[0]))
  const { success, failure } = settings
  if (success !== false) await collect(() => review(run, running, success))
  if (failure !== false)
    for (const each of failures(status.name, status, s.generations, s.events, failingSince(installed, Date.now())))
      await collect(() => investigate(run, each, failure))
  for (const name of settings.autofix) await collect(() => autofix(run, name))
  // Not an upgrade task: it runs whatever `afterUpgrade` says.
  await collect(() => diskLow(run))
  return problems
}

/**
 * Run the tasks, never two at a time: one asked for while one runs follows it. Whatever fails is a notice, once per
 * distinct message, never an unhandled rejection.
 */
function followUp(host: ExtensionHost, socket: string, generation: string) {
  const s = shared(host)
  if (s.following) {
    s.followAgain = true
    return
  }
  s.following = true
  s.followAgain = false
  void (async () => {
    const problems = await runTasks(host, socket, generation).catch((error: unknown) => [
      (error as Error).message.split('\n')[0],
    ])
    for (const problem of problems) if (!s.taskProblems?.includes(problem)) host.notice(`Fawkes: ${problem}`)
    s.taskProblems = problems
  })()
    .catch((error: unknown) => console.error(`fawkes: the after-upgrade tasks failed: ${String(error)}`))
    .finally(() => {
      s.following = false
      if (s.followAgain) followUp(host, socket, generation)
    })
}

// ------------------------------------------------ first-time setup

/** What `init.ts` needs to inspect this host: the clone it runs from and the homes of the user and of Fawkes. */
const initOptions = (host: ExtensionHost) => ({
  project: host.projectRoot,
  clone: host.ultimateRoot,
  userHome: host.userHome,
  fawkesHome: process.env.FAWKES_HOME || join(host.userHome, '.fawkes'),
})

/** The state of a process that does not run under Fawkes: ready once `init.ts` has nothing left to write. */
async function inertState(host: ExtensionHost): Promise<FawkesState> {
  if (!canSetup) return { supervised: false, setup: false, ready: false }
  const ready = await inspect(initOptions(host)).then(
    ({ pieces }) => pieces.every((piece) => piece.state === 'there'),
    () => false,
  )
  return { supervised: false, setup: true, ready }
}

/** The command that runs `init.ts` for this host; `--ultimate` only where a terminal would not find this clone itself. */
function initCommand(host: ExtensionHost, project: string) {
  const found = (() => {
    try {
      return resolveClone({ env: process.env, userHome: host.userHome })
    } catch {
      return undefined
    }
  })()
  const flag = found === realpathSync(host.ultimateRoot) ? '' : ` --ultimate ${shellWord(host.ultimateRoot)}`
  return `node ${shellWord(join(extensionFolder(), 'init.ts'))}${flag} ${shellWord(project)}`
}

export const actions = {
  /**
   * No arguments → the terminal steps that set this host up, from what `init.ts` finds missing, with the manifest that
   * already sets it up: the card reads them here again after any reload, so they are never only in a closed popover.
   */
  async setupPreview(_args: unknown, { host }: { host: ExtensionHost }): Promise<SetupPreview> {
    try {
      if (!canSetup) throw new Error('This Ultimate already runs under Fawkes, or is a preview or test server')
      const options = initOptions(host)
      const plan = await inspect(options)
      const missing = plan.pieces.some((piece) => piece.state !== 'there')
      const refusals = plan.pieces.filter((piece) => piece.state === 'refused')
      const steps = await setupSteps({
        extension: extensionFolder(),
        fawkesHome: options.fawkesHome,
        manifest: plan.existing?.file,
        init: missing ? initCommand(host, plan.project) : undefined,
      })
      return {
        steps,
        missing,
        existing: plan.existing,
        error: refusals.length ? refusals.map((piece) => `${piece.name}: ${piece.reason}`).join('\n') : undefined,
      }
    } catch (error) {
      return { error: (error as Error).message }
    }
  },
  /** No arguments → what the status line shows. */
  async state(_args: unknown, { host }: { host: ExtensionHost }) {
    return fawkes.kind === 'inert' ? inertState(host) : state(host)
  },
  /**
   * No arguments → the step of this app's transaction for Ultimate's `status` extension, `{ label, index, total }`, or
   * null outside one and outside the live generation. Read-only.
   */
  async projectProgress(_args: unknown, { host }: { host: ExtensionHost }) {
    return fawkes.kind === 'live' ? progress(shared(host).status) : null
  },
  /** No arguments → fetch the clone and count the commits an upgrade would bring. */
  async check(_args: unknown, { host }: { host: ExtensionHost }) {
    liveSocket()
    // A failure is shown in the popover from the state.
    await Promise.all([check(host, true).catch(() => undefined), releaseCheck && checkRelease(host, true)])
    return state(host)
  },
  /** `{ ref? }` → start an upgrade to `ref` (default origin/main). */
  async upgrade(args: unknown, { host }: { host: ExtensionHost }) {
    upgrade(host, liveSocket(), validRef((args as { ref?: unknown } | null)?.ref))
    return state(host)
  },
  /** No arguments → confirm the pending generation now, without waiting for its own checks. */
  async confirm(_args: unknown, { host }: { host: ExtensionHost }) {
    const socket = liveSocket()
    const pending = awaitingConfirm(shared(host).status)
    if (!pending) throw new Error('No generation awaits a confirm')
    await request(socket, 'confirm', { generation: pending.generation })
    return state(host)
  },
  /** No arguments → roll the pending generation back to the permanent one now (code and storage), or retry a failed restore. */
  async rollback(_args: unknown, { host }: { host: ExtensionHost }) {
    const socket = liveSocket()
    const { status } = shared(host)
    if (!awaitingConfirm(status) && !restoreFailed(status)) throw new Error('No generation awaits a confirm')
    // The rollback stops this process when it is the pending one: its answer may never arrive.
    void request(socket, 'rollback', undefined, { timeout: 600_000 }).catch((error: unknown) =>
      host.notice(`Fawkes rollback: ${String(error)}`),
    )
    return state(host)
  },
}
/** The status line polls `state`, and Ultimate's `status` extension `projectProgress`. */
export const pollActions = ['state', 'projectProgress']
/** Moving the live process is the user's call. */
export const userActions = ['upgrade', 'confirm', 'rollback']

export default function fawkesExtension(host: ExtensionHost) {
  if (fawkes.kind === 'inert') return defineExtension({ name: 'fawkes' })
  const daemon = fawkes
  const s = shared(host)
  // Set as the very last step of this function. A test run writes its marker only once it is set (below).
  let loaded = false
  host.want(PauseApi)
  // The after-upgrade tasks and autofix run in the live generation alone, and only once it is permanent (`runTasks`).
  const follow = () => daemon.kind === 'live' && followUp(host, daemon.socket, daemon.generation)
  // Only the live generation tells the daemon about itself; a test run is not the app people open.
  const reports =
    daemon.kind === 'live'
      ? reporter({
          read: () => reportInfo(host.system(), host.home, s.confirming),
          send: (info) => request(daemon.socket, 'report', { generation: daemon.generation, info }),
          fail: (message) => console.error(`fawkes: cannot report to the daemon: ${message}`),
        })
      : undefined
  // Before the server resumes scheduling (it waits for every opener): a test run never resumes the copied storage's
  // work, and a new live generation resumes it only once it is confirmed, so a rollback forgets nothing that ran.
  // Every open holds again until then: a failed core swap reopens a new harness in this same process.
  host.onOpen(async () => {
    // Every facet has loaded (or failed) by the time the host runs its openers.
    if (daemon.kind === 'test') endBrokenTest(host)
    if (daemon.kind === 'test' || s.confirming?.state !== 'confirmed') hold(host)
    // Read by health.ts: a test run passes its health check only once this facet held the scheduler and its whole setup
    // ran. An extension that throws late in its setup (as a call to a removed `host.onRelease` did) has registered
    // some of its openers by then, and a host may still run them: without `loaded` that test run would pass and fail
    // only once live. Fawkes removes the test home before every test, so the marker never outlives the run that wrote it.
    if (daemon.kind === 'test' && loaded) writeFileSync(join(host.home, HELD_MARKER), new Date().toISOString())
    if (!s.stop) {
      s.stop = subscribe(daemon.socket, {
        connected: (connected, error) => {
          s.connected = connected
          s.error = connected ? undefined : error
          if (connected) {
            reports?.connected()
            void reports?.tick()
          }
        },
        status: (status) => {
          const first = !s.status
          s.status = status
          // At open, the tasks run as soon as the daemon's first status says whether this generation is permanent.
          if (first) follow()
        },
        history: (generations) => (s.generations = generations),
        event: (event) => {
          // A reconnect without `since` (after a facet reload) replays events this process already has.
          const last = s.events.at(-1)?.seq ?? 0
          if (event.seq && event.seq <= last) return
          s.events = [...s.events, event].slice(-30)
        },
      })
    }
    follow()
    if (daemon.kind === 'live' && !s.confirmRun)
      s.confirmRun = confirmWhenReady(host, daemon.socket, daemon.generation).finally(() => (s.confirmRun = undefined))
  })
  // Once a minute (`FETCH_FLOOR`): the comparison is local, and the clone is fetched only when it is due.
  const quiet = () => {
    follow()
    if (s.checking) return
    s.checking = true
    void check(host, 'due')
      .catch(() => undefined)
      .finally(() => (s.checking = false))
  }
  // A listed extension that fails to load is repaired at once, not at the next tick. The callback runs before the
  // host records the error, which the run reads after its first await.
  host.onLoadError(() => follow())
  // Hourly, so a reinstall shows within the hour and a check missed while offline or asleep runs soon after; GitHub
  // itself is asked once a day.
  const release = () => void (releaseCheck && checkRelease(host))
  // The ticks run tasks that commit, so they run only while the host is open: a shutdown releases, closes the
  // Harness and only then closes the extensions, and a failed core swap releases and opens again in this process.
  // Ultimate 8cbec42f (after a4bf59ee, which removed onRelease) ends an open by disposing the stack onOpen gets;
  // older ones call onOpen without it and end the open with onRelease. Drop the onRelease call once every kept
  // generation of every host contains 8cbec42f.
  // Both roles register everything below, so a registration that fails in the live role fails the test run first; only
  // the timers are live-only, since a test run never fetches the clone or asks GitHub.
  let stopTimers: (() => void) | undefined
  host.onOpen(async (opened?: AsyncDisposableStack) => {
    opened?.defer(async () => stopTimers?.())
    if (daemon.kind !== 'live' || stopTimers) return
    const first = setTimeout(quiet, 30_000)
    const timer = setInterval(quiet, 60_000)
    // The host offers extensions no change notification for its system info (a Tailscale URL appears after startup).
    const reported = setInterval(() => void reports?.tick(), INTERVAL)
    const firstRelease = setTimeout(release, 30_000)
    const releases = setInterval(release, 3_600_000)
    stopTimers = () => {
      clearTimeout(first)
      clearInterval(timer)
      clearInterval(reported)
      clearTimeout(firstRelease)
      clearInterval(releases)
      stopTimers = undefined
    }
  })
  if ('onRelease' in host) (host.onRelease as (callback: () => Promise<void>) => void)(async () => stopTimers?.())
  host.onClose(async () => stopTimers?.())
  host.onClose(async () => {
    s.stop?.()
    s.stop = undefined
  })
  const extension = defineExtension({
    name: 'fawkes',
    sections: [
      section(
        'fawkes',
        () =>
          `This Ultimate runs under the Fawkes supervisor as a generation: a git worktree of the Ultimate clone at a fixed commit. Never edit the generation's folder (\`${host.ultimateRoot}\`); landed changes go live only through an upgrade (fawkes tool, action upgrade: \`fawkes upgrade\` stages, tests and switches, then the new generation confirms itself, or Fawkes rolls back code and storage). \`restart\` reboots the same generation.`,
      ),
    ],
    hooks: [
      hook(GenerationTask, {
        beforeInput: async (_input, { tx, conversationId }) => attentionNote(host, tx, conversationId),
      }),
    ],
    tools: [
      defineTool({
        name: 'fawkes',
        replay: 'unsafe',
        description:
          'Ultimate under the Fawkes supervisor. status: this generation, how the latest switch ended (a rollback with its cause), the others, recent events and an upgrade in progress. fleet: `fawkes status --all`, the supervisor, the free disk of each volume and every app on this machine, one line each (state, generation with its 8-character commit, pid, port, fawkes version, a switch under way, supervision). history: the generations with their state, commit, test, rollback cause and the tail of each app.log (`fawkes history --json`). log {limit?, since?}: the newest events (default 20), or those after event since (`fawkes log --json`). With manifest (an app name from fleet, or a manifest path), status, history and log read that app instead of this host, as `fawkes --manifest <app> … --json`; they answer that JSON document. upgrade {ref?}: `fawkes upgrade` ref (default origin/main) in the background, which stages, tests and switches; the switch restarts this Ultimate and the new generation confirms itself, or is rolled back. After the restart, status says which. Upgrade acts on this host only.',
        parameters: obj({
          action: oneOf(['status', 'fleet', 'history', 'log', 'upgrade']),
          manifest: opt(
            str({ description: 'For status, history and log: the app, by its name in fleet or its manifest path' }),
          ),
          limit: opt(int({ minimum: 0, description: 'For log: the newest N events; default 20, or all after since' })),
          since: opt(int({ minimum: 0, description: 'For log: only the events after event N' })),
          ref: opt(str({ description: 'Git ref to upgrade to; default origin/main' })),
        }),
        async execute(args) {
          if (args.action === 'upgrade') {
            if (args.manifest !== undefined) throw new Error('upgrade acts on this host only; leave out manifest')
            const ref = validRef(args.ref)
            upgrade(host, liveSocket(), ref)
            return text(`Upgrading to ${ref}; follow it with status.\n${describe(state(host))}`)
          }
          const bin = process.env.FAWKES_BIN
          if (args.action === 'fleet') {
            if (args.manifest !== undefined) throw new Error('fleet shows every app; leave out manifest')
            if (!bin) throw new Error('FAWKES_BIN is not set, though Fawkes sets it for every app it starts')
            const view = await fleet(bin)
            return text(describeFleet(view, s.status?.name, await fleetCommits(view)))
          }
          if (args.action === 'history' || args.action === 'log' || args.manifest !== undefined) {
            if (!bin) throw new Error('FAWKES_BIN is not set, though Fawkes sets it for every app it starts')
            const query: AppQuery =
              args.action === 'log'
                ? { command: 'log', limit: args.limit, since: args.since }
                : { command: args.action === 'history' ? 'history' : 'status' }
            return text(JSON.stringify(await appQuery(bin, args.manifest, query), null, 2))
          }
          await check(host, false).catch(() => undefined)
          return text(describe(state(host)))
        },
      }),
    ],
  })
  // The last step: the marker means this whole default export ran, so a registration that throws late fails the test
  // run's health check and not the live switch. Ultimate 99960bb3 also drops the openers of a facet whose load failed; this
  // keeps the marker honest on a host that does not.
  loaded = true
  return extension
}
