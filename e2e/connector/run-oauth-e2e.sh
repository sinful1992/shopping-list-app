#!/bin/sh
# Task 220: OAuth + MCP e2e (oauth-e2e.ts) in the real Deno runtime against the RTDB emulator on 127.0.0.1:9000,
# with the app's real database.rules.json (it must contain the connector block). Keys and pepper are made fresh,
# never stored. Needs connector-auth/handler.ts (ada) and hosting/.well-known/oauth-authorization-server.
set -e
cd "$(dirname "$0")/../.."
node scripts/sync-connector.mjs --check
grep -q '"connector"' database.rules.json || { echo "database.rules.json has no connector block"; exit 1; }
NS=e2eoauth
EMU=${CONNECTOR_EMULATOR_URL:-http://127.0.0.1:9000}
curl -fsS -X PUT -H "Authorization: Bearer owner" --data-binary @database.rules.json "$EMU/.settings/rules.json?ns=$NS" >/dev/null
JWK=$(node scripts/connector-keys.mjs jwk)
PEPPER=$(node scripts/connector-keys.mjs pepper)
docker run --rm --network host -v "$PWD":/app:ro -w /app \
  -e FIREBASE_DATABASE_URL="$EMU?ns=$NS" \
  -e CONNECTOR_ISSUER=https://e2e.web.app \
  -e CONNECTOR_MCP_URL=https://ref.test/functions/v1/connector-mcp \
  -e E2E_AUTH_URL=https://ref.test/functions/v1/connector-auth \
  -e CONNECTOR_CONSENT_ORIGINS=https://e2e.web.app,https://e2e.firebaseapp.com \
  -e CONNECTOR_CLIENTS='["https://claude.ai/oauth/claude-code-client-metadata"]' \
  -e CONNECTOR_SIGNING_JWK="$JWK" \
  -e CONNECTOR_TOKEN_PEPPER="$PEPPER" \
  denoland/deno:2.1.4 deno run --allow-net --allow-env --allow-read e2e/connector/oauth-e2e.ts
