---
name: ultimate-impact
description: Check whether a range of Ultimate commits breaks or changes anything Fawkes depends on (the ultimate/fawkes extension, start.ts, health.ts, the storage hooks, init.ts, the Ultimates menu bar app) and propose the fixes. Use before or after any upgrade of an Ultimate host, when Ultimate's origin/main moves, or when the user asks whether upstream changes affect Fawkes.
---

# Ultimate impact check

Fawkes is generic, but its Ultimate extension (`ultimate/fawkes`) reaches into Ultimate's code, and every Ultimate host
on this machine runs under Fawkes. An Ultimate commit can break a host's next upgrade, `init.ts` on a new project, or
the Ultimates menu bar app. This check reads a range of Ultimate commits and says, with evidence, whether anything
here must change.

## The range

The range is `<old>..<new>` in the Ultimate clone (`~/Code/ultimate`):

- **After an upgrade:** `<old>` is the generation a host ran before and `<new>` the one it runs now: the `fawkes`
  tool's `history` with the host's app name as `manifest` (`{action: 'history', manifest: '<name>'}`), the `commit`
  of the two newest generations that went live.
- **Before an upgrade, or when `origin/main` moves:** `<old>` is the oldest commit any host runs, and `<new>` is
  `origin/main`. The `fawkes` tool's `fleet` lists every app with its generation's 8-character commit in one call;
  `git merge-base --octopus <commits>` in the clone is the commit they all have, so its range covers every host. An
  app whose daemon did not answer shows no commit: read it with `history` and `manifest`, or name it as unchecked.

Run `git fetch` in the clone first. Read only: never check out, merge or reset anything in the clone.

## What Fawkes depends on

Check each against `git diff <old>..<new> -- <path>` and `git log`:

1. **Modules the extension imports or loads at run time.** List them fresh with
   `grep -rhoE "ultimate/[A-Za-z0-9_./-]+\.tsx?|load\('[^']+'\)|join\(code, '[^']+'\)" ultimate/fawkes/*.ts | sort -u`.
   For each one, check that the file still exists at `<new>` and still exports every symbol the extension uses
   (`git show <new>:<path> | grep -n "export"`). A moved symbol breaks `init.ts` or the type check at once.
   `remote.ts` also loads `lib/remote.ts` (`locate`, `selfAddress`, `postAction`) and posts to the `messages/remote`
   action (`extensions/messages/remote.ts`, `remoteAction`): changed arguments there (`key`, `text`, `reply`,
   `from: {project, machine}`) stop the after-upgrade messages to other projects.
2. **The extension host API** (`server/extensions.ts`, `shared/extension-api.ts`, the `@/sdk` web exports): every
   `host.*` member the extension uses (`grep -ohE "host\.[a-zA-Z]+" ultimate/fawkes/*.ts | sort -u`), `onOpen`,
   `onClose`, `onLoadError`, `harness` hold and release, `defineExtension`, `defineTool`, `section` and `hook`.
   Watch the lifecycle above all: an open's end is what stops the live timers (the second `host.onOpen` in
   `server.ts`). Ultimate removed `host.onRelease` (a4bf59ee); since 8cbec42f the `onOpen` callback gets an
   `AsyncDisposableStack` and defers its cleanup onto it, and the host disposes it when the open ends. `server.ts`
   still calls `onRelease` where a host has it, for older kept generations. A commit that changes the `Opener`
   type, when openers run again (a failed core swap reopens in the same process) or the order of release and
   close changes when the timers stop.
3. **The two web facets.** `web.solid.tsx` (Solid: `@/sdk/solid`, `@/components/ui/*.solid.tsx`, `solid-js`,
   `@solidjs/web`, `@lucide/solid`) is what Ultimate loads from 99960bb3 on; `web.tsx` (React: `@/sdk`'s
   `actionRef`, `useAction`, `defineWebExtension`, `@/components/ui/button` and `popover`) is what older generations
   load. Both render what `view.ts` computes, so the words and tones live there once. Check the imports of the facet
   `<new>` loads against `<new>`. `ultimate/check` type-checks only the facet its Ultimate loads (Solid when that
   Ultimate has `node_modules/solid-js`), and the lander runs it against one Ultimate: while hosts run both kinds,
   a change to either facet or to `view.ts` is checked against one generation of each kind by hand
   (`ULTIMATE=~/.fawkes/<app>/current ultimate/check`).
