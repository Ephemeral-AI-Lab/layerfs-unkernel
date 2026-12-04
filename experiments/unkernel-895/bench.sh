#!/bin/bash
# #895 small subset: one script, run unchanged in the unkernel guest and in the
# Docker linux/arm64 baseline. Runs as an ordinary user (workspace mount --host
# refuses root). SQLite Store on $DATA (ext4). Prints one line per timing:
#   RESULT <case> <phase> <sample> <ms> <rc>
# Cases mirror layerfs-benchmark suites at small sizes; every sample gets a
# fresh project. All times are diagnostics (caches as setup leaves them).
set -u
DATA=${DATA:-/data}
L=${L:-$DATA/lfs/bin/layerfs}
export LAYERFS_ROOT=$DATA/lfs/root
GEN=$DATA/lfs/gen
RAW=$DATA/lfs/raw
SAMPLES=${SAMPLES:-2}
CASES=${CASES:-"create1k create10k read10k edit100m write100m gitstatus calls cycles"}

now() { date +%s%N; }
# t <case> <phase> <sample> cmd...  : time one command, print RESULT
t() { local c=$1 p=$2 s=$3; shift 3; local t0; t0=$(now); "$@" >/tmp/bench.out 2>&1; local rc=$?
  echo "RESULT $c $p $s $(( ($(now)-t0)/1000000 )) $rc"
  if [ $rc -ne 0 ]; then sed 's/^/  | /' /tmp/bench.out | tail -5; fi; return $rc; }

L_() { "$L" "$@"; }
mnt() { L_ workspace mount "$1" "$2" --host --name "$3"; }

setup() {
  rm -rf "$LAYERFS_ROOT" "$RAW"; mkdir -p "$LAYERFS_ROOT" "$RAW" "$GEN"; chmod 711 "$LAYERFS_ROOT"
  L_ home init >/dev/null && L_ machine update linux-host --daemon "$(dirname "$L")/layerfs-daemon" >/dev/null && L_ store create st >/dev/null || exit 1
  # inputs, generated once (untimed)
  mkdir -p "$GEN/empty"; : > "$GEN/empty/.keep"
  if [ ! -d "$GEN/tree10k" ]; then
    mkdir -p "$GEN/tree10k"; for d in $(seq -w 0 99); do mkdir "$GEN/tree10k/d$d"; for f in $(seq -w 0 99); do echo "file $d/$f" > "$GEN/tree10k/d$d/f$f.txt"; done; done
  fi
  if [ ! -f "$GEN/big/big.bin" ]; then
    mkdir -p "$GEN/big"; openssl enc -aes-128-ctr -pass pass:seed1 -nosalt -pbkdf2 </dev/zero 2>/dev/null | head -c 104857600 > "$GEN/big/big.bin"
  fi
  if [ ! -d "$GEN/repo1k/.git" ]; then
    mkdir -p "$GEN/repo1k"; ( cd "$GEN/repo1k" && for d in $(seq -w 0 9); do mkdir -p "src$d"; for f in $(seq -w 0 99); do echo "line $d $f" > "src$d/m$f.c"; done; done &&
      git init -q && git -c user.email=b@x -c user.name=b add -A && git -c user.email=b@x -c user.name=b commit -qm seed )
  fi
}

# newproj <name> <source>: sets P to a fresh project with Branch w
newproj() { P="st/$1"; L_ project init "$P" "$2" >/dev/null && L_ branch fork "$P" w >/dev/null || { echo "project init failed: $1 $2" >&2; exit 1; }; }

one_shot() { # case sample source exec-command
  local c=$1 s=$2 src=$3 cmd=$4 p; newproj "$c$s" "$src"; p=$P
  t "$c" mount "$s" mnt "$p" w "$c$s" || return
  t "$c" exec "$s" L_ workspace exec "host:$c$s" "$cmd"
  t "$c" commit "$s" L_ workspace commit "host:$c$s" -m "$c"
  t "$c" unmount "$s" L_ workspace unmount "host:$c$s"
}
raw() { # case sample source exec-command : the same command on plain ext4, no LayerFS
  local d="$RAW/$1$2"; rm -rf "$d"; cp -a "$3" "$d"; t "$1" raw_exec "$2" bash -c "cd '$d' && $4"; rm -rf "$d"
}

