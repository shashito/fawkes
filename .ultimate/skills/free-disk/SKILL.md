---
name: free-disk
description: "Free disk space taken by Fawkes work on this Mac: cargo-clean idle worktrees and lander checkouts and list stale /tmp test folders to remove; report the other big items (Claude VM bundles, Colima, caches) to ask the user about. Use only when the disk runs low (under about 10 GB free, or a build or test fails with ENOSPC), or when asked to free space."
---

# Free disk

Disk is tight on this Mac: one Fawkes `target/` is about 2 GB, and the disk once fell under 1 GB free. The lander
frees a landed branch's checkout, so run this only when space runs low: `df -H /` shows under about 10 GB free, or
a build or test failed with ENOSPC. A clean costs every idle worktree its next build. `free-disk.sh` sits next to
this file, in the host project at `~/Code/fawkes/.ultimate/skills/free-disk/free-disk.sh`.

Measure with `df -H` (decimal GB, as Fawkes reports `min_free` and its disk cards), never `df -h` (GiB, about 7%
smaller): agents reading `df -h` have overstated a shortage. The script prints decimal sizes too.

## Steps

1. **Find the busy branches.** In codemode, list the conversations and keep the busy ones' working folders:

   ```js
   const busy = (await ultimate.conversations()).filter((c) => c.busy && c.cwd).map((c) => c.cwd)
   ```

   When a landing is queued or running (`(await ultimate.doc('ultimate.workspaces', 1)).queue` is not empty), add
   the lander's checkout, `~/.ultimate/projects/fawkes-*/lander/<hash>`, too.

2. **Clean.** Pass each of those folders as a `--skip`:

   ```sh
   sh ~/Code/fawkes/.ultimate/skills/free-disk/free-disk.sh --clean --skip <cwd> --skip <cwd>
   ```

   Without `--clean` it only reports. With it, it runs `cargo clean` in every Fawkes worktree and lander checkout
   that is not skipped and that no process is inside (as working directory, executable or open file), and prints
   what each freed and `df -H` afterwards. It exits 1 when a `cargo clean` failed, with cargo's message above.
   The process check is a snapshot: a build that starts in a checkout right after it can lose its target and
   fail, so the `--skip` list is what keeps busy branches safe.

3. **Remove the stale test folders it lists.** Under "Stale test folders" it prints each `/tmp/fk*` folder that
   nothing changed within a day and no process has open, one path per line. Remove each with its own plain
   command, the path written out, so the guard can read it:

   ```sh
   rm -rf /tmp/fk12345
   ```

   The script deletes nothing itself, so it never waits on a guard hold.

4. **If that was not enough, report the rest.** `free-disk.sh --report` prints the same report, then the sizes of
   the big items outside Fawkes' work that have filled this disk before (the Claude VM with `open by:` the processes
   that hold it), the `$TMPDIR/tmp.*` folders by age (and the largest ones older than a day that no process has
   open), "Deleted but still open" (below), the biggest build folders (`.build`, `target`,
   `node_modules`) in every project's worktrees, so "what used the space?" takes one call, each Fawkes app's
   generations against its
   manifest's `keep`, and `docker system df`. It deletes nothing and takes no `--clean` or `--skip`. Below 10 GB
   free, delete what the standing order allows (below), then give Ashley the rest of the lines and ask.

## What is free to delete, and what to ask about

Free to delete, without asking:

- An idle worktree's or lander checkout's `target/` (with `--clean`, which leaves busy and skipped ones).
- A stale `/tmp/fk*` folder the script lists, by its exact path.

Free to delete without asking only while the disk is below 10 GB free (Ashley's standing order of Dec 6 in
`~/.ultimate/AGENTS.md`); report each with its size afterwards:

- The Claude app's VM: `~/Library/Application Support/Claude/vm_bundles` or `claude-code-vm`. It frees space only
  until the app needs it again, which downloads it anew.
- Unused Docker images: `docker image prune -a`, then `colima ssh -- sudo fstrim -a`. It costs `just ci` its images.
- The uv cache: `uv cache clean`.
- `$TMPDIR/tmp.*` folders older than a day that no process has open: the ones `--report` lists, each by its path.

Ask Ashley first, each by name and size from `--report`:

- Colima's VM itself (`~/.colima`), Docker's build cache and volumes (`docker builder prune -a`,
  `docker volume prune -a`), and Docker Desktop's data (`~/Library/Containers/com.docker.docker`).
- Fawkes generations: a manifest's `keep` is Ashley's (`~/.fawkes` is his); `--report` shows apps over it, and
  `fawkes prune --manifest <name>` removes only what is past `keep`.
- `~/Library/Developer/Xcode/iOS DeviceSupport`: Xcode downloads it again for a device it needs.
- The rest of `~/.cache`: `act` holds `just ci`'s images and actions.
- The rest of `$TMPDIR` (`/var/folders/…/T`): running apps and builds keep files there.

## Deleted but still open

A deleted file that a process still holds open keeps its space until that process ends: `df` does not change, and
no folder's size shows it. On Dec 7 an orphaned Claude VM process held a deleted 10.7 GB image this way. `--report`
lists these files from `lsof +L1`, the largest first, each with its process name and pid, and their total; the Claude
VM's line says `open by:` which processes hold it, so deleting it while one does frees nothing yet.

Name the process to Ashley with its pid and size, so he can quit it (the app, or `kill <pid>` once he said yes).
Never kill it, or any process holding a file, without his yes: the standing order covers files, not processes.
`unknown` means lsof did not finish within 30 s; say so instead of guessing.

## Never

- `~/Code/fawkes/target`: worktree setup copies it into each new worktree. The script reports it and leaves it.
- `/tmp/fawkes-test-ports`: the test harness's port claims. Neither are other `/tmp/fawkes-*` folders removed.
- `~/.cache/gondolin`, the cargo registry (`~/.cargo/registry`), or anything outside these paths, unless Ashley
  said so for that item.
- A busy branch's worktree or its `/tmp` folders: skip it, even when the script would find it idle.
- A process that holds a deleted file or the Claude VM open: name it, and leave quitting it to Ashley.

## Reading the result

The sizes come from `du`. A worktree's `target` starts as an APFS clone of `~/Code/fawkes/target` and shares its
blocks, so `df` before and after shows what was really freed. If little came free, conclude finished branches:
their worktrees go with them.
