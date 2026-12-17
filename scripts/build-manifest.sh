#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Write build/manifest.json: the compilers and hardening flags the core was
# built with. Gatehouse shows it on /api/posture.
#   usage: build-manifest.sh COBC FC COBFLAGS FFLAGS
set -eu

json_string() {
  printf '%s' "$1" | LC_ALL=C awk '
    BEGIN {
      printf "\""
      for (i = 1; i < 32; i++) escapes[sprintf("%c", i)] = sprintf("\\u%04x", i)
      escapes["\\"] = "\\\\"
      escapes["\""] = "\\\""
    }
    NR > 1 { printf "\\n" }
    {
      for (i = 1; i <= length($0); i++) {
        ch = substr($0, i, 1)
        printf "%s", (ch in escapes ? escapes[ch] : ch)
      }
    }
    END { printf "\"" }
  '
}

json_flags() {
  set -f
  first=1
  printf '['
  for flag in $(printf '%s' "$1" | tr -d '"'); do
    [ "$first" -eq 1 ] || printf ','
    json_string "$flag"
    first=0
  done
  printf ']'
  set +f
}

compiler_version() {
  version=$("$1" --version 2>/dev/null) || version=
  first_line=$(printf '%s\n' "$version" | head -n 1)
  printf '%s' "${first_line:-unknown}"
}

cobc_version=$(compiler_version "$1")
fc_version=$(compiler_version "$2")

printf '{"generatedAt":%s,' "$(json_string "$(date -u +%Y-%m-%dT%H:%M:%SZ)")"
printf '"cobol":{"compiler":%s,"flags":%s},' "$(json_string "$cobc_version")" "$(json_flags "$3")"
printf '"fortran":{"compiler":%s,"flags":%s}}\n' "$(json_string "$fc_version")" "$(json_flags "$4")"
