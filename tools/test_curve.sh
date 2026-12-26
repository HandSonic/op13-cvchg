#!/usr/bin/env bash
# Compile the production callback and matching code against in-memory stubs.
set -euo pipefail
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
sed -n -e '/^static int int_str(/,/^}/p' -e '/^#define PUC_ROW_/p' -e '/^#define PUC_MAX/p' \
  -e '/^enum cv_reg_kind {/,/^static bool curve_layout_ok;/{ /^static bool curve_layout_ok;/!p; }' \
  -e '/^struct puc_save {/,/^static int puc_saved_n;/p' \
  -e '/^static int puc_rd(.*n)$/,/^static void puc_restore_log(/{ /^static void puc_restore_log(/!p; }' \
  -e '/^#include "ufcs_curve.inc"/p' \
  -e '/^static int puc_pre(/,/^static bool puc_entry_ok(u32 insn)$/{ /^static bool puc_entry_ok(/!p; }' \
  src/cvchg.c > "$out/puc.inc"
cc -I"$out" -Isrc -std=c11 -Wall -Werror -g -no-pie -fsanitize=address,undefined tools/test_curve.c -o "$out/test"
"$out/test"
if [[ "${1:-}" = "--windows" ]]; then
  # Keep device captures out of CI. Run the same test with private inputs on the host.
  if ! command -v x86_64-w64-mingw32-gcc-posix >/dev/null; then
    sudo apt-get update -qq
    sudo apt-get install -y --no-install-recommends gcc-mingw-w64-x86-64-posix
  fi
  mkdir "$out/win"
  for file in "$out/puc.inc" src/ufcs_curve.inc tools/test_curve.c; do
    sed 's/unsigned long/uintptr_t/g' "$file" > "$out/win/$(basename "$file")"
  done
  x86_64-w64-mingw32-gcc-posix -std=c11 -O2 -static "$out/win/test_curve.c" -o curve-replay.exe
fi
