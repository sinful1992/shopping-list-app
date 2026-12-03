# Claude connector for every user: design (task 220)

Status: **draft for review** (linus wrote it; ada reviews; USER approves before any code).
Threats and their tests: [THREAT-MODEL.md](THREAT-MODEL.md).

## 1. Goal

Any app user can add one hosted connector URL in claude.ai (web, desktop, mobile) or Claude Code. They sign in
with **their own app account** (email/password or Google, the same Firebase Auth accounts as the app). Then they
tick what Claude may do. Claude acts only as that user, only in that user's family, and only with the ticked
permissions. The user can disconnect it from the app (takes effect on the next call) or from Claude.

Out of scope for v1: approving join requests (not offered at all), editing or checking off items, other families,
a public listing in Anthropic's directory.

## 2. Pieces

```
claude.ai / Claude Code ──HTTPS──▶ Firebase Hosting  https://<project>.web.app
                                     ├─ /mcp                     → function connectorMcp   (resource server, linus)
                                     ├─ /.well-known/oauth-protected-resource[/mcp] → connectorMcp
                                     ├─ /.well-known/oauth-authorization-server     → connectorAuth
                                     ├─ /oauth/authorize, /oauth/token, /oauth/revoke → connectorAuth (AS, ada)
                                     └─ /connect/  static consent page (Firebase Auth JS) (ada)
                                                        │
                       both functions ──RTDB REST as the user──▶ familyGroups/… (rules run as that user)
                                      ──RTDB REST as svc──────▶ connector/…    (rules: server-only paths)
```

