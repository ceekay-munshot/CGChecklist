#!/usr/bin/env bash
# Runs the governance engine (scripts/analyze.ts) with a Firecrawl credit meter:
#   * prints the Firecrawl balance BEFORE and AFTER (the cost shows in the log),
#   * the engine itself enforces CREDIT_CAP as a SOFT cap: once the run has used
#     CREDIT_CAP credits it stops all web research but still FINISHES and writes
#     the report (see scripts/lib/creditBudget.ts) — no output is wasted,
#   * this wrapper only hard-kills as an EMERGENCY brake if usage somehow runs
#     past EMERGENCY_CAP (default 2 x CREDIT_CAP). A killed run writes no report,
#     so the kill is kept well above the soft cap and should never normally fire.
#
# Usage: metered-run.sh <TICKER> "<Company>"
# Env: FIRECRAWL_API_KEY (for the credit check), CREDIT_CAP (default 1000),
#      EMERGENCY_CAP (default 2 x CREDIT_CAP), plus the engine's own secrets.
set -uo pipefail

TICKER="${1:?ticker required}"; COMPANY="${2:-}"
CAP="${CREDIT_CAP:-1000}"
[[ "$CAP" =~ ^[0-9]+$ ]] || CAP=1000
EMERGENCY="${EMERGENCY_CAP:-$(( CAP * 2 ))}"
export CREDIT_CAP="$CAP"
FC_KEY="${FIRECRAWL_API_KEY:-}"

# Firecrawl team credit balance (integer) or empty if the API didn't cooperate.
remaining() {
  [[ -z "$FC_KEY" ]] && { echo ""; return; }
  curl -s --max-time 20 -H "Authorization: Bearer $FC_KEY" \
    "https://api.firecrawl.dev/v1/team/credit-usage" 2>/dev/null \
  | python3 -c 'import sys,json
try:
    d=json.load(sys.stdin); x=d.get("data",d) if isinstance(d,dict) else {}
    v=x.get("remaining_credits", x.get("remainingCredits"))
    print(int(v) if v is not None else "")
except Exception:
    print("")' 2>/dev/null
}

BEFORE=$(remaining)
echo "=== CREDIT METER: before = ${BEFORE:-unknown}  (soft cap $CAP: web research stops, report still written; emergency kill > $EMERGENCY) ==="

# Launch the engine in its own process group so we can stop the whole tree.
setsid npx tsx --tsconfig tsconfig.json scripts/analyze.ts "$TICKER" "$COMPANY" &
ENGINE=$!
KILLED=0

TICK=0
while kill -0 "$ENGINE" 2>/dev/null; do
  sleep 5; TICK=$(( TICK + 5 ))
  (( TICK % 60 == 0 )) || continue   # read the balance once a minute
  CUR=$(remaining)
  if [[ -n "$BEFORE" && -n "$CUR" ]]; then
    USED=$(( BEFORE - CUR ))
    echo "=== CREDIT METER: used so far = $USED  (remaining $CUR) ==="
    if (( USED > EMERGENCY )); then
      echo "!!! EMERGENCY CAP $EMERGENCY EXCEEDED (used $USED) — killing the run to protect your credits !!!"
      kill -TERM -- "-$ENGINE" 2>/dev/null; pkill -f analyze.ts 2>/dev/null; KILLED=1; break
    fi
  fi
done

wait "$ENGINE" 2>/dev/null; STATUS=$?
AFTER=$(remaining)
if [[ -n "$BEFORE" && -n "$AFTER" ]]; then
  echo "=== CREDIT METER: before=$BEFORE  after=$AFTER  USED=$(( BEFORE - AFTER )) credits ==="
else
  echo "=== CREDIT METER: credit API unavailable (before=${BEFORE:-?} after=${AFTER:-?}); the engine's own estimate is printed above ==="
fi
(( KILLED == 1 )) && { echo "Run stopped by the emergency cap."; exit 2; }
exit $STATUS
