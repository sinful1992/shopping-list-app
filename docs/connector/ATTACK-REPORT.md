# Task 222: attack report

Red-team of the shopping app and its Claude connector (4 Dec 2026). Every High/Medium finding below was fixed and released to production in master 6d0bd0b (app 1.56.1, release PR #86); Low findings are listed, not fixed.

Severity: High = one attacker can take the app down or reach another family's data. Medium = cost or abuse
with real impact. Low = needs an unlikely precondition, or only affects the attacker's own family.
Rule: High/Medium are fixed now, each with a test that fails on the old code. Low is listed for USER.

| id | area (owner) | attack | evidence | sev | status / fix |
|----|--------------|--------|----------|-----|--------------|
| A1 | db.ts clientIp + rateLimit (linus) | Flood any connector endpoint: the per-IP limit never fires on Supabase | Staging, 4 Dec 08:33:02–07: 200 POSTs to connector-auth-staging/token inside one minute window, all 400, no 429 (limit 120/min). The same with forged X-Forwarded-For. Emulator test RS-T12d still limits → the rightmost XFF hop is not a stable client IP | Medium | Fixed in code: memory-only `limitAnon` (per IP + whole route, per isolate) before any work; DB `rateLimit` only after the token verifies; one record per bucket. Real client IP: staging probe 4 Dec showed cf-connecting-ip is the caller (unforgeable; XFF right-most = rotating AWS balancer) → 17616e8. LIVE on staging (run 47304404542): 160-call bursts with forged XFF now get 429 after ~120 on connector-auth (138×400, 22×429) and connector-mcp (136×401, 24×429) |
| A-ada-1 | mcp.ts + db.ts (linus) | Unauthenticated POSTs each cost a DB write; `ip_<h>_m_<window>` records pile up forever under IP rotation | code read (ada #16723) | Medium | Fixed with A1: no DB read or write before a verified token; rate keys have no window suffix. Tests rs-mcp "flood of bad tokens never touches the database", rs-db "one record per bucket" |
| A2 | connector-auth /start + sweep (ada) | Unauthenticated /start writes a ~1.5 KB pending record; 5 % of calls GET the whole `connector/pending` + `connector/codes` trees. With A1 → fill the Spark 1 GB database (whole app down) and burn the download quota | code read (linus #16724) | High | Fixed: 11e8dfe indexed expired-only sweep, 200/batch; 2b17029 memory-only limits, no DB write before sign-in except /start pending (ada). ad9b956: /start 10 per minute per IP |
| A-ada-2 | database.rules.json (ada) | No size/shape limits: any free sign-up writes MB strings to its own family, users/<uid>, invitations/<code>, joinRequests/<self> under ANY group | code read (ada #16723) | High | Fixed in 67aca68 (ada): caps on every text field, exact join-request/invitation shapes, no invitation squatting; abuseLimits 22 tests (14 fail on old rules), rules suite 184 pass |
| A3 | ocr-proxy (ada) | Any free sign-up calls the OCR Space without limit (cost + DoS); usage counters are client-side and resettable via `usageCounters/lastResetDate` | code read (linus #16724) | Medium (paywall part Low) | Fixed in 1c87ae5 (ada): 10 per 10 min / 30 per hour per uid (fails open on a limiter error); counter reset Low, listed |
| A4 | rules (ada) | `createdBy` on items/lists is any string → a member can fake who added an item | code read | Low | listed |
| A5 | revenuecat-webhook (linus) | The app calls `Purchases.logIn(user.uid)`, so app_user_id is client-chosen. A patched app logs in as `"<ownUid>/x"`, writes `users/<ownUid>/x/familyGroupId = <victimGroup>` (rules allow extra children), buys the cheapest product → INITIAL_PURCHASE/EXPIRATION retiers the victim's family. A missing `event_timestamp_ms` also dropped the tierUpdatedAt ratchet from the PATCH | code read; not proven live (would need a real purchase and RC accepting '/') | Medium | Fixed in 145d8e4: `guards.ts` isSafeUid on app_user_id, isSafeKey on the stored group id, integer event time required, transferred_from capped at 20. Test `revenuecat-webhook/guards.test.ts` (53) |
| A6 | revenuecat-webhook (linus) | Bearer secret compared with `!==` (timing) | code read | Low | Fixed: constant-time `bearerMatches` |
| A-ada-2b | rules 67aca68 (ada) | Size caps checked only direct string children: 1 MB nested object under users/<own uid> accepted (emulator, linus #16729) | emulator 200 | High | Fixed in 652313b: objects refused except the app's own shapes; abuseLimits 29 (6 fail on 67aca68), rules suite 191 |
| A-ada-3 | edit_items (linus) | Prompt injection via item names typed by family members → edit_items overwrites names/prices with no undo; tool marked non-destructive | code read (ada #16730) | Low-Medium | Fixed in 1b5a913: destructiveHint true, old values returned, tool text marked as data |
| A9 | revenuecat-webhook + reconcile-subscription (linus) | Buy once, upgrade many families: a payer joins family A (reconcile → A premium), leaves, joins B (B premium) … A stays premium for ever; EXPIRATION later only downgraded the payer's CURRENT family | code read | Medium (revenue) | Fixed in 145d8e4: server-only `billing/<uid>` = {groupId, tier, at} (root rule keeps apps out); moving releases the old family unless another member still pays; expiry releases the bound family; per-user stale-event check. Test billing.test.ts (17) |
| A-ada-5 | notify-* functions (ada) | An ex-member (e.g. separated partner) kept getting the family's shopping/urgent/receipt pushes: device tokens were never filtered by current membership | code read (ada #16733) | Medium | Fixed in 0e20ea8 (ada): send only to current memberIds, delete former members' tokens, 503 if members unreadable; plain-key family ids. Reviewed by linus: no finding |
| A10 | rules + app (ada) | Nobody can remove another member: an ex-partner or someone admitted via a leaked invite keeps reading every list for ever | rules read (memberIds delete = self only) | Medium-High | Fixed in 2818122 (ada): the family creator may remove members (rule + Settings button), removed phones detach on next start; rules removeMember 9 tests |
| A7 | git history / CI / APK (linus) | Look for secrets in the public repo's history and CI | Scanned the full `git log --all -p` for service-account keys, Stripe/Supabase/GitHub/RevenueCat secret shapes: only a placeholder doc (`your-project-id`, `...`) and the standard Android debug keystore password. Backups are age-encrypted before upload; fork PRs get no secrets (`pull_request`, no `pull_request_target`) | — | no finding |
| A8 | consent page hosting (linus) | Clickjacking / XSS on /connect | Live headers: CSP `frame-ancestors 'none'`, `script-src 'self'` + gstatic/apis.google.com, `object-src 'none'`, `base-uri 'none'`, HSTS, no-referrer. connect.js has no innerHTML sink; the redirect target is checked against the request (`safeRedirect`) | — | no finding (Low: Firebase JS from gstatic has no SRI) |

## Checked, no finding
- OCR Space from outside: /ocr 401 without/with wrong key (compare_digest), docs off. App: no token logging, no deep links, no WebView, allowBackup=false. Account deletion covers lists, urgent items, storage, join requests, invitations, connector data, FCM, profile.
- reconcile-subscription: caller's Firebase ID token uid must equal appUserId; the stored familyGroupId must equal the requested one.
- AS: forwarded consent link (nonce in the starting tab's sessionStorage), PKCE S256 only, single-use code that revokes on replay, refresh rotation with theft detection, redirect exact or loopback /callback only, CIMD allow-list (no DCR), ID token must be ≤10 min old for /decision.
- (ada) notify-urgent-item needs the service key; invite codes are 8 random characters; edit_items stays inside its own family and list.

## Also fixed in the release
- A-ada-6 (Low-Medium, payments): an EXPIRATION of one product dropped a family whose entitlement was still active; the webhook now asks RevenueCat first (7b732cb).

## Low, listed (not fixed)
- A4: `createdBy` on items/lists can be any string (a member can fake who added an item).
- The number of records in your own family or user node cannot be bounded by RTDB rules.
- Usage counters can be reset by the client (server-side OCR limits now cap the cost).
- Removing a member is two writes; if the second fails, an old join request lets any member re-add them with one deliberate action.
- Removing the paying member keeps the family premium until that subscription moves or ends.
- A family whose creator has left has nobody who can remove members.
- A pre-222 payer without a billing record is not seen as another payer when a family is released (heals on their next app start).
- check_rate_limit EXECUTE is not revoked from anon (anon call already refused with 401; a migration would add a layer).
- claude.ai leaves tools marked destructive out of chats even when the connector setting is Ask: `edit_items` is therefore not marked destructive (released 5f43a19; Claude edits a clear single change without a prompt, USER OK #16787), and `delete_list` (kept destructive) is likely not offered in claude.ai; lists are deleted in the app.
- Firebase JS on the consent page loads from gstatic without SRI.

## Live checks after release (production)
- Unsigned MCP 401 with resource_metadata; both Claude clients allowed, wrong redirect refused (client-check.sh).
- 160-call bursts with forged X-Forwarded-For: connector-auth 150×400/10×429, connector-mcp 120×401/40×429.
- OCR Space and ocr-proxy 401 without credentials; revenuecat-webhook 401 without its secret.
- ada: 13/13 no-token attacks refused on production, 52/52 two-account attacks refused on staging (same database).
