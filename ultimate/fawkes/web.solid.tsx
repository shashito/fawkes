/**
 * The Solid facet, for Ultimate 99960bb3 and later, which load it instead of `web.tsx` (the React facet older ones
 * load). Both lay out what `view.ts` decides, so a change to what they say goes there.
 */
import {
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  LoaderCircle,
  RefreshCw,
  Timer,
  TriangleAlert,
  Wrench,
} from '@lucide/solid'
import { Dynamic } from '@solidjs/web'
import { createMemo, createSignal, For, Show } from 'solid-js'
import { Button } from '@/components/ui/button.solid.tsx'
import { Popover, PopoverContent } from '@/components/ui/popover.solid.tsx'
import { StatusPopoverTrigger } from '@/components/ui/status-trigger.solid.tsx'
import {
  actionRef,
  api,
  cn,
  defineWebExtension,
  errorMessage,
  formatAgo,
  keepLast,
  ROOT,
  useAction,
  useCopy,
  useNow,
} from '@/sdk/solid'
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

const writes = { check: CheckAction, upgrade: UpgradeAction, confirm: ConfirmAction, rollback: RollbackAction }
type Write = keyof typeof writes

const smallButton = 'h-7 font-sans text-[12px]'
const content = 'w-[26rem] max-w-[calc(100vw-1rem)] p-0 font-mono'

const toneText: Record<Tone, string> = {
  muted: 'text-muted-foreground',
  foreground: 'text-foreground',
  brand: 'text-brand',
  success: 'text-success',
  warning: 'text-warning',
  error: 'text-error',
}

/** The item keeps its colour while its popover is open, as the status line's other items do. */
const itemText: Record<Tone, string> = {
  muted:
    'text-muted-foreground/70 hover:text-foreground data-open:text-muted-foreground/70 hover:data-open:text-foreground',
  foreground: 'text-foreground',
  brand: 'text-brand hover:text-brand data-open:text-brand',
  success: 'text-success hover:text-success data-open:text-success',
  warning: 'text-warning hover:text-warning data-open:text-warning',
  error: 'text-error hover:text-error data-open:text-error',
}

const icons: Record<Icon, typeof Check> = {
  check: Check,
  alert: TriangleAlert,
  timer: Timer,
  loader: LoaderCircle,
  down: ArrowDown,
  wrench: Wrench,
}

/** An icon and words, the part in `wide` hidden on a narrow screen. */
function ItemPart(props: { part: Part }) {
  return (
    <>
      <Dynamic
        class={cn('size-3', props.part.icon === 'loader' && 'animate-spin')}
        component={icons[props.part.icon]}
      />
      {props.part.text}
      <Show when={props.part.wide}>{(wide) => <span class="max-md:hidden">{wide()}</span>}</Show>
    </>
  )
}

/** An item's words, and the part beside them in its own colour. */
function ItemLabel(props: { label: Label }) {
  return (
    <>
      <ItemPart part={props.label} />
      <Show when={props.label.aside}>
        {(aside) => (
          <span class={cn('ml-1 flex items-center gap-1.5', toneText[aside().tone])}>
            <ItemPart part={aside()} />
          </span>
        )}
      </Show>
    </>
  )
}

function Warning(props: { text: string; class?: string }) {
  return (
    <div class={cn('flex items-start gap-1.5', props.class ?? 'text-warning')}>
      <TriangleAlert class="mt-0.5 size-3 shrink-0" />
      <span>{props.text}</span>
    </div>
  )
}

function Generations(props: { state: Supervised }) {
  const rows = createMemo(() => generationRows(props.state))
  return (
    <Show when={rows().length} fallback={<div class="text-muted-foreground">No generations yet.</div>}>
      <ul class="space-y-0.5">
        <For each={rows()} keyed={(row) => row.id}>
          {(row) => (
            <li class="flex min-w-0 gap-2">
              <span class={cn('w-7 shrink-0', row().running && 'text-brand')}>{row().id}</span>
              <span class="w-24 shrink-0 truncate text-muted-foreground" title={row().commit}>
                {row().short}
              </span>
              <span class={cn('w-20 shrink-0', toneText[row().tone])}>{row().state}</span>
              <span class="min-w-0 truncate text-muted-foreground" title={row().title}>
                {row().note}
              </span>
            </li>
          )}
        </For>
      </ul>
    </Show>
  )
}

