/** In-memory stand-in for db.ts's Db, shared by the rs-* tests (a .test file so jest keeps it; one self-test). */
import type { Db } from '../db.ts';
import { DbError } from '../db.ts';

// ---- in-memory Db -------------------------------------------------------------------------------------

export type Tree = Record<string, any>;
export class MemDb implements Db {
  calls: Array<{ op: string; path: string }> = [];
  constructor(public tree: Tree, private deny: (path: string) => boolean = () => false) {}
  private walk(path: string, create = false): { parent: Tree | null; key: string } {
    const segs = path.split('/');
    let node: any = this.tree;
    for (const s of segs.slice(0, -1)) {
      if (node[s] === undefined || node[s] === null || typeof node[s] !== 'object') { if (!create) return { parent: null, key: '' }; node[s] = {}; }
      node = node[s];
    }
    return { parent: node, key: segs[segs.length - 1] };
  }
  private read(path: string): any {
    const { parent, key } = this.walk(path);
    const v = parent ? parent[key] : undefined;
    return v === undefined ? null : JSON.parse(JSON.stringify(v));
  }
  private write(path: string, v: unknown) {
    if (v === null) { const { parent, key } = this.walk(path); if (parent) delete parent[key]; return; }
    const { parent, key } = this.walk(path, true);
    parent![key] = JSON.parse(JSON.stringify(v));
  }
  private guard(op: string, path: string) {
    this.calls.push({ op, path });
    if (this.deny(path)) throw new DbError('denied', 'the database rules refused this');
  }
  async get<T>(path: string, query?: Record<string, string>): Promise<T | null> {
    this.guard('get', path);
    let v = this.read(path);
    if (v && query?.equalTo !== undefined) {
      const want = JSON.parse(query.equalTo);
      const field = JSON.parse(query.orderBy);
      v = Object.fromEntries(Object.entries(v).filter(([, x]: any) => x && x[field] === want));
    }
    if (v && query?.shallow) v = Object.fromEntries(Object.keys(v).map(k => [k, true]));
    return v;
  }
  async getWithEtag<T>(path: string) { const value = await this.get<T>(path); return { value, etag: this.etagOf(path) }; }
  /** ETag = JSON of the value; a stale if-match → 'conflict', like RTDB's 412. */
  etagOf(path: string) { return JSON.stringify(this.read(path)); }
  async put(path: string, value: unknown, ifMatch?: string) {
    this.guard('put', path);
    if (ifMatch !== undefined && ifMatch !== this.etagOf(path)) return 'conflict' as const;
    this.write(path, value); return 'ok' as const;
  }
  async patch(path: string, value: Record<string, unknown>) {
    this.guard('patch', path);
    for (const [k, v] of Object.entries(value)) this.write(`${path}/${k}`, v);
  }
  async remove(path: string) { this.guard('remove', path); this.write(path, null); return 'ok' as const; }
  n = 0;
  async push(path: string, value: unknown) {
    this.guard('push', path);
    const k = `-N${String(Date.now()).padStart(6, '0')}${String(this.n++).padStart(6, '0')}`;
    this.write(`${path}/${k}`, value);
    return k;
  }
  writes() { return this.calls.filter(c => c.op !== 'get' && !c.path.startsWith('connector/audit/')); }
}


it('MemDb: put with a stale if-match is a conflict', async () => {
  const m = new MemDb({});
  await m.put('a/b', 1);
  const { etag } = await m.getWithEtag('a/b');
  await m.put('a/b', 2);
  expect(await m.put('a/b', 3, etag)).toBe('conflict');
  expect(await m.get('a/b')).toBe(2);
});
