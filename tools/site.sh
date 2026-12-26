#!/bin/sh
# Refresh the website in docs/ (GitHub Pages): packs the latest build into the online emulator.
set -e
cd "$(dirname "$0")/.."
node emulator/make.cjs compiled-firmware/work/firmware.bin docs/emulator.html
