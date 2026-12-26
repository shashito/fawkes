# Fawkes design

Fawkes supervises one app and moves it between *generations*. Every upgrade is a transaction:

```
stage <ref> → test <gen> → switch <gen> → confirm      (or automatic rollback)
```

This document is the contract: manifest, CLI, socket protocol, on-disk layout, and the state machine. The prototype
implements all of it except where a section says **later**.

## Process model

`fawkes up` brings the app up under supervision: the app's daemon, a long-running foreground process. It is the
parent of the app's live process and the only writer of the state directory. Every other command (`down`, `reexec`,
`start`, `stop`, `restart`, `stage`, `test`, `switch`, `upgrade`, `confirm`, `rollback`, `prune`, `status`, `log`,
`history`, `reload`, `watch`) is a thin client that sends requests over the daemon's Unix socket and renders the
answer. One daemon supervises one app; run one daemon per manifest.

`fawkes up --all` runs *the supervisor*: one process that runs the daemon of every manifest in `$FAWKES_HOME` as its
child and starts one that fails again (see Supervisor). launchd keeps the supervisor alive on macOS (`fawkes service
install`, see Service). Each daemon stays the one `fawkes up` runs, with its own state lock and socket; the supervisor
only starts, waits for and signals it, and every command but `up` and `down` talks to the daemon as before.

A step takes one or both of two slots. The *step* slot belongs to the transaction steps: `stage`, `test` and `prune`
take it alone, `switch` and `rollback` take it together with the live slot, and a second step gets `busy`. The *live*
slot belongs to whatever moves the live process: `start`, `stop` and `restart`, a `switch` or `rollback`, and the
daemon's own work (reaping the app after a crash, restarting it after its backoff, an automatic rollback). So the
lifecycle commands exclude each other and a switch or rollback, and get `busy` while the daemon works, but a
`stage`, `test` or `prune` never delays them, and an automatic rollback never waits for a stage or test (it runs
beside them; a `switch` or `rollback` asked meanwhile gets `busy` from the stage or test). When both slots are
taken, `busy` names the step in the step slot first, and the live slot's step otherwise. `status`, `log`, `history`,
`reload`, `confirm` and `report` are always answered.

The daemon is a few threads and no async runtime: one accepts clients, one per client answers it, one supervises
the app, one per running child waits for its exit, and short-lived ones run health checks and read a step's output.
The accept thread sleeps in `poll(2)` on the socket and on a pipe the signal handlers write to; the thread that
supervises the app sleeps until the app exits, a request changes something, or its next timer runs out (a crash restart's backoff, the
confirm deadline, and every 10 s while an app runs the `app.log` size cap). An idle daemon without an app or a
client does not wake at all; a client that follows the log (`subscribe`, as `watch` does, and `log --follow`) has
its thread look every 500 ms whether the client has gone.

The daemon writes every event to stderr as a line, for whoever watches the terminal. That copy is best effort, from
a thread of its own: a stderr that blocks or breaks (a closed terminal, a `| tee` that died) never stalls or ends the
daemon, and lines it cannot take are dropped. `events.jsonl` is the record. When stderr is `<state_dir>/daemon.log`
(the same file, as under the supervisor), the thread that writes it keeps it under 10 MiB: past that it copies the
file to `daemon.log.1` (replacing the one before) and empties it, between two lines, so none is lost. Whoever starts
the daemon decides where stderr goes; the daemon only looks at what it is.

The lines are aligned as `fawkes log` prints them (time, kind and generation in columns, then the message). After every
healthy start of the live app (the `healthy` event: the daemon's start, a crash restart, a switch, a rollback, an
adoption), if that process is still the running live app, the daemon also writes a block to stderr, so whoever ran
`fawkes up` sees where the app is. The block is not an event: it is neither in `events.jsonl` nor sent to
subscribers, and under the supervisor it is in `daemon.log` with the rest of stderr.

```text

xana  g3 permanent · pid 71568 · port 4749
  url      http://127.0.0.1:4749
  log      /Users/me/.ultimate/projects/xana-1a2b/supervisor.log
  remote   https://xana.tail1234.ts.net:4749
  output   /Users/me/.fawkes/xana/generations/g3/logs/app.log
  state    /Users/me/.fawkes/xana
  next     fawkes status --manifest /Users/me/.fawkes/xana.toml · fawkes watch · fawkes down --manifest /Users/me/.fawkes/xana.toml

```

The header has the app's name, the generation with `permanent` or, while it awaits its confirm, `pending, confirm by
<deadline>` (`rolling back` once its rollback is decided), the pid and the port. The rows are `url` (what the app reported, else the manifest's health URL when the
health check is a URL, else no row), the other things the app reported, by key (Report), then what Fawkes knows:
`output` (the generation's `logs/app.log`), `state` (the state directory) and `next` (commands that work from any
terminal, naming the manifest by its path as the text of `down` does). Labels share one column. What the app reported
before its health check passed is in the block; a later report shows only as its `reported` event.

Signals are only for the daemon's lifecycle: `fawkes down`, `SIGTERM` and `SIGINT` stop the live app and exit 0 (the
generation keeps its state, so the next start resumes it). Before it exits, the daemon waits up to 2 s after the app
has stopped for the requests it is still serving to send their answers, such as the `busy` of a switch that it cut
short; a request still at work after that gets none and fails `daemon_unreachable` (exit 3). `fawkes reload` or
`SIGHUP` re-reads the manifest. A reload is all or nothing and is logged as a `daemon` event naming the changed
fields, or an `error` event (with its `error_code`) saying why it was refused. `fawkes reload` also answers: the
changed fields (`{"changed": ["port", "env"]}`, empty when nothing changed), or the refusal, `usage` for a manifest that is invalid and `invalid_state` for the two cases below. A signal
has no one to answer, so `SIGHUP` only logs:

- `name`, `repo`, `state_dir` and `home` never change by reload; they need a daemon restart. (A changed `home` would
  restore a snapshot into another directory than the one it was taken from.)
- `port` does not change while the app runs (`stop` it first), nor while a step holds the live process (a switch,
  restart, rollback or the daemon's own restart: between stopping the old process and starting the new one no app
  runs, yet the step announces the port it starts on). The reload is refused whole; reload again once the step
  has finished.
- Everything else (`start`, `env`, `health`, `hooks`, `rollback_on_unhealthy`, `install`, `reuse`, `keep`, `min_free`,
  `spare_ports`, `deadline`, the timeouts and the restart policy) applies from the next stage, test, switch, rollback
  or start on. An invalid manifest is not reloaded.
- `adopt` and `project` take effect at the next daemon start: only a daemon start adopts, and the daemon never reads
  `project`, which is for the commands that find the app (Finding the app; they read it from the file each time). A
  reload takes a change of either, and lists `adopt` among the changed fields.

Change `home` only while no switch is pending: a daemon start rolls a pending switch back into the `home` of the
manifest it reads. The same goes for a `restore` hook that cannot read what the `snapshot` hook before it wrote, since
the rollback of a pending switch runs the `restore` the daemon has then.

**Reexec.** `fawkes reexec` moves a running daemon onto the fawkes binary installed at the path it was started from,
which is how a new Fawkes install reaches it: the daemon executes that binary in its own process (`execve`), so its pid
stays, the app stays its child and keeps running, and nothing stops or rolls back. It is refused `invalid_state`
while a transaction is under way (`txn` is `switching`, `pending` or `rolling_back`; the message names the generation
and says to run `fawkes reexec` again once `fawkes wait` reports it decided) and during a crash backoff, and `busy`
while either slot is taken (a stage, test, prune, start, stop, restart, switch or rollback, or the daemon's own
work) or the health check after a start of the live app still runs. The new program loads the manifest again, so the
manifest on disk must be one `reload` would take: one that does not load is refused `usage`, and one that changes a
field a reload refuses (`name`, `repo`, `state_dir`, `home`, or `port` while the app runs) `invalid_state`, with
reload's message and the advice to put the manifest back. The live app may be running and healthy, stopped or given up
on (`failed`). The daemon first runs `<binary> --version` and `<binary> reexec --help`, each bounded at 5 s: unless
both exit 0 and the first prints `fawkes <version>` (a fawkes from before `reexec` fails the second, and could not
take the handover), `reexec` fails `start_failed`, names the binary and what it did, and nothing changes. Then it
stops accepting (a connection it accepts from then on is closed, as the exec would close it), answers (`pid`, `from`,
`to`), so the `status` that confirms it reaches only the program after the exec, waits up to 2 s for the other
requests it is serving to send their answers, as a shutdown does (streams are cut, and their clients reconnect with
`since`), lets stderr's writer catch up (bounded at 1 s), and holds the state and the event log, so no write of
`state.json` or `events.jsonl` is cut short, while it executes the binary with the arguments `up` was given (`--manifest`, and `--socket` when given) plus a hidden
`--handover <json>`. The handover carries the descriptors of the state lock and the listening socket, kept open
across the exec, the live app (pid, generation, `started_at`, uptime, reported info) or whether it was given up on,
and the restart count, the last start and the last exit, which `state.json` does not hold. An exec that fails is an
`error` event, and the daemon carries on as before on its own binary. The new program starts as Daemon start
describes, with the handover in place of the lock, the bind and the start of the app.

**Panics** abort the daemon (`panic = "abort"`) after an `error` event with the message. The init system restarts
it, and the daemon start below recovers whatever was in flight; no thread carries on past a broken invariant.

## Generations and states

A generation is a git worktree at a ref with its dependencies installed, numbered `g1`, `g2`, … in staging order.

```
staging ──▶ staged ──test──▶ tested ──switch──▶ current ──confirm──▶ permanent ──(next confirm)──▶ retired
   │           ▲  ◀─fails─┘ (test_failed,                  │
   │           │            retestable)                      └──missed deadline / exit / rollback──▶ rolled_back
   └──fails──▶ removed