CREATE='for d in $(seq 0 9); do mkdir -p c$d; for f in $(seq 1 $N); do echo "x $d $f" > c$d/f$f; done; done'

case_create1k()  { one_shot create1k "$1" "$GEN/empty" "N=100; $CREATE"; raw create1k "$1" "$GEN/empty" "N=100; $CREATE"; }
case_create10k() { one_shot create10k "$1" "$GEN/empty" "N=1000; $CREATE"; raw create10k "$1" "$GEN/empty" "N=1000; $CREATE"; }
case_read10k() {
  local c=read10k s=$1 p; newproj "$c$s" "$GEN/tree10k"; p=$P
  t $c mount "$s" mnt "$p" w "$c$s" || return
  t $c walk "$s" L_ workspace exec "host:$c$s" "find . -type f -printf '%s\n' | wc -l"
  t $c read "$s" L_ workspace exec "host:$c$s" "find . -type f -print0 | xargs -0 cat | wc -c"
  t $c unmount "$s" L_ workspace unmount "host:$c$s"
  raw $c "$s" "$GEN/tree10k" "find . -type f -printf '%s\n' | wc -l; find . -type f -print0 | xargs -0 cat | wc -c"
}
case_edit100m() {
  local c=edit100m s=$1 p; newproj "$c$s" "$GEN/big"; p=$P
  t $c mount "$s" mnt "$p" w "$c$s" || return
  t $c seqread "$s" L_ workspace exec "host:$c$s" "cat big.bin | wc -c"
  t $c exec "$s" L_ workspace exec "host:$c$s" "head -c 4096 /dev/zero | dd of=big.bin bs=4096 seek=12800 conv=notrunc status=none"
  t $c commit "$s" L_ workspace commit "host:$c$s" -m edit
  t $c unmount "$s" L_ workspace unmount "host:$c$s"
}
case_write100m() { one_shot write100m "$1" "$GEN/empty" "cat '$GEN/big/big.bin' > new.bin"; raw write100m "$1" "$GEN/empty" "cat '$GEN/big/big.bin' > new.bin"; }
case_gitstatus() {
  local c=gitstatus s=$1 p; newproj "$c$s" "$GEN/repo1k"; p=$P
  t $c mount "$s" mnt "$p" w "$c$s" || return
  t $c status1 "$s" L_ workspace exec "host:$c$s" "git status --porcelain | wc -l"
  t $c status2 "$s" L_ workspace exec "host:$c$s" "git status --porcelain | wc -l"
  t $c commit "$s" L_ workspace commit "host:$c$s" -m "git index refresh"
  t $c unmount "$s" L_ workspace unmount "host:$c$s"
  raw $c "$s" "$GEN/repo1k" "git status --porcelain | wc -l"
}
case_calls() { # Store calls, no Workspace and no FUSE
  local c=calls s=$1 p i; newproj "$c$s" "$GEN/tree10k"; p=$P
  for i in 1 2 3 4 5; do t $c file_write "$s" bash -c "echo v$i | '$L' file write '$p' w /d00/new$i.txt -m w$i"; done
  for i in 1 2 3; do t $c file_read "$s" L_ file read "$p" w /d50/f50.txt; done
  t $c file_grep "$s" L_ file grep "$p" w 'file 99/9'
  t $c commit_list "$s" L_ commit list "$p" w
}
case_cycles() { # 10 cycles on one Branch: mount, exec, commit, unmount
  local c=cycles s=$1 p i; newproj "$c$s" "$GEN/tree10k"; p=$P
  for i in $(seq 1 10); do
    t $c mount "$s" mnt "$p" w "cy$s" || return
    t $c exec "$s" L_ workspace exec "host:cy$s" "echo $i >> log.txt"
    t $c commit "$s" L_ workspace commit "host:cy$s" -m "c$i"
    t $c unmount "$s" L_ workspace unmount "host:cy$s"
  done
}

echo "ENV $(uname -srm) cpus=$(nproc) mem=$(awk '/MemTotal/{print $2}' /proc/meminfo)kB layerfs=$($L --version)"
setup
for c in $CASES; do for s in $(seq 1 "$SAMPLES"); do "case_$c" "$s"; done; done
du -sk "$LAYERFS_ROOT" | awk '{print "STORE_KB " $1}'
echo DONE
