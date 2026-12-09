"""The z3 site sweep, one POSIX shell run over ssh per hub sweep pass.

The login node has no python, so the Task 6 rules of `runner.sitesweep` are
restated in `sh`: an object's last use is the later of its use record's mtime and its
ctime, idle objects go first and then the least recently used down to the cap. The
rules apply to three things under the remote root: the dedup pass's blobs in
`.cache/objects`, the `<name>-<digest>` mirrors and the pixi envs in `envs/<hash>`.

The worker supplies what is live as a plan file, `M <mirror>` per live mirror and
`E <hash>` per env to keep (`ENVS` marks the env list as known, without it no env is
touched). The script adds the blobs linked from a live mirror and the blobs named by
each undelivered `proposal.json` under a mirror's run control directories, found with
`grep -o`.

One line per outcome on stdout: `D object <hash> <bytes>`, `D mirror <path>`,
`D env <hash>`, `K <bytes>` for the blob bytes left, `SKIP <reason>`.
"""

from __future__ import annotations

import math
import shlex
from dataclasses import dataclass

# The plan file's lines.
MIRROR_PREFIX = "M "
ENV_PREFIX = "E "
ENVS_KNOWN = "ENVS"

SCRIPT = r"""
root=$1 budget=$2 cap=$3 idle=$4 plan=$5 now=$6
cd "$root" 2>/dev/null || exit 0
[ -f "$plan" ] || { echo "SKIP no plan file"; exit 0; }
case $cap$idle in *[!0-9]*) echo "SKIP bad limits"; exit 0 ;; esac
work=$(mktemp -d 2>/dev/null) || { echo "SKIP cannot create a work directory"; exit 0; }
lock=
trap '[ -n "$lock" ] && rmdir "$lock" 2>/dev/null; rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM
# New deletions stop a fifth of the budget early, which leaves the step in hand and
# the cache-entry cleanup time before `timeout` cuts the script.
deadline=$(($(date +%s) + budget * 4 / 5))
within() { [ "$(date +%s)" -lt "$deadline" ]; }
newer() { awk -v a="$1" -v b="$2" 'BEGIN { exit !(a + 0 > b + 0) }'; }
# A use is recorded at most hourly, so a blob used within the hour before the pass
# may have been linked since it began.
fresh=$((now - 3600))
cutoff=$((now - idle * 86400))
: > "$work/protect"
: > "$work/live"
sed -n 's/^M //p' "$plan" > "$work/mirrors"

# Blobs a live mirror links, by objects/ path or through the dedup pass's pointers.
while IFS= read -r m; do
    [ -d "$m" ] || continue
    echo "$m" >> "$work/live"
    find "$m" -type l -printf '%l\n' 2>/dev/null
done < "$work/mirrors" > "$work/targets"
grep -E '/objects/[0-9a-f]{2}/[0-9a-f]{64}$' "$work/targets" |
    grep -oE '[0-9a-f]{64}$' >> "$work/protect"
# A cache entry is evicted whole, so a link to one file keeps every blob of its key.
sed -n 's#.*/output-cache/\([^/]*\).*#\1#p' "$work/targets" | sort -u |
    while IFS= read -r key; do
        if [ -f ".cache/index/$key" ]; then
            cat ".cache/index/$key"
        elif [ -d ".cache/index/$key" ]; then
            find ".cache/index/$key" -type f -exec cat {} +
        fi
    done 2>/dev/null | awk 'NF { print $1 }' >> "$work/protect"

# Blobs named by an undelivered proposal, in any mirror.
for p in ./*/.pypsa-app/runs/*/proposal.json; do
    [ -f "$p" ] || continue
    [ -e "${p%/*}/delivered.json" ] && continue
    grep -oE '[0-9a-f]{64}' "$p" >> "$work/protect"
done

# Blobs, idle first and then least recently used down to the cap.
tier=.cache
if [ -d "$tier/objects" ] && within; then
    {
        [ -d "$tier/uses" ] && find "$tier/uses" -type f -printf 'U %T@ %f\n'
        find "$tier/objects" -type f -printf 'O %C@ %s %f\n'
    } 2>/dev/null | awk '
        $1 == "U" { u[$3] = $2; next }
        $1 == "O" && length($4) == 64 && $4 ~ /^[0-9a-f]+$/ {
            l = $2
            if (($4 in u) && u[$4] + 0 > l + 0) l = u[$4]
            printf "%.0f %s %s\n", l, $3, $4
        }' | sort -n > "$work/blobs"
    awk -v now="$now" -v idle="$idle" -v cap="$cap" '
        FILENAME == ARGV[1] { p[$1] = 1; next }
        { n++; last[n] = $1; size[n] = $2; dg[n] = $3; total += $2 }
        END {
            print "T", total
            for (i = 1; i <= n; i++) {
                if (dg[i] in p) continue
                if (!(idle > 0 && now - last[i] > idle * 86400)) continue
                print "I", dg[i], size[i]
            }
            for (i = 1; i <= n && cap > 0; i++)
                if (!(dg[i] in p)) print "C", dg[i], size[i]
        }' "$work/protect" "$work/blobs" > "$work/victims"
    kept=0
    : > "$work/gone"
    # Idle victims ("I") go first, then the least recently used ("C") while the tier
    # is over the cap, counting only what was really deleted.
    while read -r k d s; do
        if [ "$k" = T ]; then kept=$d; continue; fi
        within || break
        if [ "$k" = C ]; then
            [ "$kept" -gt "$cap" ] || break
            grep -qxF "$d" "$work/gone" && continue
        fi
        o=$tier/objects/${d%"${d#??}"}/$d
        r=$tier/uses/${d%"${d#??}"}/$d
        [ -e "$o.partial" ] && continue
        c=$(find "$o" -printf '%C@\n' 2>/dev/null) || continue
        newer "$c" "$fresh" && continue
        if u=$(find "$r" -printf '%T@\n' 2>/dev/null) && newer "$u" "$fresh"; then
            continue
        fi
        rm -f "$o" || continue
        rm -f "$r"
        echo "$d" >> "$work/gone"
        kept=$((kept - s))
        echo "D object $d $s"
    done < "$work/victims"
    echo "K $kept"
    # A deleted blob drops its whole cache entry, a partial directory restores wrong.
    if [ -s "$work/gone" ] && [ -d "$tier/index" ]; then
        (cd "$tier" && grep -rH '' index 2>/dev/null) | awk '
            FILENAME == ARGV[1] { g[$1] = 1; next }
            match($0, /:[0-9a-f]+ [0-9]+$/) &&
                (substr($0, RSTART + 1, 64) in g) { print substr($0, 1, RSTART - 1) }
        ' "$work/gone" - | while IFS= read -r ptr; do
            key=${ptr#index/}; key=${key%%/*}
            rm -rf "$tier/output-cache/$key" "$tier/index/$key"
        done
    fi
fi

# Mirrors that are not live, have no live run or undelivered proposal, and are idle.
for m in ./*-????????; do
    [ "$idle" -gt 0 ] && [ -d "$m" ] && [ ! -L "$m" ] || continue
    # A job creates its control directory with the mirror, so a directory without
    # one is not the app's to delete.
    [ -d "$m/.pypsa-app/runs" ] || continue
    within || break
    case ${m##*-} in *[!0-9a-f]*) continue ;; esac
    full=$(cd "$m" && pwd -P) || continue
    grep -qxF -e "$m" -e "$root/${m#./}" -e "$full" "$work/mirrors" && continue
    busy=
    for c in "$m"/.pypsa-app/runs/*/; do
        [ -d "$c" ] || continue
        [ -s "${c}exitcode" ] || busy=1
        [ -f "${c}proposal.json" ] && [ ! -e "${c}delivered.json" ] && busy=1
    done
    [ -z "$busy" ] || continue
    newest=$(find "$m" -printf '%T@\n%C@\n' 2>/dev/null | sort -n | tail -n 1)
    [ -n "$newest" ] || continue
    newer "$newest" "$cutoff" && continue
    rm -rf "$m" && echo "D mirror $root/${m#./}"
done

# Envs that no snapshot's lock names, that are idle, and that no install holds.
if [ "$idle" -gt 0 ] && grep -qx ENVS "$plan" && [ -d envs ]; then
    sed -n 's/^E //p' "$plan" > "$work/keep"
    for e in envs/*; do
        within || break
        d=${e#envs/}
        [ -d "$e" ] && [ ! -L "$e" ] && [ ${#d} -eq 64 ] || continue
        case $d in *[!0-9a-f]*) continue ;; esac
        grep -qxF "$d" "$work/keep" && continue
        t=$(find "$e/ready" -printf '%T@\n' 2>/dev/null) || continue
        newer "$t" "$cutoff" && continue
        mkdir "envs/$d.lock" 2>/dev/null || continue
        lock=envs/$d.lock
        # `ensure_env` touches ready without the lock, so read it again.
        t=$(find "$e/ready" -printf '%T@\n' 2>/dev/null) && ! newer "$t" "$cutoff" &&
            rm -f "$e/ready" && rm -rf "$e" && echo "D env $d"
        rmdir "$lock"
        lock=
    done
fi
"""