tested ──adopt (a first daemon start, `adopt = true`)──▶ permanent
```

- **staging:** recorded before the worktree is created and the install runs, and the record (with the id it spends)
  must be on disk first: a stage whose `state.json` cannot be written fails with `internal` before any worktree
  exists. A stage that fails later removes the generation again (record, directory, worktree); one that a daemon's end
  cut short is removed at the next daemon start. Ids are never reused.
- **staged:** worktree created and install succeeded. **test_failed:** the last test failed; `test` may run again.
  `stage <ref>` is safe to retry: when the commit it resolves to already has a `staged`, `tested`, `test_failed` or
  `retired` generation, `stage` builds nothing and answers with the newest such record and `"existing": true`
  (one `progress` line says so, no `staged` event is logged, since nothing changed); a new build answers
  `"existing": false`. A `staging`, `current`, `permanent` or `rolled_back` generation is never reused. The catch:
  staging the same commit again to pick up a changed install environment (a new toolchain, a changed `install`
  command or `[env]`) returns the old build; `prune` it (or stage another commit) to build anew.
- **tested:** started on a spare port with a test home of its own and passed the health check. The test home is
  created empty, and the `test_copy` hook (see Hooks) fills it with a copy of the storage before the app starts. A
  hook that fails, or an earlier test's home that cannot be cleared (neither the hook nor the app runs then), fails
  the test with `storage_failed` and leaves the generation as it was. Without hooks the app starts on the empty home,
  never on the live one. The spare port is the first in `spare_ports` that is free on both `127.0.0.1` and `0.0.0.0`;
  a test that fails while another process holds its port afterwards is `port_in_use` and leaves the generation as it
  was. Only a tested generation can be switched to.
- **current:** live, not yet confirmed. A confirm deadline runs (Junos `commit confirmed`).
- **permanent:** confirmed by the app (RAUC/Mender mark-good), or adopted: a first daemon start with `adopt = true`
  makes its tested HEAD permanent without a switch (Adopt), and its `confirmed_at` is the time of that. Exactly one
  generation is permanent at a time. A cold start of the daemon always runs the permanent generation (Erlang/OTP
  release handler).
- **retired:** was permanent, superseded by a newer confirm. Its worktree stays until `prune` removes it; `switch` to it
  again is allowed (after a new `test`), which is how an agent goes back to an older version on purpose.
- **rolled_back:** final. A rolled-back generation is never started again, so a broken rollback cannot loop, and
  `stage` never reuses it; stage the same ref again to get a fresh generation.

### Disk

A volume that fills up stops everything on it at once, an app's own writes included, so Fawkes watches the volume
of the `state_dir` and keeps `stage`, the one step that writes a gigabyte, off a nearly full disk.

- **What is measured:** `statvfs` of the resolved `state_dir`: the bytes an unprivileged process may use (`f_bavail`)
  and the volume's size (`f_blocks`), in `f_frsize` units. Space the system could purge (APFS) is not counted as free.
  Sizes are decimal gigabytes (10^9 bytes), and the text shows one decimal, rounded down (`12.0 GB free of 245.0 GB`).
- **Two thresholds**, from `min_free` (gigabytes, default 10; 0 turns every disk check off):
  - the volume is **low** when its free space is below `min_free` plus 2 GB, whatever its size (12 GB with the
    default), so it warns shortly before the refusal and not while free space swings with everyday builds. A volume
    that was low stays low until it has 1 GB more than that line (13 GB with the default), so one hovering at the line
    does not warn and recover in turn.
  - `stage` **refuses** when the free space is below `min_free` itself: no margin, no hysteresis. The warning
    therefore comes 2 GB before the refusal.
- **The warning:** the supervision thread measures every 10 s while the app runs (with the app log's cap) and logs a
  `disk` event when the volume becomes low (`disk low: 9.2 GB free of 245.0 GB on <state_dir>; stage refuses below
  10.0 GB`) and when it recovers (`disk space recovered: 14.0 GB free of 245.0 GB`), and nothing else: a daemon whose
  first measurement is fine logs nothing. `status.disk` is measured afresh at every `status` (see Socket protocol).
- **Only `stage` refuses**, with `disk_low` (exit 1), first thing once it holds the step slot: `9.2 GB free of 245.0 GB
  on <state_dir>, need 10.0 GB (min_free in <manifest>); free disk space, then stage again`. `upgrade` gets it through
  its `stage` step. Nothing else looks at the disk: not `test`, `switch`, `confirm`, `rollback`, `restore`, `start`,
  `prune`, and not the stage of an adoption, which would leave the app down. An upgrade needs about a gigabyte; the
  floor leaves the machine headroom for itself and for the restore of a rollback, which must never be refused. A volume
  that cannot be measured does not refuse: the check is best effort.

### Switch

1. Refuse unless the target is `tested` and no other switch is pending.
2. Save the step `switching` to `state.json`, then stop the running generation (SIGTERM to its process group,
   SIGKILL after `stop_timeout`).
3. Run the `snapshot` hook into the target's `snapshot/`, made afresh (see Hooks; without hooks there is no
   snapshot). Stopping first means no write of the old generation lands after the snapshot, so a rollback loses
   nothing the old generation wrote.
4. Mark the target `current` and write the step `pending` with its deadline (absolute time) to `state.json`, then
   start the target on the live port. The deadline is wall-clock time, so it survives a daemon restart, and it also
   runs on while the machine sleeps: a switch whose deadline passes during a sleep rolls back on wake (within a
   second, as after a change of the system clock), however healthy the new generation was. On macOS the daemon
   holds a sleep assertion from the step `switching` until the switch is confirmed, rolled back or fails (a
   `caffeinate -i -s -w <daemon pid>` it starts and kills, which ends with the daemon if it dies), so idle sleep
   cannot pass the deadline; a `caffeinate` that cannot start is logged as an `error` event and the switch goes on.
   The assertion prevents idle sleep only on AC power: on battery macOS's maintenance sleeps ignore it, and the
   machine can still sleep through the deadline. Closing the lid or a forced sleep still sleeps the machine: confirm before closing the lid, or give a longer
   `--deadline`. The intent is on disk before any process of the target exists, so a daemon that dies from here on
   rolls the switch back at its next start. If the target cannot be started, the switch is rolled back at once
   (below).
5. Health-check it in the background and log `healthy` when it passes. Health never confirms: only `confirm` does.
   A check that gives up after `health.timeout` logs `unhealthy`; with `rollback_on_unhealthy = true` in the
   manifest the switch then rolls back at once (reason `health check failed`) instead of at its deadline; that
   rollback is decided before the `unhealthy` event is logged. It is off by default, for apps that are slow to warm
   up.

A switch that fails before step 4 (its `snapshot` hook fails, `storage_failed`, or its `state.json` cannot be
written) ends with no step in flight
and starts the previous generation again, or, when that one was waiting out a crash backoff, leaves its restart
scheduled as it was; a confirm that cannot be written fails and stays pending. A `SIGTERM` that arrives while the old
generation is stopping ends the switch the same way, just before step 4: the answer is `busy` (the daemon is shutting
down), the target stays `tested`, and the old generation is not started again by a daemon that is leaving; the next
daemon start runs the permanent generation.

### Confirm

`fawkes confirm [<gen>]`, normally called by the new generation itself once it knows it is healthy (Fawkes gives it
`FAWKES_BIN`, `FAWKES_SOCKET`, `FAWKES_GENERATION` and `FAWKES_PHASE`). An app confirms only when `FAWKES_PHASE` is
`live`, and names itself: `"$FAWKES_BIN" confirm "$FAWKES_GENERATION"`. Its test run gets the same variables, with
`FAWKES_PHASE=test`, while another generation may be pending, and may confirm nothing but itself (Refusals). Without
`<gen>` the CLI sends `$FAWKES_GENERATION` when it is set and the daemon it reaches is the one `$FAWKES_SOCKET` names
(the same socket file, however the command found it; a `--socket` or `--manifest` of another app gets none), so a
process Fawkes started (or one it left behind) can only ever confirm its own generation; outside an app, a bare `confirm` confirms whichever generation is
pending. The `confirmed` event says whether the confirm
named the generation. The pending generation becomes `permanent`, the previous permanent becomes `retired`, the
deadline is cleared. Confirming a generation that is not pending is `invalid_state`, except the permanent one:
`confirm <gen>` naming the permanent generation is ok with its record and changes nothing (no event, no write),
whatever else is going on, so an app whose confirm answer was lost can retry it (it starts no prune either). A bare
`confirm` with nothing pending stays `invalid_state`. Confirming the pending generation is also `invalid_state` while
its process is not running (stopped, or exited and about to be rolled back) or once its rollback is decided: only a generation that runs can vouch for itself. The daemon
records a rollback (crash, missed deadline, failed health check) in the same step that learns of it, so a confirm
never slips in between.

### Rollback

Triggered by a missed deadline, by the pending generation's process exiting before confirm (a failed start), by its
health check giving up when `rollback_on_unhealthy` is set, by a
switch that cannot start the target's process, by `fawkes rollback`, or by a daemon start that finds a pending switch
in `state.json` (Fawkes itself died mid-switch). A deadline in `state.json` that cannot be parsed counts as passed
and is reported as an `error` event.
Code and storage roll back together:

1. Mark the pending generation `rolled_back` with the reason and its cause (below) and save the step `rolling_back`
   with them. Deciding is one step under the daemon's lock, so no confirm fits in between, and the first reason and
   cause stay. The save is best
   effort: rolling back is the safe direction, and a `state.json` that still says `pending` rolls back at the next
   start anyway.
2. Stop the pending generation.
3. Run the `restore` hook from the pending generation's `snapshot/` into `home` (see Hooks), every time: no hook
   decides to keep the storage, and only `rollback --keep-storage` (below) gives a restore up. Without hooks the
   rollback is code-only.
4. Clear the step, then start the permanent generation again (none on a first-ever switch).

If the restore fails (the hook exits non-zero or times out, `storage_failed`), the generation is still `rolled_back` (its code never runs again), but the step stays in
`state.json` as `rolling_back` with `restore_failed` set, and nothing is started on storage in an unknown state: `status` shows `failed`, and
`fawkes rollback` or the next daemon start retries the restore, and the error says so, with the other way out:
"`fawkes rollback` retries the restore, or `fawkes rollback --keep-storage` starts g1 on the storage as it is (it may
already be migrated)". The same holds when the restore worked but the end
of the switch could not be written to `state.json`. A confirm after the deadline is refused, even if the rollback has
not begun yet.

A `SIGTERM` that arrives during a rollback (requested, automatic, or the one a daemon start carries out) lets it
finish, but a daemon on its way out does not start the permanent generation: it logs a `daemon` event saying so (not
`failed`), the next daemon start runs it, and a requested rollback is answered `busy` instead of ok.

**The cause** is the reason as a code, for an agent that decides what to do next: the generation record's
`rollback_cause`, the `cause` of the `rollback` result and of the `rolled_back` event. `rollback_reason` stays the
readable text.

| `cause` | The rollback was decided because |
|---|---|
| `deadline` | the pending generation was not confirmed before its deadline |
| `exited` | its process exited before confirm |
| `unhealthy` | its health check gave up and `rollback_on_unhealthy` is set |
| `start_failed` | the switch could not start its process |
| `requested` | `fawkes rollback` asked for it |
| `daemon_restart` | a daemon start found the switch pending in `state.json` |

`rollback_cause` is null on a generation that was not rolled back, and on one rolled back before the cause existed;
the step in `state.json` carries it too (`cause`, null when written before), so a rollback that a daemon start
retries keeps its cause. A client reads a cause it does not know as `unknown`.

Rollback happens at most once per generation and only ever goes to the permanent generation. If that one then fails
too, Fawkes does not roll further back; the restart policy below applies and the failure is reported in `status`.

A restore that can never succeed (a deleted or corrupt `snapshot/`, a hook that is broken for good) would keep the
app down for good, so the operator can give it up and stop retrying the hook: `fawkes rollback --keep-storage`. It is allowed only while the step is `rolling_back` with
`restore_failed` (else `invalid_state`). It clears the step, leaves the generation `rolled_back` and records
`restore_abandoned_at` on it, logs a `rolled_back` event saying the storage was kept as it was, and starts the
permanent generation. **The risk:** the permanent generation then runs on storage that the failed generation may
already have migrated. The result is that of an ordinary rollback.

`fawkes rollback` with no pending switch is `invalid_state`; to go back past a confirm, `test` and `switch` to a
retired generation.

### Prune

`fawkes prune`, and in the background after every confirm (once no stage or test runs), when the manifest sets
`keep = N`: removes generations so that `N` remain, the rolled-back and `test_failed` ones first (oldest first), then
the oldest of the rest. Nobody can switch to a rolled-back generation, nor to a `test_failed` one without testing it
again, so they go before a retired one: the last good generation before the permanent one stays, to `switch` back to. It never removes the permanent generation, the pending one or the
one it would roll back to, so more than `N` remain when those alone are more. A removed generation loses
its worktree (`git worktree remove`), its directory with its snapshot and logs, and its record in `state.json`;
`history` no longer lists it and its id is not reused. `prune` takes the transaction step slot, so it waits for no
stage or test and gets `busy` while one runs. Without `keep` it is `invalid_state` and nothing is ever pruned.

### Lifecycle: start, stop, restart

The usual supervisor actions, the same in the CLI and the socket. They act on the *current* generation:
the pending one while a switch awaits confirm, else the permanent one. They never change generations, the confirm
deadline or storage; only `switch`, `confirm` and rollback do.

- **start:** start the current generation if it is not running (also clears `failed`). Already running is
  `invalid_state`.
- **stop:** SIGTERM to the app's process group, SIGKILL after `stop_timeout` seconds of grace. The app stays stopped:
  no automatic restart until `start` or `restart`. Stopping a pending generation does not stop its deadline, and it
  cannot be confirmed while stopped; if it is
  not started and confirmed in time it is rolled back like any other. While the app waits out a crash backoff,
  `stop` cancels the scheduled restart and answers ok (`state` `stopped`, `restart_at` null); an app that is
  stopped and not scheduled is `invalid_state`.
- **restart:** stop (with the same grace), then start the same generation. It resets the backoff and does not count
  as a failed start.

`stop` and `restart` of an app that has already exited, before the daemon has reaped it, are `busy`: the exit is a
crash for the daemon to decide (a pending generation gets no retries), never a requested stop.

A requested stop is never a crash. Every other exit of the app's main process is, and Fawkes then ends the rest of
its process group (SIGTERM, SIGKILL after 1 s), so nothing the app started lives on unsupervised:

### Crashes, failed-start counter and backoff

Each generation counts `failed_starts`: unrequested exits within `min_uptime` seconds of a start. The pending
generation gets no retries: its first crash rolls it back. The permanent generation is restarted after a crash with a
backoff of 1, 2, 4, … s for the first, second, third, … failed start in a row (at most 30 s; a crash after a run
longer than `min_uptime` waits 1 s); a run longer than `min_uptime` resets its counter and the backoff; after
`max_failed_starts` consecutive failed starts it is no longer restarted and `status` reports `"state": "failed"` until
`start`, `restart`, the next `switch` or a daemon start. While a restart is scheduled, `status` shows
`"state": "stopped"` with `restart_at` set to its time; `stop` cancels it.

A cold start of the daemon always runs the permanent generation; `start` and `restart` run the current one.

### Daemon start

1. Create `state_dir` with mode `0700` (an existing one is set to it): it holds the app's logs and copies of its
   storage. It must be a directory the daemon's user owns, and it is never followed through a symlink: one that is a
   symlink, or another user's, is refused before its mode is touched, since whoever controls it could run code as
   the daemon's user from it. From then on the daemon uses its resolved path (symlinks in the components above it
   resolved), so swapping one of them later redirects nothing; events, generation `dir`s, `{state}` and `FAWKES_SOCKET` show
   that path.
   `home` is checked the same way; a missing one is created `0700`, an existing one keeps its mode. `<fawkes_home>`
   and its `run/` are created `0700` when missing.
2. Take an exclusive `flock` on `<state_dir>/lock`, held for the daemon's life; refuse to start when another daemon
   holds it. The kernel releases it when the process ends, however it ends, so it is never stale.
3. Bind the socket: refuse when a daemon of another state directory answers on it (a `--socket` shared by two
   manifests); a socket file nobody answers on belongs to a dead daemon and is replaced.
   Then link it into `<fawkes_home>/run/`. A startup that fails after this removes the socket and the link again.
4. Read `state.json`, or `state.json.bak` when `state.json` is unreadable (reported as an `error` event, and
   `state.json` is written again from the copy at once). Refuse to
   start when neither can be read, and when a generation is in a state this daemon does not know (a `state.json`
   written by a newer fawkes): the error names the generation and says to run the newer fawkes again or upgrade this
   binary, and the copy is not tried, since `state.json` was readable.
5. If `app.pid` names an app an earlier daemon left running, stop its process group (a crashed daemon leaves its
   app running). The live app's start wrapper writes its pid there before it runs the `start` command, so even an
   app spawned an instant before its daemon died is found. Only a process that started at most a minute before the
   file was written counts: a pid reused since, after a reboot too, belongs to a later process and is left alone.
   When that leader is gone but its group still has members (`start = "npm start"`), the group counts if the file
   was written after the machine booted.
   The install, test or `test_copy` hook that daemon was running is found and stopped the same way, through
   `step.pid`, before the next step removes the directory it runs in, and a `snapshot` or `restore` hook through
   `hook.pid`, before the rollback below runs the restore again. All three files are then removed, stopped or stale.
6. Remove what a daemon that died mid-stage left behind: `staging` generations, generation directories no record
   owns, and the worktrees git still lists for them (`git worktree prune`).
7. Act on the step `state.json` says was in flight (`txn`):
   - none: start the permanent generation, if there is one; without one, with `adopt = true` in the manifest, adopt
     HEAD once the socket serves (Adopt, below);
   - `switching`: the target never ran (the last daemon was killed, or stopped by `SIGTERM` while the switch stopped
     the old generation). Log that the switch to it was cut short (it stays `tested`), clear the step and start the
     permanent generation;
   - `pending`: roll the switch back (reason `daemon_restart`, cause `daemon_restart`); a pending switch is never resumed;
   - `rolling_back`: retry the rollback with its recorded reason and cause (a `restore` hook is safe to run again, see
     Hooks), then start the permanent generation.

A daemon started by `reexec` (Process model) with `--handover` takes over what the program before it held. Step 2
uses the descriptor handed over, which must be `<state_dir>/lock` and hold its lock, and step 3 the listening socket,
which must be bound at the daemon's socket path; the socket file and the `run/` link stay as they are, and clients
that connected during the exec wait in its backlog. The live app handed over is still this process's child, so it
runs on under supervision as it was: step 5 leaves it and `app.pid` alone, and step 7 starts nothing (`txn` is none,
since `reexec` is refused otherwise), with no health check and no `started` event; a stopped app stays stopped and
one given up on stays `failed`. It logs a `daemon` event (`reexecuted`: `re-executed from fawkes 0.1.4; g3 keeps
running, pid 123`) instead of `started`. An app handed over that is no child of the process is treated as one a
crashed daemon left (step 5), and the permanent generation is started.

### Adopt

An app that ran before Fawkes supervised it has no generation, so its first upgrade would have nothing to roll back
to. With `adopt = true`, a daemon start that finds no step in flight and no permanent generation adopts the version
at HEAD of `repo` instead of starting nothing. It runs once the socket serves, on a thread of its own, so the test
run, `status` and `watch` reach the daemon meanwhile (`busy` names the stage, then the test):

1. Refuse when the live `port` is taken (`port_in_use`, "port N is in use: stop the app running there first"): the
   app still runs outside Fawkes, and a start beside it would crash-loop. The port is taken when `127.0.0.1` does
   not bind or something answers a connect on `127.0.0.1` or `::1`. A listener on another address only (Tailscale
   serve on the tailnet address) leaves it free: an app on the loopback address starts beside it, and one that binds
   all addresses fails its own start on the live port, which its `exited` events and `status` report.
2. Log a `daemon` event (`action` `adopting`), then stage `HEAD` and test it as `stage` and `test` do (without the disk
   check of `stage`, Disk: a refused adoption would leave the app down): a `staged`,
   `tested` or `test_failed` generation of that commit is reused, and the test runs on a spare port with a copy of
   the storage (Hooks), never on the live home.
3. On a pass, mark the generation `permanent` and write `state.json` before anything starts: no switch, so no
   snapshot, no deadline and no confirm. Log `adopted`, then start it as a cold start does.

A failure of any of them (the port, the stage, the test) is logged as an `error` event and starts nothing. The
daemon then ends through its ordinary shutdown, as after a `SIGTERM` (the socket and its `run/` link removed),
with exit code 1 and a last line on stderr that says what failed, that nothing was started and the home is
untouched, and to start the app as before, or fix it and run `fawkes up` again (a supervisor tries again by itself, at
most 30 s apart, until `fawkes down`); a failed test names its log. A taken port says instead to stop the app there,
then run `fawkes up` again, with the same note on the supervisor. The generation stays as the step left it
(`test_failed` after a failed test), so the next start tests the same one again while HEAD has not moved. Under the
supervisor a daemon that exits 1 is started again after its backoff (Supervisor), never marked down, so the adoption
is retried, at most 30 s apart, until it passes or `fawkes down` stops it. A `SIGTERM` during the adoption ends it
like any stage or test and the daemon exits as usual; the next start adopts again. A daemon that dies once `permanent` is written runs the
adopted generation at its next start, like any permanent one.

## Manifest

The manifest is trusted input, like a crontab or a unit file: its commands run with the daemon's user and
environment, and the repository's code runs the same way once staged. Whoever can write the manifest or push to the
repository can run anything as that user. Validation (below) catches mistakes, not attacks, so keep the manifest
writable by its owner only. Fawkes refuses to read (to start a daemon, reload, or find the socket) a manifest owned by
another user than the one running it, root excepted, or one that other users can write; group-writable passes, as
under a umask of `002` with a group of one's own. The error says which, and to `chmod o-w` it.

TOML, one file per app. Relative paths resolve against the manifest's directory. Strings in `install`, `start`,
`health.command`, `health.url`, the hooks and `env` values expand these templates:

| Template | Value |
|---|---|
| `{port}` | the live `port`, or the spare port during `test` |
| `{home}` | the app's state directory, or the test home during `test`; in a hook always the live one |
| `{code}` | the generation's worktree; in a hook the directory it runs in (see Hooks) |
| `{generation}` | the generation id, `g3` |
| `{state}` | Fawkes's state directory |
| `{snapshot}` | `snapshot` and `restore` hooks only: the generation's `snapshot/` |
| `{test_home}` | `test_copy` hook only: the test's empty home |

Expansion is one pass: a substituted value is never scanned again, and an unknown `{...}` stays as written. In
`install`, `start`, `health.command` and the hooks each value is shell-quoted (bare when it only has
`A-Z a-z 0-9 _ - . / : , + = @ %`, otherwise in single quotes with `'\''` for a single quote), so a path with a space or a `'` stays one word. In `[env]`
values and `health.url` values are substituted as is. A manifest that quotes a template itself (`'{home}'`) only keeps
working for paths without special characters, so commands use the bare template, or the `[env]` variable
(`"$APP_HOME"`).

