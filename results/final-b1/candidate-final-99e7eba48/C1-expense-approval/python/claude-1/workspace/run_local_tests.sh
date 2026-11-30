#!/bin/sh
# Start an isolated `dexcli dev`, run the demo and tests against it, stop it.
cd "$(dirname "$0")"
PORT=${DEX_PORT:-8851}
mkdir -p .dexdev
tail -f /dev/null | dexcli dev --open=false --dex-port "$PORT" --web-port $((PORT+1)) >.dexdev/dev.log 2>&1 &
PIPE=$!
until dexcli health --server 127.0.0.1:$PORT >/dev/null 2>&1; do sleep 1; done
export PYTHONPATH=. DEX_SERVER=127.0.0.1:$PORT
"$@"
STATUS=$?
pkill -P $$ tail; kill $PIPE 2>/dev/null
exit $STATUS
