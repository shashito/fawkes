/**
 * The React facet, for an Ultimate before 99960bb3; `web.solid.tsx` is the same for a newer one. Both lay out what
 * `view.ts` decides, so a change to what they say goes there.
 */
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  CopyIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  TimerIcon,
  TriangleAlertIcon,
  WrenchIcon,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { actionRef, api, cn, defineWebExtension, formatAgo, useAction, useNow } from '@/sdk'
import { eventLine } from './facts.ts'
import { itemOf } from './item.ts'
import { REEXEC_WHEN, releaseNote } from './release.ts'
import { awaitingConfirm } from './step.ts'
import type { FawkesState, SetupPreview, SetupStep } from './types.ts'
import {
  behindText,
  clock,
  countdown,
  generationRows,
  itemLabel,
  itemTone,
  popupOf,
  recentEvents,
  refreshEvery,
  setupLabel,
} from './view.ts'
import type { Icon, Label, Part, Supervised, Tone } from './view.ts'

/** No arguments → what the status line shows. */
const StateAction = actionRef<null, FawkesState>('fawkes', 'state')
/** No arguments → fetch the clone and count what an upgrade would bring. */
const CheckAction = actionRef<null, FawkesState>('fawkes', 'check')
/** `{ ref? }` → start an upgrade (`fawkes upgrade`). */
const UpgradeAction = actionRef<{ ref?: string }, FawkesState>('fawkes', 'upgrade')
/** No arguments → confirm the pending generation now. */
const ConfirmAction = actionRef<null, FawkesState>('fawkes', 'confirm')
/** No arguments → roll the pending generation back now. */
const RollbackAction = actionRef<null, FawkesState>('fawkes', 'rollback')
/** No arguments → the terminal steps that set this host up. */
const SetupPreviewAction = actionRef<null, SetupPreview>('fawkes', 'setupPreview')

const statusButton =
  '-mx-1 flex cursor-pointer items-center gap-1.5 rounded-sm px-1 transition-colors hover:bg-accent'
const smallButton = 'h-7 font-sans text-[12px]'

const toneText: Record<Tone, string> = {
  muted: 'text-muted-foreground',
  foreground: 'text-foreground',
  brand: 'text-brand',
  success: 'text-success',
  warning: 'text-warning',
  error: 'text-error',
}

const icons: Record<Icon, typeof CheckIcon> = {
  check: CheckIcon,
  alert: TriangleAlertIcon,
  timer: TimerIcon,
  loader: LoaderCircleIcon,
  down: ArrowDownIcon,
  wrench: WrenchIcon,
}

/** An icon and words, the part in `wide` hidden on a narrow screen. */
function ItemPart({ part }: { part: Part }) {
  const Glyph = icons[part.icon]
  return (
    <>
      <Glyph className={cn('size-3', part.icon === 'loader' && 'animate-spin')} />
      {part.text}
      {part.wide && <span className="max-md:hidden">{part.wide}</span>}
    </>
  )
}

/** An item's words, and the part beside them in its own colour. */
function ItemLabel({ label }: { label: Label }) {
  return (
    <>
      <ItemPart part={label} />
      {label.aside && (
        <span className={cn('ml-1 flex items-center gap-1.5', toneText[label.aside.tone])}>
          <ItemPart part={label.aside} />
        </span>
      )}
    </>
  )
}

function Warning({ text, className = 'text-warning' }: { text: string; className?: string }) {
  return (
    <div className={cn('flex items-start gap-1.5', className)}>
      <TriangleAlertIcon className="mt-0.5 size-3 shrink-0" />
      <span>{text}</span>
    </div>
  )
}

function Generations({ state }: { state: Supervised }) {
  const rows = generationRows(state)
  if (!rows.length) return <div className="text-muted-foreground">No generations yet.</div>
  return (
    <ul className="space-y-0.5">
      {rows.map((row) => (
        <li className="flex min-w-0 gap-2" key={row.id}>
          <span className={cn('w-7 shrink-0', row.running && 'text-brand')}>{row.id}</span>
          <span className="w-24 shrink-0 truncate text-muted-foreground" title={row.commit}>
            {row.short}
          </span>
          <span className={cn('w-20 shrink-0', toneText[row.tone])}>{row.state}</span>
          <span className="min-w-0 truncate text-muted-foreground" title={row.title}>
            {row.note}
          </span>
        </li>
      ))}
    </ul>
  )
}

