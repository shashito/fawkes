---
name: onboard-host
description: Open a new Ultimate host for a project under Fawkes on the commit the other hosts run, check that it came up with the phone extension, and brief the new project's @ultimate to set up lander checks, a reviewer and memory. Use when the user asks to "open an Ultimate for X", "set up a Fawkes host for a project", "give X its own Ultimate" or similar.
---

# Opening an Ultimate for a project

`onboard.sh` sits next to this file, in the host project at `~/Code/fawkes/.ultimate/skills/onboard-host/onboard.sh`.
It wraps `init.ts` of the Fawkes extension (`~/.local/share/fawkes/ultimate/fawkes/init.ts`), which writes the
manifest, the extension link, `update` off and the trust, but leaves a project without git on a stale commit, and
without lander checks or memories. The script adds what `init.ts` does not check; the brief (step 4) covers the rest.

## Steps

1. **Find the project.** Its folder, usually `~/Code/<name>`. Ask the user only when no folder matches.

2. **Git first.** The project needs a git repository of its own with at least one commit: Ultimate's worktrees, the
   lander and memory need it. If `git -C <project> rev-parse HEAD` fails, make one:

   ```sh
   git -C <project> init
   ```

   Then write a `.gitignore` for what the project holds (dependencies such as `node_modules/`, `.venv/`, `target/`;
   build output; `.env` and every other file with a secret or key), check `git -C <project> status --short` lists no
   such file, and make the first commit (`git add -A`, `git commit -m "Initial commit"`). Add no remote: where the
   code goes is the user's call. A folder that already lies inside another repository is not the project's own: ask.

3. **Run the script** with the bash tool's `background: true`, then end your turn; its exit wakes you with the
   report (an adoption takes about a minute, a fresh `pnpm install` longer):

   ```sh
   sh ~/Code/fawkes/.ultimate/skills/onboard-host/onboard.sh <project>
   ```

   In order, it:

   - stops, writing nothing, when the project has no git or no commit;
   - finds the **fleet commit**: the commit every running Ultimate host's generation runs. Hosts that disagree stop
     it (a rollout is under way or failed: finish it with the `fawkes-hosts` skill). When `~/Code/ultimate` is
     elsewhere, it runs `git checkout --detach <commit>` there, only when that clone has no uncommitted changes
     (otherwise it stops and names them: never drop them yourself), and never merges or pulls. The new host adopts
     the clone's HEAD, so this keeps it from starting weeks behind the others;
   - runs `init.ts`, and `fawkes up --manifest <name>` when the app was held down;
   - waits, polling every 5 s for at most 30 minutes (`--minutes`), until the supervisor has adopted the host (its
     generation runs and is permanent), printing each step, then until its port answers 200;
   - checks the `phone` extension in the host's `supervisor.log`: no load error of it since the host started;
   - prints the host's name, port, generation, commit, URL and remote.

   It exits 0 when all of that holds. On 1, its last lines say what failed and what to run next:

   - `port_in_use` in the daemon's log: another Ultimate still runs on the port. The user stops it (Ctrl-C in its
     terminal); the supervisor retries by itself, so run the script again.
   - `phone: failed to load`: the host's commit is not the fleet's, or the phone extension broke. A host on the
     fleet's commit loads it; otherwise tell the user, with the error line.
   - `no Fawkes supervisor runs`: `fawkes service install`, once per Mac, which the user approves.

4. **Brief the new project's @ultimate**, which knows nothing of this. Its project name is the one
   `ultimate.projects()` lists for the folder. Send it as @ultimate (a branch asks its @ultimate to relay it): on
   Ultimate v2 with the `message` tool, `message {to: 'project:<name>', text: '<brief>'}`; before v2 with
   `tools.tell` from codemode:

   ```js
   await tools.tell({ project: '<name>', text: `<brief>` })
   ```

   The brief says:

   - Fawkes now runs this Ultimate as the app `<host>` on port `<port>` (`<url>`, `<remote>`), generation `<gen>`
     at commit `<commit>`, the commit the other hosts run. The setup wrote the Fawkes manifest, linked the Fawkes
     extension into `.ultimate/extensions/fawkes`, set `update` off in `.ultimate/settings.json` and trusted the
     project; and the repository's first commit, when you made it (no remote).
   - Fawkes upgrades this host (transactional, with rollback), so `update` stays disabled: don't enable it.
   - Set up the project with the `integrate-ultimate` skill: lander checks (`lander.checks`) from the project's own
     test and lint commands, a reviewer, and the project's first memories (what it is, how to build and test it).
     Ask the user what the skill says to ask.

5. **Report** to the user: the script's report lines, and that the project's @ultimate has the brief.

## Never

- Merge, pull or reset in `~/Code/ultimate`, or check out there with uncommitted changes: the script refuses those.
- Pass a Fawkes generation folder as `--ultimate` to `init.ts`: the script always passes the clone.
- Commit secrets, dependencies or build output in the project's first commit, or add a remote unasked.
- Test the script against `~/.fawkes`: use the `ultimate-sandbox` skill (`sandbox.sh run sh … onboard.sh --repo
  /tmp/fxs/ultimate --init /tmp/fxs/ext/init.ts /tmp/fxs/proj`, after the stand-in manifests of that skill's step 4
  and a supervisor started by `sandbox.sh start sup fawkes up --all`).
