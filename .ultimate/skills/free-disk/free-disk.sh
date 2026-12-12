#!/bin/sh
# Report the disk Fawkes' Ultimate checkouts and test leftovers take, and with --clean free it.
#
#   free-disk.sh                              report
#   free-disk.sh --report                     report, and the other known big items on this Mac
#   free-disk.sh --clean [--skip <path>]...   also clean, leaving each --skip checkout alone
#
# Reports df for the home, the size of each target/ in the Fawkes worktrees, the lander checkouts and
# ~/Code/fawkes, and the /tmp/fk* and /tmp/fawkes-* folders, then lists the stale /tmp/fk* folders: nothing
# changed in them within a day and no process has them open. --clean runs `cargo clean` in each worktree and
# lander checkout that is not skipped and has no process inside it.
#
# --report changes nothing either: it adds the sizes of the big items outside Fawkes' work that have filled this
# disk before (the Claude app's VM, Colima and its Docker data, Docker Desktop's data, Xcode's device support,
# ~/.cache with uv's cache, and $TMPDIR), with the processes that hold the Claude VM open, the $TMPDIR/tmp.* folders by
# age, the deleted files a process still holds open (`lsof +L1`: their space comes back only when it ends), and each
# Fawkes app's generations against its manifest's `keep`. Each lsof there is bounded to 30 s, since it can hang. They are not this script's to free; it lists them for whoever frees them or asks
# the user (the standing order in ~/.ultimate/AGENTS.md says which may go without asking).
#
# Sizes are decimal (GB, as Fawkes and `df -H` report them), not GiB.
#
# The script deletes nothing itself: cargo removes the build folders, and whoever runs it removes the listed
# stale folders with one `rm -rf <path>` each, a literal path the guard extension can read. It never touches
# ~/Code/fawkes (worktree setup copies its target), /tmp/fawkes-* (the test harness keeps its port claims
# there) or anything outside these paths.
#
# A process is "inside" a path when its working directory, its executable or any file it has open lies under
# it. One `lsof` over all processes answers that in well under a second and sees cargo, rustc, test binaries
# and shells alike; `lsof +D target` would only see open files and walks every file of a target of many
# thousands.
#
# FREE_DISK_HOME and FREE_DISK_TMP replace $HOME and /tmp, for testing on throwaway folders.

set -eu

home=${FREE_DISK_HOME:-$HOME}
tmp=${FREE_DISK_TMP:-/tmp}

usage() {
	echo "usage: free-disk.sh [--report | --clean [--skip <path>]...]" >&2
	exit 2
}

# The physical path of a directory, as lsof reports it (/tmp is /private/tmp on macOS); the path itself when it
# does not exist.
resolve() {
	(cd "$1" 2>/dev/null && pwd -P) || printf '%s\n' "$1"
}

newline='
'
clean=
report=
# The skipped checkouts, each between newlines.
skips=$newline
while [ $# -gt 0 ]; do
	case $1 in
	--clean) clean=1 ;;
	--report) report=1 ;;
	--skip)
		[ $# -ge 2 ] || usage
		skips=$skips$(resolve "$2")$newline
		shift
		;;
	*) usage ;;
	esac
	shift
done
# The report mode deletes nothing, so it takes neither cleaning nor what cleaning skips.
if [ -n "$report" ] && [ "$clean$skips" != "$newline" ]; then usage; fi

source=$(resolve "$home/Code/fawkes")
open=$(mktemp)
output=$(mktemp)
freed=$(mktemp)
failed=$(mktemp)
trap 'rm -f "$open" "$output" "$freed" "$failed"' EXIT

# Kilobytes taken by a path, 0 when it is gone.
kilobytes() {
	if [ -e "$1" ]; then du -sk "$1" 2>/dev/null | cut -f1; else echo 0; fi
}

# Decimal units from du's kilobytes (KiB), so they compare with Fawkes' GB and `df -H`.
human() {
	awk -v k="$1" 'BEGIN {
		b = k * 1024
		if (b >= 1e9) printf "%.1fG", b / 1e9
		else if (b >= 1e6) printf "%.0fM", b / 1e6
		else printf "%.0fK", b / 1e3
	}'
}

