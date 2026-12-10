#!/bin/sh
# Source with: . run/lib.sh <env-file> <worker-url>
# Then: c <a|b> <object-name> <method> '<json args>'
# The token comes from the env file and is sent only to the spike's own Worker.
set -a; . "$1"; set +a
SPIKE_URL="$2"
# Account identifiers never reach the terminal: 32-hex ids and the workers.dev subdomain are redacted.
redact() { sed -E 's/[0-9a-f]{32}/<id>/g; s/\.[a-z0-9-]+\.workers\.dev/.<subdomain>.workers.dev/g'; }
c() {
  curl -sS -m 900 -X POST -H "x-spike-token: $SPIKE_TOKEN" -H 'content-type: application/json' \
    --data "${4:-{\}}" "$SPIKE_URL/$1/$2/$3" | redact
  echo
}
# Run a shell command inside the container of <a|b> <object-name> (as root unless $3 names a user).
sh_in() {
  python3 -c 'import json,sys; print(json.dumps({"cmd": sys.argv[1], **({"user": sys.argv[2]} if len(sys.argv) > 2 and sys.argv[2] else {})}))' "$3" "${4:-}" > /tmp/.spike-arg.json
  curl -sS -m 900 -X POST -H "x-spike-token: $SPIKE_TOKEN" -H 'content-type: application/json' \
    --data @/tmp/.spike-arg.json "$SPIKE_URL/$1/$2/sh" | redact
  echo
}