/** The upgrade this process started: the step `fawkes upgrade` is on (the daemon's `busy`), or how it failed. */
function UpgradeRow({ line }: { line: NonNullable<ReturnType<typeof popupOf>['upgrade']> }) {
  return (
    <div>
      Upgrade to {line.ref}: <span className={line.failed ? 'text-error' : 'text-brand'}>{line.text}</span>
      {line.progress && (
        <div className="truncate text-muted-foreground" title={line.progress}>
          {line.progress}
        </div>
      )}
      {line.error && <pre className="max-h-32 overflow-auto whitespace-pre-wrap text-error">{line.error}</pre>}
      {line.log && <div className="truncate text-muted-foreground" title={line.log}>log: {line.log}</div>}
    </div>
  )
}

/** A command with a copy button. */
function Command({ text }: { text: string }) {
  return (
    <div className="mt-0.5 flex items-center gap-1 rounded-sm bg-muted/50 py-0.5 pl-2 pr-0.5">
      <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap">{text}</code>
      <CopyButton text={text} />
    </div>
  )
}

/** A newer Fawkes: the command that installs it, then the re-exec that runs it; or only the re-exec. */
function ReleaseRow({ state }: { state: Supervised }) {
  const note = releaseNote(state.release, state.status)
  if (!note || !state.release) return null
  return (
    <div className="border-t border-border/60 pt-2">
      <div>
        <ArrowUpIcon className="mr-1 inline size-3 text-brand" />
        Fawkes {note.version} {note.kind === 'available' ? 'is available' : 'is installed'}
        <span className="text-muted-foreground"> · the daemon runs {note.daemon}</span>
      </div>
      {note.kind === 'available' && <Command text={state.release.command} />}
      <div className="mt-1 text-muted-foreground">
        {note.kind === 'available' ? 'Then move' : 'Move'} the daemons onto it {REEXEC_WHEN}:
      </div>
      <Command text={state.release.reexec} />
    </div>
  )
}

/** The latest events that changed something, newest first, each said from its fields. */
function Recent({ state }: { state: Supervised }) {
  const events = recentEvents(state)
  if (!events.length) return null
  return (
    <ul className="space-y-0.5 border-t border-border/60 pt-2 text-muted-foreground">
      {events.map((event) => (
        <li className="flex min-w-0 gap-2" key={event.seq}>
          <span className="shrink-0">{clock(event.at)}</span>
          <span className="min-w-0 truncate" title={event.message}>
            {eventLine(event, clock)}
          </span>
        </li>
      ))}
    </ul>
  )
}

