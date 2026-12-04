#!/bin/sh
# Runs deno-smoke.ts in the real Deno runtime against the RTDB emulator on 127.0.0.1:9000 (task 220).
# The emulator must be running (see docs/connector/RUNBOOK.md, "Local tests"). Keys are made fresh, never stored.
set -e
cd "$(dirname "$0")/../.."
node scripts/sync-connector.mjs --check
NS=e2esmoke
EMU=${CONNECTOR_EMULATOR_URL:-http://127.0.0.1:9000}
node -e '
  const fs=require("fs"); const app=fs.readFileSync("database.rules.json","utf8");
  const svc="auth != null && auth.uid == '"'"'svc:connector'"'"'";
  const own="{ \"$uid\": { \".read\": \"auth != null && auth.uid == $uid\" } }";
  process.stdout.write(app.includes("\"connector\"") ? app : app.replace(/"rules"\s*:\s*\{/, m => m + "\"connector\": { \".read\": \"" + svc + "\", \".write\": \"" + svc + "\", \"grants\": " + own + ", \"made\": " + own + ", \"audit\": " + own + " },"));
' | curl -fsS -X PUT -H "Authorization: Bearer owner" --data-binary @- "$EMU/.settings/rules.json?ns=$NS" >/dev/null
JWK=$(node scripts/connector-keys.mjs jwk)
docker run --rm --network host -v "$PWD":/app:ro -w /app \
  -e FIREBASE_DATABASE_URL="$EMU?ns=$NS" \
  -e CONNECTOR_ISSUER=https://issuer.test \
  -e CONNECTOR_MCP_URL=https://mcp.test/functions/v1/connector-mcp \
  -e CONNECTOR_SIGNING_JWK="$JWK" \
  denoland/deno:2.1.4 deno run --allow-net --allow-env --allow-read e2e/connector/deno-smoke.ts
