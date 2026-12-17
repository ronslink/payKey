#!/usr/bin/env bash
# Run only against stubbed host commands.
set -euo pipefail
source "$(dirname "$0")/check-backend-liveness.sh"
state_dir=$(mktemp -d)
trap 'rm -rf "$state_dir"' EXIT
id_fixture=$(printf '%064d' 1)
sleep() { :; }
curl() { echo probe >> "$state_dir/probes"; return "$probe_status"; }
docker() {
  case "$1" in
    inspect)
      if [[ "$replace" == yes && -s "$state_dir/probes" ]]; then
        echo "$id_fixture true unhealthy changed"
      else
        echo "$id_fixture true $fixture_health stable"
      fi ;;
    restart)
      [[ "$4" == "$id_fixture" ]] || return 1
      echo restart >> "$state_dir/restarts" ;;
    *) return 1 ;;
  esac
}
fixture_health=healthy; probe_status=28; replace=no
check_backend
[[ ! -e "$state_dir/probes" ]] || exit 1
fixture_health=unhealthy
probe_status=0
if check_backend; then exit 1; fi
probe_status=7
if check_backend; then exit 1; fi
: > "$state_dir/probes"
probe_status=28; replace=yes
check_backend
[[ ! -e "$state_dir/restarts" ]] || exit 1
replace=no
: > "$state_dir/probes"
check_backend
[[ $(wc -l < "$state_dir/probes") -eq 3 ]] || exit 1
if check_backend; then exit 1; fi
[[ $(wc -l < "$state_dir/restarts") -eq 1 ]] || exit 1
echo 'Passed six liveness scenarios'
