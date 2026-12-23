#!/usr/bin/env bash
# Runs the image as Kubernetes will: migrate, then API and worker, with a read-only disk and no privileges.
# Needs "docker compose up -d --wait". Leaves the API running on port 3000 for the ZAP scan.
set -euo pipefail
image=$1
run=(docker run --network pulsecheck_default --read-only --tmpfs /tmp --cap-drop ALL
  -e DATABASE_URL=postgres://pulsecheck:local-dev-only@postgres:5432/pulsecheck
  -e REDIS_URL=redis://redis:6379)
trap 'status=$?; [ $status = 0 ] || { docker logs api; docker logs worker; } 2>&1 | tail -40; exit $status' EXIT

migrate=("${run[@]}" --rm "$image" node node_modules/node-pg-migrate/bin/node-pg-migrate.js up -m migrations)
"${migrate[@]}"
"${migrate[@]}" # running it again must be safe

"${run[@]}" -d --name api -p 127.0.0.1:3000:3000 "$image"
"${run[@]}" -d --name worker "$image" node src/worker.ts
curl --retry 15 --retry-all-errors --retry-delay 1 -fsS http://127.0.0.1:3000/readyz

# End to end: the API saves a monitor, and the worker checks it.
curl -fsS -H 'content-type: application/json' -d '{"url":"https://example.com"}' http://127.0.0.1:3000/api/monitors
for _ in $(seq 30); do
  checks=$(curl -fsS http://127.0.0.1:3000/api/monitors | jq '.[0].checks | length')
  [ "$checks" -gt 0 ] && break
  sleep 1
done
[ "$checks" -gt 0 ] || { echo "The worker did not check the monitor"; exit 1; }

# Kubernetes stops pods with SIGTERM. Both must finish cleanly, not get killed.
for name in worker api; do
  docker stop -t 20 "$name" > /dev/null
  code=$(docker inspect -f '{{.State.ExitCode}}' "$name")
  [ "$code" = 0 ] || { echo "$name exited with $code on SIGTERM"; exit 1; }
done
docker start api > /dev/null
curl --retry 15 --retry-all-errors --retry-delay 1 -fsS http://127.0.0.1:3000/readyz
echo "Smoke test passed"
