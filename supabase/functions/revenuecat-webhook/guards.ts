// Input guards for the RevenueCat webhook (task 222, ATTACK-REPORT A5/A6).
//
// The app calls Purchases.logIn(user.uid), so the RevenueCat app_user_id is a string the CLIENT chose: a patched
// app can log in as any string and buy something cheap. That string, and the familyGroupId read with it, are put
// into admin-token database URLs, so each must be a plain key: no '/', '.', '?', '#', '$', '[', ']', no '..',
// no control characters. Anything else is skipped (200, nothing written), never used in a path.

/** A Firebase Auth uid: letters, digits, '_', '-', ':' or '@', 1–128 chars. */
export function isSafeUid(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9_\-:@]{1,128}$/.test(v)
}

/** A database key the app writes (push ids, family group ids): letters, digits, '_' or '-', 1–128 chars. */
export function isSafeKey(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v)
}

/** A usable event time: a finite positive integer of milliseconds. */
export function isEventTime(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0
}

/** `Authorization: Bearer <secret>` compared without an early exit (A6: no timing oracle on the secret). */
export function bearerMatches(header: string | null, secret: string): boolean {
  if (!secret) return false
  const want = `Bearer ${secret}`
  const got = header ?? ''
  let diff = got.length ^ want.length
  for (let i = 0; i < want.length; i++) diff |= (got.charCodeAt(i) || 0) ^ want.charCodeAt(i)
  return diff === 0
}
