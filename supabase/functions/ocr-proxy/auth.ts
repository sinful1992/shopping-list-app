/**
 * Pure helpers for the proxy's token check, kept out of index.ts so they run
 * under jest (index.ts imports Deno's std server and cannot).
 */

/** At most one signing-key fetch per this window when a kid is unknown. */
export const KEY_REFETCH_MIN_GAP_MS = 60_000

/**
 * Whether to fetch Google's signing keys before checking a token.
 *
 * An expired cache always refetches. A kid the cache doesn't know refetches
 * too — Google rotates keys — but at most once per KEY_REFETCH_MIN_GAP_MS:
 * the kid comes from an unverified header, so without the gap every request
 * carrying a made-up kid would cost a fetch from Google.
 */
export function shouldRefetchKeys(
  now: number,
  cacheExpiry: number,
  kidKnown: boolean,
  lastFetchAt: number,
): boolean {
  if (now > cacheExpiry) return true
  if (kidKnown) return false
  return now - lastFetchAt >= KEY_REFETCH_MIN_GAP_MS
}

/**
 * The token from the body if it carries one, else the X-Firebase-Token
 * header. An empty form part counts as absent, so it cannot mask a header.
 */
export function pickIdToken(formToken: string | null, headerToken: string | null): string | null {
  return formToken || headerToken || null
}

/**
 * Per-user scan limits (task 222, A3): a free sign-up could otherwise call the OCR Space without end (cost, and a
 * busy Space for every other user). Windows stay under an hour: the hourly sweep deletes older buckets.
 */
export const OCR_LIMITS: ReadonlyArray<{ fn: string; limit: number; windowS: number }> = [
  { fn: 'ocr-proxy-10m', limit: 10, windowS: 600 },
  { fn: 'ocr-proxy-1h', limit: 30, windowS: 3600 },
]

/**
 * True while the user is under every limit. `count` bumps one bucket and returns its new count, or null when the
 * limiter itself failed: that counts as allowed (fail open, like the other functions; it is cost protection,
 * not the access check, which the ID token already did).
 */
export async function underOcrLimits(count: (fn: string, windowS: number) => Promise<number | null>): Promise<boolean> {
  for (const l of OCR_LIMITS) {
    const n = await count(l.fn, l.windowS)
    if (typeof n === 'number' && n > l.limit) return false
  }
  return true
}