# Whether a process is inside directory $1. lsof names a working directory or an open file by its physical
# path but a Unix socket by the path it was bound at, so both are looked for. Without a usable lsof every
# directory counts as busy.
busy() {
	snapshot
	inside "$1"
}

snapshot() {
	# lsof exits 1 when it cannot read some process, which is normal; no output at all means it did not run.
	lsof -nP -Fn >"$open" 2>/dev/null || true
}

# Whether the last snapshot has a process inside directory $1, for many folders against one lsof.
inside() {
	[ -s "$open" ] || return 0
	for path in "$1" "$(resolve "$1")"; do
		if grep -q -x -F "n$path" "$open" || grep -q -F "n$path/" "$open"; then
			return 0
		fi
	done
	return 1
}

# Whether checkout $1 is named with --skip, or contains a path that is.
skipped() {
	case $skips in *"$newline$1$newline"* | *"$newline$1/"*) return 0 ;; esac
	return 1
}

checkouts() {
	for checkout in "$home"/.ultimate/projects/fawkes-*/worktrees/*/ "$home"/.ultimate/projects/fawkes-*/lander/*/; do
		if [ -d "$checkout/target" ]; then printf '%s\n' "${checkout%/}"; fi
	done
}

leftovers() {
	for folder in "$tmp"/fk* "$tmp"/fawkes-*; do
		if [ -d "$folder" ] && [ ! -L "$folder" ]; then printf '%s\n' "$folder"; fi
	done
}

echo "Disk:"
df -H "$home"

echo
echo "Targets:"
checkouts | while IFS= read -r checkout; do
	printf '  %6s  %s\n' "$(human "$(kilobytes "$checkout/target")")" "$checkout/target"
done
if [ -d "$home/Code/fawkes/target" ]; then
	printf '  %6s  %s (kept: worktree setup copies it)\n' "$(human "$(kilobytes "$home/Code/fawkes/target")")" "$home/Code/fawkes/target"
fi

echo
echo "Test leftovers:"
leftovers | while IFS= read -r folder; do
	printf '  %6s  %s\n' "$(human "$(kilobytes "$folder")")" "$folder"
done

# Only fk* folders: /tmp/fawkes-test-ports holds the test harness's port claims.
echo
echo "Stale test folders, to remove one by one with rm -rf <path>:"
for folder in "$tmp"/fk*; do
	[ -d "$folder" ] && [ ! -L "$folder" ] || continue
	if [ -z "$(find "$folder" -mtime -1 -print -quit 2>/dev/null)" ] && ! busy "$folder"; then
		printf '%s\n' "$folder"
	fi
done

# Run the rest of the arguments for at most $1 seconds: lsof can hang on a stuck mount. The alarm survives the exec,
# and the command exits 142 when it fires.
bounded() {
	limit=$1
	shift
	perl -e 'alarm shift; exec @ARGV or die "exec: $!\n"' "$limit" "$@"
}

# The processes that have a file under directory $1 open, as "name (pid N)" joined with commas; "none" when no
# process has, "unknown" when lsof did not finish within 30 s.
holders() {
	# lsof +D exits 1 when it finds nothing; only an alarm (142) leaves the answer unknown.
	status=0
	bounded 30 lsof -nP -F pc +D "$1" >"$output" 2>/dev/null || status=$?
	if [ "$status" -gt 1 ]; then
		echo unknown
		return 0
	fi
	awk '/^p/ { pid = substr($0, 2) } /^c/ { if (!seen[pid]++) list = list (list ? ", " : "") substr($0, 2) " (pid " pid ")" }
		END { print list ? list : "none" }' "$output"
}

# One big item outside Fawkes' work: its size, its path and what it is, when it exists.
item() {
	if [ -e "$1" ]; then printf '  %6s  %s (%s)\n' "$(human "$(kilobytes "$1")")" "$1" "$2"; fi
}

# item, then which processes hold it open: deleting it while one does frees nothing until that process ends.
held_item() {
	if [ -e "$1" ]; then
		item "$1" "$2"
		printf '          open by: %s\n' "$(holders "$1")"
	fi
}

if [ -n "$report" ]; then
	echo
	echo "Elsewhere on this Mac (below 10 GB free, AGENTS.md's standing order says which may go without asking):"
	held_item "$home/Library/Application Support/Claude/vm_bundles" "the Claude app's sandbox VM; it comes back whenever the app uses its sandbox"
	held_item "$home/Library/Application Support/Claude/claude-code-vm" "the Claude app's Claude Code VM; it comes back when the app needs it"
	item "$home/.colima" "Colima's VM disks, Docker's data below included"
	item "$home/Library/Containers/com.docker.docker" "Docker Desktop's VM and data"
	item "$home/Library/Developer/Xcode/iOS DeviceSupport" "Xcode's symbols for each iOS version a device ran"
	item "$home/.cache" "tool caches, the two big ones below"
	item "$home/.cache/act" "act's images and actions, for just ci"
	item "$home/.cache/uv" "uv's packages"
	if [ -n "${TMPDIR:-}" ]; then item "${TMPDIR%/}" "this user's temporary folder"; fi

	if [ -n "${TMPDIR:-}" ]; then
		echo
		echo "\$TMPDIR/tmp.* folders by age (days since last change, size, open: a process has a file in it):"
		now=$(date +%s)
		snapshot
		for folder in "${TMPDIR%/}"/tmp.*; do
			[ -d "$folder" ] && [ ! -L "$folder" ] || continue
			days=$(((now - $(stat -f %m "$folder")) / 86400))
			state=
			if inside "$folder"; then state=" open"; fi
			printf '%s\t%s\t%s%s\n' "$days" "$(kilobytes "$folder")" "$folder" "$state"
		done | sort -t "$(printf '\t')" -k1,1nr -k2,2nr >"$output"
		if [ -s "$output" ]; then
			awk -F '\t' '{
				bucket = $1 < 1 ? "under a day" : $1 < 7 ? "1 to 6 days" : "a week or more"
				count[bucket]++; size[bucket] += $2
			} END {
				split("a week or more|1 to 6 days|under a day", order, "|")
				for (i = 1; i <= 3; i++) if (count[order[i]]) printf "  %-15s %4d folders  %s\n", order[i], count[order[i]], size[order[i]]
			}' "$output" | while IFS= read -r line; do
				# The size column is kilobytes; print it in decimal units.
				kb=${line##* }
				printf '%s%s\n' "${line% *}" "$(human "$kb")"
			done
			echo "  Older than a day and not open, largest first (up to 20):"
			awk -F '\t' '$1 >= 1 && $3 !~ / open$/' "$output" | sort -t "$(printf '\t')" -k2,2nr | head -20 >"$freed"
			if [ -s "$freed" ]; then
				while IFS="$(printf '\t')" read -r days kb folder; do
					printf '  %6s  %3sd  %s\n' "$(human "$kb")" "$days" "$folder"
				done <"$freed"
			else
				echo "    none"
			fi
			: >"$freed"
		else
			echo "  none"
		fi
	fi

	echo
	echo "Deleted but still open (their space comes back only when the process ends; quit it, never kill it unasked), up to 10:"
	# lsof +L1 lists the open files with no link left. Field output, one field per line: p pid and c name per process,
	# then f, t (type), s (size) and n (path) per file; one row per process and path, largest first.
	status=0
	bounded 30 lsof -nP +L1 -F pctsn >"$output" 2>/dev/null || status=$?
	if [ "$status" -gt 1 ]; then
		echo "  unknown: lsof did not finish within 30 s"
	else
		awk '/^p/ { pid = substr($0, 2) } /^c/ { name = substr($0, 2) } /^f/ { type = ""; size = 0 }
			/^t/ { type = substr($0, 2) } /^s/ { size = substr($0, 2) }
			/^n/ && type == "REG" && size > 0 && !seen[pid SUBSEP substr($0, 2)]++ {
				printf "%d\t%s\t%s\t%s\n", size / 1024, name, pid, substr($0, 2)
			}' "$output" | sort -t "$(printf '\t')" -k1,1nr >"$freed"
		if [ -s "$freed" ]; then
			# A file several processes hold counts once in the total.
			printf '  %6s  in total, %s files\n' "$(human "$(awk -F '\t' '!seen[$4]++ { total += $1 } END { print total + 0 }' "$freed")")" \
				"$(cut -f 4 "$freed" | sort -u | wc -l | tr -d ' ')"
			head -10 "$freed" | while IFS="$(printf '\t')" read -r kb name pid path; do
				printf '  %6s  %s (pid %s)  %s\n' "$(human "$kb")" "$name" "$pid" "$path"
			done
		else
			echo "  none"
		fi
		: >"$freed"
	fi

	echo
	echo "Biggest build folders in every project's worktrees (.build, target, node_modules), up to 15:"
	for worktree in "$home"/.ultimate/projects/*/worktrees/*/; do
		[ -d "$worktree" ] || continue
		find "$worktree" -maxdepth 4 -type d \( -name .build -o -name target -o -name node_modules \) -prune -print 2>/dev/null
	done | while IFS= read -r folder; do
		printf '%s\t%s\n' "$(kilobytes "$folder")" "$folder"
	done | sort -t "$(printf '\t')" -k1,1nr | head -15 >"$freed"
	if [ -s "$freed" ]; then
		while IFS="$(printf '\t')" read -r kb folder; do
			printf '  %6s  %s\n' "$(human "$kb")" "$folder"
		done <"$freed"
	else
		echo "  none"
	fi
	: >"$freed"

	echo
	echo "Fawkes generations against each manifest's keep (prune removes the ones past it; sizes by du, and"
	echo "generations share copy-on-write clones of node_modules, so prune frees far less than this):"
	for manifest in "$home"/.fawkes/*.toml; do
		[ -f "$manifest" ] || continue
		name=$(basename "$manifest" .toml)
		generations="$home/.fawkes/$name/generations"
		[ -d "$generations" ] || continue
		count=$(find "$generations" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')
		keep=$(sed -n 's/^keep *= *\([0-9][0-9]*\).*/\1/p' "$manifest" | head -1)
		note=
		if [ -z "$keep" ]; then
			keep=all
		elif [ "$count" -gt "$keep" ]; then
			note=" (over keep: fawkes prune --manifest $name)"
		fi
		printf '  %6s  %-12s %s generations, keep %s%s\n' "$(human "$(kilobytes "$generations")")" "$name" "$count" "$keep" "$note"
	done
	echo
	echo "Docker in Colima (docker system df):"
	if command -v docker >/dev/null 2>&1 && docker system df >"$output" 2>&1; then
		sed 's/^/  /' "$output"
	else
		echo "  no Docker answers (Colima stopped?)"
	fi
fi

[ -n "$clean" ] || exit 0

echo
echo "Cleaning:"
checkouts | while IFS= read -r checkout; do
	if [ "$(resolve "$checkout")" = "$source" ]; then
		continue
	elif skipped "$(resolve "$checkout")"; then
		echo "  skipped $checkout: named with --skip"
	elif busy "$checkout"; then
		echo "  skipped $checkout: a process is inside it"
	elif [ ! -f "$checkout/Cargo.toml" ]; then
		echo "  skipped $checkout: no Cargo.toml"
	else
		before=$(kilobytes "$checkout/target")
		# Both pin what cargo removes to this target: CARGO_TARGET_DIR, CARGO_BUILD_BUILD_DIR or a cargo config could
		# point the target or build directory elsewhere, a folder other projects may share.
		if (cd "$checkout" && CARGO_BUILD_BUILD_DIR="$checkout/target" cargo clean --manifest-path Cargo.toml \
			--target-dir "$checkout/target") >"$output" 2>&1; then
			gain=$((before - $(kilobytes "$checkout/target")))
			echo "$gain" >>"$freed"
			echo "  cleaned $checkout: $(human "$gain")"
		else
			echo "$checkout" >>"$failed"
			echo "  failed to clean $checkout:"
			sed 's/^/    /' "$output"
		fi
	fi
done

echo
echo "Freed $(human "$(awk '{ total += $1 } END { print total + 0 }' "$freed")") (by du; APFS clones share blocks, so df shows the real gain)"
df -H "$home"
# A checkout that failed to clean fails the run, after the report.
[ ! -s "$failed" ]
