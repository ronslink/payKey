#!/usr/bin/env bash
# Host-only. Docker already requires six failed readiness checks to mark a
# container unhealthy. Only recover if the separate liveness endpoint hangs.
set -euo pipefail
umask 077
state_dir=/run
snapshot() {
  docker inspect --format '{{.Id}} {{.State.Running}} {{.State.Health.Status}} {{.State.StartedAt}}' paykey_backend_prod
}
check_backend() {
  local before id running health started status n
  before=$(snapshot) || return 1
  read -r id running health started <<<"$before"
  [[ "$id" =~ ^[0-9a-f]{64}$ && "$running" = true && "$health" = unhealthy ]] || return 0
  # Any HTTP status means the event loop can reply. A failed dependency
  # needs an alert and investigation, not a process restart.
  for n in 1 2 3; do
    status=0
    curl -q --noproxy '*' -sS --max-time 4 -o /dev/null http://127.0.0.1:3000/health || status=$?
    case "$status" in
      0) echo 'Readiness failed but liveness responded. Investigate dependencies.' >&2; return 1 ;;
      28) ;;
      *) echo "Unexpected liveness check failure ($status). No restart." >&2; return 1 ;;
    esac
    if [[ "$n" != 3 ]]; then sleep 3; fi
  done
  [[ "$(snapshot)" = "$before" ]] || return 0
  if [[ -e "$state_dir/paykey-recovered-$id" ]]; then
    echo 'Repeated liveness failure. Manual review required.' >&2
    return 1
  fi
  # At most one automatic restart per container per host boot.
  echo "Timed out three times. Restarting backend $id" >&2
  : > "$state_dir/paykey-recovered-$id"
  docker restart --time 15 "$id" >/dev/null
}
if [[ "${BASH_SOURCE[0]}" = "$0" ]]; then
  exec 9>"$state_dir/paykey-backend-maintenance.lock"
  flock -n 9 || exit 0
  check_backend
fi