```toml
name = "sample"                # used in messages and the default state_dir
repo = "../sample-repo"        # git repository generations are cut from
# project = "../sample"       # the app's project: commands run in it find this app (Finding the app); optional
# state_dir = "state"         # default <fawkes_home>/<name>, fawkes_home = $FAWKES_HOME or ~/.fawkes (absolute)
home = "sample-home"           # the app's own state directory; no default
port = 4790                    # live port
# spare_ports = [4791, 4800]   # inclusive range [low, high] for `test`; default [port + 1, port + 10]
install = "npm ci"             # run in the worktree after checkout; optional
install_timeout = 1800         # seconds before a hanging install is stopped and the stage fails
reuse = ["node_modules"]       # cloned (copy-on-write) from the permanent generation before install; optional
keep = 5                       # generations `prune` keeps (it runs after every confirm); optional, default all
min_free = 10                  # GB free on the state_dir's volume below which stage refuses; 0 turns disk checks off
start = "node app.js"          # run in the worktree via /bin/sh -c
deadline = 120                 # seconds to confirm after switch; `switch --deadline` overrides
stop_timeout = 10              # seconds between SIGTERM and SIGKILL
min_uptime = 10                # seconds a start must survive to not count as failed
max_failed_starts = 3
rollback_on_unhealthy = false  # roll a pending switch back as soon as its health check gives up
adopt = false                  # a daemon start without a permanent generation tests HEAD and makes it permanent

[health]                       # optional; at most one of url or command, and without either the url below
# url = "http://127.0.0.1:{port}/"   # the default; healthy on a 2xx or 3xx answer
# command = "curl -fsS http://127.0.0.1:{port}/health"   # healthy on exit 0
interval = 0.5                 # seconds between attempts
timeout = 60                   # seconds until `test` gives up

[hooks]                        # optional; see Hooks
snapshot = "node hooks.js snapshot {home} {snapshot}"   # at a switch: copy the storage into {snapshot}
restore = "node hooks.js restore {snapshot} {home}"     # at every rollback: put it back
test_copy = "node hooks.js copy {home} {test_home}"     # before a test: copy it into the test home
timeout = 600                  # seconds each hook may take

[env]                          # environment of start, health.command and the hooks, not of install
APP_PORT = "{port}"
APP_HOME = "{home}"
```

`$FAWKES_HOME` (or, without it, `$HOME`) must be an absolute path: a relative one would resolve against the current
directory of whoever runs the command, so worktrees would appear inside the repository and the CLI would look for the
socket somewhere else than the daemon. Fawkes refuses it with a message saying to use an absolute path.

**Validation:** the daemon refuses to start with (and does not reload) a manifest where:

- `name` is not made of letters, digits, `_` and `-` (it becomes a file name);
- a `reuse` entry is empty, absolute or contains `..` (it is joined onto the worktree);
- `hooks.snapshot` comes without `hooks.restore` or `hooks.test_copy`, or `hooks.restore` without `hooks.snapshot`
  (the error names the hook that is missing);
- `{snapshot}` appears anywhere but in `hooks.snapshot` and `hooks.restore`, or `{test_home}` anywhere but in
  `hooks.test_copy` (elsewhere they would stay as written);
- `port` lies inside `spare_ports`, or `spare_ports` is not a range `[low, high]` (a list of three ports is
  refused, not read as a range: the error says `spare_ports is a range [low, high], not a list`), or `spare_ports` is
  left out and `port` is above 65525, which leaves no ten ports after it (the error says to set `spare_ports`);
- `deadline` is not between 1 and 604800 seconds (a week);
- `install_timeout`, `stop_timeout`, `min_uptime`, `health.interval`, `health.timeout` or `hooks.timeout` is not a
  number of seconds above 0 and at most 86400;
