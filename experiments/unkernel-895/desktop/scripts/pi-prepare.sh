#!/usr/bin/env bash
set -euo pipefail

app="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out="$app/.local/pi-runtime"
node_version=v22.22.3
node_archive="node-$node_version-linux-arm64.tar.xz"
node_sha=1c4a9933a5e45bc88f54f70b5f91232c127ec49f1a5989d23fb85824c7adf9b7
pi_version=0.74.0

mkdir -p "$out"
working="$(mktemp -d "$out/build.XXXXXX")"
trap 'rm -rf -- "$working"' EXIT
if [[ ! -f "$out/$node_archive" ]] || ! echo "$node_sha  $out/$node_archive" | shasum -a 256 -c -; then
  curl --fail --silent --show-error --location --max-time 120 \
    "https://nodejs.org/dist/$node_version/$node_archive" -o "$working/$node_archive"
  echo "$node_sha  $working/$node_archive" | shasum -a 256 -c -
  mv "$working/$node_archive" "$out/$node_archive"
fi

stage="$working/runtime"
mkdir "$stage"
tar -xf "$out/$node_archive" --strip-components 1 -C "$stage" \
  "node-$node_version-linux-arm64/bin/node" "node-$node_version-linux-arm64/LICENSE"
mv "$stage/LICENSE" "$stage/LICENSE-Node"
cp "$app/scripts/pi-runtime/package.json" "$app/scripts/pi-runtime/package-lock.json" "$stage/"
npm --prefix "$stage" ci --ignore-scripts --omit=optional --no-audit --no-fund
printf '{"node":"%s","pi":"%s","platform":"linux-arm64"}\n' "$node_version" "$pi_version" > "$stage/runtime.json"
export COPYFILE_DISABLE=1
tar --no-xattrs --no-acls --no-fflags -cf - -C "$stage" bin LICENSE-Node package.json package-lock.json runtime.json node_modules \
  | gzip -1 > "$working/node-pi.tar.gz"
mv "$working/node-pi.tar.gz" "$out/node-pi.tar.gz"
shasum -a 256 "$out/node-pi.tar.gz" > "$out/sha256.txt"
ls -lh "$out/node-pi.tar.gz"
cat "$out/sha256.txt"
