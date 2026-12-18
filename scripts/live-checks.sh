#!/usr/bin/env bash
# Manual live checks against a running compose stack, through the BFF only.
# Not part of CI (needs the whole stack). Usage:
#   scripts/live-checks.sh              # idempotency, overspend race, IDOR
#   scripts/live-checks.sh chaos ledger-service|payments-db|kafka|redis
# The chaos mode stops ONE container, creates a transfer while it is down,
# starts it again and reports the final transfer state and balances.
set -uo pipefail
cd "$(dirname "$0")/.."
BFF=${BFF_URL:-http://localhost:3004}
DIR=$(mktemp -d)
trap 'rm -rf "$DIR"' EXIT
H=(-H 'Content-Type: application/json' -H 'X-Requested-With: bff' -H 'Origin: http://localhost:3000')
TAG=$(date +%s)
PW='Passw0rd!long1'

jid() { grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4; }
post() { # jar path body [key]
  local jar=$1 path=$2 body=$3 key=${4:-}
  curl -s -b "$DIR/$jar" "${H[@]}" ${key:+-H "Idempotency-Key: $key"} -X POST "$BFF$path" -d "$body"
}
wallet() { curl -s -b "$DIR/$1" "$BFF/wallets/$2"; }
bal() { wallet "$1" "$2" | grep -o '"balance":"[^"]*"' | cut -d'"' -f4; }

for u in alice bob; do
  curl -s -c "$DIR/$u.jar" "${H[@]}" -X POST "$BFF/auth/register" \
    -d "{\"email\":\"$u$TAG@example.com\",\"password\":\"$PW\"}" -o /dev/null
done
A=$(post alice.jar /wallets '{"currency":"USD"}' | jid)
B=$(post bob.jar /wallets '{"currency":"USD"}' | jid)
BOB="bob$TAG@example.com"
ALICE="alice$TAG@example.com"
transfer() { # jar from to-email amount key
  post "$1" /transfers "{\"fromWalletId\":\"$2\",\"toWalletIdentifier\":\"$3\",\"amount\":\"$4\",\"currency\":\"USD\"}" "$5"
}
wait_terminal() { # jar transfer-id
  for _ in $(seq 1 40); do
    s=$(curl -s -b "$DIR/$1" "$BFF/transfers/$2" | grep -o '"state":"[A-Z_]*"' | cut -d'"' -f4)
    case $s in COMPLETED | FAILED) echo "$s"; return ;; esac
    sleep 3
  done
  echo "NOT_TERMINAL($s)"
}

if [ "${1:-}" = chaos ]; then
  svc=${2:?service name: ledger-service | payments-db | kafka | redis}
  post alice.jar "/wallets/$A/deposit" '{"amount":"100.00"}' "dep-$TAG" -o /dev/null >/dev/null
  echo "before: alice=$(bal alice.jar "$A") bob=$(bal bob.jar "$B")"
  docker compose stop "$svc" >/dev/null 2>&1
  echo "stopped $svc"
  # Transfers have a per-user rate limit: this is a single request.
  out=$(transfer alice.jar "$A" "$BOB" 20.00 "chaos-$TAG")
  echo "create while down: ${out:0:120}"
  sleep 8
  docker compose start "$svc" >/dev/null 2>&1
  echo "started $svc"
  sleep 15
  id=$(echo "$out" | jid)
  if [ -n "$id" ]; then echo "final: $(wait_terminal alice.jar "$id")"; fi
  echo "after: alice=$(bal alice.jar "$A") bob=$(bal bob.jar "$B")"
  docker compose ps --format '{{.Name}} {{.Status}}' | grep -v healthy || true
  exit 0
fi

post alice.jar "/wallets/$A/deposit" '{"amount":"100.00"}' "dep-$TAG" >/dev/null
echo "== 8 parallel requests, one Idempotency-Key"
for i in $(seq 1 8); do
  transfer alice.jar "$A" "$BOB" 10.00 "same-$TAG" >"$DIR/p$i.out" &
done
wait
echo "distinct transfer ids: $(cat "$DIR"/p?.out | grep -o '"id":"[^"]*"' | sort -u | wc -l) (expected 1)"
sleep 10
echo "== 6 parallel transfers of 30 from the remaining 90 (at most 3 may win)"
for i in $(seq 1 6); do
  transfer alice.jar "$A" "$BOB" 30.00 "race-$TAG-$i" >"$DIR/r$i.out" &
done
wait
sleep 25
echo "alice=$(bal alice.jar "$A") bob=$(bal bob.jar "$B") (expected sum 100, alice >= 0)"
echo "== IDOR: bob reads alice's wallet"
curl -s -o /dev/null -w 'HTTP %{http_code} (expected 404)\n' -b "$DIR/bob.jar" "$BFF/wallets/$A"
: "$ALICE"
