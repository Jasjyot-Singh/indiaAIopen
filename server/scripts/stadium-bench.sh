#!/usr/bin/env bash
# Stadium benchmark: the production image, sized like production, under a crowd.
#
#   - two app containers from the production Dockerfile, each capped at 1 CPU and 256 MB
#     (Fly's shared-cpu-1x / 256 MB, what the live site runs on), behind the same Redis pub/sub;
#   - a fresh Postgres database, so query counts belong to this run only;
#   - the load generator (scripts/storm.ts) in its own Linux container with N processes, so the
#     generator is not the bottleneck and nothing goes through Windows/macOS loopback limits.
#
#   docker compose up -d                 # postgres + redis (docker-compose.yml)
#   docker build -t krikbuzz-load:new .  # from the repo root
#   IMAGE=krikbuzz-load:new FANS=10000 WAVES=2 HOLD=60 GENERATORS=8 server/scripts/stadium-bench.sh
#
# Prints the storm report (PASS/FAIL), Postgres transactions used and the containers' peak memory.
set -euo pipefail
IMAGE=${IMAGE:-krikbuzz-load:new}
FANS=${FANS:-2000}
WAVES=${WAVES:-2}
HOLD=${HOLD:-40}
GENERATORS=${GENERATORS:-8}
LOGINS=${LOGINS:-0}
LABEL=${LABEL:-$IMAGE-$FANS}
CPUS=${CPUS:-1}
MEM=${MEM:-256m}
NET=${NET:-krikbuzz-live_default}
PG=${PG:-krikbuzz-live-postgres-1}
REDIS=${REDIS:-krikbuzz-live-redis-1}
OUT=${OUT:-$(mktemp -d)}
export MSYS_NO_PATHCONV=1

here=$(cd "$(dirname "$0")/.." && (pwd -W 2>/dev/null || pwd)) # native path, also under Git Bash on Windows
storm_dir="$OUT/storm"
mkdir -p "$storm_dir/scripts" "$storm_dir/node_modules"
node "$here/node_modules/typescript/bin/tsc" --module nodenext --moduleResolution nodenext --target es2022 --skipLibCheck --outDir "$storm_dir/scripts" "$here/scripts/storm.ts"
cp -r "$here/node_modules/ws" "$storm_dir/node_modules/"
echo '{"type":"module"}' > "$storm_dir/package.json"

psql() { docker exec "$PG" psql -U krikbuzz -d "${2:-krikbuzz}" -tAc "$1"; }
psql "DROP DATABASE IF EXISTS krikbuzz_bench WITH (FORCE)" >/dev/null
psql "CREATE DATABASE krikbuzz_bench" >/dev/null
docker exec "$REDIS" redis-cli -n 5 FLUSHDB >/dev/null

secret=$(head -c 48 /dev/urandom | base64 | tr -d '\n/+=')
for n in 1 2; do
  docker rm -f "bench-app$n" >/dev/null 2>&1 || true
  docker run -d --name "bench-app$n" --network "$NET" --cpus "$CPUS" --memory "$MEM" \
    --ulimit nofile=65536:65536 --sysctl net.core.somaxconn=8192 \
    -e PORT=8080 -e NODE_ENV=production -e INSTANCE_ID="bench-app$n" \
    -e DATABASE_URL="postgres://krikbuzz:krikbuzz@postgres:5432/krikbuzz_bench?sslmode=disable" \
    -e REDIS_URL="redis://redis:6379/5" -e JWT_SECRET="$secret" \
    -e SIM_SOURCE=ind-pak-2022 -e SIM_INTERVAL_MS=2500 -e LLM_COMMENTARY_SHARE=0 \
    "$IMAGE" >/dev/null
  sleep 4 # let the first one take the leader lock and migrate alone
done
for n in 1 2; do
  for _ in $(seq 60); do
    docker exec "bench-app$n" wget -qO- http://127.0.0.1:8080/api/health >/dev/null 2>&1 && break
    sleep 1
  done
done
sleep 8 # a few balls, so reconnects have something to replay

# Peak memory of the app containers while the storm runs.
peak="$OUT/peak.txt"
: > "$peak"
( while docker inspect bench-app1 >/dev/null 2>&1; do docker stats --no-stream --format '{{.Name}} {{.MemUsage}} {{.CPUPerc}}' bench-app1 bench-app2 >> "$peak" 2>/dev/null; sleep 2; done ) &
watcher=$!

before=$(psql "select xact_commit+xact_rollback from pg_stat_database where datname='krikbuzz_bench'")
set +e
docker run --rm --network "$NET" --ulimit nofile=1048576:1048576 --sysctl net.ipv4.ip_local_port_range="1024 65000" \
  -v "$storm_dir:/storm" -w /storm node:22-alpine \
  node --max-old-space-size=4096 scripts/storm.js --url http://bench-app1:8080,http://bench-app2:8080 \
  --fans "$FANS" --waves "$WAVES" --hold "$HOLD" --workers "$GENERATORS" --logins "$LOGINS" --label "$LABEL" --out /storm/report.json \
  | grep -E '^(storm|  \[gen|PASS|FAIL)'
status=${PIPESTATUS[0]}
set -e
after=$(psql "select xact_commit+xact_rollback from pg_stat_database where datname='krikbuzz_bench'")
docker logs bench-app1 2>&1 | grep -ciE 'error|oom' | sed 's/^/app1 error lines: /' || true
docker inspect -f 'app1 OOM-killed: {{.State.OOMKilled}}  restarts: {{.RestartCount}}' bench-app1
docker inspect -f 'app2 OOM-killed: {{.State.OOMKilled}}  restarts: {{.RestartCount}}' bench-app2
docker rm -f bench-app1 bench-app2 >/dev/null
kill $watcher 2>/dev/null || true
cp "$storm_dir/report.json" "$OUT/report.json" 2>/dev/null || true
echo "postgres transactions during the storm: $((after - before))"
echo "peak container memory (cap $MEM) and cpu (cap $CPUS):"
awk '{m=$2; sub(/MiB/,"",m); c=$5; sub(/%/,"",c); if (!($1 in mx) || m+0 > mx[$1]) mx[$1]=m+0; if (!($1 in cx) || c+0 > cx[$1]) cx[$1]=c+0} END {for (k in mx) print "  " k ": " mx[k] " MiB, " cx[k] "% cpu"}' "$peak"
echo "report: $OUT/report.json"
exit "$status"