function Popup({ state, act, busy }: { state: Supervised; act: (name: string) => void; busy?: string }) {
  const view = popupOf(state)
  const { pending, behind } = view
  const now = useNow(1000, Boolean(pending))
  return (
    <>
      <div className="border-b border-border/70 px-3 py-2 text-[11.5px]">
        <div className="section-label">Fawkes</div>
        <div className="text-muted-foreground">{view.header}</div>
      </div>
      <div className="space-y-2 px-3 py-2 text-[11.5px] leading-[1.55]">
        {view.disconnected && <Warning text={view.disconnected} />}
        {view.outdated && <Warning text={view.outdated} />}
        {view.disk && <Warning text={view.disk} />}
        {view.rollback && (
          <Warning className={view.rollback.failed ? 'text-error' : 'text-warning'} text={view.rollback.text} />
        )}
        {pending && (
          <div>
            <TimerIcon className="mr-1 inline size-3 text-warning" />
            {pending.generation} must be confirmed within{' '}
            <span className="text-warning">{countdown(pending.deadline, now)}</span>, or it rolls back to{' '}
            {pending.previous ?? 'nothing'} (code and storage).
            {pending.checking && <div className="text-muted-foreground">{pending.checking}</div>}
            {pending.refused && <div className="text-error">{pending.refused}</div>}
          </div>
        )}
        {view.lastSwitch && (
          <div className="flex items-start gap-1.5 text-error">
            <TriangleAlertIcon className="mt-0.5 size-3 shrink-0" />
            <span>
              {view.lastSwitch.text}
              {view.lastSwitch.details.length > 0 && (
                <span className="text-muted-foreground"> · {view.lastSwitch.details.join(' · ')}</span>
              )}
            </span>
          </div>
        )}
        {view.upgrade && <UpgradeRow line={view.upgrade} />}
        {behind && (
          <div>
            {behind.count ? (
              <>
                {behindText(behind)}
                <ul className="mt-0.5 space-y-0.5">
                  {behind.commits.slice(0, 5).map((commit) => (
                    <li className="flex min-w-0 gap-2" key={commit.sha}>
                      <span className="shrink-0 text-muted-foreground">{commit.sha}</span>
                      <span className="truncate text-foreground/85" title={commit.subject}>
                        {commit.subject}
                      </span>
                    </li>
                  ))}
                  {behind.count > 5 && <li className="text-muted-foreground">… {behind.count - 5} more</li>}
                </ul>
              </>
            ) : (
              <>
                <span className="text-success">Up to date</span> with {behind.ref}
              </>
            )}
            {view.noUpgrade && <Warning className="mt-1 text-warning" text={view.noUpgrade} />}
            {view.retry && <div className="text-warning">{view.retry}</div>}
            {behind.error && <div className="text-error">Last check failed: {behind.error}</div>}
          </div>
        )}
        <ReleaseRow state={state} />
        <div className="border-t border-border/60 pt-2">
          <Generations state={state} />
        </div>
        <Recent state={state} />
      </div>
      <div className="flex items-center justify-between gap-2 border-t border-border/70 px-3 py-1.5">
        <span className="text-[10.5px] text-muted-foreground">
          {view.freshness ? `${view.freshness.verb} ${formatAgo(view.freshness.at, Date.now(), { ago: true })}` : ''}
        </span>
        <div className="flex items-center gap-1">
          {view.canCheck && (
            <Button
              className={cn(smallButton, 'text-muted-foreground')}
              disabled={!!busy}
              onClick={() => act('check')}
              size="sm"
              variant="ghost"
            >
              {busy === 'check' ? <LoaderCircleIcon className="size-3 animate-spin" /> : <RefreshCwIcon className="size-3" />}
              {busy === 'check' ? 'Checking…' : 'Check now'}
            </Button>
          )}
          {view.canRollback && (
            <Button
              className={smallButton}
              disabled={!!busy}
              onClick={() => act('rollback')}
              size="sm"
              variant={view.canConfirm ? 'ghost' : 'outline'}
            >
              {busy === 'rollback' ? 'Rolling back…' : 'Roll back'}
            </Button>
          )}
          {view.canConfirm && (
            <Button className={smallButton} disabled={!!busy} onClick={() => act('confirm')} size="sm" variant="outline">
              {busy === 'confirm' ? 'Confirming…' : 'Confirm'}
            </Button>
          )}
          {view.canUpgrade && (
            <Button className={smallButton} disabled={!!busy} onClick={() => act('upgrade')} size="sm" variant="outline">
              Upgrade
            </Button>
          )}
        </div>
      </div>
    </>
  )
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <Button
      className="size-6 shrink-0 text-muted-foreground"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        })
      }}
      size="icon"
      title="Copy"
      variant="ghost"
    >
      {copied ? <CheckIcon className="size-3 text-success" /> : <CopyIcon className="size-3" />}
    </Button>
  )
}

function SetupSteps({ steps }: { steps: SetupStep[] }) {
  return (
    <>
      <ol className="space-y-1.5 border-t border-border/60 pt-2">
        {steps.map((step, index) => (
          <li key={step.label}>
            <div>
              <span className="text-muted-foreground">{index + 1}.</span> {step.label}
            </div>
            {step.command && <Command text={step.command} />}
          </li>
        ))}
      </ol>
      <div className="text-muted-foreground">
        The first start tests the running version on a spare port, then runs it. If that test fails, nothing changes and{' '}
        <code>ultimate</code> can be started as before.
      </div>
    </>
  )
}

const manifestBox = 'max-h-56 overflow-auto whitespace-pre-wrap break-words text-muted-foreground'

