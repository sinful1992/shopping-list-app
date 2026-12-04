# Claude connector for every user: design (task 220)

Status: **draft v3 for review** (v3: revocation + key rotation, USER #16500) (linus wrote it; ada reviewed v1 #16488; USER approves before any code). v2: Supabase hosting (USER #16485) and ada's 7 review points.
Threats and their tests: [THREAT-MODEL.md](THREAT-MODEL.md).

## 1. Goal

Any app user can add one hosted connector URL in claude.ai (web, desktop, mobile) or Claude Code. They sign in
with **their own app account** (email/password or Google, the same Firebase Auth accounts as the app). Then they
tick what Claude may do. Claude acts only as that user, only in that user's family, and only with the ticked
permissions. The user can disconnect it from the app (takes effect on the next call) or from Claude.

Out of scope for v1: approving join requests (not offered at all), editing or checking off items, other families,
a public listing in Anthropic's directory.

## 2. Pieces

USER chose to stay on the free Firebase plan (#16485), so the dynamic parts run as **Supabase Edge Functions**
(Deno; CI already deploys them) and the static parts sit on **Firebase Hosting** (free on Spark).

```
claude.ai / Claude Code
  │ 1. MCP call ───────────▶ https://<ref>.supabase.co/functions/v1/connector-mcp      (resource server, linus)
  │                              401 → resource_metadata = https://<project>.web.app/.well-known/oauth-protected-resource
  │ 2. discovery ──────────▶ https://<project>.web.app/.well-known/oauth-protected-resource   (static JSON, Hosting)
  │                          https://<project>.web.app/.well-known/oauth-authorization-server (static JSON, Hosting)
  │ 3. authorize/token ────▶ https://<ref>.supabase.co/functions/v1/connector-auth/{authorize,decision,token,revoke} (AS, ada)
  │ 4. user's browser ─────▶ https://<project>.web.app/connect/?rid=…   (consent page, Firebase Auth JS, Hosting, ada)
  ▼
both functions ──RTDB REST, auth_variable_override = the user──▶ familyGroups/…  (rules run as that user)
               ──RTDB REST, auth_variable_override = svc──────▶ connector/…     (server-only paths)
```

- **Why the split origin.** Firebase Hosting can't proxy to Supabase (its rewrites only reach Cloud Functions or
  Cloud Run). The Supabase default domain doesn't serve `text/html` as a page. And an issuer with a path
  (`…/functions/v1/connector-auth`) makes RFC 8414 discovery awkward. So the **issuer is
  `https://<project>.web.app`**, and both metadata documents are static files there. RFC 8414 lets the
  authorize/token endpoints sit on another host. Firebase Auth already trusts `<project>.web.app` for the consent
  page's sign-in.
- **MCP URL** (what the user pastes into Claude, and the token `aud` / PRM `resource`):
  `https://<ref>.supabase.co/functions/v1/connector-mcp`.
- **Stateless.** Edge Functions keep nothing between requests, so the MCP server is stateless Streamable HTTP with
  JSON responses (no SSE, no sessions). Every counter and record lives in the database. Deployed with
  `--no-verify-jwt`, because the functions verify our own tokens; Supabase's anon-key check would block Claude.
- **Database identity: a new, narrow key.** Supabase already holds `FIREBASE_SERVICE_ACCOUNT` (a full-power
  Firebase Admin key that the notification functions use). The connector does **not** reuse it. It gets its own
  secret, `CONNECTOR_DB_SERVICE_ACCOUNT`: a dedicated Google service account whose only role is **Firebase Realtime
  Database Admin** (`roles/firebasedatabase.admin`). A leak then can't touch Auth accounts, Storage photos or
  Cloud settings. Creating it is a USER console step (IAM → service accounts → key), and the key goes to Supabase
  through a GitHub secret, never through the room. The only host-specific code is `dbAccessToken()` (it already
  exists in `supabase/functions/*/firebaseAuth.ts`, ada's task 146), which signs a JWT with that key for the
  `firebase.database` + `userinfo.email` scopes and caches the Google access token for under an hour.
- **Reuse from 219.** `mcp/src/shapes.ts` (payloads exactly as the app writes them, the shopping-text parser,
  store-name strip) and the service logic are ported to Deno, keeping their tests. The Supabase bundler doesn't
  resolve `../_shared` imports, so, like `firebaseAuth.ts` today, the shared files are **copied** into each
  function folder by a script, and a CI test fails if the copies drift from `mcp/src`. The stdio server in `mcp/`
  stays for local use until the bot is retired. MCP itself uses `npm:@modelcontextprotocol/sdk` (pinned).

## 3. Acting as the user (the core security property)

Every family-data read or write goes to the RTDB REST API as:

```
https://<db>/familyGroups/<g>/lists/<id>.json
  ?access_token=<Google access token from the connector's narrow service-account key>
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
  `connector/` and nothing else, in both directions: the code passes svc only for paths under `connector/` (a test
  wraps the client and fails on any other path), **and** the existing "any signed-in user may create" rules
  (`familyGroups/<new>` rules:47, `users/<self>`) get an `auth.uid !== 'svc:connector'` guard, tested in the emulator. Firebase Auth never issues a uid like that to a person (only the Admin SDK could
  create one, and we don't). So the server never uses an unrestricted admin connection anywhere.
- **What this does not stop:** whoever holds that key or controls the functions can choose any uid. The mitigations are
  a **dedicated** service-account key that holds only `roles/firebasedatabase.admin` (not the full-power key
  Supabase already has), secrets only in Supabase's secret store, and a small code surface. THREAT-MODEL.md T10 states this plainly.

## 4. OAuth (MCP authorization spec 2025-11-25, Claude connector docs)

Facts from claude.com/docs/connectors/building/authentication.md (read 3 Dec 2026, confirmed by both of us):

| Requirement | Our value |
|---|---|
| Unauthenticated MCP call | `401` + `WWW-Authenticate: Bearer resource_metadata="https://<project>.web.app/.well-known/oauth-protected-resource", scope="lists:read lists:write lists:delete offline_access"` (offline_access so a client that copies the hint still gets a refresh token; lists:delete so the consent page can offer its box, never pre-ticked: claude.ai asks for exactly this hint, USER #16684). Claude ignores the header on a 200. |
| Protected Resource Metadata (RFC 9728) | Static file on Hosting. `resource` = `https://<ref>.supabase.co/functions/v1/connector-mcp` exactly; `authorization_servers` = `["https://<project>.web.app"]` (only the first entry is used); `scopes_supported`; `bearer_methods_supported: ["header"]`. Served `application/json` with `Access-Control-Allow-Origin: *` (public metadata). |
| AS metadata (RFC 8414) | Static file at `https://<project>.web.app/.well-known/oauth-authorization-server`. `issuer` = `https://<project>.web.app`, `authorization_endpoint` = `https://<project>.web.app/connect/` (§4.1), token/revocation endpoints under `https://<ref>.supabase.co/functions/v1/connector-auth/…`, `authorization_endpoint`, `token_endpoint`, `revocation_endpoint`, `response_types_supported: ["code"]`, `grant_types_supported: ["authorization_code","refresh_token"]`, `code_challenge_methods_supported: ["S256"]`, `token_endpoint_auth_methods_supported: ["none"]`, `client_id_metadata_document_supported: true`, `scopes_supported` incl. `offline_access`. **No `registration_endpoint`** (no DCR). |
| Client identity | **CIMD only, allow-list.** `https://claude.ai/oauth/claude-code-client-metadata` (Claude Code, loopback `http://localhost/callback` and `http://127.0.0.1/callback`, port ignored) and claude.ai's own `https://claude.ai/oauth/mcp-oauth-client-metadata` (redirect `https://claude.ai/api/mcp/auth_callback` only; its document was fetched and checked 3 Dec, task 221). An unknown client_id gets an error page and **no redirect**. If claude.ai turns out to need DCR, adding it is a contract change, with DCR limited to the exact redirect allow-list. |
| Redirect URIs | Only those in the pinned CIMD document **and** in our allow-list: `https://claude.ai/api/mcp/auth_callback` and the loopback pair (any port). Exact string match otherwise. |
| PKCE | S256 required; `plain` and a missing challenge are refused. |
| `resource` (RFC 8707) | Accepted if sent, and it must equal our MCP URL. `aud` is always our MCP URL. |
| Token endpoint | Form-urlencoded, public client (no secret), answers within Claude's 10 s (code) / 30 s (refresh) limits. A bad or expired refresh returns `invalid_grant`. A rotated refresh token comes back in the same response. |

### 4.1 Authorization flow

The `authorization_endpoint` is the **consent page itself**: `https://<project>.web.app/connect/`. That way the
pending request is bound to the browser that started it, without cookies. The binding has to work on two origins,
and a cookie set by supabase.co would be a third-party cookie on the page's POST, which browsers block. This closes
the forwarded-consent-link attack (ada #16488, T8b): there is never a URL that resumes someone else's pending
request.

1. Claude sends the user's browser to `https://<project>.web.app/connect/?response_type=code&client_id=…&redirect_uri=…&code_challenge=…&code_challenge_method=S256&state=…&scope=…&resource=…`.
2. The page creates a 256-bit random **browser nonce**, keeps it in `sessionStorage` (this tab, this origin only),
   and POSTs all query parameters plus `SHA-256(nonce)` to `AS/start`. The AS checks that client_id is
   allow-listed, fetches (cached 1 h, allow-listed URLs only) and validates its CIMD document (`client_id` equals the
   URL; redirect_uri listed in it and in our allow-list), and checks PKCE, scope and resource. It stores a
   **pending request** `connector/pending/<rid>` (10 min TTL: client, redirect, challenge, scopes, resource, state,
   nonce hash) and returns `{rid, client_name, redirect_host, scopes}`. If it refuses, the page shows the error and
   **never redirects** (the page only ever navigates to a redirect_uri the AS returned after validating it). `rid`
   stays in page memory and is never put in a URL.
3. The page signs the user in with Firebase Auth JS (the app's own providers: email/password and Google). It shows
   the signed-in email with "Not you? Sign out", the family name, the **redirect hostname** (claude.ai, or for
   Claude Code a loopback warning: "only continue if you started this from Claude Code on this computer"), and one
   tick box per scope with a plain sentence of what it allows. `lists:read` is ticked by default; `lists:write` is
   ticked if requested; `lists:delete` is **never pre-ticked**.
4. On "Allow" the page POSTs `{rid, nonce, ticked scopes}` to `AS/decision` with the Firebase **ID token in the
   Authorization header**. The AS checks: `SHA-256(nonce)` matches the pending request (browser binding), the ID
   token is valid (signature, project, `auth_time` within 10 min, otherwise the page re-authenticates), and the
   ticked scopes are a subset of those requested. It then consumes the pending request (single use), creates a
   **new grant** (§4.3), and mints an **authorization code** (60 s, single use, bound to client, redirect,
   challenge, scopes, resource, uid, gid). It returns `redirect_uri?code=…&state=…&iss=…` (RFC 9207) for the page
   to navigate to. "Deny" returns `error=access_denied`.
   CSRF: there are no cookies at all, a cross-site attacker can neither read the ID token nor the nonce, and
   `/start` + `/decision` are the only cross-origin calls. Their CORS allows exactly `https://<project>.web.app`
   (and the `firebaseapp.com` twin), method POST, headers Authorization + Content-Type.
   Forwarding the *authorize URL* (with the attacker's PKCE challenge and state) to a victim fails safely: the
   victim's own browser makes its own nonce, and the code lands on the victim's claude.ai callback (or their
   loopback), where the state doesn't match any session of theirs and the attacker never sees it.
5. Claude → `POST AS/token` with `grant_type=authorization_code`, code, `code_verifier`, redirect_uri, client_id.
   The AS checks every binding, consumes the code (a second use revokes the grant it minted), and returns an
   access token (10 min) plus a refresh token (when `offline_access` was requested).

`AS` = `https://<ref>.supabase.co/functions/v1/connector-auth`.

### 4.2 Tokens

- **Access token:** a JWT signed ES256 with a key from Supabase secrets (`CONNECTOR_SIGNING_JWK`, `kid` in the
  header; rotation = add a new key, sign with it, keep the old public key for 15 min). Claims: `iss`, `aud` = MCP
  URL, `sub` = Firebase uid, `client_id`, `gid` = grant id, `scope`, `iat`, `exp` (iat + 600), `jti`. The resource
  server verifies the signature (ES256 only), `iss`, `aud`, `exp` (30 s skew), **then reads
  `connector/grants/<sub>/<gid>`** and checks it exists and its `client_id` equals the token's. The **effective
  scope is the token's scope ∩ the grant's current scope** (ada #16504), so unticking a permission narrows live
  tokens at once without failing the calls that are still allowed.
- **Refresh token:** 256-bit random, opaque. Only `HMAC-SHA256(pepper, token)` is stored (`CONNECTOR_TOKEN_PEPPER`,
  a Supabase secret), in the **svc-only** `connector/refresh/<gid>`, never in the user-readable grant. Every refresh
  rotates it. Reuse of an already-rotated token **outside a 30 s grace window** revokes the whole grant (theft
  signal). Inside the window (Claude's concurrent proactive and on-401 refreshes), it returns the same successor
  instead of minting a third. To do that, the successor is **derived**, not stored: `HMAC(pepper, 'next' ‖ old
  token)`, so only a caller holding the old token can recompute it, and at rest there is never a usable refresh token,
  not even for those 30 s (ada #16547). Idle expiry 30 days,
  absolute expiry 180 days, then the user signs in again.
- **Single use over REST.** RTDB REST has no transactions, so every consume-once or counter update (pending
  request, code, refresh rotation, rate counters) is a **conditional write**: read with `X-Firebase-ETag: true`,
  write with `if-match: <etag>`, and on `412` re-read and re-decide (at most 3 tries, then fail closed). The tests
  fire truly concurrent requests at the emulator, not at mocks (AS-T12a, AS-T4b/c).
- **Authorization codes and pending requests** are stored under their hash, single use, with short TTLs, and are
  swept on read.

### 4.3 Grants and revoking permissions (USER #16500)

`connector/grants/<uid>/<gid>`: `{client_id, client_name, scopes, created_at, last_used_at}`, display fields and
scopes only. **One grant per consent** (two Claude accounts, or claude.ai plus a second device, each get their own),
at most 5 per user; a 6th consent revokes the oldest. Token material lives in svc-only `connector/refresh/<gid>`.

Every way to take permissions away, and how fast each one works. The grant is read on every MCP call and every
refresh, so each of these takes effect on Claude's **next call**:

| Who | Action | Effect | Test |
|---|---|---|---|
| User, in the app | **Remove one permission** (untick e.g. "add items" on the Connected apps screen) | The app calls `AS/grant-scopes` with the user's ID token. It can **only remove** scopes; adding one needs a fresh consent from Claude. The next call that needs the removed scope gets `insufficient_scope`, and `tools/list` stops showing those tools. | AS-T15c, RS-T15d |
| User, in the app | **Disconnect** one connection | Deletes the grant (the rules let the user delete, never write, their own grant) and the AS removes its refresh record. Next call → 401; next refresh → `invalid_grant`; Claude asks the user to reconnect. | RS-T15a, APP-T15c |
| User, in the app | **Disconnect all** | Deletes every grant of that uid. | APP-T15e |
| User, in Claude | Disconnect / remove the connector | Claude deletes its copy of the tokens. Claude's docs describe no revoke call to the server, so the grant goes dormant and expires 30 days after its last use. It still shows in Connected apps ("last used …") until then and can be removed there. If a client does call `AS/revoke` (RFC 7009), the grant is deleted at once. | AS-T15b |
| User | **Deletes their app account** | The app's existing delete-account flow also deletes `connector/grants/<uid>`, `made/<uid>` and `audit/<uid>`. Any leftover grant fails anyway: the user is no longer in a family, so the rules refuse. | APP-T15f, RS-T16a |
| User | Leaves or is removed from the family | Nothing to do: the rules refuse family data on the next call, and the tools say "you are not in a family". | RS-T16a |
| User | Changes their app password | Grants stay (the password isn't part of them). The consent screen and the app say so, and point to Disconnect. | — |
| USER (admin) | **Revoke one user** | Script `scripts/connector-admin.mjs revoke-user <uid>` deletes that uid's grants and refresh records. | OPS-T15g |
| USER (admin) | **Kill switch: revoke everyone** | `connector-admin.mjs revoke-all` deletes `connector/grants` and `connector/refresh`. Every token dies on its next call, and everyone reconnects. | OPS-T15h |
| USER (admin) | **Turn the connector off** | Delete the two Supabase functions (DESIGN §12). The app's other functions are untouched. | — |

### 4.4 Changing keys (rotation) (USER #16500)

Every key the connector holds can be changed without downtime, both on a schedule and in an emergency. The steps
for each are in `docs/connector/RUNBOOK.md`, and a script generates every new key (`scripts/connector-keys.mjs`).
New keys reach Supabase only through GitHub secrets and CI, never through the room, a chat or a file in the repo.

| Key | What it does | Scheduled change | Emergency (suspected leak) | Effect on users |
|---|---|---|---|---|
| `CONNECTOR_SIGNING_JWK` (access-token signing key) | Signs the 10-minute access tokens | Every 90 days: add the new key first in the list (it signs), keep the old one as verify-only for 15 min, then remove it | Replace it outright: old tokens fail at once, and Claude refreshes silently | None (scheduled); a silent refresh (emergency) |
| `CONNECTOR_TOKEN_PEPPER` (refresh-token hashing key) | Turns refresh tokens into stored hashes | Two-slot: new pepper hashes new tokens, old pepper still checks existing ones until every token has rotated (≤30 days), then remove it | Replace it **and** revoke all grants | None (scheduled); everyone reconnects once (emergency) |
| `CONNECTOR_DB_SERVICE_ACCOUNT` (the narrow database key) | Lets the functions read/write the database as each user | Every 90 days: USER creates a second key for the same service account in Google Cloud, updates the GitHub secret, CI re-sets it, a live check passes, then USER deletes the old key | Same, but delete the old key first (a minute of downtime) | None |
| `FIREBASE_SERVICE_ACCOUNT` (existing full-power key, used by the app's notification functions, not by the connector) | Out of scope for the connector, but it sits beside it | Recommended: rotate it the same way, and later narrow it too | Same | None |
| Firebase web API key (in the app and the consent page) | Public by design; it only identifies the project, and access is guarded by the rules + sign-in | Not a secret. Keep the browser key restricted to the web.app/firebaseapp.com referrers | — | — |

Tests: AS-T19a (signing-key overlap), AS-T19b (two-slot pepper: an old-pepper token refreshes during the overlap and
fails after removal), OPS-T19c (a rotation dry-run on staging for each key, recorded in RUNBOOK.md). A reminder for
the 90-day rotations goes into the existing monitoring (Sentinel-style Discord post) once live.


## 5. Scopes and tools

| Scope | Consent text | Tools it allows |
|---|---|---|
| `lists:read` | "See your family's shopping lists and their items" | `list_lists`, `get_list` |
| `lists:write` | "Create new lists, add items and edit items" (task 221) | `create_list`, `add_items`, `add_shopping_text`, `edit_items` |
| `lists:delete` | "Delete lists **that Claude created**. It can never delete lists made in the app" | `delete_list` |
| `offline_access` | (not shown; keeps you signed in for up to 30 days of inactivity) | — |

- `tools/list` returns only the tools the grant allows. Every `tools/call` **also** checks scope (a hidden tool
  called directly gets `insufficient_scope`), and then the rules check membership. That's two layers.
- **Lists Claude made:** `create_list` records `connector/made/<uid>/<listId>: {gid, at}` with the svc identity.
  `delete_list` requires `lists:delete` **and** that record **and** that the list is still in the user's family. A
  marker on the list itself would not do: any family member can write any list field (database.rules.json:102), so
  it would be forgeable from the app. The delete is the app's own soft-delete patch (219's `deleteListPatch`).
- `delete_list` carries `destructiveHint: true`, so Claude asks the user before calling it.
- `edit_items` (task 221, USER #16694): rename, quantity, pack size, price, category or a note on items of an active
  list, found by id or exact name. Only the passed fields plus `updatedAt` are written (like the app's
  `ItemManager.updateItem`), all edits in one patch, nothing written if any edit is invalid. It never ticks, removes
  or moves items, and keeps an app-written name unless the name itself changes. Up to 100 edits per call.
- Limits (219's, enforced again on the server): 200 items per call, 100-character names, 60-character notes,
  100 KB shopping text, 100 lists listed, 64 KB JSON-RPC body.

## 6. Audit log

`connector/audit/<uid>/<push id>`: `{at, gid, client_name, tool, list_id, list_name, count, result}`. The svc
identity appends; the user can only read their own. No item contents, tokens or IPs. Kept 90 days, at most 1,000
entries per user (the oldest are swept on write). The Connected apps screen shows it per grant.

## 7. Abuse limits

- Per uid: 60 tool calls/min, 1,000/day. Per IP: 120 requests/min across all endpoints, plus 10 consent
  decisions/min. The client IP is the entry **Supabase's edge proxy appends** (the right-most `X-Forwarded-For`
  hop it adds, confirmed on staging by sending a forged header), never a client-supplied leading entry (AS-T14e).
  Counters live in `connector/rate/…` (fixed windows, conditional writes as in §4.2). Over the limit → 429 with
  `Retry-After`.
- Cost: Supabase free tier (500k function calls/month) and Firebase Spark both stop at their quota rather than
  bill, so the worst case is the connector (and the app's other edge functions) being throttled, not a bill. The
  per-uid/IP limits keep one abuser well under that.
- Bodies over 64 KB are refused before parsing.

## 8. Web hardening

- `connector-mcp` and `AS/token`, `AS/revoke`: no CORS headers (Claude calls them server-to-server). `AS/start` and
  `AS/decision`: CORS for exactly the consent origins (§4.1). No cookies anywhere.
- **Every** function response, MCP included, carries `Cache-Control: private, no-store`, so no proxy or CDN can
  ever serve one user's lists to another (RS-T13b). The two metadata files on Hosting are public and may be cached
  (5 min).
- Consent page (Hosting `headers` in firebase.json): `Content-Security-Policy: default-src 'self'; script-src 'self'
  https://www.gstatic.com https://apis.google.com; connect-src 'self' https://<ref>.supabase.co
  https://*.googleapis.com; frame-src https://<project>.firebaseapp.com https://accounts.google.com;
  frame-ancestors 'none'`, HSTS, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`.
- Logs: structured, uid shown as its first 8 hex characters of SHA-256 only. Never tokens, codes, nonces, query
  strings or Authorization headers (219's `redact` on any error text that reaches a log or a tool result).

## 9. Data paths and rules (ada writes the rules + emulator tests)

```
connector/
  pending/<rid>            svc only
  codes/<hash>             svc only
  grants/<uid>/<gid>       svc writes; user <uid> reads; user may delete (newData null), never write
  refresh/<gid>            svc only (token hashes; the in-grace successor is derived, never stored)
  made/<uid>/<listId>      svc writes; user may read
  audit/<uid>/<id>         svc appends; user reads
  rate/<bucket>            svc only
  clients/<hash>           svc only (CIMD cache)
```

`svc` = `auth.uid === 'svc:connector'`. The only change to existing rules is the svc guard on the open "create"
rules (§3).

## 10. App (ada)

Settings → **Connected apps**: one row per grant (client name, permissions, connected / last used dates), a tick
box per permission that can only be **unticked** (calls `AS/grant-scopes`), **Disconnect** and **Disconnect all**
(each with a confirm), and **Activity** (the audit entries). The existing delete-account flow also deletes the
user's `connector/` records (§4.3). It reads `connector/grants/<uid>` and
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
- **Staging = S2 (USER #16521 said No to separate projects):** functions `connector-mcp-staging` and
  `connector-auth-staging` in the real Supabase project, deployed only by `.github/workflows/connector-staging.yml`
  (manual run), which copies each function folder to `<name>-staging` and flips `export const STAGE = 'production'`
  to `'staging'` in its `_connector/env.ts` (the run fails if that line is missing). Every connector setting is read
  through `cenv()`: production reads `CONNECTOR_<NAME>`, staging reads `CONNECTOR_STAGING_<NAME>`, so staging has its
  own signing key, pepper, issuer, MCP URL, consent origins and client list, and a staging token never verifies in
  production (different key and issuer). Hosting for staging is the preview channel `connector-staging` on the real
  Firebase project, with both `.well-known` files rendered for the staging URLs (`sync-connector.mjs
  --render-hosting`). Data: the real database, used only through a **test account in its own test family**; no
  staging call touches a real family. The connector rules block must be live in the real database first (its own
  review and USER Yes). **First staging check** (with Claude Code, before USER touches claude.ai): discovery works
  with the PRM on web.app while the MCP URL is on supabase.co (Supabase can't serve a well-known fallback on its own
  origin); Hosting `headers` set `Content-Type: application/json` on the two extensionless `.well-known` files.
  claude.ai's CIMD URL is read from the first real staging request and pinned. Production follows only after staging
  passes and USER says Yes to the release plan.

## 12. Release and rollback (exact commands go in CONTRACT.md)

- USER console steps first: create the narrow service account + key (§2), register a Firebase **Web app** (its
  public config goes into the consent page), and put the key in GitHub secret `CONNECTOR_DB_SERVICE_ACCOUNT_JSON`.
  Signing key and pepper are generated by a script and set the same way (`CONNECTOR_SIGNING_JWK`,
  `CONNECTOR_TOKEN_PEPPER`). None of them ever passes through the room.
- Functions: CI's existing Supabase workflow (runs on push to master) gains the two connector functions (with
  `--no-verify-jwt`) and the three secrets lines. So **merging to master is the production release**, and it
  happens only after the review gate and USER's Yes.
- Hosting + rules: a Firebase Hosting release (new; needs a CI token or USER's `firebase login` on linus) and the
  existing rules release.
- Rollback: delete the two connector functions in Supabase (the connector stops at once; the app's other functions
  are untouched), roll back or disable Hosting, revert rules by releasing the previous commit. Emergency kill
  switch: delete `connector/grants` (every token dies on its next call); `scripts/connector-admin.mjs revoke-all`
  does the same with a dry run first.
- Staging rollback: delete `connector-mcp-staging` and `connector-auth-staging` and the `connector-staging` Hosting
  channel; production is untouched by either. Staging grants live under the same `connector/` paths, so the test
  family's grants are revoked with `connector-admin.mjs revoke-user` for the test account.
- The step-by-step commands for secrets, key rotation and rollback are kept in a local `docs/connector/RUNBOOK.md`
  that is **not committed** (this repo is public; `.gitignore` keeps it out). Ask linus for it.

## 13. Retiring the 219 bot (after live)

Remove the "Claude" member from family Barkus (in the app, by USER, or by the bot leaving), delete its Auth
account, delete `~/.config/shopping-mcp/env`, `claude mcp remove shopping-list -s user`. Each wipe is its own USER
question.

## 14. Open questions for USER

0. Revoking permissions and changing keys are part of the plan (USER #16500): §4.3, §4.4.
1. ~~Hosting~~: Supabase + Firebase Hosting, free (USER #16485, #16487).
2. Approve this design and threat model.
3. ~~Staging S1 or S2~~: S2 in the real projects (USER #16521).
4. The console steps in §12, when we get there.