/** The upgrade this process started: the step `fawkes upgrade` is on (the daemon's `busy`), or how it failed. */
function UpgradeRow(props: { line: NonNullable<ReturnType<typeof popupOf>['upgrade']> }) {
  return (
    <div>
      Upgrade to {props.line.ref}:{' '}
      <span class={props.line.failed ? 'text-error' : 'text-brand'}>{props.line.text}</span>
      <Show when={props.line.progress}>
        {(progress) => (
          <div class="truncate text-muted-foreground" title={progress()}>
            {progress()}
          </div>
        )}
      </Show>
      <Show when={props.line.error}>
        {(error) => <pre class="max-h-32 overflow-auto whitespace-pre-wrap text-error">{error()}</pre>}
      </Show>
      <Show when={props.line.log}>
        {(log) => (
          <div class="truncate text-muted-foreground" title={log()}>
            log: {log()}
          </div>
        )}
      </Show>
    </div>
  )
}

/** A command with a copy button. */
function Command(props: { text: string }) {
  const { copy, copied } = useCopy()
  return (
    <div class="mt-0.5 flex items-center gap-1 rounded-sm bg-muted/50 py-0.5 pl-2 pr-0.5">
      <code class="min-w-0 flex-1 overflow-x-auto whitespace-nowrap">{props.text}</code>
      <Button
        aria-label={`Copy ${props.text}`}
        class="size-6 shrink-0 text-muted-foreground"
        onClick={() => copy(props.text)}
        size="icon"
        title="Copy"
        variant="ghost"
      >
        {copied() ? <Check class="size-3 text-success" /> : <Copy class="size-3" />}
      </Button>
    </div>
  )
}

/** A newer Fawkes: the command that installs it, then the re-exec that runs it; or only the re-exec. */
function ReleaseRow(props: { state: Supervised }) {
  const note = createMemo(() => (props.state.release ? releaseNote(props.state.release, props.state.status) : undefined))
  return (
    <Show when={note()}>
      {(note) => (
        <div class="border-t border-border/60 pt-2">
          <div>
            <ArrowUp class="mr-1 inline size-3 text-brand" />
            Fawkes {note().version} {note().kind === 'available' ? 'is available' : 'is installed'}
            <span class="text-muted-foreground"> · the daemon runs {note().daemon}</span>
          </div>
          <Show when={note().kind === 'available'}>
            <Command text={props.state.release!.command} />
          </Show>
          <div class="mt-1 text-muted-foreground">
            {note().kind === 'available' ? 'Then move' : 'Move'} the daemons onto it {REEXEC_WHEN}:
          </div>
          <Command text={props.state.release!.reexec} />
        </div>
      )}
    </Show>
  )
}

/** The latest events that changed something, newest first, each said from its fields. */
function Recent(props: { state: Supervised }) {
  const events = createMemo(() => recentEvents(props.state))
  return (
    <Show when={events().length}>
      <ul class="space-y-0.5 border-t border-border/60 pt-2 text-muted-foreground">
        <For each={events()} keyed={(event) => event.seq}>
          {(event) => (
            <li class="flex min-w-0 gap-2">
              <span class="shrink-0">{clock(event().at)}</span>
              <span class="min-w-0 truncate" title={event().message}>
                {eventLine(event(), clock)}
              </span>
            </li>
          )}
        </For>
      </ul>
    </Show>
  )
}

function Behind(props: { behind: NonNullable<Supervised['behind']>; retry?: string; noUpgrade?: string }) {
  const commits = createMemo(() => props.behind.commits.slice(0, 5))
  return (
    <div>
      <Show
        when={props.behind.count}
        fallback={
          <>
            <span class="text-success">Up to date</span> with {props.behind.ref}
          </>
        }
      >
        {behindText(props.behind)}
        <ul class="mt-0.5 space-y-0.5">
          <For each={commits()} keyed={(commit) => commit.sha}>
            {(commit) => (
              <li class="flex min-w-0 gap-2">
                <span class="shrink-0 text-muted-foreground">{commit().sha}</span>
                <span class="truncate text-foreground/85" title={commit().subject}>
                  {commit().subject}
                </span>
              </li>
            )}
          </For>
          <Show when={props.behind.count > 5}>
            <li class="text-muted-foreground">… {props.behind.count - 5} more</li>
          </Show>
        </ul>
      </Show>
      <Show when={props.noUpgrade}>{(text) => <Warning class="mt-1 text-warning" text={text()} />}</Show>
      <Show when={props.retry}>{(retry) => <div class="text-warning">{retry()}</div>}</Show>
      <Show when={props.behind.error}>
        {(error) => <div class="text-error">Last check failed: {error()}</div>}
      </Show>
    </div>
  )
}

