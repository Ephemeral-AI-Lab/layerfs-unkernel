#!/bin/bash
# Baseline: bench.sh in a Docker linux/arm64 container on this Mac
# (Docker Desktop's VM, hardware virtualization), same binaries, and the
# guest's own root file system (export-root.mjs -> docker import
# lfs895-guest-root:trixie), so the userland is identical, limited to the guest's CPUs and memory. /data is a
# private volume (ext4 in the Docker VM). Usage: run-docker.sh [out.txt]
# Env: CPUS (4), MEM (3072), CASES, SAMPLES, SCRIPT (bench.sh), DATA.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
out=${1:-$here/results/raw/docker-$(date +%s).txt}
mkdir -p "$(dirname "$out")"
CPUS=${CPUS:-4}; MEM=${MEM:-3072}
name=lfs895-baseline-$$; vol=lfs895-baseline-data-$$
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; docker volume rm "$vol" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker volume create "$vol" >/dev/null
docker run -d --name "$name" --platform linux/arm64 --cpus "$CPUS" --memory "${MEM}m" \
  --device /dev/fuse --cap-add SYS_ADMIN --security-opt apparmor=unconfined \
  -v "$vol":/data -v "$here/bin":/opt/lfs-bin:ro -v "$here":/opt/exp:ro \
  lfs895-guest-root:trixie sleep infinity >/dev/null
docker exec "$name" bash -c 'mkdir -p /tmp /run && chmod 1777 /tmp && ln -sf /proc/self/mounts /etc/mtab && mkdir -p /data/lfs/bin && cp /opt/lfs-bin/* /data/lfs/bin/ && chown -R user:user /data/lfs && chmod 711 /data'
img=$(docker image inspect --format '{{.Id}}' lfs895-guest-root:trixie)
{
  echo "HOST docker $(docker info --format '{{.OperatingSystem}} {{.KernelVersion}}') image=$img cpus=$CPUS memMiB=$MEM"
  t0=$(python3 -c 'import time;print(time.time())')
  docker exec -u user ${CASES:+-e CASES="$CASES"} -e SAMPLES="${SAMPLES:-2}" ${DATA:+-e DATA="$DATA"} "$name" bash /opt/exp/${SCRIPT:-bench.sh} 2> >(sed 's/^/STDERR /')
  echo "WALL_MS $(python3 -c "import time;print(int((time.time()-$t0)*1000))")"
  docker exec "$name" bash -c "grep -E 'MemTotal|MemAvailable' /proc/meminfo | tr -s ' ' | sed 's/^/GUEST /'; df -k /data | tail -1 | sed 's/^/GUEST /'"
  docker stats --no-stream --format 'CONTAINER_MEM {{.MemUsage}}' "$name"
} | tee "$out"
echo "-> $out"