4. **How Ultimate starts:** `bin/ultimate.ts` (its arguments, `--no-open`, `ULTIMATE_HOME`, `ULTIMATE_PORT`,
   `ULTIMATE_USER_HOME`), `server/main.ts`, and `extensions/instance/server.ts` and `cleanup.ts`, which `start.ts`
   loads for a test run (`testEnv`, `cleanPreview`, the preview env `ULTIMATE_INSTANCE_OWNER`,
   `ULTIMATE_PREVIEW_BRANCH`).
5. **Each generation's own code.** Before either phase starts, `start.ts` links the generation's
   `node_modules/ultimate` to `..`, the generation itself (`own-code.ts`), so a user or project extension's
   `ultimate/…` imports load that generation's code and not the shared clone. It works because Ultimate's Vite
   resolves every package in the generation's `node_modules` from there (`resolve.dedupe` in
   `server/vite-extensions.ts`). A commit that changes that dedupe, how extensions are loaded, or that ships a
   real `node_modules/ultimate` (a folder: the generation then fails to start) breaks it.
6. **Storage:** the hooks (`storage.ts`) follow `lib/chapters.ts` as it was before v2; v2 deletes it and keeps only
   the home's two databases, and the hooks keep chapter support for kept generations from before. They copy
   `state.sqlite` and `trace.sqlite` of the home and of each `chapters/<name>/`, plus `chapters.json`
   (`CHAPTERS_FILE`) and `pending-chapter.json` (`PENDING_CHAPTER`), and count a folder as a chapter by
   `CHAPTER_NAME`, a copy of Ultimate's own `NAME` rule. Compare `<new>`'s storage layout (`server/harness.ts`, and
   `lib/chapters.ts` where it still exists) with `storage.ts`: a changed name rule, `chapterFiles` naming other
   files, another chapters file or layout, a storage migration (a Pi Durable upgrade, a schema change), or a new file
   in the home that holds state a rollback must restore each needs the hooks changed with it. A Pi Durable schema bump
   is one-way: the new generation migrates the store the first time it opens it, and an older Ultimate refuses the
   migrated store ("SQLite schema version … is newer than supported version …"). The test copy and the snapshot
   taken before the switch cover a normal rollback, but not `fawkes rollback --keep-storage`: flag the bump and name
   the generation it arrives in, since keeping the storage on any generation before it leaves a host that will not
   start.
7. **The pause extension's API** (`extensions/pause/api.ts`), which the hold wraps.
8. **Discovery that init.ts and the menu bar app read:** `ultimate.lock` and `project.json` in the home, the home's
   name (`projectHome`), `trust.json`, `extensions.disable`, and the `update`, `status`, `tailscale` and `instance`
   extension actions the menu bar app calls (`~/Code/ultimate-menubar/Sources/UltimatesCore/UltimateAPI.swift`).
9. **The packages:** a changed `pnpm-lock.yaml` or Node `engines` floor changes the install every stage runs, and
   the Node the hooks run on.

Then run `ultimate/check` against the clone at `<new>`. Use a detached worktree in `/tmp`, removed by its exact path
afterwards, when the clone is not at `<new>`. It type-checks the extension against Ultimate's own types, which
catches most of 1, 2, 3 and 7, for the facet `<new>` loads.

## The answer

One short report:

- the range, and how many commits it has;
- **Breaks**, each with the Ultimate commit, the Fawkes file and line it breaks, and what fails (the type check,
  `init.ts`, a stage, a test run, a rollback);
- **Changes worth adopting**: new Ultimate features Fawkes could use or should follow, each with its commit;
- **Nothing to do**, when that is the answer, saying what was checked;
- for each break, a proposed fix sized as a branch prompt, and whether it blocks the next upgrade. A break that
  would fail a host's next upgrade's test is caught by Fawkes, so nothing goes live, but the upgrade can't happen
  until it is fixed.

Never change code here: propose the fix and let @ultimate start the branch.
