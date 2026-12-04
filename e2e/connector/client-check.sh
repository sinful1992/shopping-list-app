#!/bin/sh
# Task 221 (ada #16655): proves the live connector-auth lets in BOTH Claude clients, so a stale CONNECTOR_CLIENTS
# secret shows up in CI, not when a user clicks Connect. Calls /start as the consent page would (Origin = issuer):
# claude.ai + its callback → 200 "Claude", Claude Code + loopback → 200 "Claude Code", claude.ai + loopback → 400.
# A /start only stores a 10 min pending request, which nothing can use without the nonce; it is swept later.
#   sh e2e/connector/client-check.sh <issuer> <connector-auth base URL> <connector-mcp URL>
set -eu
ISSUER=$1 AUTH=$2 MCP=$3
CHALLENGE=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM

start() { # client_id redirect_uri → prints "<http code> <body>"
  nonce=$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n' | cut -c1-43)
  body=$(jq -nc --arg c "$1" --arg r "$2" --arg m "$MCP" --arg ch "$CHALLENGE" --arg n "$nonce" \
    '{client_id:$c, redirect_uri:$r, response_type:"code", code_challenge:$ch, code_challenge_method:"S256",
      scope:"lists:read", state:"ci", resource:$m, nonce_hash:$n}')
  resp=$(curl -sS -X POST "$AUTH/start" -H "Origin: $ISSUER" -H 'Content-Type: application/json' \
    --data "$body" -w '\n%{http_code}') || resp="$(printf '\n000')"
  echo "$(printf '%s' "$resp" | tail -n 1) $(printf '%s' "$resp" | sed '$d' | tr -d '\n')"
}

expect_ok() { # client_id redirect_uri name loopback
  out=$(start "$1" "$2")
  [ "${out%% *}" = 200 ] || { echo "::error::$1 refused: $out"; exit 1; }
  echo "${out#* }" | jq -e --arg n "$3" --argjson l "$4" '.client_name == $n and .loopback == $l and (.rid | length > 0)' >/dev/null \
    || { echo "::error::$1 unexpected answer: $out"; exit 1; }
  echo "client OK: $3"
}

expect_ok https://claude.ai/oauth/mcp-oauth-client-metadata https://claude.ai/api/mcp/auth_callback Claude false
expect_ok https://claude.ai/oauth/claude-code-client-metadata http://localhost:33418/callback "Claude Code" true
out=$(start https://claude.ai/oauth/mcp-oauth-client-metadata http://localhost:33418/callback)
[ "${out%% *}" = 400 ] || { echo "::error::claude.ai with a loopback redirect was not refused: $out"; exit 1; }
echo "wrong redirect refused"
