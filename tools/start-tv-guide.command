#!/bin/zsh
cd -- "$(dirname -- "$0")/.." || exit 1
node tools/local-server.mjs &
server_pid=$!
sleep 1
if kill -0 "$server_pid" 2>/dev/null; then
  open 'http://127.0.0.1:8765/index.html'
  wait "$server_pid"
fi
