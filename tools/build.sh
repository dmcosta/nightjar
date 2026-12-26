#!/bin/sh
# Build firmware in Docker without touching other images or leaving objects in the tree.
# usage: tools/build.sh [git-ref] [MAKE_VAR=value ...]   (no ref = working tree)
set -eu
cd "$(dirname "$0")/.."
IMG=uvk5-toolchain
docker image inspect $IMG >/dev/null 2>&1 || docker build -q -t $IMG - < tools/Dockerfile >/dev/null
REF=
case "${1:-}" in ""|*=*) ;; *) REF=$1; shift ;; esac
if [ -n "$REF" ]; then
  VER=$(git rev-parse --short=7 "$REF"); OUT=compiled-firmware/$VER
else
  VER=$(git rev-parse --short=7 HEAD); OUT=compiled-firmware/work
  [ -z "$(git status --porcelain --untracked-files=no)" ] || VER="$(echo "$VER" | cut -c1-5)+"
fi
mkdir -p "$OUT"
{ if [ -n "$REF" ]; then git archive "$REF"; else git ls-files -z -co --exclude-standard | tar --no-xattrs --null -T - -cf -; fi; } |
docker run --rm -i --network none -v "$PWD/$OUT:/out" $IMG sh -c '
  mkdir /b && cd /b && tar xf - && V=$1 && shift
  make -j4 VERSION_STRING="$V" "$@" >/tmp/log 2>&1 || { grep -v "^arm-none-eabi-" /tmp/log | tail -40; exit 1; }
  cp firmware.bin firmware.packed.bin /out/ && cp firmware /out/firmware.elf
  arm-none-eabi-size firmware
  s=$(stat -c %s firmware.bin); echo "firmware.bin $s / 61440 bytes, $((61440-s)) free"' sh "$(echo "$VER" | cut -c1-6)" "$@"
echo "-> $OUT"
