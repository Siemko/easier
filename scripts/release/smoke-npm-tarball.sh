#!/usr/bin/env bash
# Installs easier-sh or easier-sh-mcp into an empty project, the way `npx` installs it, and checks that its command
# runs with the current Node: `npx easier-sh version`, and for the MCP server an MCP handshake over stdio. Nothing
# talks to the network beyond npm itself.
#
#   TGZ=path/to/easier-sh-0.1.1.tgz NAME=easier-sh VERSION=0.1.1 scripts/release/smoke-npm-tarball.sh   # before publishing
#   NAME=easier-sh VERSION=0.1.1 scripts/release/smoke-npm-tarball.sh   # the published version, from the registry
#
# AUDIT_SIGNATURES=1 also runs `npm audit signatures` (registry signatures and provenance attestations).
set -euo pipefail

: "${NAME:?NAME is the package name}" "${VERSION:?VERSION is the expected version}"
if [ -n "${TGZ:-}" ]; then
  spec="$(cd "$(dirname "$TGZ")" && pwd)/$(basename "$TGZ")"
else
  spec="$NAME@$VERSION"
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cd "$work"
export npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false
npm init -y >/dev/null
npm install --omit=dev "$spec" >/dev/null
if [ "${AUDIT_SIGNATURES:-}" = 1 ]; then
  # Right after a publish the attestations may not be served yet: retry for about a minute.
  for attempt in 1 2 3 4 5 6 7; do
    if npm audit signatures; then break; fi
    if [ "$attempt" = 7 ]; then
      echo "error: npm audit signatures failed for $spec" >&2
      exit 1
    fi
    sleep 10
  done
fi

echo "node $(node --version), $NAME@$VERSION"
deps="$(npm ls --all --parseable | wc -l | tr -d ' ')"
# The project itself and the package: no runtime dependencies (workspace packages are bundled in).
if [ "$deps" != 2 ]; then
  echo "error: $NAME installed $((deps - 2)) dependencies:" >&2
  npm ls --all >&2
  exit 1
fi

fail() {
  echo "error: $*" >&2
  exit 1
}

# timeout(1) where there is one (GNU coreutils on Linux, gtimeout from Homebrew coreutils on older macOS), else the
# same in bash. TERM after <seconds>, KILL ${KILL_AFTER}s later if it is still running; status 124 on a timeout.
KILL_AFTER=5
with_timeout() { # <seconds> <command...>
  if command -v timeout >/dev/null; then
    timeout -k "$KILL_AFTER" "$@"
  elif command -v gtimeout >/dev/null; then
    gtimeout -k "$KILL_AFTER" "$@"
  else
    local seconds="$1" pid watchdog status=0 fired monitor=0
    shift
    fired="$(mktemp)" && rm -f "$fired"
    [[ $- == *m* ]] && monitor=1
    # Job control puts each background job in its own process group, so the whole command (npx, node and anything
    # they start) can be signalled at once.
    set -m
    # A background command's stdin would be /dev/null: hand it ours through fd 3.
    { "$@" <&3 3<&- & } 3<&0
    pid=$!
    # The marker is written before the TERM, so a timeout is told apart from the command's own exit status.
    (sleep "$seconds"; : >"$fired"; kill -TERM -- "-$pid"; sleep "$KILL_AFTER"; kill -KILL -- "-$pid") >/dev/null 2>&1 &
    watchdog=$!
    ((monitor)) || set +m
    wait "$pid" || status=$?
    kill -KILL -- "-$watchdog" "-$pid" 2>/dev/null || true
    wait "$watchdog" 2>/dev/null || true
    if [ -e "$fired" ]; then
      rm -f "$fired"
      status=124
    fi
    return "$status"
  fi
}

case "$NAME" in
  easier-sh)
    actual="$(npx --offline easier-sh version)"
    [ "$actual" = "easier v$VERSION" ] || fail "npx easier-sh version printed '$actual'"
    grep -q "easier login --token" <<<"$(npx --offline easier-sh --help)" || fail "npx easier-sh --help lacks the commands"
    ;;
  easier-sh-mcp)
    # Without a token it refuses to start against production, and says why.
    if out="$(npx --offline easier-sh-mcp </dev/null 2>&1)"; then fail "easier-sh-mcp started without a token"; fi
    grep -q EASIER_AGENT_TOKEN <<<"$out" || fail "easier-sh-mcp without a token printed: $out"
    # With one (never used: tools/list makes no API call) it answers the MCP handshake and lists its tools.
    responses="$(
      printf '%s\n' \
        '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"release-smoke","version":"1"}}}' \
        '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
        '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' |
        EASIER_AGENT_TOKEN=eas_release_smoke with_timeout 30 npx --offline easier-sh-mcp
    )"
    server="$(jq -rs 'map(select(.id == 1)) | first | .result.serverInfo | "\(.name) \(.version)"' <<<"$responses")"
    [ "$server" = "easier-mcp $VERSION" ] || fail "initialize answered '$server'"
    tools="$(jq -rs 'map(select(.id == 2)) | first | .result.tools | length' <<<"$responses")"
    [ "$tools" -gt 0 ] || fail "tools/list returned no tools"
    echo "MCP handshake: $server, $tools tools"
    ;;
  *) fail "unknown package $NAME" ;;
esac
echo "ok"