- `max_failed_starts` or `keep` is 0;
- `min_free` is negative or not finite (0 is valid: it turns the disk checks off);
- it lies in `<fawkes_home>` under another file name than `<name>.toml`: `--manifest <name>` finds an app there by
  its file name, and everything else (`status`, `watch`, the state directory, the supervisor's apps) shows its `name`,
  so the error says to rename the file;
- `[health]` has both `url` and `command` (having neither is the default `url`), or `url` is not `http://` with an explicit port
  after the host (`:{port}`, or a number from 1 to 65535);
- `port` or the first of `spare_ports` is 0;
- the file has a key the manifest does not know, at the top level or in `[health]` or `[hooks]` (a misspelt
  `stop_timeout` is an error, never silently ignored; the error lists the valid keys, and `[env]` takes any key);
- a required key (`name`, `repo`, `home`, `port`, `start`) is missing, or a value has the wrong type (the error names
  its key).

The error names every problem at once: the unknown keys, the missing keys, the values of the wrong type and the
problems above, in one message. Only a file that is not TOML at all is reported alone, with the position of the
syntax error. A minimal manifest is `name`, `repo`, `home`, `port` and `start`; the defaults are resolved when the
manifest is loaded, so `reload` compares the values in force, whether written out or defaulted.

Every child that must end by itself (`install`, the hooks, `git`, `cp` and a health command) goes through one
runner: its own process group, stdin closed, a bound, and the whole group ended on every way out (SIGTERM, then
SIGKILL after a grace of `stop_timeout` for the install and the hooks, at once for the rest), so neither a child
that hangs nor what a finished one left running outlives it. `git worktree add` and the `reuse` copies get
`install_timeout` seconds, the other git calls 60. Past it the step fails with "timed out".
`git worktree add` skips the repository's hooks (`core.hooksPath=/dev/null`); the install is the place for setup.

A process group, the app's, a step's or a leftover's, has ended once none of its members runs: a member that has
exited counts as gone before it is reaped. macOS's `kill` of a group already skips such a zombie. Linux's still finds
it, so there the members are looked up in `/proc`: an init that never reaps orphans, as in some containers and
sandboxes, would otherwise keep a killed member, and so its group, alive for good.

A health attempt is bounded too. A `url` attempt must connect, send and read the status line (at most 1 KiB of it)
within 2 s in all, however slowly the app answers. A `command` attempt gets 10 s, and its process group is ended when
it finishes, passed or not, so nothing it backgrounded outlives it; the wait for the group after SIGKILL is bounded
(2 s). The pause between attempts is `interval` or the time left until `timeout`, whichever is shorter, so `unhealthy`
comes at `timeout` and not up to an `interval` after it (one attempt may still run past it).

`install` runs with Fawkes's own environment so package managers find their real caches, in its own process group.
After `install_timeout` seconds it is stopped like the app (SIGTERM, SIGKILL after `stop_timeout`) and the stage
fails; whatever it left running in its group is ended when it finishes; a stopping daemon kills it. A failed
install's output is kept in `<state_dir>/install-failed.log` (the latest one only). `start`, `health.command` and
the hooks get the inherited environment plus `[env]` plus `FAWKES_BIN`, `FAWKES_SOCKET`, `FAWKES_GENERATION` and
`FAWKES_PHASE` (`test` or `live`; `live` for `snapshot` and `restore`, `test` for `test_copy`).

**Copy-on-write reuse:** before `install`, every `reuse` directory is cloned from the permanent generation's worktree
(or the repository's working tree when there is none): `cp -cR` on macOS (APFS `clonefile`, near-instant and no extra
space), `cp -R --reflink=auto` elsewhere. The install then only reconciles the difference. A copy that fails or
times out (`install_timeout`) is skipped: its partial result is removed, a progress line says so, and the install
starts without it. The stage does not fail for it.

The Ultimate manifest (first user; see `examples/ultimate.toml`). Its `start` is the wrapper of the Ultimate extension
in `ultimate/fawkes/`, which runs Ultimate for `<project>` from the generation and isolates a test run like an
Ultimate preview (README there), and its `storage.ts` is the three hooks for Ultimate's storage: the
databases of every chapter (the home's `state.sqlite` and `trace.sqlite`, and `chapters/<name>/` for the others),
`chapters.json` and `pending-chapter.json`. Fawkes restores storage on a rollback, but not what the app did outside it, so the
extension holds Ultimate's task scheduler in a test run and in a new live generation until that generation has
confirmed itself: no agent work runs on code that may still roll back. Its `health.command` passes a test run only
once that hold is in place and the extension finished the setup it does live. Its `project` is the project the host
serves, so `fawkes up` run there finds the manifest, and `adopt` makes the Ultimate that already runs its first
generation. A generation is mostly `node_modules`, hundreds of MB, so it keeps 2: the current generation and one to
switch back to. An automatic rollback never needs a pruned one, since `prune` keeps the rollback target.

```toml
name = "ultimate"
repo = "/path/to/ultimate"
project = "/path/to/my-app"
adopt = true
home = "/path/to/.ultimate/projects/my-app-<hash>"
port = 4747
spare_ports = [4790, 4799]
install = "pnpm install --frozen-lockfile"
reuse = ["node_modules"]
keep = 2
start = "node /path/to/fawkes/ultimate/fawkes/start.ts /path/to/my-app"
deadline = 120
stop_timeout = 30

[health]
command = "node /path/to/fawkes/ultimate/fawkes/health.ts"
timeout = 120

[hooks]
snapshot = "node /path/to/fawkes/ultimate/fawkes/storage.ts snapshot {home} {snapshot}"
restore = "node /path/to/fawkes/ultimate/fawkes/storage.ts restore {snapshot} {home}"
test_copy = "node /path/to/fawkes/ultimate/fawkes/storage.ts test-copy {home} {test_home}"

[env]
ULTIMATE_HOME = "{home}"
ULTIMATE_PORT = "{port}"
```

### Hooks

Fawkes does not understand storage. It keeps the two moments a transaction needs, a snapshot at the switch and a
restore at the rollback, plus a copy for each test, and runs the app's own commands for them, `[hooks]`. Each is a
shell command run via `/bin/sh -c`, with `{home}` the live home:

- `snapshot`: at a switch, after the old generation has stopped and before the target is marked `current`. It
  copies the storage into `{snapshot}`, `generations/<target>/snapshot/`, which Fawkes makes afresh just before
  and keeps until the generation is pruned. A switch without the hook removes the one an earlier switch to the same
  generation took, so a `restore` added later fails instead of putting old storage back.
- `restore`: at every rollback, after the pending generation has stopped and before the permanent one starts. It
  puts back the storage from `{snapshot}`. It must be **safe to run again after it failed** (`fawkes rollback` and
  the next daemon start retry it), and leave every file either as it was or wholly restored (write beside it, then
  rename), since Fawkes trusts its exit code alone. A hook never decides to keep the storage: if there is nothing to
  restore it fails, and only `rollback --keep-storage` gives a restore up.
- `test_copy`: at a test, before the app starts, into `{test_home}`, which is empty and is the `{home}` the test run
  gets. The live app may be running and writing meanwhile.

A hook must **fail when it cannot read a file**, and count one as absent only when it does not exist: a `restore`
deletes what its snapshot recorded as absent, so a read error taken for absence would delete live data at a rollback.

A hook runs in the **permanent generation's worktree** (`{code}`), or in `repo` before the first confirm; never in
the generation being tested, switched to or rolled back, so code under suspicion never decides how storage is
copied or restored. A hook that names an absolute path (as Ultimate's do) runs the same code from any of them. Each
runs in its own process group through the bounded runner above, for at most `hooks.timeout` seconds (default 600),
and its output goes to `generations/<id>/logs/hooks.log`. A hook that exits non-zero or times out fails its step
with `storage_failed` (as does a snapshot directory or test home Fawkes cannot make afresh): the test fails and the
generation stays as it was, the switch does not happen (Switch), or the restore fails and the app stays stopped
(Rollback). `snapshot` and `restore` are tracked in `hook.pid`, `test_copy` in `step.pid`, so a stopping daemon kills
them and the next one stops a hook the last one left.

**An app without hooks gets a code-only rollback.** The old generation then starts on whatever storage the failed one
left, migrations included, and every test starts on an empty home, never the live one. Fawkes never copies the
storage itself: the hooks do (the sample's `examples/sample/hooks.js` and the Ultimate extension's
`ultimate/fawkes/storage.ts` copy a database with `VACUUM INTO` a file beside the target and a rename, which a plain `cp` of a
live WAL database is not). `snapshot` and `restore` come together, and `snapshot` requires `test_copy`, so an app
whose storage is worth a snapshot is never tested on an empty home.

## CLI

```
fawkes up       [--all]
fawkes down
fawkes reexec   [--all]
fawkes start
fawkes stop
fawkes restart
fawkes stage    <ref>
fawkes test     <gen>
fawkes switch   <gen> [--deadline SECS]
fawkes upgrade  <ref> [--deadline SECS]
fawkes wait     [<gen>]
fawkes confirm  [<gen>]
fawkes rollback [--keep-storage]
fawkes prune
fawkes status   [--all]
fawkes log      [-n, --limit N] [--since N] [--follow]
fawkes history
fawkes reload
fawkes watch    [--since N]
fawkes service  install|uninstall|restart
fawkes skill
fawkes --version
```

Global options, before or after the command: `--json`, `--manifest APP`, `--socket PATH`. A command's own options come
after it. `-h` prints a command's usage and `--help` its long help (details, examples), after `fawkes` or after a
command, and exits 0; `help` is not a command, so `fawkes stage help` stages the ref `help`. A mistyped command is a
usage error that names the similar commands (`tip: a similar subcommand exists: 'log'`), never one run in its place.
`fawkes --version` (or `-V`) prints `fawkes <version>` and exits 0.

The two levels are the app's daemon and the app's process. `up` brings the app up under supervision: it runs the
daemon in the foreground, with its events on stderr, until `down`, `SIGTERM` or `SIGINT` (Process model, Daemon
start). A second `up` of the same app is refused while the first holds the state lock. `down` stops the app and its
daemon over the socket and answers once the app is stopped and the daemon has let go of its socket and state lock,
just before it exits, so `fawkes down && fawkes up` never finds the old daemon in the way. Its text names the
generation it stopped and the daemon's pid, and ends with the command that starts both again, `fawkes up --manifest …`.

For an app of the supervisor (a manifest `$FAWKES_HOME/<name>.toml` while a supervisor answers on
`$FAWKES_HOME/supervisor.sock`), `up` and `down` go through the supervisor (see Supervisor). `up` sends it `start`,
prints `xana's daemon runs under the supervisor (pid 812); `fawkes watch` follows it` and exits 0 once the daemon
answers, or fails with the supervisor's error; the daemon is the supervisor's child, not the terminal's. `down` sends it
`down`, which marks the app down first, so the supervisor does not start it again; its text says the app stays down
and that `fawkes up --manifest <name>` brings it back under the supervisor. An `up` whose parent is the supervisor (the
daemon it spawns), or that is given `--socket`, runs the daemon itself. `up --all` runs the supervisor in the
foreground; `--manifest` and `--socket` are usage errors with it.

A `down` that reaches a daemon already on its way out may get no answer and fail `daemon_unreachable`
(exit 3): there is no daemon left either way. `reexec` runs the daemon on the fawkes binary installed at its path,
with the same pid and the app still running (Process model, Reexec); since the daemon answers before it executes the
binary, the command ends once `status` answers with the same `daemon_pid` and the new `version`, or fails `no_answer`
after 30 s (the `error` event of a failed exec says why). Its text names the app, the daemon's pid, both versions and
the app that keeps running: `xana's daemon (pid 812) re-executed: fawkes 0.1.4 → 0.1.5; g5 keeps running (pid
4657)`; under `--json` it prints the result. Unlike `down` it may run from inside the app, which it never stops.

`status --all` and `reexec --all` take the whole fleet of `$FAWKES_HOME`: the supervisor, when one answers on
`$FAWKES_HOME/supervisor.sock`, and the apps by name, the union of the supervisor's `status` apps, the `run/*.sock`
links and the manifests `$FAWKES_HOME/*.toml` (Finding the app). An app's daemon is reached on its manifest's
socket, else through its link. `--manifest` and `--socket` are usage errors with `--all`, and `$FAWKES_SOCKET` and
`$FAWKES_MANIFEST` are ignored.

`status --all` asks the supervisor and every daemon at once, each within 2 s, and exits 0 whatever they answer: a
daemon that does not answer is part of the picture. Its text is one line for the supervisor, `supervisor pid 812,
fawkes 0.1.5, 6 apps`, or `no supervisor runs; `fawkes service install` or `fawkes up --all` starts one`, then one
aligned line per app: name, state, generation, the app's pid, port, the daemon's version and what the supervisor
does with it, `-` for what is not known:

```
supervisor pid 812, fawkes 0.1.5, 3 apps
  docs      no answer  -   -          -          -             supervised
  ultimate  down       -   -          -          -             down
  xana      running    g3  pid 71568  port 4749  fawkes 0.3.0  supervised
```

When any app's `disk.low` is true, one line follows the supervisor's for each distinct volume size among those apps,
naming them and the least free space among them: `disk low: 9.2 GB free of 245.0 GB (xana, ultimate)`. Nothing
is printed while every disk is fine. The state is the process's (`running`, `stopped`, `failed`), or, without an answer, `down` (the supervisor keeps the
app down), `no daemon` (none listens) or `no answer`. The supervision is `supervised` (the daemon is the supervisor's
child), `attached`, `backoff`, `down` or `broken`, and `-` without a supervisor or for an app that is not one of its
own. Under `--json`: `{"supervisor": <supervisor status>|null, "apps": [{"name", "supervisor": <its app in the
supervisor's status>|null, "status": <the daemon's status>|null, "error": <error>|null}]}`, `error` the one that took
the status's place (`daemon_unreachable`, `no_answer`).

`reexec --all` is what follows an install of a new fawkes. It sends the supervisor `reexec` first, so that the daemons
it starts from then on run the new binary too, and confirms it as `reexec` does a daemon's: its `status` answers with
the same pid and the new version within 30 s, or it is `no_answer`. Then it re-executes each app's daemon that
answers, one at a time, as `reexec` does; an app with no daemon is left out. A refusal (`invalid_state` for a pending
switch, `busy`, `start_failed`) or a failure is recorded and the rest go on, so one app's pending switch keeps no other
on the old binary. Its text is one line per target, the supervisor's `the supervisor (pid 812) re-executed: fawkes
0.1.4 → 0.1.5; 6 daemons keep running`, each daemon's as `reexec` prints it, and `xana skipped: <message>` for one
that did not move. It exits 1 when any target was skipped, else 0. Under `--json`: `{"supervisor": {"result":
<reexec result>|null, "error": <error>|null}|null, "apps": [{"name", "result": <reexec result>|null, "error":
<error>|null}]}`. As `reexec`, it may run from inside an app, and is refused in a test run.
`start`, `stop` and `restart` act on the app's process and leave the daemon running.

In text, `log` and `history` print nothing, not a blank line, when there are no events or generations to show (`log -n 0`
included); under `--json` the result is `{"events": []}` as ever. `log --since N` is how an agent asks for what came after
the last event it saw; with `-n` the newest of those, as `subscribe` replays them.

`fawkes skill` prints `skills/fawkes/SKILL.md` as it was when the binary was built, so the skill an agent installs
(`fawkes skill > .agents/skills/fawkes/SKILL.md`) always matches the binary. Under `--json`: `{"skill": "<text>"}`.

### Finding the app

A client command reaches its daemon by the first of:

1. `--socket PATH`;
2. `--manifest APP`: that manifest's `<state_dir>/fawkes.sock`;
3. `$FAWKES_SOCKET`, which Fawkes sets for every process it starts, so an app reaches its own daemon without a word;
4. `$FAWKES_MANIFEST`, read like `--manifest`;
5. the nearest `fawkes.toml`, from the current directory up, stopping at the first directory that holds a `.git` (the
   repository root, so a project inside another never takes the outer one's manifest), and before `<fawkes_home>`,
   whose `fawkes.toml` is the app named `fawkes`, not the manifest of the state directories below it;
6. the manifest in `<fawkes_home>` (`*.toml`, each named after its app, see Validation) whose `project` is the
   current directory or one of its parents, or, for a manifest without `project`, whose `repo` is. A manifest with a
   `project` never matches by its `repo`: apps that run from one repository (every Ultimate host runs from the
   Ultimate clone) are told apart by their projects. When more than one does, the command is refused (`usage`) with
   their names and asks for `--manifest <name>`; when none does, the error names the apps there are.

`APP`, for `--manifest` and `$FAWKES_MANIFEST`, is a path when it has a `/` or ends in `.toml`, and otherwise an app
name: `<fawkes_home>/<APP>.toml`, which must exist. An empty variable counts as unset. There is no guess beyond this:
not finding the app is a `usage` error (exit 2), and a running daemon is never picked because it is the only one.
`up`, which needs a manifest, takes steps 2, 4, 5 and 6; `watch` takes steps 1 to 4 and otherwise follows every
daemon (see Watch). `up --all`, `status --all`, `reexec --all` and `service` take no app: they act on every app in
`$FAWKES_HOME` (see CLI for whom `--all` counts).

This order puts the flags before the environment, which **changes the earlier contract**, where `$FAWKES_SOCKET`
beat `--manifest` and only `./fawkes.toml` was read: an app Fawkes runs that names another app's manifest now
reaches that app's daemon, and its bare `confirm` sends `$FAWKES_GENERATION` only when that is its own daemon
(Confirm). An app that names nothing still reaches its own daemon, since `$FAWKES_SOCKET` comes before every
discovered manifest.

`--deadline` is whole seconds from 1 to 604800 (a week); anything else is a usage error and nothing is stopped (for
`upgrade`, nothing is staged either).
`--keep-storage` belongs to `rollback` (a usage error elsewhere): it gives up a restore that failed, and the permanent
generation then runs on storage that the failed generation may already have migrated.

Commands that agents retry are idempotent: `stage <ref>` of a commit that already has a `staged`, `tested`,
`test_failed` or `retired` generation answers with it (`existing: true`; the text form says "already staged", and, as for a new generation, names `fawkes test <gen>`) instead
of building another, so to rebuild the same commit after the install environment changed, `prune` it first. `confirm
<gen>` of the permanent generation is ok. `test <gen>` of a `tested` generation tests it again.

`upgrade <ref>` is `stage`, `test` and `switch` in one call, so an agent upgrades with one command. It is client-side, with
no request of its own: it sends the three requests in turn (the generation `stage` answers with is the one it tests
and switches to), so each step keeps its own slots, refusals and progress lines and the daemon's transaction code is
unchanged. Their progress goes to stderr as for the single commands (in text mode, plus a line saying `g4` was staged or
was already staged, and one saying it passed its test). The output is the `switch` result in text. Under `--json` it
is the `switch` result plus what the steps before it learned: `existing` (the stage's flag: true when nothing was
built) and `test` (the `test` of the record the test step answered with: port, outcome, duration). A step that fails
ends the command with that step's error and exit code, printed as that command prints it, and nothing after it runs
(`busy` too: a stage, test or switch in progress is the same refusal as for the single command); under `--json` the
error object also has `step`, `stage`, `test` or `switch`, which says which of them it was. `upgrade` never confirms:
the new generation does, as after `switch`, and the deadline still rolls it back. A client that dies midway leaves a
`staged` or `tested` generation, which running `upgrade` again picks up, because `stage` of the same commit answers
with the existing generation. A client that dies once the switch has begun leaves a pending generation instead:
`upgrade` again then stages a new generation and its switch is refused (`invalid_state`) until that one is confirmed
or rolled back, so a retry reads `status` first. `upgrade` and `switch` end once the target is live; `fawkes wait` reports whether it
confirmed or rolled back (below). Run from inside the app it upgrades, the switch stops the old generation's process group, the
client's included, so it gets no answer; that is expected, the daemon finishes the switch anyway and the new
generation reads the outcome from `status` or `history`.

`wait [<gen>]` ends when a generation is decided, so an agent learns the outcome of an upgrade without polling. It is
client-side, on one `subscribe` stream: it decides from the `status` and `history` lines (the first picture, then after
every change), never from the text of a message. Without `<gen>` it waits for the pending generation, the one in
`status.pending` (also while it is rolled back or its restore failed); with nothing pending it fails `invalid_state`
("nothing is pending: no switch awaits a confirm; `fawkes wait <gen>` waits for a given one"), so a generation
that confirmed before `wait` started is waited for by name. The outcomes:

| The generation | `wait` |
|---|---|
| `permanent`, or `retired` (it was confirmed) | exit 0; its record under `--json`, else one line (`g4 is permanent (confirmed at …)`) |
| `rolled_back`, and its rollback has finished | exit 1, `rolled_back`: the error has `generation`, `cause` (see Rollback) and the readable reason in its message ("g4 was rolled back (missed confirm deadline); g1 runs; `fawkes history` has its log tail") |
| `rolled_back`, its restore failed (`step` is `restore_failed`) | exit 1, `storage_failed`, with `generation`; the message names `fawkes rollback` and `rollback --keep-storage` |
| in a rollback (`step` is `rolling_back`) | keeps waiting for it to finish |
| `current` | keeps waiting |
| `staged`, `tested` or `test_failed`, with no switch to it starting | exit 1, `invalid_state` ("g4 is tested; it is not switched to, so nothing will decide it") |

A generation that is already decided answers at once, so `wait` is safe to retry. It is bounded by the deadline the
switch set: a generation still `current` more than 30 seconds past `pending.deadline` (the daemon rolls a missed
deadline back within a second; the rest is slack for a slow machine) fails `no_answer` ("the daemon did not decide g4
by its deadline …; check `fawkes status`"). Once the rollback is decided, `wait` waits for it to finish, which the
manifest's timeouts bound. A stream that ends (a daemon restart rolls a pending switch back) is opened again every
second, as `watch` does; a daemon that stays away for 30 seconds after the later of the loss and the deadline fails
`daemon_unreachable`, and one that does not answer the first connection fails it at once. In text mode one line on
stderr says what it waits for (`waiting for g4: confirm due by …`); under `--json` stdout is the one result or error
object and stderr stays quiet. `wait` only reads, so it is the same in a test run.

**Refusals, before a request is sent** (a change of the earlier contract, which let a test run call every command): with
`FAWKES_PHASE=test` in the environment, `up`, `down`, `reexec`, `stage`, `test`, `switch`, `upgrade`, `rollback`, `prune`,
`start`, `stop`, `restart` and `reload` fail `test_phase` (exit 1) whatever daemon they would reach: a test run serves its health check
and nothing else. Read-only commands (`status`, `history`, `log`, `watch`, `wait`, `skill`) still run. `confirm` runs
only for the test run's own `FAWKES_GENERATION` towards the daemon `FAWKES_SOCKET` names (bare, or naming that
generation), which is never the pending one (Confirm); a `confirm <gen>` naming another generation, and a bare
`confirm` that would send no generation (another daemon, or `FAWKES_GENERATION` unset), fail `test_phase` too.
`fawkes service install`, `uninstall` and `restart` with `FAWKES_PHASE` set (to any value) fail `invalid_state`: they
stop the supervisor and every daemon it runs, the caller's own or one beside it, so they are run from a shell outside
the apps. So does `down` towards the
daemon `FAWKES_SOCKET` names with `FAWKES_PHASE` set (`invalid_state`), which would also leave nothing to start the
app again.

Output: readable text by default, progress lines on stderr while a step runs. With `--json`, stdout carries exactly one
JSON document, the `result` or the `error` object of the response below, and progress goes to stderr as JSON lines.
That holds for every failure of the client itself too: it prints the same `{"code", "message"}` object (arguments it cannot
parse and a manifest that cannot be read are `usage`, no daemon on the socket, a connection that breaks or closes without an answer is
`daemon_unreachable`, a daemon that does not answer a quick command in time is `no_answer`, a change command in a test
run is `test_phase`). The exceptions are the
streams. `log --follow`: stdout carries one event document per line, as they happen, and nothing else when the
daemon ends the stream (in text mode too). `watch` (see Watch): one `{"name", "event"}` document per event, for as
long as it runs. `--json` does not apply to `up`, which prints text only.
**A `--json` result only ever gains fields:** a field is never removed, renamed or given another meaning, so a
reader ignores the fields it does not know. Enumerations may gain values (see Socket protocol).
Exit codes: `0` ok, `1` the command failed (`no_answer` included), `2` usage error (a manifest that cannot be loaded,
for `up` too), `3` no daemon answers (`daemon_unreachable`). A stdout or stderr that cannot be written (a reader
that has gone, as in `fawkes status | head -0`) changes none of them: the daemon's answer decides, and
`log --follow` ends with `0`.

`start`, `confirm`, `status`, `history`, `reload` and `log` without `--follow` wait 30 seconds for the daemon's next line, then
fail with exit 1 and `no_answer`, "the daemon … did not answer in time". The other commands wait as long as their step runs, which the
manifest's timeouts bound, and `log --follow` waits for ever.

Errors read as a sentence that says what to do next, for example:

```
error: g4 was rolled back at 2026-11-03T14:02:11Z (missed confirm deadline); stage the ref again for a new generation
error: g4 was rolled back (missed confirm deadline); g1 runs; `fawkes history` has its log tail
error: no daemon answers on /Users/me/.fawkes/sample/fawkes.sock; start one with `fawkes up --manifest fawkes.toml`
```

### Supervisor

`fawkes up --all` runs the supervisor of every app's daemon in the foreground, until `SIGTERM` or `SIGINT`. Its apps
are the manifests `$FAWKES_HOME/<name>.toml` (Finding the app), read again every 2 s: a new manifest is started, and
one that is removed is forgotten once its daemon has exited (the daemon runs on until then). There is no reload
command. With `--manifest` or `--socket` it is a usage error (exit 2); in a test run it fails `test_phase`, as `up`
does. Its stderr is text only: one line per change of an app (started, exited and what comes next, attached, broken,
down, gone), with the time; under `fawkes service` it is `<fawkes_home>/supervisor.log`, capped at 10 MiB as
`daemon.log` is.

In `<fawkes_home>` it keeps:

- `supervisor.lock`: an exclusive `flock` held for the process's life, with its pid written in. A second `up --all`
  fails with exit 1 and names the pid and the socket of the one that runs.
- `supervisor.sock`: its socket (mode `0600`), not in `run/`, which lists daemons only. It speaks the daemon's protocol
  (one JSON request per line, the same envelope, result and error objects).
- `supervisor.json`: `{"down": [<name>, …]}`, the apps that stay down, written durably (temp file, `fsync`, rename)
  before the change is answered. A corrupt file stops the supervisor at its start: fix it, or remove it to start every
  app.

It starts each app's daemon as `<binary> --manifest <path> up`, in a process group of its own (a Ctrl-C reaches the
supervisor alone), with stdin `/dev/null` and stdout and stderr appended to `<state_dir>/daemon.log`; it creates
`state_dir` (mode `0700`) first. The daemon inherits the supervisor's environment without `FAWKES_SOCKET`,
`FAWKES_MANIFEST`, `FAWKES_GENERATION` and `FAWKES_PHASE`. Before every start it tries the app's state lock: one held
by another process is a daemon that runs, not as the supervisor's child, and the app is `attached`; the supervisor
leaves it be and looks again every 2 s.

What comes after a daemon of its own exits:

- exit 0, while the supervisor is not shutting down: the daemon ended by itself (`fawkes down` sent to the daemon),
  so the app is marked down, durably, and stays down until `fawkes up`;
- exit 2 (its manifest is invalid): `broken`, started again once the manifest's modification time changes;
- any other exit or a signal: `backoff`, started again after 1, 2, 4, 8, 16, then 30 s for every failure in a row; a
  daemon that ran for 60 s before it failed starts the count over. A failed adoption exits 1 (Adopt), so it is retried
  this way until it passes;
- an exit the supervisor asked for (its shutdown, its `down`) marks nothing.

A manifest the supervisor cannot load is `broken` too, and a start that fails before the daemon runs (its directory,
its lock, the exec) counts as a failure.

**Requests** (`command` and `args`, as for the daemon; any other command is `usage`):

- `status`: `{"pid", "version", "socket", "apps": [{"name", "manifest", "state", "daemon_pid"?, "restart_at"?,
  "failures"}]}`, the apps by name. `state` is `running` (its daemon is the supervisor's child), `attached`, `backoff`
  (with `restart_at`), `down` or `broken`; it may gain values. `daemon_pid` is the running or attached daemon's.
- `start {"app"}`: clears the app's down mark and starts its daemon now, whatever backoff or broken wait it is in,
  then answers once the daemon answers `status`, within 30 s: `{"app", "daemon_pid", "already"}` (`already`: it ran,
  as the supervisor's child or attached). An app it does not know is `not_found`, listing those it knows; a daemon
  that exits first, or does not answer in time, is `start_failed` with the daemon's log in `log`. A daemon its `down`
  is still stopping is waited for, then `busy`.
- `down {"app"}`: marks the app down, durably, then sends the daemon `down` and, once that daemon has exited (at
  most 5 s after its answer), answers with its result:
  `{"name", "daemon_pid", "stopped"}`, `daemon_pid` null when no daemon answered (none ran; one of its own still
  starting is sent `SIGTERM`). The app stays down either way. The wait is bounded by the daemon's own shutdown (the
  `ExitTimeOut` below without its margin) plus 5 s.
- `reexec`: as the daemon's (Reexec): checks the binary installed at its path (`--version`, `reexec --help`),
  answers `{"pid", "from", "to"}`, then executes it with the same pid, handing over the lock, the socket and the daemons it started,
  which stay its children. Refused with `busy` while a `start`, `down` or another `reexec` is at work, and `start` and
  `down` are refused with `busy` while a `reexec` is. A `status` asked meanwhile waits, and is answered by the
  program after the exec (its connection is cut by the exec, and the client asks again) or by this one when the
  `reexec` gives up. The supervisor starts no thread during the exec, which Linux would refuse: a connection it has
  accepted by then waits, and the exec closes it.

On `SIGTERM` or `SIGINT` it sends `SIGTERM` to every daemon of its own and waits for them, for at most the longest of
their shutdowns plus 5 s, then exits 0. Those exits mark nothing, so the next supervisor starts the same apps. Attached
daemons are not its own and run on. A supervisor that dies (`SIGKILL`) leaves its daemons and their apps running; the
next one finds them `attached`.

### Service

`fawkes service install|uninstall|restart` runs the supervisor (`fawkes up --all`), and with it every app's daemon in
`$FAWKES_HOME`, under launchd as the user LaunchAgent `dev.fawkes`, for a Mac that is a server. A desktop user never
needs it. It is a client-side convenience: it writes a plist and calls `launchctl`, and the supervisor cannot tell it
was started this way. macOS only; elsewhere each action is a `usage` error (run `fawkes up --all` under the init
system; systemd user units are **Later**). It takes no app: `--manifest` and `--socket` are usage errors.
`--json` applies to all three: one result object, or the usual error object, with the usual exit codes. Run with
`FAWKES_PHASE` set, which is the case from inside an app, they are refused before `launchctl` runs (`invalid_state`,
see CLI).

The plist is `$HOME/Library/LaunchAgents/dev.fawkes.plist` (`HOME` must be set and absolute; the directory is
created), loaded in the domain `gui/<uid>`. `HOME` and `PATH` decide where the plist goes and which `launchctl` runs.
The plist holds:

- `ProgramArguments`: the path of the running binary, `up --all`.
- `EnvironmentVariables`: the installing process's `PATH` (launchd's own is minimal, and the apps' commands need
  `node`, `git` and the rest), and `FAWKES_HOME` when it is set, because it decides which apps the supervisor runs, the
  default `state_dir` and the `run/` links. The paths and variables must be UTF-8.
- `RunAtLoad` and `KeepAlive { SuccessfulExit = false }`: the supervisor starts at login and again after a failed exit,
  and stays down after a clean one (a SIGTERM): the agent stays loaded until the next login or `fawkes service
  restart`, and `uninstall` removes it.
- `ExitTimeOut`: the longest of the apps' daemon shutdowns, `3 × stop_timeout + 5` rounded up, plus 10 s (a daemon
  waits up to `2 × stop_timeout + 5` s for a switch or rollback in flight, stops the app with `stop_timeout` of grace,
  then waits up to 2 s for the answers it owes; the supervisor stops them all at once), 10 s without a valid manifest.
  launchd's default of 20 s would SIGKILL it partway, and the next daemon start would have to recover. It is read from
  the manifests in `$FAWKES_HOME` at `install`: an app added later, or a changed `stop_timeout`, reaches the plist with
  the next `install`.
- `StandardErrorPath`: `<fawkes_home>/supervisor.log`, where the supervisor's stderr goes; each daemon's goes to its
  own `<state_dir>/daemon.log`. `install` creates `$FAWKES_HOME` (mode `0700`) when it is missing, because launchd
  opens that file before the supervisor exists to create the directory.
- The binary is named as it was run, not resolved, so a symlinked install (Homebrew's `bin/fawkes`) keeps working
  after an upgrade removes the version it pointed at; a binary that moved needs `install` again.

**install** refuses a binary with a `CACHEDIR.TAG` in any ancestor directory (`usage`): cargo writes one at the top of
every target directory, and the next `cargo build` replaces the binary under the running supervisor. Install a copy
(`cargo install --path . --locked`) and run `fawkes service install` from it. With a plist, `install` replaces it: it
boots the old agent out and waits until `launchctl print` no longer finds it (launchd answers a bootout before it has
let go of the service, and a bootstrap until then fails), writes the new plist beside it and renames it into place,
then bootstraps. Unless a loaded agent was just booted out, it refuses (`invalid_state`) when a supervisor already
answers on `<fawkes_home>/supervisor.sock` (one started from a terminal): it holds `supervisor.lock`, so the agent's
would fail at every start. Stop it first. A failing `launchctl` is `service_failed` with its message; after a failed
bootstrap the plist stays, and running `install` again or `uninstall` cleans up. Result:
`{"label", "plist", "log", "replaced"}` (`replaced`: the plist existed before).

**uninstall** boots the agent out, which stops the supervisor and the daemons it runs, and removes the plist; the state
directories stay. It is idempotent: an agent that is not loaded (`launchctl` exits 3, "No such process") is fine.
Result: `{"label", "plist", "removed"}`, where `removed` is false when there was neither a plist nor a loaded agent.

**restart** boots the agent out (a SIGTERM, which stops every daemon the supervisor runs, and the wait for a graceful
stop) and bootstraps the existing plist, which launchd reads afresh. Without a plist it fails with `not_found`:
`install` first. Each daemon starts as at any start, so a pending switch is rolled back (see Daemon start). Result:
`{"label", "plist"}`. `fawkes reexec --all` picks up a new binary without stopping anything.

`launchctl` runs through `run_bounded` with `ExitTimeOut` plus 30 s.

## Socket protocol

`<state_dir>/fawkes.sock`, mode `0600`, newline-delimited JSON, one request per connection. Keep the state directory
path short: Unix socket paths are limited to about 100 bytes, counted on the resolved path (on macOS `/tmp` and `/var`
resolve to `/private/…`).

Request:

```json
{"command": "switch", "args": {"generation": "g3", "deadline": 60}}
```

A request line longer than 64 KiB, or one that has not arrived whole within 5 s of the connection (one deadline for the
whole line, however slowly it trickles in), is refused with `usage`. So is an optional argument of the wrong JSON type
(`{"generation": 7}`, `{"keep_storage": "true"}`, `{"limit": -1}`): it is never read as absent. `null` means absent,
and keys a command does not use are ignored. At most 64 connections are open at once, streams (`subscribe`,
`log --follow`) not counted; a 65th is answered `busy` at once without reading its request, and the client retries.
Response: zero or more progress lines, then exactly one final line, then the daemon closes the connection.

The daemon never waits on a client that stops reading: a write that blocks for 2 s ends that connection (a step in
progress carries on without it), and a `subscribe` or `log --follow` client that falls 1024 messages behind is
dropped, so its stream simply ends. Live clients reconnect.

```json
{"event": {"seq": 42, "at": "2026-11-03T14:00:01Z", "kind": "progress", "generation": "g3", "message": "stopping g2"}}
{"ok": true, "result": {"generation": "g3", "previous": "g2", "deadline": "2026-11-03T14:02:01Z"}}
{"ok": false, "error": {"code": "invalid_state", "message": "g3 is staged, not tested; run `fawkes test g3` first"}}
```

An error object may also carry `generation`, the generation the failure is about when it is a specific one that
exists, and `log`, the absolute path of the log that explains it; both are left out when they do not apply. A
failed install carries `log` (`<state_dir>/install-failed.log`) and no `generation`, which the failed stage has
removed. `health_failed` of a test and a start that fails carry `generation` and `log` (the generation's
`logs/app.log`); `storage_failed` of a hook carries `generation` and `log` (its `logs/hooks.log`); an `invalid_state`
about one generation (a refused switch, test or confirm, a rollback in the way) carries `generation`. The message
says the same in words. The client's own errors add two more optional fields: `cause`, the rollback's cause as a code,
on `rolled_back`, and `step` (`stage`, `test` or `switch`) on a failure of `upgrade`.

Error codes: `usage`, `not_found`, `invalid_state`, `busy`, `git_failed`, `install_failed`, `health_failed`,
`storage_failed`, `start_failed`, `port_in_use`, `disk_low` (`stage` only: the state directory's volume has less free
than `min_free`, see Disk), `internal`. (`daemon_unreachable`, `no_answer`, `service_failed`,
`rolled_back` and `test_phase` are produced by the client only: no daemon answers, or it closed the connection without an answer; the daemon accepted a
quick request and did not answer in time; `fawkes service` could not write its plist or `launchctl` refused. `rolled_back`
is produced by `fawkes wait` alone, `test_phase` by the refusal of a change command in a test run; both are described
under CLI.)
A client treats a code it does not know as a failed command.

The same goes for the other enumerations a newer daemon may extend: a client reads an event `kind`, a generation
`state`, a `process.state` or a `step` it does not know as `unknown` and keeps the line, instead of dropping it and
leaving a stale picture. `unknown` is never written: a daemon does not send it, and refuses a `state.json` with a
generation in a state it does not know (see Daemon start). An event of a kind it does not know, in an `events.jsonl` a
newer fawkes wrote, is not replayed; its `seq` still counts. `--json` prints the event line as the daemon sent it, so an
agent sees the real kind. In text, `log` and `watch` print it as `unknown`.

Results per command:

| Command | Args | Result |
|---|---|---|
| `start` | — | the `process` object of `status` |
| `stop` | — | the `process` object, with `last_exit` of the stop; during a crash backoff, with `restart_at` null |
| `restart` | — | the `process` object |
| `stage` | `ref` | the generation record plus `existing`: `true` when the commit already had a `staged`, `tested`, `test_failed` or `retired` generation and nothing was built (see Generations), else `false` |
| `test` | `generation` | the generation record (its `test` field holds port, outcome, duration) |
| `switch` | `generation`, `deadline?` (seconds, `1..=604800`, else `usage`) | `generation`, `previous`, `deadline` |
| `confirm` | `generation?` | the generation record, now permanent (naming the generation that already is permanent answers ok with its record and changes nothing) |
| `rollback` | `keep_storage?` (`true` gives up a restore that failed, see Rollback: the permanent generation then runs on storage the failed generation may already have migrated; `invalid_state` unless one failed) | `from`, `to`, `reason`, `cause` (see Rollback; of the first rollback decided, so a retry after a failed restore answers that one's) |
| `prune` | — | `removed` (ids, oldest first), `kept` (ids); `invalid_state` without `keep` in the manifest |
| `status` | — | see below |
| `log` | `limit?` (default 20 without `since`, at most the 1000 newest), `since?` (a `seq`: the events after it still kept, the newest `limit` of them when both are given; ignored as `subscribe` ignores it; a daemon older than `since` ignores the argument and answers the newest 20), `follow?` | `events`, oldest first; with `follow` the daemon instead sends the same events and then every new one as `event` lines until the client closes or the daemon ends the stream with a `result` of null |
| `history` | — | `generations`, oldest first, each the generation record plus `log_tail`; `failed_install_tail` |
| `report` | `generation`, `info` | `info`: what the daemon now holds for the app; see Report below |
| `reload` | — | `changed`: the manifest fields that changed, empty when none; the manifest is read again as for `SIGHUP` (see Process model), and a refusal is `usage` (invalid manifest) or `invalid_state` (a field that cannot change now) |
| `subscribe` | `limit?`, `since?` | never ends; see below |
| `down` | — | `name`, `daemon_pid`, `stopped` (the generation whose app it stopped, `null` when none ran); sent once the daemon has stopped the app as for `SIGTERM` and let go of its socket, `run/` link and state lock, just before it exits 0 |
| `reexec` | — | `pid` (the daemon's, which stays), `from` (the version it runs), `to` (the version the installed binary printed); sent before the daemon executes that binary (Process model, Reexec); `invalid_state`, `busy` or `start_failed` when it is refused |

`subscribe` is the stream for live clients such as `watch`. With `limit` it first replays that many recent events as
`{"event": …}` lines. With `since` (a `seq`) it instead replays the events after that number that are still in memory
(the newest 1000), at most `limit` of them when both are given; a client that lost its connection resumes with the last
`seq` it saw. A `since` at or above the next `seq` (the daemon's log started over) is ignored, so a client never waits
for a number that will not come. Then one `{"status": …}` line (the
`status` result) and one `{"history": …}` line (the `history` result), then, until the client closes, every event as
an `{"event": …}` line, followed by fresh `status` and `history` lines whenever a generation or the live app changed
state. Clients never poll; a countdown to the confirm deadline is computed client-side from `pending.deadline`.
Every event, including progress lines of a step another client started, reaches every subscriber exactly once and in
`seq` order: the replay and the live stream are cut at one point, so none repeats and none falls in a gap. `seq` is the
first field of an event, a number the daemon counts across all its events: it increases by one, continues after a
daemon restart, and is `0` for lines written before events were numbered.

**Events.** Every event has a `seq`, an `at`, a `kind`, a `generation` (or `null`) and a `message`, and the facts of
its kind as further fields, each present only when it applies. The `message` is for people; an agent reads the
fields. A reader ignores a field it does not know, and an event written before a field existed lacks it. The kinds,
with what `generation` holds and the fields each carries (the table below the kinds lists them):

| Kind | Logged when | `generation` |
|---|---|---|
| `daemon` | the daemon starts (`started, pid …`), re-executes (`re-executed from fawkes …`, by `reexec`) or ends (`stopped`, after `down` or a signal); a manifest reload succeeds; startup stops an app or step an earlier daemon left, removes a stage it cut short or a directory no generation owns, or finds a switch it cut short; a start is left to the next daemon because this one is shutting down; a first start begins to adopt HEAD (Adopt) | the generation concerned, else `null` |
| `progress` | a step narrates itself to the client waiting for it (stage, test, switch, rollback, prune, stop, restart); it does not mark a change of state | the generation the line is about |
| `started` | the live app's process has been spawned, with its pid and port (a `test` run does not log it) | the generation started |
| `healthy` | the live app's health check passed | the generation checked |
| `unhealthy` | the live app's health check gave up and its process is still the live one | the generation checked |
| `exited` | the daemon found the live app's process gone without a request from Fawkes; the message says when it restarts, if it does. A stop on request logs `stopped` instead | the generation that ran |
| `failed` | Fawkes gives up the app: `max_failed_starts` starts in a row ended early, or a start of the permanent generation could not spawn the process; nothing restarts it until `start` or a switch | the generation given up |
| `stopped` | `stop` ended the app, or cancelled the restart a crash had scheduled | the generation stopped |
| `staged` | `stage` finished: worktree, reuse and install are done | the new generation |
| `tested` | `test` passed | the generation tested |
| `test_failed` | `test` ran and the health check failed (a spare port taken by another process is an `error`, not this) | the generation tested |
| `switched` | `switch` started the target on the live port; the confirm deadline runs | the target |
| `confirmed` | `confirm` made a generation permanent | the generation confirmed |
| `adopted` | a first daemon start made its tested HEAD permanent without a switch (Adopt) | the generation adopted |
| `rolled_back` | a rollback ended: normally, or with its restore failed, with `state.json` unwritable, or with the restore given up by `--keep-storage`; the message says which | the generation rolled back (not the one that runs now) |
| `pruned` | `prune` removed at least one generation; the message lists them | `null` |
| `reported` | the live app reported info that differs from what it reported before (a repeat logs nothing); the message is the pairs as `key value` joined by ` · `, `url` first and the rest by key, or `info cleared` | the generation that reported |
| `disk` | the state directory's volume became low on space or recovered from it (Disk); a daemon whose first measurement is fine logs nothing | `null` |
| `error` | something failed that no answer to a client reports: a stage that failed (its generation is already removed), a test that lost its spare port, a failed write of `state.json`, a refused reload, a failed `prune`, an unreadable deadline, a failed adoption (the daemon then exits), a `reexec` whose exec failed, a panic | the generation concerned, else `null` |

| Kind | Fields |
|---|---|
| `daemon` | `action`: `started`, `stopped`, `reloaded`, `cleaned_up` (a leftover app, step or hook stopped, a cut-short stage or a stray directory removed), `switch_cut_short`, `deferred` (a start left to the next daemon), `adopting` (a first start stages and tests HEAD to adopt it), `reexecuted` (the daemon runs on the binary `reexec` executed). `started` and `reexecuted` add `pid` and `version` (the version that runs now); `reloaded` adds `changed`, the manifest fields that changed (empty when none); `cleaned_up` adds `pid` when it stopped a process |
| `started` | `pid`, `port` |
| `exited` | `code` (exit status) or `signal`, as in `last_exit`; `restart_at` (UTC time) when a restart is scheduled |
| `tested`, `test_failed` | `port` (the spare port), `seconds` |
| `switched` | `previous` (the generation left, absent on the first switch), `deadline` |
| `confirmed` | `named`: `true` when the confirm named the generation (an app confirms itself that way), `false` when it did not |
| `rolled_back` | `to` (the permanent generation it returns to, absent when none), `reason` (the readable text), `cause` (see Rollback), `storage`: `restored`, `kept` (`--keep-storage`), `restore_failed`, or `none` (no `restore` hook: a code-only rollback) |
| `pruned` | `removed`: the ids |
| `reported` | `info`: the info the app now has, an object of strings (empty when it cleared it) |
| `disk` | `free` and `total` (bytes on the volume), `low` (`true` when it became low, `false` when it recovered) |
| `error` | `error_code`: the error code of the failure, when it has one (a failed stage, a lost spare port, a failed prune, a failed adoption). Not `code`, which is the exit status of `exited` |
| `progress`, `healthy`, `unhealthy`, `failed`, `stopped`, `staged`, `adopted` | none |

A client reads an `action`, `storage` or `cause` it does not know as `unknown`, like the other enumerations.

```json
{"event": {"seq": 43, "at": "2026-11-03T14:00:09Z", "kind": "rolled_back", "generation": "g3", "message": "missed confirm deadline; back to g2",
           "to": "g2", "reason": "missed confirm deadline", "cause": "deadline", "storage": "restored"}}
```

A generation record:

```json
{"id": "g3", "ref": "main", "commit": "238c447f…", "state": "current", "dir": "/Users/me/.fawkes/sample/generations/g3/code",
 "staged_at": "…", "test": {"port": 4791, "passed": true, "at": "…", "seconds": 2.1, "message": "healthy"},
 "switched_at": "…", "confirmed_at": null, "rolled_back_at": null, "rollback_reason": null, "rollback_cause": null, "failed_starts": 0,
 "restore_abandoned_at": null}
```

`rollback_cause` is the reason of a rollback as a code (see Rollback), null unless the generation was rolled back.
`restore_abandoned_at` is set on a rolled-back generation whose failed restore `rollback --keep-storage` gave up.

`history` adds, to each generation's record, `log_tail`: the last 50 lines of its `logs/app.log`, read from the last
8 KiB of the file (a line cut by that bound is dropped; bytes that are not UTF-8 are replaced), as one string, or null
when the file does not exist or is empty. The result also has `failed_install_tail`, the same tail of
`install-failed.log`, the install output of the latest stage that failed (its generation is removed, so it cannot carry
it), null when none. Both are read when `history` is asked and are not part of `state.json`; a successor process can
explain its predecessor's rollback with one call. A client reads a missing field as null (an older daemon's history).

`status`:

```json
{"name": "sample", "daemon_pid": 812, "version": "0.1.0", "manifest": "/apps/sample/fawkes.toml",
 "state_dir": "/home/me/.fawkes/sample", "socket": "/home/me/.fawkes/sample/fawkes.sock", "permanent": "g2", "current": "g3", "pending": {"generation": "g3",
 "previous": "g2", "deadline": "…"}, "step": "pending", "busy": null,
 "actions": ["stop", "restart", "stage", "confirm g3", "rollback"],
 "disk": {"free": 12000000000, "total": 245000000000, "low": false, "min_free": 10000000000},
 "process": {"state": "running", "generation": "g3", "pid": 9001, "port": 4790, "started_at": "…",
             "uptime": 42.5, "restarts": 1,
             "last_exit": {"at": "…", "code": null, "signal": 15, "requested": true}, "restart_at": null,
             "info": {"url": "http://127.0.0.1:4790"}}}
```

`step` is where the transaction in flight is, null when none: `switching`, `pending` (the switch is live and awaits
`confirm`), `rolling_back` (the rollback is decided and being carried out) or `restore_failed` (the restore failed and
the app stays stopped until `rollback` retries it or `rollback --keep-storage` gives it up). `pending` stays set during
`rolling_back` and `restore_failed`, because the generation is still live as far as `state.json` goes, so a client
reads `step`, not the presence of `pending`, to know whether a confirm can still happen. A status without `step` is an
older daemon's; its `pending` awaits a confirm. The text form of `fawkes status` says `waiting for confirm until …`
only for `pending`, `rolling back gN to gM` for `rolling_back`, and for `restore_failed` that the storage could not be
restored and which command retries or gives it up. A line `actions: …` (or `actions: none`) comes before the process,
and a line `daemon <version>  manifest …  state_dir …  socket …` follows it. When the disk is low, the line
`disk low: 9.2 GB free of 245.0 GB; stage refuses below 10.0 GB` follows `actions`; nothing is printed while it is fine.

`disk` is the state directory's volume (Disk), measured afresh at every `status`: `free` and `total` in bytes, `low`
(by the rule of Disk, using what the supervision thread last found, which it does not change) and `min_free`, the bytes
below which `stage` refuses, 0 when the disk checks are off. It is null when the volume cannot be measured. A status
without `disk` is an older daemon's and reads as null.

`version` is the daemon's build, `manifest` the absolute path it loaded and re-reads on `reload`, `state_dir` the
resolved state directory and `socket` the socket it listens on: they say which daemon answered, which matters when
several run or a binary was upgraded under a daemon that still runs. A status without them is an older daemon's.

`actions` lists the commands the daemon would accept right now, each as the command line without `fawkes`, so an agent
picks from it instead of encoding the state machine. The order is fixed: `start`, `stop`, `restart`, `stage`,
`test <gen>` (one per generation, oldest first), `switch <gen>` (one per generation), `confirm <gen>` (the pending
one), `rollback`, `rollback --keep-storage`, `prune`. An entry is there exactly when both checks the command itself
makes pass at the moment of the `status`: its slot is free, and the state allows it. The daemon computes the list from
the very functions the commands call, so it cannot say what a command would refuse. A command whose slot is taken is
left out, which means that while `busy` names a step, the commands it would refuse with `busy` are not listed. The
state checks, in short: `start` needs a current generation and no app running; `stop` an app running that has not
exited, or a scheduled crash restart to cancel; `restart` a current generation whose app, if any, has not exited;
`stage` a volume with at least `min_free` free (Disk); `test <gen>` a generation that may be tested (`staged`, `test_failed`, `tested`, `retired`);
`switch <gen>` a `tested` one, no switch in flight and no failed restore; `confirm <gen>` a pending switch within its
deadline whose process runs and has not exited (the permanent generation is never listed: confirming it is answered ok
and changes nothing); `rollback` a pending switch or a rollback that did not finish; `rollback --keep-storage` a
restore that failed; `prune` a `keep` in the manifest. A status without `actions` is an older daemon's.

| Situation | `actions` |
|---|---|
| idle, no generation yet | `stage` |
| the volume has less than `min_free` free | the list without `stage` |
| permanent runs | `stop`, `restart`, `stage`, then `test` and `switch` entries for the generations that allow them |
| permanent stopped | `start`, `restart`, `stage`, … |
| crash restart scheduled (`restart_at` set) | `start`, `stop`, `restart`, `stage`, … |
| given up (`failed`) | `start`, `restart`, `stage`, … |
| switching (holds both slots) | none |
| pending, its app runs, within the deadline | `stop`, `restart`, `stage`, `test` entries, `confirm gN`, `rollback` (no `switch`) |
| pending, deadline passed | as above without `confirm` (the daemon rolls it back next) |
| pending, its app exited and is not reaped yet | `stage`, `test` entries, `rollback` |
| pending, its app stopped | `start`, `restart`, `stage`, …, `rollback` |
| `rolling_back` (the daemon holds the live slot) | `stage`, `test` entries |
| `restore_failed` | `stage`, `test` entries, `rollback`, `rollback --keep-storage` |
| a `stage` or `test` in progress (`busy` names it) | only what does not take the step slot: the lifecycle commands the state allows, and `confirm gN` |
| `keep` set, step slot free | the list above and `prune` last |

`process.state` is `running`, `stopped` or `failed`; `uptime` is seconds, null when not running; `restarts` counts
starts of the current generation after its first (crash restarts and `restart`) since it became current or the daemon
started; `last_exit` is the most recent exit of the app (exit `code` or terminating `signal`, and whether Fawkes asked
for it), null before the first. `info` is what the running app reported about itself (Report), `{}` when it reported
nothing or does not run; the text form prints one line per key after the `process` line, `url` first and the rest by
key. `restart_at` is the UTC time of the scheduled crash restart while the app waits out
its backoff (`state` is `stopped` then), null otherwise. `busy` names the step in progress: a transaction step (`stage`, `test g3`,
`switch g3`, `rollback`, `prune`), else one that moves the live process (`start`, `stop`, `restart`, or the
daemon's own `reap`, `restart` and `rollback`).

### Report

`report` is how the live app tells the operator things only it knows, such as where it listens or where its own log is:

```json
{"command": "report", "args": {"generation": "g3", "info": {"url": "http://127.0.0.1:4749", "remote": "https://xana.ts.net:4749", "log": "/p/supervisor.log"}}}
{"ok": true, "result": {"info": {"log": "/p/supervisor.log", "remote": "https://xana.ts.net:4749", "url": "http://127.0.0.1:4749"}}}
```

The app sends it over `$FAWKES_SOCKET` with `$FAWKES_GENERATION`, once it knows its addresses (before or after it
listens). It is accepted only from the live app that runs now: `generation` must be the generation of the process in
the live slot, else `invalid_state`, whose message says that only the running live app reports and names what runs (or
that nothing does). A test run's generation is never that one, so a test run cannot report; the CLI has no `report`
command. Refused as `usage`, before anything changes: more than 8 keys; a key that is not `[a-z][a-z0-9_]{0,15}`; a
value that is empty, longer than 256 characters or has a control, zero-width or bidirectional formatting character
(the values are printed to the operator's terminal); an `info` that is missing or not an object of strings. Each report replaces the whole info (`{}` clears it),
so a retry is safe. The info lives with the process: it is gone when the app exits, stops or is replaced, and a
restarted or switched app starts with none and reports again. It is not in `state.json`.

The daemon logs a `reported` event only when the info changed. The request is answered at once, like `status` and
`confirm`, and takes no slot.

## Watch

`fawkes watch [--since N]` prints the events of every supervised app as they happen, one line per event with the
app's name first: for a person at a terminal, or an agent reading `--json`. It holds one `subscribe` stream per daemon
and no state of its own, so it works against daemons started elsewhere, and quitting it never affects an app.
`--manifest`, `--socket`, `FAWKES_SOCKET` or `FAWKES_MANIFEST` names one daemon instead (the current directory never
does), which must answer the first connection: if it
does not, `watch` fails with `daemon_unreachable` (exit 3).

**Discovery:** each daemon links its socket as `<fawkes_home>/run/<name>.sock` when it starts and removes the link
when it stops (a daemon with a custom `state_dir` is found the same way). `fawkes_home` is `$FAWKES_HOME`, default
`~/.fawkes`. `watch` lists that folder every 3 s, so daemons started later are followed too, and retries a link nobody
answers on (a daemon that stopped or crashed) quietly every second. While it finds no daemon at all it says so once on
stderr, `no daemon runs yet; waiting for one in <fawkes_home>/run`, so silence is not mistaken for a hang; stdout stays
empty. Two daemons with the same `name` are refused at
start (the link already answers).

**Lines:** in text, the app's name and the event as `log` prints it. Under `--json`, the `subscribe` event line with
the name in front, `{"name": "ultimate", "event": {…}}`, the event as the daemon sent it. stdout carries nothing else.

```
ultimate  2026-11-03T14:02:01Z  switched    g7   switched from g6; confirm before 2026-11-03T14:04:01Z
blog  2026-11-03T14:02:02Z  exited      g3   exited with code 1 (unrequested)
ultimate  2026-11-03T14:02:03Z  healthy     g7   health check passed
```

**Where it starts:** `--since N` starts after event N of each daemon, as far back as the newest 1000 it keeps
(`--since 0` is all of them). Without it, each daemon starts at the time `watch` started: the events logged before
are skipped, so a daemon found later still shows its own start.

**Reconnect:** a stream that ends (a daemon killed or restarted, a `busy` refusal, or a stream the daemon dropped
while a paused stdout held `watch` up: it buffers 1024 lines, then stops reading) is opened again every second with
`since` set to the last `seq` printed, so the events logged meanwhile are printed once, in order. Events are missed
only when the daemon no longer keeps them (more than 1000 since), which a note says, or when its log started over
(its files were removed, and it numbers from 1 again): the new log's events up to the reconnect are not replayed,
and a note says so only if the next event is numbered at or below the last one printed. Notes go to stderr, as text
in both modes, once per outage: `ultimate: the connection was lost; reconnecting` (or the refusal's message and `; retrying`), `ultimate:
connected again`, `ultimate: events 6 to 8 were missed: the daemon no longer keeps them`, `ultimate: the daemon's
event log started over`. Until the first `status` line names the app, a note names the socket.

**End:** `watch` runs until it is stopped, or until a line cannot be written to stdout (a reader that has gone, as in
`| head`), which it notices at the next event and ends with `0`.

## On-disk layout

```
<state_dir>/
  lock                   flock'ed by the running daemon; empty
  fawkes.sock            the daemon's socket
  state.json             generations, permanent, `txn` (the transaction step in flight: `switching`, `pending`
                         with its deadline, or `rolling_back` with its reason and cause; null between switches); durable
                         writes (temp file, fsync, rename, fsync of the directory). A file with the older
                         `pending` field instead of `txn` still loads
  app.pid                pid (= process group) of the live app, written by its start wrapper
  step.pid               the same for the install, test or `test_copy` hook in progress
  hook.pid               the same for the `snapshot` or `restore` hook in progress (an automatic rollback restores
                         beside a stage or test)
  state.json.bak         the same content, written after state.json; read when state.json is unreadable
  events.jsonl           append-only event log, one JSON object per line, each with its `seq`; at 10 MiB it
                         becomes events.1.jsonl
                         (replacing the one before). `log` and `subscribe` answer from the newest 1000 kept in
                         memory
  current -> generations/g3/code    symlink to the live worktree, for people (replaced atomically)
  generations/<id>/
    code/                git worktree at the ref (`git worktree add --detach`)
    snapshot/            what the `snapshot` hook wrote of the previous generation's storage when switching to <id>,
                         read by its `restore`; its contents are the hooks' own
    test-home/           the test run's home, filled by `test_copy` (removed after the test, whether it passed,
                         failed or never got as far as starting the app)
    logs/install.log     install output
    logs/hooks.log       output of every hook run for <id>, with a header line per run
    logs/app.log         stdout and stderr of every run, live and test, with a header line per start; past
                         10 MiB the live one is copied to app.log.1 and emptied (checked every 10 s; lines
                         written during the copy are lost)
  install-failed.log     install output of the latest stage that failed (its generation is removed)
  daemon.log             the daemon's stdout and stderr under the supervisor (it appends them); past 10 MiB copied
                         to daemon.log.1 and emptied by the daemon

<fawkes_home>/
  <name>.toml            the manifests of the apps the supervisor runs
  run/<name>.sock        a link to each running daemon's socket (Discovery)
  supervisor.lock        flock'ed by the running supervisor; its pid
  supervisor.sock        the supervisor's socket
  supervisor.json        {"down": [<name>, …]}, the apps that stay down; durable writes
  supervisor.log         the supervisor's stderr under `fawkes service` (launchd writes it); past 10 MiB copied to
                         supervisor.log.1 and emptied by the supervisor
```

`state.json` is the source of truth; the deadline is an absolute time so it survives a daemon restart.

## Releases

A tag `v<version>` naming the `version` in `Cargo.toml` publishes a GitHub release once `scripts/check` passes on
macOS and Linux (`.github/workflows/release.yml`; run by hand, on any ref, it builds the same archives without a
release). A tag with a suffix (`v0.2.0-rc.1`) makes a prerelease, which `releases/latest` skips. Its assets:

- `fawkes-<target>.tar.gz` for `aarch64-apple-darwin`, `x86_64-apple-darwin`, `x86_64-unknown-linux-musl` and
  `aarch64-unknown-linux-musl` (static, for any distribution), made by `scripts/package <target>`: one folder
  `fawkes-<target>` with `fawkes`, `LICENSE` and the Ultimate extension in `ultimate/fawkes`, without its tests.
- `fawkes-<target>.tar.gz.sha256`, in `sha256sum`'s format.
- `install.sh`, which installs that release (the copy in the repository installs the latest).

The archives and `install.sh` carry a SLSA build provenance attestation (`actions/attest`), stored with GitHub and
signed through Sigstore by the release workflow's identity, which a `.sha256` from the same release cannot be. Only a
pushed tag attests, in a job of its own that runs nothing that was built; the install test after it requires the
attestation, and only then does a job that runs nothing built either publish. A run by hand attests nothing. Releases
before 0.1.1 have none. `gh attestation verify <file> --repo shashito/fawkes` checks a file by hand, and
`--signer-workflow shashito/fawkes/.github/workflows/release.yml` also ties it to that workflow.

`install.sh` is POSIX `sh` and needs `curl`, `tar` and `sha256sum` or `shasum`. It picks the archive of the machine
(the Apple silicon one in a shell under Rosetta), refuses one that does not match its checksum, then checks its
attestation with `gh attestation verify`: signed by `release.yml` on GitHub's runners and, for a release's own
`install.sh`, on that release's tag, so it never installs another release's archive:

- verified: it says so and installs;
- a failed verification refuses, and so does an archive without an attestation from the release itself (with
  `FAWKES_DOWNLOAD_URL` a missing one only says so, since a local build has none);
- when gh cannot verify (not installed, too old, not logged in: gh needs a login even for a public repository, or no
  network to GitHub's API and Sigstore), it says why in one line and the checksum stands alone.

`FAWKES_REQUIRE_ATTESTATION=1` refuses every archive that is not verified. gh exits 1 for a failed verification and
a failed request alike, so `install.sh` tells them apart by its last line, and refuses one it does not recognize.
Then it installs:

- `fawkes` to `$FAWKES_INSTALL_DIR`, default `~/.local/bin`;
- the extension to `~/.local/share/fawkes/ultimate/fawkes`, which `init.ts` in it links into a project.

Each is copied beside its place and renamed into it (the extension's folder in two renames, missing for that
moment), so running it again upgrades both, and a running daemon keeps the binary it started from until `fawkes
reexec --all` moves the supervisor and every daemon onto the new one, with their apps still running, or until it
restarts (`down` and `up`, or `service restart`), which rolls a pending switch back. It never needs root and never changes a
shell startup file: it says when the install directory is not on `PATH`, or when another `fawkes` comes first there. `FAWKES_DOWNLOAD_URL`
replaces the release's download folder (a mirror, or a `file://` folder of archives for a test).

Fawkes itself never looks for a release, so no command touches the network. The Ultimate extension does, in the live
generation: once a day it reads the tag GitHub's `releases/latest` redirect names (not the API, which is rate
limited) and, when that release is newer than the daemon and the installed binary, shows the command that installs it
and then `fawkes reexec`; when the installed binary alone is newer than the daemon, only `fawkes reexec`
(`ultimate/fawkes/README.md`, "Releases"). `FAWKES_NO_UPDATE_CHECK` turns it off.