function Popup(props: { state: Supervised; act: (name: Write) => Promise<void>; busy?: Write }) {
  const view = createMemo(() => popupOf(props.state))
  const now = useNow(1000, () => Boolean(view().pending))
  const busy = () => !!props.busy
  return (
    <>
      <div class="border-b border-border/70 px-3 py-2 text-[11.5px]">
        <div class="section-label">Fawkes</div>
        <div class="text-muted-foreground">{view().header}</div>
      </div>
      <div class="space-y-2 px-3 py-2 text-[11.5px] leading-[1.55]">
        <Show when={view().disconnected}>{(text) => <Warning text={text()} />}</Show>
        <Show when={view().outdated}>{(text) => <Warning text={text()} />}</Show>
        <Show when={view().disk}>{(text) => <Warning text={text()} />}</Show>
        <Show when={view().rollback}>
          {(rollback) => (
            <Warning class={rollback().failed ? 'text-error' : 'text-warning'} text={rollback().text} />
          )}
        </Show>
        <Show when={view().pending}>
          {(pending) => (
            <div>
              <Timer class="mr-1 inline size-3 text-warning" />
              {pending().generation} must be confirmed within{' '}
              <span class="text-warning">{countdown(pending().deadline, now())}</span>, or it rolls back to{' '}
              {pending().previous ?? 'nothing'} (code and storage).
              <Show when={pending().checking}>{(text) => <div class="text-muted-foreground">{text()}</div>}</Show>
              <Show when={pending().refused}>{(text) => <div class="text-error">{text()}</div>}</Show>
            </div>
          )}
        </Show>
        <Show when={view().lastSwitch}>
          {(last) => (
            <div class="flex items-start gap-1.5 text-error">
              <TriangleAlert class="mt-0.5 size-3 shrink-0" />
              <span>
                {last().text}
                <Show when={last().details.length > 0}>
                  <span class="text-muted-foreground"> · {last().details.join(' · ')}</span>
                </Show>
              </span>
            </div>
          )}
        </Show>
        <Show when={view().upgrade}>{(line) => <UpgradeRow line={line()} />}</Show>
        <Show when={view().behind}>
          {(behind) => <Behind behind={behind()} noUpgrade={view().noUpgrade} retry={view().retry} />}
        </Show>
        <ReleaseRow state={props.state} />
        <div class="border-t border-border/60 pt-2">
          <Generations state={props.state} />
        </div>
        <Recent state={props.state} />
      </div>
      <div class="flex items-center justify-between gap-2 border-t border-border/70 px-3 py-1.5">
        <span class="text-[10.5px] text-muted-foreground">
          {view().freshness
            ? `${view().freshness!.verb} ${formatAgo(view().freshness!.at, Date.now(), { ago: true })}`
            : ''}
        </span>
        <div class="flex items-center gap-1">
          <Show when={view().canCheck}>
            <Button
              class={cn(smallButton, 'text-muted-foreground')}
              disabled={busy()}
              onClick={() => props.act('check')}
              size="sm"
              variant="ghost"
            >
              {props.busy === 'check' ? (
                <LoaderCircle class="size-3 animate-spin" />
              ) : (
                <RefreshCw class="size-3" />
              )}
              {props.busy === 'check' ? 'Checking…' : 'Check now'}
            </Button>
          </Show>
          <Show when={view().canRollback}>
            <Button
              class={smallButton}
              data-agent-confirm="Rolls this Ultimate back to the permanent generation, code and storage."
              disabled={busy()}
              onClick={() => props.act('rollback')}
              size="sm"
              variant={view().canConfirm ? 'ghost' : 'outline'}
            >
              {props.busy === 'rollback' ? 'Rolling back…' : 'Roll back'}
            </Button>
          </Show>
          <Show when={view().canConfirm}>
            <Button
              class={smallButton}
              data-agent-confirm="Makes the pending generation permanent without its own checks."
              disabled={busy()}
              onClick={() => props.act('confirm')}
              size="sm"
              variant="outline"
            >
              {props.busy === 'confirm' ? 'Confirming…' : 'Confirm'}
            </Button>
          </Show>
          <Show when={view().canUpgrade}>
            <Button
              class={smallButton}
              data-agent-confirm="Upgrades this Ultimate with fawkes upgrade, which restarts it."
              disabled={busy()}
              onClick={() => props.act('upgrade')}
              size="sm"
              variant="outline"
            >
              Upgrade
            </Button>
          </Show>
        </div>
      </div>
    </>
  )
}