@dataclass(frozen=True)
class SweepReport:
    """What one pass deleted, `skip_reason` when it did not run at all."""

    objects: int = 0
    object_bytes: int = 0
    mirrors: int = 0
    envs: int = 0
    kept_bytes: int | None = None
    skip_reason: str | None = None


def plan_text(protect_mirrors: list[str], keep_envs: list[str] | None) -> str:
    """The plan file for the live mirrors and the env keep-set (None: keep all envs)."""
    lines = [f"{MIRROR_PREFIX}{m}" for m in protect_mirrors]
    if keep_envs is not None:
        lines.append(ENVS_KNOWN)
        lines.extend(f"{ENV_PREFIX}{h}" for h in keep_envs)
    return "".join(f"{line}\n" for line in lines)


def sweep_command(
    remote_root: str,
    plan_path: str,
    *,
    budget: float,
    cap_bytes: int | None,
    idle_days: int,
    now: int,
) -> str:
    """The shell command running the sweep over `remote_root` within `budget` seconds.

    `cap_bytes` of None disables the cap. The script stops taking new deletions a
    fifth of the budget early, and `timeout` cuts whatever still runs at the end.
    """
    return (
        f"timeout {budget} sh -c {shlex.quote(SCRIPT)} sh "
        f"{shlex.quote(remote_root)} {math.ceil(budget)} {cap_bytes or 0} "
        f"{idle_days} {shlex.quote(plan_path)} {now}"
    )


def parse_report(stdout: str) -> SweepReport:
    """Count the pass's outcome lines, so a pass cut by its budget still reports."""
    objects = object_bytes = mirrors = envs = 0
    kept: int | None = None
    reason = None
    for line in stdout.splitlines():
        parts = line.split(" ")
        if parts[0] == "D" and len(parts) == 4 and parts[1] == "object":  # noqa: PLR2004
            objects += 1
            object_bytes += int(parts[3]) if parts[3].isdigit() else 0
        elif parts[0] == "D" and len(parts) >= 3 and parts[1] == "mirror":  # noqa: PLR2004
            mirrors += 1
        elif parts[0] == "D" and len(parts) == 3 and parts[1] == "env":  # noqa: PLR2004
            envs += 1
        elif parts[0] == "K" and len(parts) == 2 and parts[1].lstrip("-").isdigit():  # noqa: PLR2004
            kept = int(parts[1])
        elif line.startswith("SKIP "):
            reason = line.removeprefix("SKIP ").strip()
    return SweepReport(objects, object_bytes, mirrors, envs, kept, reason)
