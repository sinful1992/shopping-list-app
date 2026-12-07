/** Task 241: the sign-out reset registry. */
import { onLocalSessionCleared, runLocalSessionResets } from '../sessionReset';

describe('sessionReset', () => {
  it('runs every registered reset, sync and async', async () => {
    const calls: string[] = [];
    const off1 = onLocalSessionCleared(() => { calls.push('a'); });
    const off2 = onLocalSessionCleared(async () => { calls.push('b'); });
    await runLocalSessionResets();
    expect(calls.sort()).toEqual(['a', 'b']);
    off1(); off2();
  });

  it('a reset that throws or rejects does not stop the others or reject', async () => {
    const ok = jest.fn();
    const offs = [
      onLocalSessionCleared(() => { throw new Error('sync'); }),
      onLocalSessionCleared(() => Promise.reject(new Error('async'))),
      onLocalSessionCleared(ok),
    ];
    await expect(runLocalSessionResets()).resolves.toBeUndefined();
    expect(ok).toHaveBeenCalledTimes(1);
    offs.forEach(off => off());
  });

  it('unsubscribe removes a reset; the same function registers once', async () => {
    const r = jest.fn();
    onLocalSessionCleared(r);
    const off = onLocalSessionCleared(r);
    await runLocalSessionResets();
    expect(r).toHaveBeenCalledTimes(1);
    off();
    await runLocalSessionResets();
    expect(r).toHaveBeenCalledTimes(1);
  });

  it('nothing registered: resolves', async () => {
    await expect(runLocalSessionResets()).resolves.toBeUndefined();
  });
});
