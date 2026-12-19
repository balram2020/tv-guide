#!/bin/zsh
cd -- "$(dirname -- "$0")/.." || exit 1
# Finder may launch Terminal without the Homebrew or Node installer paths.
path+=(/opt/homebrew/bin /usr/local/bin)
base='http://127.0.0.1:8765'
page='index.html'
if [[ "$1" == '--sportzx' ]]; then
  page='sportzx-links.html?region=in'
fi

guide_ready() {
  curl --silent --fail --max-time 1 "$base/proxy/?health=1" | grep -qx 'TV_GUIDE_PROXY_OK'
}

if guide_ready; then
  open "$base/$page"
  exit 0
fi
if ! command -v node >/dev/null; then
  print -u2 'Node.js is required to start TV Guide.'
  exit 1
fi
TV_GUIDE_PORT=8765 node tools/local-server.mjs &
server_pid=$!
for step in {1..30}; do
  if ! kill -0 "$server_pid" 2>/dev/null; then
    wait "$server_pid"
    exit 1
  fi
  if guide_ready; then
    open "$base/$page"
    wait "$server_pid"
    exit $?
  fi
  sleep 0.2
done
print -u2 'The local TV Guide server did not start on port 8765.'
kill "$server_pid" 2>/dev/null
exit 1
