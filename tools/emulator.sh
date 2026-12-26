#!/bin/sh
# Build the working tree, run the automated tests, pack and open the emulator page.
set -e
cd "$(dirname "$0")/.."
tools/build.sh "$@"
node emulator/make.cjs
node emulator/test.cjs
open compiled-firmware/k5-emulator.html