function SetupSteps(props: { steps: SetupStep[] }) {
  return (
    <>
      <ol class="space-y-1.5 border-t border-border/60 pt-2">
        <For each={props.steps}>
          {(step, index) => (
            <li>
              <div>
                <span class="text-muted-foreground">{index() + 1}.</span> {step.label}
              </div>
              <Show when={step.command}>{(command) => <Command text={command()} />}</Show>
            </li>
          )}
        </For>
      </ol>
      <div class="text-muted-foreground">
        The first start tests the running version on a spare port, then runs it. If that test fails, nothing changes
        and <code>ultimate</code> can be started as before.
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
  const preview = useAction(SetupPreviewAction, null, { conversation: ROOT, onError: keepLast })
  const data = () => preview.data()
  return (
    <>
      <div class="border-b border-border/70 px-3 py-2 text-[11.5px]">
        <div class="section-label">Fawkes</div>
        <div class="text-muted-foreground">
          {data()?.steps && !data()?.missing
            ? 'Set up: finish from a terminal'
            : 'Run this Ultimate under Fawkes: upgrades that roll back'}
        </div>
      </div>
      <div class="space-y-2 px-3 py-2 text-[11.5px] leading-[1.55]">
        <Show when={preview.loading() && !data()}>
          <div class="text-muted-foreground">Reading the Fawkes folder…</div>
        </Show>
        <Show when={data()?.error}>
          {(error) => (
            <div class="flex items-start gap-1.5 text-warning">
              <TriangleAlert class="mt-0.5 size-3 shrink-0" />
              <span class="whitespace-pre-line">{error()}</span>
            </div>
          )}
        </Show>
        <Show when={data()?.existing}>
          {(existing) => (
            <div class="break-all">
              <Check class="mr-1 inline size-3 text-success" />
              {existing().file}
            </div>
          )}
        </Show>
        <Show when={data()?.missing}>
          <div class="text-muted-foreground">
            The first step writes the Fawkes manifest, links this extension into the project, turns the built-in update
            extension off for it and trusts the project's Ultimate setup (.ultimate/: agents, skills, settings).
          </div>
        </Show>
        <Show when={data()?.steps}>{(steps) => <SetupSteps steps={steps()} />}</Show>
        <Show when={data()?.existing}>
          {(existing) => (
            <details>
              <summary class="cursor-pointer text-muted-foreground">The manifest</summary>
              <pre class={manifestBox}>{existing().text}</pre>
            </details>
          )}
        </Show>
      </div>
    </>
  )
}

/** The item of a host not under Fawkes (`setupLabel`), with the setup card. */
function SetupItem(props: { ready: boolean }) {
  const label = createMemo(() => setupLabel(props.ready))
  return (
    <Popover>
      <StatusPopoverTrigger
        aria-label="Set up Fawkes"
        class={cn('data-open:bg-transparent hover:data-open:bg-accent', itemText.muted)}
        data-fawkes-setup
        title={label().title}
      >
        <ItemLabel label={label()} />
      </StatusPopoverTrigger>
      <PopoverContent align="end" class={content} side="top">
        <SetupCard />
      </PopoverContent>
    </Popover>
  )
}

/** The status-line item: quiet while this generation is current, prominent during an upgrade or a pending confirm. */
function Fawkes() {
  const { data, refetch } = useAction(StateAction, null, {
    conversation: ROOT,
    onError: keepLast,
    every: refreshEvery,
  })
  const [busy, setBusy] = createSignal<Write>()
  const [error, setError] = createSignal<string>()
  const supervised = createMemo(() => {
    const state = data()
    return state?.supervised ? state : undefined
  })
  const setup = createMemo(() => {
    const state = data()
    return state && !state.supervised && state.setup ? state : undefined
  })
  const now = useNow(1000, () => Boolean(awaitingConfirm(supervised()?.status)))
  // Started inside the Button's handler, so the daemon's user-only actions see the person who pressed it.
  const act = (name: Write) => {
    setBusy(name)
    setError(undefined)
    return api
      .action(writes[name] as typeof CheckAction)
      .then(() => {}, (failure: unknown) => void setError(errorMessage(failure)))
      .finally(() => {
        setBusy(undefined)
        void refetch()
      })
  }
  return (
    <Show
      when={supervised()}
      fallback={
        <Show when={setup()}>{(state) => <SetupItem ready={state().ready} />}</Show>
      }
    >
      {(state) => {
        const item = createMemo(() => itemOf(state()))
        return (
          <Popover>
            <StatusPopoverTrigger
              aria-label="Generations of this Ultimate under Fawkes"
              class={cn('data-open:bg-transparent hover:data-open:bg-accent', itemText[itemTone(item())])}
              data-fawkes
              title="Generations of this Ultimate under Fawkes"
            >
              <ItemLabel label={itemLabel(state(), item(), now())} />
            </StatusPopoverTrigger>
            <PopoverContent align="end" class={content} side="top">
              <Popup act={act} busy={busy()} state={state()} />
              <Show when={error()}>
                {(message) => <div class="break-words px-3 pb-2 text-[11.5px] text-error">{message()}</div>}
              </Show>
            </PopoverContent>
          </Popover>
        )
      }}
    </Show>
  )
}

export default defineWebExtension({
  slots: { 'statusline.right': [{ component: Fawkes, order: -2 }] },
  // The server's per-input note for the model; the status line already shows the same.
  entries: { 'fawkes.note': () => null },
})