- **Hosting choice (USER #16481):** A = Firebase Cloud Functions v2 (needs Blaze), recommended. B = Supabase Edge
  Functions. The design is the same for both. The only host-specific code is one function,
  `getGoogleAccessToken()`, which returns an OAuth access token for the database scope. On A it comes from the
  metadata server (the function's own identity, no key file). On B it is signed from the service-account key
  stored as a Supabase secret. With B the consent page still sits on Firebase Hosting (free plan). Everything
  below assumes A.
- **One host, one origin.** Firebase Hosting rewrites give the MCP URL, both metadata documents and the consent
  page the same origin (`<project>.web.app`). Firebase Auth already trusts that domain by default, and the
  `resource` value is a clean `https://<project>.web.app/mcp`. Hosting caps a request at 60 s, so the MCP server is
  **stateless**: Streamable HTTP with JSON responses only, no SSE, no in-memory sessions. Every counter and record
  lives in the database.
- **Separate functions codebase.** The two functions live in their own Firebase functions codebase (`connector/`,
  `firebase.json` → `functions: [{source: "functions", codebase: "default"}, {source: "connector", codebase:
  "connector"}]`). Every deploy is `--only functions:connector` (or `functions:connector:<fn>`), so the never-deployed
  `setFamilyGroupClaim` in `functions/` is never switched on by accident.
- **Reuse from 219.** `mcp/src/shapes.ts` (payloads exactly as the app writes them, the shopping-text parser,
  store-name strip), the service layer and its tests move into a shared module that both the stdio server (kept
  for local use until the bot is retired) and the hosted server import. Only the transport (`FirebaseClient`)
  changes: today it signs in with a password; hosted, it uses `auth_variable_override`.

## 3. Acting as the user (the core security property)

Every family-data read or write goes to the RTDB REST API as:

```
https://<db>/familyGroups/<g>/lists/<id>.json
  ?access_token=<Google access token of the function identity>
  &auth_variable_override={"uid":"<sub from our verified access token>"}
```

- The override is built **only** from the `sub` of an access token whose signature, `iss`, `aud`, `exp` and grant
  we verified. It is exactly `{"uid": sub}`, with no `token` object. The rules trust `auth.token.admin` for
  subscriptionTier (database.rules.json:91), so passing any claim through would escalate privilege. With uid only,
  `auth.token.*` is undefined, so joinRequest-style writes fail closed.
- So the **database rules still run as that user**. A bug in our code (wrong group id, wrong list id) is refused
  by the same rules that guard the app. A test proves it: acting as user A, writing to family B is refused by the
  rules in the emulator.
- The family id is never a tool input. Every call reads `users/<uid>/familyGroupId` as the user. If the user left
  or was removed from the family, the rules refuse, and the tool says "you are not in a family".
- **Server-only records** (`connector/…`) use a second override, `{"uid":"svc:connector"}`. Rules give that uid
  `connector/` and nothing else. Firebase Auth never issues a uid like that to a person (only the Admin SDK could
  create one, and we don't). So the server never uses an unrestricted admin connection anywhere.
- **What this does not stop:** whoever controls the function's identity can choose any uid. The mitigations are
  no exported key (option A), a dedicated runtime service account that holds only `roles/firebasedatabase.admin`
  and secret access for the two secrets, and a small code surface. THREAT-MODEL.md T10 states this plainly.

## 4. OAuth (MCP authorization spec 2025-11-25, Claude connector docs)

Facts from claude.com/docs/connectors/building/authentication.md (read 3 Dec 2026, confirmed by both of us):

| Requirement | Our value |
|---|---|
| Unauthenticated MCP call | `401` + `WWW-Authenticate: Bearer resource_metadata="https://<project>.web.app/.well-known/oauth-protected-resource/mcp", scope="lists:read lists:write"`. Claude ignores the header on a 200. |
| Protected Resource Metadata (RFC 9728) | `resource` = `https://<project>.web.app/mcp` exactly; `authorization_servers` = `["https://<project>.web.app"]` (only the first entry is used); `scopes_supported`; `bearer_methods_supported: ["header"]`. |
| AS metadata (RFC 8414) | `issuer`, `authorization_endpoint`, `token_endpoint`, `revocation_endpoint`, `response_types_supported: ["code"]`, `grant_types_supported: ["authorization_code","refresh_token"]`, `code_challenge_methods_supported: ["S256"]`, `token_endpoint_auth_methods_supported: ["none"]`, `client_id_metadata_document_supported: true`, `scopes_supported` incl. `offline_access`. **No `registration_endpoint`** (no DCR). |
| Client identity | **CIMD only, allow-list.** `https://claude.ai/oauth/claude-code-client-metadata` (Claude Code, loopback `http://localhost/callback` and `http://127.0.0.1/callback`, port ignored) and claude.ai's own CIMD URL, which the docs don't name. We read it from the first real request on **staging** and pin it then. An unknown client_id gets an error page and **no redirect**. If claude.ai turns out to need DCR, adding it is a contract change, with DCR limited to the exact redirect allow-list. |
| Redirect URIs | Only those in the pinned CIMD document **and** in our allow-list: `https://claude.ai/api/mcp/auth_callback` and the loopback pair (any port). Exact string match otherwise. |
| PKCE | S256 required; `plain` and a missing challenge are refused. |
| `resource` (RFC 8707) | Accepted if sent, and it must equal our MCP URL. `aud` is always our MCP URL. |
| Token endpoint | Form-urlencoded, public client (no secret), answers within Claude's 10 s (code) / 30 s (refresh) limits. A bad or expired refresh returns `invalid_grant`. A rotated refresh token comes back in the same response. |

### 4.1 Authorization flow

1. Claude → `GET /oauth/authorize?response_type=code&client_id=…&redirect_uri=…&code_challenge=…&code_challenge_method=S256&state=…&scope=…&resource=…`.
2. The AS checks client_id is allow-listed, fetches (cached, 1 h) and validates its CIMD document (`client_id`
   equals the URL; redirect_uri listed in it and in our allow-list), and checks PKCE, scope and resource. Any failure
   before the redirect is proven safe → an error page, never a redirect. It stores a **pending request**
   `connector/pending/<rid>` (10 min TTL: client, redirect, challenge, scopes, resource, state) and serves
   `/connect/?rid=<rid>` (rid = 128-bit random).
3. The consent page signs the user in with Firebase Auth JS (the app's own providers). It shows the signed-in
   email with "Not you? Sign out", the family name, the **redirect hostname** (claude.ai, or a loopback warning for
   Claude Code: "only continue if you started this from Claude Code on this computer"), and one tick box per scope
   with a plain sentence of what it allows. `lists:read` is ticked by default; `lists:write` is ticked if requested;
   `lists:delete` is **never pre-ticked**.
4. On "Allow" the page POSTs `{rid, ticked scopes}` to `/oauth/authorize/decision` with the Firebase **ID token in
   the Authorization header**. This is the CSRF defence: Hosting forwards only a cookie named `__session`, so we use
   no cookies at all, and a cross-site attacker can't read the page's ID token. The AS verifies the ID token
   (signature, project, `auth_time` within 10 min, else the page re-authenticates), consumes the pending request
   (single use), creates or updates the **grant** for (uid, client_id), and mints an **authorization code** (60 s,
   single use, bound to rid's client, redirect, challenge, scopes, resource and uid). The page then navigates to
   `redirect_uri?code=…&state=…` (`iss` included, RFC 9207). "Deny" → `error=access_denied`.
5. Claude → `POST /oauth/token` with `grant_type=authorization_code`, code, `code_verifier`, redirect_uri, client_id.
   The AS checks all bindings, consumes the code (a second use revokes the grant it minted), and returns an access
   token (10 min) plus a refresh token (when `offline_access` was requested).

### 4.2 Tokens

- **Access token:** a JWT signed ES256 with a key from Secret Manager (`CONNECTOR_SIGNING_JWK`, `kid` in the header;
  rotation = add a new key, sign with it, keep the old public key for 15 min). Claims: `iss`, `aud` = MCP URL,
  `sub` = Firebase uid, `client_id`, `gid` = grant id, `scope`, `iat`, `exp` (iat + 600), `jti`. The resource server
  verifies the signature, `iss`, `aud`, `exp` (30 s skew), **and then reads the grant** (§4.3). A token whose grant is
  gone or whose scope is wider than the grant's current scope is refused.
- **Refresh token:** 256-bit random, opaque. Only `HMAC-SHA256(pepper, token)` is stored (`CONNECTOR_TOKEN_PEPPER`
  in Secret Manager), under the grant. Every refresh rotates it. Reuse of an already-rotated token **outside a
  30 s grace window** revokes the whole grant (theft signal). Inside the window (Claude's concurrent proactive and
  on-401 refreshes), it returns the same successor token instead of minting a third. To do that, the successor is kept
  AES-256-GCM encrypted (key derived from the pepper) for those 30 s only, then deleted, so at rest there is never a
  usable refresh token. Idle expiry 30 days, absolute
  expiry 180 days, then the user signs in again.
- **Authorization codes and pending requests** are stored hashed, single use, with short TTLs, and swept on read.

### 4.3 Grants and revocation

`connector/grants/<uid>/<gid>`: `{client_id, client_name, scopes, created_at, last_used_at, refresh: {hash,
prev_hash, rotated_at, idle_exp, abs_exp}}`. One grant per (uid, client_id); re-consenting replaces its scopes.

- **Disconnect in the app** (Connected apps screen): deletes the grant. The rules let the user delete (not write)
  their own grant. The next MCP call fails at once (401, because the grant is read on every call), and the next
  refresh fails with `invalid_grant`. Claude then asks the user to reconnect.
- **Disconnect in Claude:** Claude's docs describe no revocation call to the server, so Claude simply deletes its
  copy of the tokens. Nobody else holds them, so the grant goes unused and expires 30 days after its last use. The
  grant still shows in Connected apps (with "last used") until then, and the user can remove it there.
- `POST /oauth/revoke` (RFC 7009) also exists, for clients that do call it, and revokes the whole grant.

## 5. Scopes and tools

| Scope | Consent text | Tools it allows |
|---|---|---|
| `lists:read` | "See your family's shopping lists and their items" | `list_lists`, `get_list` |
| `lists:write` | "Create new lists and add items to lists" | `create_list`, `add_items`, `add_shopping_text` |
| `lists:delete` | "Delete lists **that Claude created**. It can never delete lists made in the app" | `delete_list` |
| `offline_access` | (not shown; keeps you signed in for up to 30 days of inactivity) | — |

- `tools/list` returns only the tools the grant allows. Every `tools/call` **also** checks scope (a hidden tool
  called directly gets `insufficient_scope`), and then the rules check membership. That's two layers.
- **Lists Claude made:** `create_list` records `connector/made/<uid>/<listId>: {gid, at}` with the svc identity.
  `delete_list` requires `lists:delete` **and** that record **and** that the list is still in the user's family. A
  marker on the list itself would not do: any family member can write any list field (database.rules.json:102), so
  it would be forgeable from the app. The delete is the app's own soft-delete patch (219's `deleteListPatch`).
- `delete_list` carries `destructiveHint: true`, so Claude asks the user before calling it.
- Limits (219's, enforced again on the server): 200 items per call, 100-character names, 60-character notes,
  100 KB shopping text, 100 lists listed, 64 KB JSON-RPC body.

## 6. Audit log

`connector/audit/<uid>/<push id>`: `{at, gid, client_name, tool, list_id, list_name, count, result}`. The svc
identity appends; the user can only read their own. No item contents, tokens or IPs. Kept 90 days, at most 1,000
entries per user (the oldest are swept on write). The Connected apps screen shows it per grant.

## 7. Abuse limits

- Per uid: 60 tool calls/min, 1,000/day. Per IP (from `X-Forwarded-For` as set by Google's front end): 120
  requests/min across all endpoints, plus 10 consent decisions/min. Counters live in `connector/rate/…` (fixed
  windows, one transaction each). Over the limit → 429 with `Retry-After`.
- `maxInstances: 5` and a 30 s timeout on each function cap the worst-case bill; the USER-set budget alert is the
  backstop.
- Bodies over 64 KB are refused before parsing.

## 8. Web hardening

- MCP and token endpoints: no CORS headers (Claude calls them server-to-server), so browsers can't call them
  cross-origin with credentials. There are no cookies anywhere.
- Consent page: `Content-Security-Policy: default-src 'self'; script-src 'self' https://www.gstatic.com
  https://apis.google.com; connect-src 'self' https://*.googleapis.com; frame-src https://<project>.firebaseapp.com
  https://accounts.google.com; frame-ancestors 'none'`. Also HSTS, `Referrer-Policy: no-referrer`,
  `X-Content-Type-Options: nosniff`, `Cache-Control: no-store` on every OAuth response.
- Logs: structured, uid shown as its first 8 hex characters of SHA-256 only. Never tokens, codes, query strings or
  Authorization headers (219's `redact` on any error text that reaches a log or a tool result).

## 9. Data paths and rules (ada writes the rules + emulator tests)

```
connector/
  pending/<rid>            svc only
  codes/<hash>             svc only
  grants/<uid>/<gid>       svc writes; user <uid> reads; user may delete (newData null), never write
  made/<uid>/<listId>      svc only (user may read)
  audit/<uid>/<id>         svc writes; user reads
  rate/<bucket>            svc only
  clients/<hash>           svc only (CIMD cache)
```

`svc` = `auth.uid === 'svc:connector'`. Nothing else in the existing rules changes.

## 10. App (ada)

Settings → **Connected apps**: one row per grant (client name, permissions, connected / last used dates),
**Disconnect** (with a confirm), and **Activity** (the audit entries). It reads `connector/grants/<uid>` and
`connector/audit/<uid>` directly through the existing Firebase client. It needs an app release (dev → CI build →
USER phone). Disconnect from Claude and the 30-day expiry work without it.

## 11. Testing

- **Unit (both parts):** every row of THREAT-MODEL.md has a test ID, and a test that fails without the
  mitigation.
- **Rules (emulator):** the existing 111 plus the connector paths and the "as user A into family B" refusal.
- **OAuth e2e (linus):** the whole flow against the emulators with a scripted MCP client: metadata discovery, PKCE,
  consent (scripted ID token from the Auth emulator), token, tool calls, refresh rotation, revoke. Then MCP
  Inspector and Claude Code (`claude mcp add --transport http`) against **staging**.
- **Break tests:** each of us against the other's part, plus a fresh break-test pass on the diff, and
  `/security-review`.
- **Staging (USER decides, asked after #16481):** (S1, recommended) a second Firebase project on Blaze with a test
  account and a test family, the real claude.ai connected to it, and the claude.ai CIMD URL pinned there; or
  (S2) staging functions in the production project, which touch real family data and can't really test rules
  deploys. Production follows only after staging passes and USER says Yes to the deploy plan.

## 12. Deploy and rollback (exact commands go in CONTRACT.md)

- Secrets: `firebase functions:secrets:set CONNECTOR_SIGNING_JWK`, `… CONNECTOR_TOKEN_PEPPER`.
- `firebase deploy --only functions:connector,hosting,database` (rules go through the same review gate; CI
  already deploys rules separately).
- Rollback: `firebase hosting:rollback` (takes the URL away), `firebase functions:delete connectorMcp connectorAuth`,
  rules revert by redeploying the previous commit. Emergency kill switch: delete `connector/grants` (every token
  dies within one call).

## 13. Retiring the 219 bot (after live)

Remove the "Claude" member from family Barkus (in the app, by USER, or by the bot leaving), delete its Auth
account, delete `~/.config/shopping-mcp/env`, `claude mcp remove shopping-list -s user`. Each wipe is its own USER
question.

## 14. Open questions for USER

1. Hosting A (Blaze) or B (#16481).
2. Staging S1 or S2 (after 1).
3. Console steps, if missing: a Firebase **Web app** registration (the consent page needs its config), and the
   budget alert.
