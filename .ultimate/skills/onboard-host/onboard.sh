#!/bin/sh
# Open an Ultimate host for a project under Fawkes, on the commit the running hosts share, and check that it came up.
#
#   onboard.sh [--repo DIR] [--init FILE] [--minutes N] <project>
#
# 1. Git first: the project must be a git repository of its own with at least one commit, or nothing happens. Ultimate's
#    worktrees, lander and memory need it; the skill says how to make the first commit.
# 2. The fleet commit: the commit of the generation every running Ultimate host runs (`git log -1` in each host's
#    <state_dir>/current, over the apps `fawkes status --all` reports running whose manifest's repo is the clone). Hosts
#    that disagree stop it: a rollout is under way or failed halfway. When the clone (--repo, default ~/Code/ultimate)
#    is not checked out at that commit, it is checked out detached there, only when the clone has no uncommitted
#    changes; never a merge or a pull. The adoption stages the clone's HEAD, so the new host starts where the others
#    are instead of on a stale checkout. With no running host, the clone's HEAD is used as it is.
# 3. Setup: `node <init.ts> --ultimate <clone> <project>` (--init, default the installed extension's) writes the
#    manifest, the extension link, `update` off and the trust. With the app held down since `fawkes down`, it runs
#    `fawkes up --manifest <name>`; with no supervisor at all, it stops before init and names `fawkes service install`.
# 4. Adopted: it polls `fawkes status --manifest <name>` every 5 s, for at most --minutes (default 30), until the app
#    runs its permanent generation, printing each step the daemon reports, then until the port answers 200.
# 5. Phone: when `phone` is linked in the user's ~/.ultimate/extensions, it looks in the host's supervisor.log
#    (<home>/supervisor.log) for a load error of it since the setup; an extension's server facet loads before the
#    log's `ready` line. A project whose settings disable `phone` is reported as such.
# 6. The report: name, port, generation, commit, the URL and the remote (from the app's own report).
#
# Exits 0 when the host runs, answers 200 and phone loads (or is not installed); 1 otherwise, with the next step; 2 on
# usage. It writes nothing but what init.ts writes and the clone's checkout; every fawkes call drops the FAWKES_SOCKET,
# FAWKES_MANIFEST and FAWKES_GENERATION it may inherit from the host it runs on. Needs fawkes, git, jq, node and curl.
# A whole adoption can take minutes: run it in the background.

set -eu

fawkes_home=${FAWKES_HOME:-$HOME/.fawkes}
user_home=${ULTIMATE_USER_HOME:-$HOME}
repo=$HOME/Code/ultimate
init=$HOME/.local/share/fawkes/ultimate/fawkes/init.ts
minutes=30
poll=5

usage() {
	echo "usage: onboard.sh [--repo DIR] [--init FILE] [--minutes N] <project>" >&2
	exit 2
}

die() {
	echo "onboard.sh: $1" >&2
	exit 1
}

# fawkes towards the daemon --manifest names: the variables that would send it to the caller's own app are dropped.
fk() {
	env -u FAWKES_SOCKET -u FAWKES_MANIFEST -u FAWKES_GENERATION fawkes "$@"
}

short() {
	printf '%.8s' "$1"
}

# A top-level string or number key of a manifest, without its quotes.
manifest_value() {
	sed -n -e "s/^$2 *= *\"\([^\"]*\)\".*/\1/p" -e "s/^$2 *= *\([0-9][0-9]*\).*/\1/p" "$1" | head -n 1
}

