/**
 * Sign-out hooks for module-level caches that hold the old account's data.
 *
 * AuthenticationModule.clearLocalSession runs every registered reset after it
 * wipes the local database. Services register themselves when they load, so
 * the auth module does not import them (and their dependency chains). A
 * service that never loaded has nothing in memory to reset.
 */

type Reset = () => Promise<void> | void;

const resets = new Set<Reset>();

export function onLocalSessionCleared(reset: Reset): () => void {
  resets.add(reset);
  return () => { resets.delete(reset); };
}

/** Runs every registered reset; one that throws never stops the others or sign-out. */
export async function runLocalSessionResets(): Promise<void> {
  await Promise.all(
    [...resets].map(async reset => {
      try {
        await reset();
      } catch {
        // Best effort: sign-out must not fail on a cache.
      }
    }),
  );
}
