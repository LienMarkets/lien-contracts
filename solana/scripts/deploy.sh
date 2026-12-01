#!/usr/bin/env bash
# Deploys the Lien program, or its short-lived test copy.
#
#   scripts/deploy.sh [--url <rpc|mainnet|local>]                 plan: what would happen and what it costs
#   scripts/deploy.sh --yes [--url ...]                           deploy the production program
#   scripts/deploy.sh --test [--yes] [--url ...]                  deploy the test copy (second address)
#   scripts/deploy.sh --close-test [--yes] [--url ...]            close the test copy and take its deposit back
#
# Options: --price <micro-lamports per compute unit> (default 10000 on mainnet, 0 elsewhere),
#          --attempts <n> (default 60), --use-rpc (send through the RPC instead of straight to the leaders).
#
# Without --yes nothing is sent. Keys live in ~/.config/lien/solana and are never printed.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
KEYS="$HOME/.config/lien/solana"
PROD_ID="HWU1NJzgh41aU8eqV8VkiEfqYseGNTdPK19jqDq8Ufjf"
TEST_ID="FTP4JFHk72H3T9HaL3xW153a4dbddcRWmQ8QUXVP5rUJ"
MAINNET_GENESIS="5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"

URL="http://127.0.0.1:8899"; YES=0; TEST=0; CLOSE=0; PRICE=""; ATTEMPTS=60; USE_RPC=0
while [ $# -gt 0 ]; do
  case "$1" in
    --yes) YES=1 ;;
    --test) TEST=1 ;;
    --close-test) CLOSE=1; TEST=1 ;;
    --url) URL="$2"; shift ;;
    --price) PRICE="$2"; shift ;;
    --attempts) ATTEMPTS="$2"; shift ;;
    --use-rpc) USE_RPC=1 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done
case "$URL" in
  mainnet|mainnet-beta) URL="https://api.mainnet-beta.solana.com" ;;
  local|localhost) URL="http://127.0.0.1:8899" ;;
esac

DEPLOYER_KEY="$KEYS/deployer.json"
if [ "$TEST" = 1 ]; then
  WHAT="TEST COPY"; ID="$TEST_ID"; PROGRAM_KEY="$KEYS/program-test.json"; SO="${LIEN_SO:-$ROOT/target/deploy/lien_test.so}"; BUFFER_KEY="$KEYS/buffer-test.json"
else
  WHAT="production program"; ID="$PROD_ID"; PROGRAM_KEY="$KEYS/program.json"; SO="${LIEN_SO:-$ROOT/target/deploy/lien.so}"; BUFFER_KEY="$KEYS/buffer-production.json"
fi

DEPLOYER="$(solana-keygen pubkey "$DEPLOYER_KEY")"
GENESIS="$(solana genesis-hash --url "$URL")"
if [ "$GENESIS" = "$MAINNET_GENESIS" ]; then CHAIN="MAINNET"; else CHAIN="a test chain"; fi
[ -n "$PRICE" ] || { if [ "$CHAIN" = "MAINNET" ]; then PRICE=10000; else PRICE=0; fi; }
lamports() { solana balance "$1" --url "$URL" --lamports | awk '{print $1}'; }
as_sol() { awk -v l="$1" 'BEGIN { printf "%.6f", l / 1000000000 }'; }
rent() { solana rent "$1" --url "$URL" --lamports | awk '{print $3}'; }
BALANCE="$(lamports "$DEPLOYER")"

echo "Chain              $CHAIN ($URL)"
echo "Deployer           $DEPLOYER  ($(as_sol "$BALANCE") SOL)"
echo "Program            $ID  ($WHAT)"

# ------------------------------------------------------------------ closing the test copy
if [ "$CLOSE" = 1 ]; then
  [ "$ID" = "$TEST_ID" ] || { echo "Only the test copy can be closed." >&2; exit 1; }
  if ! SHOWN="$(solana program show "$TEST_ID" --url "$URL" 2>/dev/null)"; then
    echo "The test copy is not on this chain. Nothing to close."; exit 0
  fi
  DATA="$(echo "$SHOWN" | awk '/ProgramData Address/ {print $3}')"
  AUTH="$(echo "$SHOWN" | awk '/Authority/ {print $2}')"
  BACK="$(lamports "$DATA")"
  echo "Deployment record  $DATA  holds $(as_sol "$BACK") SOL"
  echo "Upgrade authority  $AUTH"
  [ "$AUTH" = "$DEPLOYER" ] || { echo "The deployer is not the test copy's upgrade authority, so it cannot close it." >&2; exit 1; }
  echo "Closing returns that deposit to the deployer. The test copy's address can never be used again."
  if [ "$YES" != 1 ]; then echo; echo "Nothing was sent. Run again with --yes to close it."; exit 0; fi
  solana program close "$TEST_ID" --keypair "$DEPLOYER_KEY" --recipient "$DEPLOYER" --url "$URL" --bypass-warning
  AFTER="$(lamports "$DEPLOYER")"
  echo "Closed. The deployer now holds $(as_sol "$AFTER") SOL ($(as_sol $((AFTER - BALANCE))) back)."
  exit 0