# The repo a manifest names, resolved; empty when it names none or it does not exist.
repo_of() {
	path=$(manifest_value "$1" repo)
	case $path in
	'') return 0 ;;
	\~/*) path=$HOME/${path#"~/"} ;;
	/*) ;;
	*) path=$(dirname "$1")/$path ;;
	esac
	(cd "$path" 2>/dev/null && pwd -P) || true
}

project=
while [ $# -gt 0 ]; do
	case $1 in
	--repo | --init | --minutes)
		[ $# -ge 2 ] || usage
		case $1 in
		--repo) repo=$2 ;;
		--init) init=$2 ;;
		--minutes) minutes=$2 ;;
		esac
		shift
		;;
	-*) usage ;;
	*)
		[ -z "$project" ] || usage
		project=$1
		;;
	esac
	shift
done
[ -n "$project" ] || usage
case $minutes in '' | *[!0-9]*) usage ;; esac
for tool in fawkes git jq node curl; do
	command -v "$tool" >/dev/null 2>&1 || die "$tool is not on PATH"
done
[ -f "$init" ] || die "$init is missing; install the Fawkes extension, or name init.ts with --init"
project=$(cd "$project" 2>/dev/null && pwd -P) || die "$project is not a directory"
clone=$(cd "$repo" 2>/dev/null && pwd -P) || die "$repo is not a directory; --repo names the Ultimate clone"

# ------------------------------------------------ git first

top=$(git -C "$project" rev-parse --show-toplevel 2>/dev/null) || top=
if [ -z "$top" ] || [ "$(cd "$top" && pwd -P)" != "$project" ]; then
	echo "stopped, nothing written: $project is not a git repository of its own${top:+ (it lies inside $top)}"
	echo "next: git init it and make a first commit (no secrets, dependencies or build output, no remote), then run this again"
	exit 1
fi
if ! git -C "$project" rev-parse --verify --quiet HEAD >/dev/null; then
	echo "stopped, nothing written: $project has no commit yet"
	echo "next: make a first commit (no secrets, dependencies or build output, no remote), then run this again"
	exit 1
fi
echo "git: $project at $(short "$(git -C "$project" rev-parse HEAD)")"

# ------------------------------------------------ the fleet commit

all=$(fk --json status --all) || die "\`fawkes status --all\` failed; is fawkes installed?"
if ! printf '%s\n' "$all" | jq -e '.supervisor != null' >/dev/null; then
	echo "stopped, nothing written: no Fawkes supervisor runs, so nothing would start the host"
	echo "next: \`fawkes service install\` (once per Mac: it starts every app in $fawkes_home), then run this again"
	exit 1
fi
fleet=$(printf '%s\n' "$all" | jq -r '.apps[] | select(.status.process.state == "running")
	| [.name, (.status.state_dir // "")] | @tsv' | while IFS="$(printf '\t')" read -r name state_dir; do
	manifest=$fawkes_home/$name.toml
	[ -f "$manifest" ] && [ "$(repo_of "$manifest")" = "$clone" ] || continue
	commit=$(git -C "${state_dir:-$fawkes_home/$name}/current" log -1 --format=%H 2>/dev/null) || commit=unknown
	printf '%s %s\n' "$commit" "$name"
done)
head=$(git -C "$clone" rev-parse HEAD)
if [ -z "$fleet" ]; then
	commit=$head
	echo "fleet: no Ultimate host runs; the new host adopts the clone's HEAD, $(short "$commit")"
else
	commits=$(printf '%s\n' "$fleet" | cut -d ' ' -f 1 | sort -u)
	if [ "$(printf '%s\n' "$commits" | wc -l | tr -d ' ')" != 1 ] || [ "$commits" = unknown ]; then
		echo "stopped, nothing written: the running hosts do not share one commit:"
		printf '%s\n' "$fleet" | sort | while read -r commit name; do
			printf '  %-16s %s\n' "$name" "$(short "$commit")"
		done
		echo "next: finish the rollout (the fawkes-hosts skill) so every host runs one commit, then run this again"
		exit 1
	fi
	commit=$commits
	echo "fleet: $(printf '%s\n' "$fleet" | wc -l | tr -d ' ') running hosts on $(short "$commit")"
fi
if [ "$head" != "$commit" ]; then
	# Untracked files do not count: a checkout leaves them alone, and refuses by itself one it would overwrite.
	changes=$(git -C "$clone" status --porcelain --untracked-files=no)
	if [ -n "$changes" ]; then
		echo "stopped, nothing written: $clone is at $(short "$head"), not the fleet's $(short "$commit"), and has uncommitted changes:"
		printf '%s\n' "$changes" | head -n 10 | sed 's/^/  /'
		echo "next: ask whoever works there to commit or drop them (never drop them yourself), then run this again"
		exit 1
	fi
	git -c core.hooksPath=/dev/null -C "$clone" checkout --quiet --detach "$commit" ||
		die "git checkout --detach $commit in $clone failed; nothing else changed"
	echo "clone: $clone moved from $(short "$head") to $(short "$commit") (detached)"
else
	echo "clone: $clone is at $(short "$commit")"
fi

# ------------------------------------------------ setup

began=$(date +%s)
output=$(env -u FAWKES_SOCKET -u FAWKES_MANIFEST -u FAWKES_GENERATION node "$init" --ultimate "$clone" "$project" 2>&1) ||
	{
		printf '%s\n' "$output" | sed 's/^/  /'
		die "init.ts failed (above); nothing of its pieces was written when it refused"
	}
printf '%s\n' "$output" | sed 's/^/  /'
manifest=$(printf '%s\n' "$output" | sed -n -e 's/^wrote manifest //p' -e 's/^already manifest //p' | head -n 1)
[ -f "$manifest" ] || die "init.ts named no manifest; its output is above"
name=$(basename "$manifest" .toml)
port=$(manifest_value "$manifest" port)
home=$(manifest_value "$manifest" home)
state_dir=$(manifest_value "$manifest" state_dir)
state_dir=${state_dir:-$fawkes_home/$name}

# The supervisor starts a new manifest within seconds; one held down since `fawkes down` waits for `fawkes up`.
fleet_state() {
	fk --json status --all 2>/dev/null | jq -r --arg n "$name" '.apps[] | select(.name == $n) | .supervisor.state // empty'
}
if [ "$(fleet_state)" = down ]; then
	fk up --manifest "$name" || die "\`fawkes up --manifest $name\` failed (above)"
fi

# ------------------------------------------------ adopted

daemon_tail() {
	if [ -f "$state_dir/daemon.log" ]; then
		echo "last lines of $state_dir/daemon.log:"
		tail -n 10 "$state_dir/daemon.log" | sed 's/^/  /'
	fi
}

elapsed() {
	seconds=$(($(date +%s) - began))
	printf '%dm%02ds' $((seconds / 60)) $((seconds % 60))
}

deadline=$((began + minutes * 60))
said=
gen=
while :; do
	if status=$(fk --json status --manifest "$name" 2>/dev/null); then
		gen=$(printf '%s\n' "$status" | jq -r '.current // empty')
		if printf '%s\n' "$status" | jq -e '.process.state == "running" and .current != null and .current == .permanent' >/dev/null; then
			echo "adopted: $name runs $gen ($(elapsed))"
			break
		fi
		doing=$(printf '%s\n' "$status" | jq -r '.busy // .step // "process \(.process.state)"')
	else
		doing=$(fleet_state)
		case $doing in
		down | broken)
			echo "stopped: the supervisor reports $name $doing"
			daemon_tail
			echo "next: \`fawkes status --all\` and \`fawkes history --manifest $name\` say why"
			exit 1
			;;
		'') doing="waiting for the supervisor to start it" ;;
		backoff) doing="its daemon starts again soon (a failed adoption is retried, at most 30 s apart)" ;;
		*) doing="its daemon does not answer yet ($doing)" ;;
		esac
	fi
	if [ "$doing" != "$said" ]; then
		echo "  $(elapsed)  $doing"
		said=$doing
	fi
	if [ "$(date +%s)" -ge "$deadline" ]; then
		echo "stopped: $name is not adopted after $minutes minutes ($doing)"
		daemon_tail
		echo "next: \`fawkes status --manifest $name\` and \`fawkes log --manifest $name\`; a taken port 'port_in_use' means another Ultimate runs on $port: stop it"
		exit 1
	fi
	sleep "$poll"
done

code=000
tries=0
while [ "$tries" -lt 12 ]; do
	code=$(curl -s -o /dev/null -m 10 -w '%{http_code}' "http://127.0.0.1:$port/" 2>/dev/null) || code=000
	[ "$code" != 200 ] || break
	tries=$((tries + 1))
	sleep "$poll"
done
echo "port: http://127.0.0.1:$port/ answers $code"
failed=
[ "$code" = 200 ] || failed=yes

# ------------------------------------------------ phone

log=$home/supervisor.log
if [ ! -e "$user_home/.ultimate/extensions/phone" ]; then
	echo "phone: not installed in $user_home/.ultimate/extensions; nothing to check"
elif jq -e '(.extensions.disable // []) | index("phone")' "$project/.ultimate/settings.json" >/dev/null 2>&1; then
	echo "phone: disabled in $project/.ultimate/settings.json; once the host runs the fleet's commit, remove it from extensions.disable there"
	failed=yes
else
	# The lines the running host wrote: from the supervisor's last `starting`, the start of the adopted generation, on.
	since() {
		jq -R -n -c '[inputs | fromjson? | select(type == "object")]
			| (([to_entries[] | select(.value.source == "supervisor" and .value.text == "starting") | .key] | last) // 0) as $i
			| .[$i:][]' "$log" 2>/dev/null
	}
	tries=0
	until since | jq -e 'select(.source == "supervisor" and .text == "ready")' >/dev/null 2>&1; do
		tries=$((tries + 1))
		[ "$tries" -lt 12 ] || break
		sleep "$poll"
	done
	# The error names the module by its real path: the link's target (~/Code/xana/extensions/phone, say).
	target=$(cd "$user_home/.ultimate/extensions/phone" 2>/dev/null && pwd -P) || target=/extensions/phone
	errors=$(since | jq -r --arg t "$target/" 'select(.level == "error" and ((.text // "")
		| contains($t) or contains("/extensions/phone/"))) | .text | split("\n")[0]' | head -n 3)
	if [ -n "$errors" ]; then
		echo "phone: failed to load on $name ($log):"
		printf '%s\n' "$errors" | cut -c 1-300 | sed 's/^/  /'
		failed=yes
	elif [ "$tries" -ge 12 ]; then
		echo "phone: cannot tell: $log has no \`ready\` line after its last \`starting\`"
		failed=yes
	else
		echo "phone: loads (no load error in $log since the host started)"
	fi
fi

# ------------------------------------------------ the report

# The app reports its URL and remote once it runs; give it a few seconds.
tries=0
info='{}'
while [ "$tries" -lt 6 ]; do
	info=$(fk --json status --manifest "$name" 2>/dev/null | jq -c '.process.info // {}') || info='{}'
	if printf '%s\n' "$info" | jq -e '.url' >/dev/null; then break; fi
	tries=$((tries + 1))
	sleep "$poll"
done
adopted=$(git -C "$state_dir/current" log -1 --format=%H 2>/dev/null) || adopted=unknown
echo
echo "host:       $name"
echo "project:    $project"
echo "port:       $port"
echo "generation: ${gen:-none}"
echo "commit:     $adopted$([ "$adopted" = "$commit" ] || echo " (NOT the fleet's $(short "$commit"))")"
echo "url:        $(printf '%s\n' "$info" | jq -r --arg p "$port" '.url // "http://127.0.0.1:\($p)"')"
echo "remote:     $(printf '%s\n' "$info" | jq -r '.remote // "none reported"')"
[ "$adopted" = "$commit" ] || failed=yes
[ -z "$failed" ] || exit 1