## Crates

For the daemon and CLI, each replacing something not worth hand-writing:

- **serde** (derive): typed manifest, state file and protocol messages.
- **clap** (no default features; `std`, `derive`, `help`, `usage`, `error-context`, `suggestions`, `wrap_help`): the
  command line, declared as one struct and one enum whose doc comments are the help text. It keeps the global
  options valid on either side of the command, exits 2 on a usage error and gives every command its own `--help`,
  which a hand-written parser had to spell out in a usage string kept in step by hand.
- **strsim** (through clap's `suggestions`): the similar names in the error for a mistyped command or option
  (`fawkes logs` → `log`), which would otherwise be a hand-written edit distance.
- **terminal_size** (through clap's `wrap_help`): the terminal's width, to which clap reflows the help (else
  `COLUMNS`, else 100 columns), instead of wrapping the help to the terminal width by hand.
- **serde_json:** the socket protocol, `--json` output, `state.json` and `events.jsonl`.
- **toml:** the manifest format; people and agents write manifests by hand and want comments.
- **rustix** (features `event`, `fs`, `net`, `param`, `process`): safe wrappers for the system calls std lacks:
  `flock` for the state lock, signalling a process group (std only sends SIGKILL to one pid), `umask` around binding
  the socket, a peeking `recv` to notice a closed client, the clock tick on Linux, `poll` for the accept loop, and
  `waitid` with `WNOWAIT`, which waits for a child's exit without reaping it, so the `Child` that owns it still
  reaps it. One waiting thread per child is the same code on macOS and Linux, where kqueue's `NOTE_EXIT` and a
  pidfd would need one path each. Its typed `Pid` refuses 0, so a corrupt
  pid never signals our own group. The tests signal processes through it too, without `unsafe`.
- **signal-hook** (no default features): SIGTERM, SIGINT and SIGHUP set atomic flags and then write to the accept
  loop's self-pipe, installed with `sigaction` and `SA_RESTART`; hand-written handlers would need `unsafe` for the
  same thing.
- **jiff** (no default features; `std`): UTC timestamps in `state.json`, the event log and the protocol, and the
  times `watch` compares to its start. It replaces hand-written calendar arithmetic.
- **libc:** what neither std nor rustix has: a process's start time for the leftover-app check (`proc_pidinfo` on
  macOS) and the boot time (`sysctlbyname("kern.boottime")` on macOS). Linux reads both, and a process group's
  members, from `/proc` (`/proc/<pid>/stat`, `/proc/stat`'s `btime`) without it.

For the tests only, **tempfile**: the unit tests' scratch directories, removed even when a test fails. The
integration harness keeps `/tmp/fk<port>`, which belongs to its port claim and stays short for socket paths. It and
`/tmp/fawkes-test-ports` must be the test user's own (a test fails on one another user created or can write), and the
harness creates `/tmp/fk<port>` afresh, `0700`, so none of its files is ever one someone else put there.

Hand-written instead of a crate: the HTTP health check (one GET over `std::net::TcpStream`, which takes any host
`to_socket_addrs` resolves, IPv6 literals such as `[::1]` included), threads instead of an async runtime, and the
errors: `protocol::Error` is a code and a message, and the steps below it return `String` messages that become that
message. anyhow's context chains would have to be flattened into every one of them, and thiserror would only add a
`Display` nothing calls.

## Later

- Signed and notarized macOS binaries, and a Homebrew formula.
- `confirm = "health"` for apps that cannot call `confirm` themselves.
- Falling back past the permanent generation when it crash-loops.
- Generic apps (`reviews/api-review-3.md`, sections 2 and 4):
  - `fawkes up <command> [args…]`: the supervised command as the target. The manifest is derived from it (`repo` from
    the command resolved on `PATH`, `start` from its path in the generation's worktree, `name` from the command and
    the project folder, a free `port`), written to `<fawkes_home>/<name>.toml` and read again by the next `up`.
  - A defaults file for what cannot be derived (health check, install, `reuse`, hooks, `env`, port convention): a
    `fawkes.toml` at the root of the command's repository, else `<fawkes_home>/apps/<command>.toml`, with `{project}`
    in its templates.
  - `fawkes init <command> [args…]`, which writes that manifest without starting anything, so `up <command>` is its
    shorthand.
  - A command outside a git checkout (an npm global install) is supervised without upgrades: `stage` and `upgrade`
    refuse with `invalid_state`.
  - An app that never confirms needs `confirm = "health"` (above).