/**
 * First-time setup: the terminal steps that set this project up and start it under Fawkes, which `init.ts` runs; the
 * card writes nothing. Everything shown is read from the server, so a reload or a closed popover loses nothing.
 */
function SetupCard() {
  const preview = useAction(SetupPreviewAction, null, { onError: () => {} })
  const { existing, steps, missing, error } = preview.data ?? {}
  return (
    <>
      <div className="border-b border-border/70 px-3 py-2 text-[11.5px]">
        <div className="section-label">Fawkes</div>
        <div className="text-muted-foreground">
          {preview.data?.steps && !missing
            ? 'Set up: finish from a terminal'
            : 'Run this Ultimate under Fawkes: upgrades that roll back'}
        </div>
      </div>
      <div className="space-y-2 px-3 py-2 text-[11.5px] leading-[1.55]">
        {preview.loading && !preview.data && <div className="text-muted-foreground">Reading the Fawkes folder…</div>}
        {error && (
          <div className="flex items-start gap-1.5 text-warning">
            <TriangleAlertIcon className="mt-0.5 size-3 shrink-0" />
            <span className="whitespace-pre-line">{error}</span>
          </div>
        )}
        {existing && (
          <div className="break-all">
            <CheckIcon className="mr-1 inline size-3 text-success" />
            {existing.file}
          </div>
        )}
        {missing && (
          <div className="text-muted-foreground">
            The first step writes the Fawkes manifest, links this extension into the project, turns the built-in update
            extension off for it and trusts the project's Ultimate setup (.ultimate/: agents, skills, settings).
          </div>
        )}
        {steps && <SetupSteps steps={steps} />}
        {existing && (
          <details>
            <summary className="cursor-pointer text-muted-foreground">The manifest</summary>
            <pre className={manifestBox}>{existing.text}</pre>
          </details>
        )}
      </div>
    </>
  )
}

/** The item of a host not under Fawkes (`setupLabel`), with the setup card. */
function SetupItem({ ready }: { ready: boolean }) {
  const label = setupLabel(ready)
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          className={cn(statusButton, 'text-muted-foreground/70 hover:text-foreground')}
          data-fawkes-setup
          title={label.title}
          type="button"
        >
          <ItemLabel label={label} />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[26rem] max-w-[calc(100vw-1rem)] p-0 font-mono" side="top">
        <SetupCard />
      </PopoverContent>
    </Popover>
  )
}

/** The status-line item: quiet while this generation is current, prominent during an upgrade or a pending confirm. */
function Fawkes() {
  const { data, refetch } = useAction(StateAction, null, { onError: () => {} })
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<string>()
  const every = refreshEvery(data)
  useEffect(() => {
    const timer = setInterval(() => void refetch(), every)
    return () => clearInterval(timer)
  }, [refetch, every])
  const now = useNow(1000, Boolean(data?.supervised && awaitingConfirm(data.status)))
  if (!data?.supervised) return data?.setup ? <SetupItem ready={data.ready} /> : null
  const act = (name: string) => {
    const ref = { check: CheckAction, upgrade: UpgradeAction, confirm: ConfirmAction, rollback: RollbackAction }[name]
    if (!ref) return
    setBusy(name)
    setError(undefined)
    api
      .action(ref as typeof CheckAction)
      .catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
      .finally(() => {
        setBusy(undefined)
        void refetch()
      })
  }
  const item = itemOf(data)
  const tone = itemTone(item)
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          className={cn(statusButton, tone === 'muted' ? 'text-muted-foreground/70 hover:text-foreground' : toneText[tone])}
          data-fawkes
          title="Generations of this Ultimate under Fawkes"
          type="button"
        >
          <ItemLabel label={itemLabel(data, item, now)} />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[26rem] max-w-[calc(100vw-1rem)] p-0 font-mono" side="top">
        <Popup act={act} busy={busy} state={data} />
        {error && <div className="break-words px-3 pb-2 text-[11.5px] text-error">{error}</div>}
      </PopoverContent>
    </Popover>
  )
}

export default defineWebExtension({
  slots: { 'statusline.right': [{ component: Fawkes, order: -2 }] },
  // The server's per-input note for the model; the status line already shows the same.
  entries: { 'fawkes.note': () => null },
})
