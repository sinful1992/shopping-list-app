# Claude connector: threat model (task 220)

Status: **draft for review**. Written before any code. Design: [DESIGN.md](DESIGN.md).
Every row gets at least one test with the given ID. The test must fail with the mitigation removed.
Owner key: **AS** = authorization server + consent page (ada), **RS** = MCP resource server (linus),
**R** = database rules (ada), **APP** = Connected apps screen (ada), **OPS** = deploy/config (linus).

## Assets

Family lists and items (privacy + integrity); the user's ability to decide what Claude can do; access and refresh
tokens; the signing key and token pepper; the function's Google identity (can act as any uid); USER's bill.

## Attackers

A. Outsider on the internet, no account. B. An app user attacking **another** family. C. A malicious OAuth client
or phishing site pretending to be Claude. D. Prompt injection: text in a list item, a web page or an email that
Claude reads and that tells it to act. E. A family member of the victim. F. Someone holding a stolen token. G. A
local process on a Claude Code user's machine. H. Someone who compromised our server or its deploy.

## Threats

| ID | Threat | Mitigation | Owner | Tests |
|---|---|---|---|---|
| T1 | **Cross-family access** (B, or a bug in our code): a tool reads or writes another family's lists | Group id never a tool input; read from `users/<uid>/familyGroupId` as the user; every RTDB call carries `auth_variable_override={"uid":sub}`, so the rules refuse other families. | RS, R | RS-T1a: tool schemas have no group field; RS-T1b (emulator): server acting as A writes `familyGroups/<B>/lists/x` → rules deny; RS-T1c: a list id from family B passed to get_list/add_items/delete_list → not found, nothing written |
| T2 | **Privilege escalation through the override**: claims passed into `auth.token` (e.g. `admin`) | Override built only from the verified `sub`, exactly `{"uid":sub}`, no `token` key; `sub` must be a safe RTDB key. | RS | RS-T2a: the override string equals `{"uid":"<sub>"}` for every call; RS-T2b (emulator): subscriptionTier write as override user → denied; RS-T2c: `sub` with `/`, `.`, `"` or 800 chars → refused before any call |
| T3 | **Stolen access token** (F): used from elsewhere | 10 min life; `aud` = our MCP URL only; ES256 signature; grant read on every call, so Disconnect kills it at once; scope ⊆ the grant's current scope. | RS, AS | RS-T3a: expired (+31 s) → 401; RS-T3b: wrong `aud`/`iss`, `alg:none`, HS256 with the public key, unknown `kid` → 401; RS-T3c: grant deleted → 401 on the next call; RS-T3d: token scope wider than the grant → 403 |
| T4 | **Stolen refresh token** (F) | Stored as HMAC hash only; rotated on each use; reuse after the 30 s grace revokes the grant; idle 30 d / absolute 180 d; bound to client_id. | AS | AS-T4a: DB holds no raw token (scan the written records); AS-T4b: reuse after rotation (>30 s) → `invalid_grant` + grant gone; AS-T4c: two parallel refreshes within 30 s → both succeed with the same successor; AS-T4d: refresh with another client_id → `invalid_grant`; AS-T4e: idle/absolute expiry |
| T5 | **Authorization code interception or replay** | PKCE S256 required; code 60 s, single use, hashed; bound to client, redirect, challenge, scopes, resource, uid; a second use revokes the grant. | AS | AS-T5a: no/`plain` challenge → refused; AS-T5b: wrong verifier → `invalid_grant`; AS-T5c: second use → `invalid_grant` + grant revoked; AS-T5d: different redirect_uri or client_id at /token → refused; AS-T5e: code at 61 s → refused |
| T6 | **Malicious client / phishing** (C): another app gets a user to consent and receives tokens | CIMD allow-list of exact client_id URLs; no DCR; CIMD doc fetched only for allow-listed URLs (no SSRF), `client_id` must equal the URL; redirect must be in the doc **and** our allow-list; consent shows the redirect host; loopback warning. | AS | AS-T6a: unknown client_id → error page, no redirect; AS-T6b: allow-listed client with a redirect not in its doc → error page; AS-T6c: CIMD doc whose `client_id` differs → refused; AS-T6d: no fetch of any non-allow-listed URL (fetch spy); AS-T6e: no `registration_endpoint` in metadata, POST /register → 404 |
| T7 | **Open redirect** | Errors before redirect validation render a page, never a redirect; only exact allow-listed redirect URIs (loopback: scheme + host + path exact, port free). | AS | AS-T7a: `redirect_uri=https://evil.example/cb`, `https://claude.ai.evil.example/…`, `https://claude.ai/api/mcp/auth_callback/../x`, `http://claude.ai/…`, `http://localhost.evil.example/callback`, userinfo `https://claude.ai@evil.example/` → all error pages |
| T8 | **CSRF / login CSRF on consent**: attacker makes a victim approve, or binds the attacker's account to the victim's Claude | Decision POST needs the Firebase ID token in an Authorization header (no cookies, unreadable cross-site); pending request single use, 10 min; `auth_time` ≤ 10 min; signed-in email shown with "Not you?"; `frame-ancestors 'none'`. | AS | AS-T8a: decision without/with a forged/expired ID token → 401; AS-T8b: same rid twice → refused; AS-T8c: rid at 11 min → refused; AS-T8d: response headers include CSP frame-ancestors and no `Access-Control-Allow-*`; AS-T8e: ID token from another Firebase project → refused |
| T9 | **Prompt injection asks Claude to delete or vandalise** (D) | `lists:delete` never pre-ticked; delete only lists in `connector/made/<uid>` (server-written, not forgeable from the app); `destructiveHint`; no tool can check off, edit or delete items or app-made lists; size limits; audit log visible in the app. | RS, R | RS-T9a: delete of an app-made list with `lists:delete` → refused; RS-T9b: delete without the scope → `insufficient_scope`; RS-T9c: a family member sets a `createdVia`-style field on a list → still not deletable; R-T9d: user can't write `connector/made` |
| T10 | **Compromised server or deploy** (H) | Admitted: the function identity can choose any uid. Mitigations: no exported key (hosting A); dedicated runtime service account with only RTDB admin + access to its two secrets; deploys only after a teammate review at the exact commit (review-gate hook) and USER's Yes; secrets only in Secret Manager; small dependency set, lockfile, `npm audit` in CI. | OPS | OPS-T10a: the runtime SA's IAM bindings listed and checked after deploy; OPS-T10b: grep check that no key file or secret is in the repo or the built bundle |
| T11 | **User can rewrite their own grant** (via the app, or via the connector acting as them) to widen scopes | `connector/` writable only by `svc:connector`; the user may read and delete their grant, never write it. | R | R-T11a: user writes `connector/grants/<uid>/<gid>/scopes` → denied; R-T11b: user deletes own grant → allowed; R-T11c: user reads another uid's grants/audit → denied; R-T11d: override uid `svc:connector` can't read `familyGroups` |
| T12 | **Replay / out-of-order requests** | Codes and refresh tokens are single use (DB transactions); pending requests single use; JSON-RPC calls are idempotent where it matters (add_items duplicate skip from 219). | AS, RS | AS-T12a: concurrent /token with the same code → exactly one succeeds; RS-T12b: the same add_items twice → no duplicates |
| T13 | **Token or secret leaks into logs, errors or tool results** | `redact` on all error text; logs never get query strings, headers or bodies; uid hashed in logs; `Cache-Control: no-store`; `Referrer-Policy: no-referrer`. | RS, AS | RS-T13a/AS-T13a: force each error path and grep the captured log + response for the token, code, pepper, `access_token=`, `eyJ` |
| T14 | **Abuse / cost** (A, B): flooding, huge payloads, many accounts | Per-uid and per-IP limits in the DB; 64 KB body cap; 200 items, 100 KB text; `maxInstances: 5`, 30 s timeout; budget alert. | RS, AS, OPS | RS-T14a: 61st call/min → 429 + Retry-After; RS-T14b: 65 KB body → 413 before parse; RS-T14c: 201 items → refused, nothing written; AS-T14d: 11th decision/min per IP → 429 |
| T15 | **Revocation doesn't take effect** | Grant read on every MCP call and every refresh; Disconnect deletes the grant; /oauth/revoke deletes it; kill switch. | RS, AS, APP | RS-T15a: Disconnect → next call 401 (the done check); AS-T15b: revoke → refresh `invalid_grant`; APP-T15c: Disconnect button deletes exactly that grant |
| T16 | **Removed family member keeps access** through an old grant | Membership checked by the rules on every call, as the user. | RS, R | RS-T16a (emulator): remove the uid from `memberIds` → next call refused |
| T17 | **Local process steals Claude Code's loopback redirect** (G) | PKCE (the stolen code is useless without the verifier); loopback warning on consent; Claude Code's CIMD pinned. | AS | AS-T17a: code redeemed without the verifier → refused (shared with AS-T5b) |
| T18 | **Clickjacking / UI redress on consent** | `frame-ancestors 'none'`; scope boxes need a deliberate click; delete unticked by default. | AS | AS-T18a: header present on /connect/ |
| T19 | **Signing key compromise or rotation breaks clients** | Key in Secret Manager; `kid`; rotation keeps the old public key for 15 min; emergency rotation = new key + delete all grants. | AS, RS | AS-T19a: a token signed with the old key verifies during overlap, fails after removal |
| T20 | **Malformed MCP input** (A, D): oversized strings, odd unicode, prototype keys, bad ids | 219's `shapes.ts` validation + `isSafeKey`; JSON schema per tool; unknown fields refused. | RS | RS-T20a: names of 101 chars, `__proto__` keys, ids with `/.#$[]`, control characters, empty arrays, non-JSON → clean errors, nothing written |

## Residual risks (accepted, stated to USER)

- T10: anyone controlling our deployed function can act as any user. This is inherent to a hosted connector.
  We limit it but can't remove it.
- Disconnect from Claude alone leaves a dormant grant for up to 30 days. The tokens exist only in Claude's
  storage. The user can remove the grant in the app.
- An app user who grants `lists:write` lets Claude add items that every family member sees. That is the
  intended feature; the audit log shows who did it.
