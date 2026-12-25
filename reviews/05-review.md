# Fawkes code review (Codex)

Reviewed `main` at `67f3abb`. This review focuses on upgrade transactions, crash recovery, test isolation and
Ultimate's storage hooks on macOS.

## Verdict

Keep the architecture. Fix H1 before relying on unattended upgrades of Ultimate homes with chapters. In a
temporary home, both snapshot and restore reported success even though restore deleted a pre-existing SQLite
database. The three medium findings below come from tracing the code. Only H1 was reproduced.

Fawkes records the [switch intent](../src/daemon/transactions.rs#L753) before stopping the old process and
records the pending generation before starting the candidate. A failed restore keeps the app stopped so the
operator can retry. The [integration tests](../tests/core.rs#L1624) exercise these guarantees with real processes
and failed filesystem writes. The main gap is what happens when a storage hook reports success on incomplete data.

## H1. An unreadable chapters directory can lead to data loss on rollback

[Chapter discovery](../ultimate/fawkes/storage.ts#L162) turns every directory read error into an empty list.
The [snapshot](../ultimate/fawkes/storage.ts#L190) then writes a valid index containing only the fixed files.
[Restore](../ultimate/fawkes/storage.ts#L258) treats every unlisted chapter database as a creation of the failed
generation and deletes it. A temporary read error can therefore erase data that predates the upgrade.

### Reproduction

Run only in a disposable home as an unprivileged user. The following sequence reproduced the loss on macOS.

1. Create a temporary home and a separate empty snapshot directory. Create a SQLite database with one row at
   `home/chapters/first/state.sqlite`.
2. Set the mode of `home/chapters` to `0100` so its owner can traverse it but cannot list its contents.
3. Run `node ultimate/fawkes/storage.ts snapshot <home> <snapshot-dir>`. It exits 0. The index lists four fixed
   files and no chapter databases.
4. Restore the directory mode to `0700` and verify that the database still exists.
5. Run `node ultimate/fawkes/storage.ts restore <snapshot-dir> <home>`. It exits 0 and the chapter directory is empty.

**Fix first.** Treat only `ENOENT` as absence in both `chapterNames` and
[`pathExists`](../ultimate/fawkes/storage.ts#L274). Propagate permission and I/O errors with the affected path.
Add a [storage test](../ultimate/fawkes/storage.test.ts) that simulates a failed directory read and checks
that snapshot fails, leaves no usable index and preserves the original row. Cover a failed file lookup separately.

## M1. A restart can revive approval after a failed retest

[Recording the result](../src/daemon/transactions.rs#L698) uses [Store::update](../src/state.rs#L501).
If a previously tested generation fails its retest and saving the result fails, the daemon sees `test_failed`
while the disk still says `tested`. A crash before another successful save can leave the generation eligible
for [switch](../src/daemon/transactions.rs#L60) after restart.

**Recommendation.** Durably invalidate the old approval before starting a retest. Refuse to begin if that write
fails. Grant approval only after the new passing result is saved. Specify how an interrupted retest affects
the [existing behavior for hook failures and port conflicts](../DESIGN.md#L152).

**Regression test.** Start with a tested generation, block writes to `state.json.tmp` during a failing retest,
then terminate the daemon before it can save again. After restart, verify that switching requires a fresh pass.

## M2. A test can inherit files from an earlier run

[Test setup](../src/daemon/transactions.rs#L600) ignores errors removing the previous test home.
If removal fails partway, creating the directory again can succeed because it still exists. Residual files
can affect the candidate's health check even when the manifest has no copy hook.

**Recommendation.** Follow the [snapshot setup](../src/daemon/transactions.rs#L509) and ignore only a missing
directory. Test that a cleanup failure returns `storage_failed` before the copy hook or candidate runs.

## M3. Recovery depends on the manifest in effect at rollback

This is a [documented operational constraint](../DESIGN.md#L97). [Rollback](../src/daemon/transactions.rs#L1115)
reads the current manifest. Removing both storage hooks after a snapshot can turn rollback into a code-only
operation. A changed home on daemon restart can also redirect the restore.

**Recommendation.** Record the snapshot's home and restore requirements with the pending transaction.
If recovery settings are incompatible, keep the app stopped and explain how to restore the original settings.
Test both manifest reload and daemon restart while confirmation is pending.

## Maintenance priorities

After the recovery fixes, extract transaction decisions incrementally, following the pure
[`after_exit` function](../src/daemon/supervisor.rs#L43). Keep process and filesystem operations in the daemon.
Prioritize tests at the points where an operation changes what the next daemon will read from disk.

## Verification

| Check | Result on macOS |
|---|---|
| `cargo fmt --check` | Passed |
| `cargo clippy --locked --offline --all-targets -- -D warnings` | Passed |
| `cargo test --offline --locked` | 135 unit and 74 integration tests passed |
| `node --test ultimate/fawkes/storage.test.ts` | 13 passed |
| Separate H1 reproduction | Confirmed database loss |

The Rust suite needed local socket access and a fresh Cargo-created target directory. An earlier run with a
pre-created directory lacked the `CACHEDIR.TAG` marker expected by the macOS service test.
Linux checks and the rest of the Ultimate extension suite were outside this review.

## Architectural assessment

The strongest boundary is the process boundary. One daemon owns each app's state, live process and recovery
decisions. The weakest boundary is between what the daemon must remember to recover and what a client needs
to see. Address that distinction first when fixing M3.

### Who owns an upgrade?

```text
launchd (optional on macOS)
  └─ fleet supervisor ── starts and monitors one daemon per manifest
       ├─ daemon A ── owns A's state.json, worktrees, hooks and live process
       └─ daemon B ── owns B's state.json, worktrees, hooks and live process

CLI ── stage, test, switch ──▶ daemon A ◀── confirm ── Ultimate running in A
                                  │
                                  └─ deadline or failed start ──▶ rollback
```

The [fleet supervisor](../src/fleet.rs#L1) can exit while the daemons keep running. A replacement can find
them again. This lets one app finish a pending upgrade even when fleet supervision is temporarily unavailable.
Keep generation selection, confirmation and rollback local to each daemon.

The [CLI](../src/main.rs#L1311) coordinates three separate requests. If it disappears between test and switch,
the old generation keeps running and the candidate stays tested. Once the daemon records a pending switch,
it can roll back without the CLI. This is a useful boundary for a self-upgrading agent whose own process
may disappear during the switch. It also means another command can intervene between requests. A client
recovering from a lost reply should check the generation and transaction step before deciding what to retry.

[Ultimate](../ultimate/fawkes/server.ts#L210) decides when its extensions are ready. The daemon decides
whether confirmation is still valid. Keep those responsibilities separate. A generic process health check
cannot say whether an agent has loaded the tools it needs.

### 1. Give recovery its own durable record

The on-disk [transaction](../src/state.rs#L115) embeds the same [Pending](../src/protocol.rs#L733) that
clients receive. Generation, previous generation and deadline answer the client's question. Recovery also
needs to know whether a snapshot was taken, which home it belongs to and how to interpret it.

Add this information to the stored transaction and derive the public pending view from it. Keep the recovery
details through both pending and rolling-back states. Define how to handle older records that lack them.
A restart test should load an older record and a current one with changed hooks, then verify that neither
silently skips a required restore. Keep the public socket response stable.

The hook still owns the meaning of a complete snapshot. A durable record alone cannot prevent H1. The hook
must fail when it cannot account for the files it is responsible for.

### 2. Preserve concurrency while making the rules easier to verify

The [two slots](../DESIGN.md#L25) let automatic rollback proceed during a long test or install.
A single queue that waits for each command to finish would lose that property. Keep the
[existing concurrency test](../tests/core.rs#L863) as a requirement for any refactor.

The cost is that command handlers, the [supervisor loop](../src/daemon/supervisor.rs#L173) and recovery
must agree about which transitions are legal. The daemon already [reuses command checks for status](../src/daemon/supervisor.rs#L763).
Extend that pattern to one decision at a time. Start with what should happen when a confirmation arrives
as a deadline expires. Test the decision with a supplied time, then keep an integration test for the actual
race. Leave locking, process termination and filesystem writes in the daemon.

### 3. Test the boundary between Rust and Ultimate

The [TypeScript declarations](../ultimate/fawkes/types.ts#L1) mirror Rust by hand. The
[subscription client](../ultimate/fawkes/client.ts#L116) casts parsed JSON to those types. Both projects
can typecheck independently while disagreeing about the same message.

Use fixtures serialized by Rust and consumed by the extension's real status and event handlers. Start with
a pending switch, a rollback in progress and a failed restore. All three can carry a pending generation,
but only the first should offer confirmation. Include an unfamiliar rollback cause to check behavior across
versions. This gives both sides a shared compatibility test without adding a code generator.

### Scope of the guarantee

Fawkes can roll back a generation and the local state covered by its hooks. A message the candidate sends
or a remote job it starts before confirmation survives rollback. For an agent with external effects, decide
which work must wait for confirmation and which requests are safe to retry. Keep that policy in the app,
where the consequences of repeating each action are known.