fi

# ------------------------------------------------------------------ what is being deployed
[ -f "$SO" ] || { echo "Missing $SO. Build it first$([ "$TEST" = 1 ] && echo ' with scripts/build-test.sh')." >&2; exit 1; }
[ "$(solana-keygen pubkey "$PROGRAM_KEY")" = "$ID" ] || { echo "The program keypair does not match $ID." >&2; exit 1; }
# The address a program is built for sits inside the file. Deploying a file to another address would leave a program that refuses every call.
python3 - "$SO" "$ID" <<'PY' || { echo "The file $SO was not built for $ID." >&2; exit 1; }
import sys
A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
n = 0
for c in sys.argv[2]:
    n = n * 58 + A.index(c)
sys.exit(0 if n.to_bytes(32, "big") in open(sys.argv[1], "rb").read() else 1)
PY
SIZE="$(stat -c %s "$SO")"
HASH="$(sha256sum "$SO" | awk '{print $1}')"
RENT_DATA="$(rent $((SIZE + 45)))"
RENT_PROGRAM="$(rent 36)"
RENT_BUFFER="$(rent $((SIZE + 37)))"
echo "File               $SO"
echo "Size               $SIZE bytes, sha256 $HASH"
echo "Deposit            $(as_sol $((RENT_DATA + RENT_PROGRAM))) SOL stays locked with the program (returned only if the program is closed)"

EXISTS=0
if SHOWN="$(solana program show "$ID" --url "$URL" 2>/dev/null)"; then
  EXISTS=1
  echo "Already deployed   yes, upgrade authority $(echo "$SHOWN" | awk '/Authority/ {print $2}'), last deployed in slot $(echo "$SHOWN" | awk '/Last Deployed In Slot/ {print $5}')"
  echo "                   Deploying again replaces its code. The deposit above is already paid, and the upload needs $(as_sol "$RENT_BUFFER") SOL that comes back when it finishes."
  NEED=$((RENT_BUFFER + 10000000))
else
  NEED=$((RENT_BUFFER + RENT_PROGRAM + 10000000))
fi
BUFFER=""
if [ -f "$BUFFER_KEY" ]; then
  BUFFER="$(solana-keygen pubkey "$BUFFER_KEY")"
  if HELD="$(lamports "$BUFFER" 2>/dev/null)" && [ "${HELD:-0}" -gt 0 ]; then
    echo "Unfinished upload  $BUFFER holds $(as_sol "$HELD") SOL from an earlier attempt. This run continues it."
    NEED=$((NEED > HELD ? NEED - HELD : 10000000))
  fi
fi
echo "Needed now         about $(as_sol "$NEED") SOL in the deployer, fees included (priority fee $PRICE micro-lamports per compute unit)"
if [ "$BALANCE" -lt "$NEED" ]; then echo "The deployer is short by $(as_sol $((NEED - BALANCE))) SOL."; fi

if [ "$YES" != 1 ]; then echo; echo "Nothing was sent. Run again with --yes to deploy."; exit 0; fi
[ "$BALANCE" -ge "$NEED" ] || { echo "Not enough SOL to deploy." >&2; exit 1; }

# The upload goes into a buffer account with a known key, so an interrupted deploy can be continued or undone.
if [ ! -f "$BUFFER_KEY" ]; then
  solana-keygen new --no-bip39-passphrase -s -o "$BUFFER_KEY" >/dev/null
  chmod 600 "$BUFFER_KEY"
  BUFFER="$(solana-keygen pubkey "$BUFFER_KEY")"
fi
ARGS=(program deploy "$SO" --program-id "$PROGRAM_KEY" --keypair "$DEPLOYER_KEY" --upgrade-authority "$DEPLOYER_KEY" --buffer "$BUFFER_KEY" --url "$URL" --max-sign-attempts "$ATTEMPTS")
[ "$PRICE" -gt 0 ] && ARGS+=(--with-compute-unit-price "$PRICE")
[ "$USE_RPC" = 1 ] && ARGS+=(--use-rpc)
echo "Deploying. The upload is several hundred transactions and can take a few minutes."
if ! solana "${ARGS[@]}"; then
  echo
  echo "The deploy did not finish. Nothing is lost: the uploaded part waits in the buffer account $BUFFER."
  echo "  To continue:  run this same command again."
  echo "  To give up and take the SOL back:  solana program close $BUFFER --keypair $DEPLOYER_KEY --recipient $DEPLOYER --url $URL"
  exit 1
fi
AFTER="$(lamports "$DEPLOYER")"
solana program show "$ID" --url "$URL"
echo "Deployed. The deployer now holds $(as_sol "$AFTER") SOL ($(as_sol $((BALANCE - AFTER))) spent, of which $(as_sol $((RENT_DATA + RENT_PROGRAM))) is the deposit)."
if [ "$EXISTS" = 0 ]; then echo "Next: npx tsx scripts/setup.ts $([ "$TEST" = 1 ] && echo '--test ')--url $URL"; fi
