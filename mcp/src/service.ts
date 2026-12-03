import { ToolError } from './errors';
import { FirebaseClient } from './firebase';
import * as shapes from './shapes';

export const MAX_ITEMS_PER_CALL = 200;
export const MAX_NAME = 100;
export const MAX_ITEM_NAME = 200;
export const MAX_TEXT = 100_000;

type Db = Pick<FirebaseClient, 'get' | 'patch' | 'getUid'>;

interface RawList { id?: string; name?: unknown; status?: unknown; createdAt?: unknown; createdBy?: unknown; archived?: unknown }
interface RawItem { id?: string; name?: unknown; quantity?: unknown; unitQty?: unknown; checked?: unknown;
  category?: unknown; price?: unknown; sortOrder?: unknown; measurementValue?: unknown; measurementUnit?: unknown;
  listId?: unknown }

/** Lists written before status existed have none; the app treats them as active. */
const statusOf = (l: RawList) => (typeof l.status === 'string' && l.status ? l.status : 'active');

const norm = (s: unknown) => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

/** A line with no item marker whose letters are all capitals is a section heading ("MEAT", "FRUIT & VEG"). */
export function isSectionHeading(line: string): boolean {
  const t = line.trim();
  if (!t || t.includes('[') || t.includes('£')) return false;
  const letters = t.replace(/\(.*?\)/g, '').replace(/[^A-Za-z]/g, '');
  return letters.length >= 3 && letters === letters.toUpperCase();
}

export class ShoppingService {
  private ctx: { uid: string; groupId: string } | null = null;

  constructor(private readonly db: Db, private readonly now: () => number = Date.now) {}

  /** The bot's own family group, from users/<uid>/familyGroupId. There is deliberately no way to pass one in. */
  async context(): Promise<{ uid: string; groupId: string }> {
    if (this.ctx) return this.ctx;
    const uid = await this.db.getUid();
    const groupId = await this.db.get(['users', uid, 'familyGroupId']);
    if (typeof groupId !== 'string' || !groupId) {
      throw new ToolError('not_a_member', 'the Claude account is not in a family group yet (send a join request and approve it in the app)');
    }
    this.ctx = { uid, groupId };
    return this.ctx;
  }

  private async rawLists(groupId: string): Promise<Array<RawList & { id: string }>> {
    const data = (await this.db.get(['familyGroups', groupId, 'lists'])) || {};
    if (typeof data !== 'object') return [];
    return Object.entries(data as Record<string, RawList>)
      .filter(([, v]) => v && typeof v === 'object')
      .map(([id, v]) => ({ ...v, id }));
  }

  private async rawItems(groupId: string, listId: string): Promise<Array<RawItem & { id: string }>> {
    const q = `&orderBy=${encodeURIComponent('"listId"')}&equalTo=${encodeURIComponent(JSON.stringify(listId))}`;
    const data = (await this.db.get(['familyGroups', groupId, 'items'], q)) || {};
    if (typeof data !== 'object') return [];
    return Object.entries(data as Record<string, RawItem>)
      .filter(([, v]) => v && typeof v === 'object' && v.listId === listId)
      .map(([id, v]) => ({ ...v, id }));
  }

  /** By id first, then exact name (case/space-insensitive) among lists that are not deleted. */
  private resolve(ref: string, lists: Array<RawList & { id: string }>): RawList & { id: string } {
    const r = String(ref ?? '').trim();
    if (!r) throw new ToolError('invalid_input', 'list is required (an id or the exact name)');
    const live = lists.filter((l) => statusOf(l) !== 'deleted');
    const byId = live.find((l) => l.id === r);
    if (byId) return byId;
    const byName = live.filter((l) => norm(l.name) === norm(r));
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) {
      const active = byName.filter((l) => statusOf(l) === 'active');
      if (active.length === 1) return active[0];
      throw new ToolError('invalid_input', `more than one list is called "${r}"; pass its id`,
        { candidates: byName.map((l) => ({ id: l.id, status: statusOf(l), createdAt: l.createdAt })) });
    }
    throw new ToolError('not_found', `no list "${r}" in this family`);
  }

  async listLists(opts: { include_archived?: boolean; include_completed?: boolean } = {}) {
    const { groupId } = await this.context();
    let groupName: string | null = null;
    try {
      const n = await this.db.get(['familyGroups', groupId, 'name']);
      groupName = typeof n === 'string' ? n : null;
    } catch {
      groupName = null;
    }
    const lists = (await this.rawLists(groupId))
      .filter((l) => statusOf(l) !== 'deleted')
      .filter((l) => opts.include_completed || statusOf(l) !== 'completed')
      .filter((l) => opts.include_archived || l.archived !== true)
      .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
    const out = await Promise.all(lists.map(async (l) => {
      const items = statusOf(l) === 'active' ? await this.rawItems(groupId, l.id) : null;
      return {
        id: l.id, name: String(l.name ?? ''), status: statusOf(l),
        createdAt: Number(l.createdAt) || null, createdBy: typeof l.createdBy === 'string' ? l.createdBy : null,
        itemCount: items ? items.length : null,
        uncheckedCount: items ? items.filter((i) => i.checked !== true).length : null,
      };
    }));
    return { group: { id: groupId, name: groupName }, lists: out };
  }

  async getList(ref: string) {
    const { groupId } = await this.context();
    const list = this.resolve(ref, await this.rawLists(groupId));
    const items = (await this.rawItems(groupId, list.id))
      .sort((a, b) => (Number(a.sortOrder ?? Infinity) - Number(b.sortOrder ?? Infinity)) || String(a.name).localeCompare(String(b.name)))
      .map((i) => ({
        id: i.id, name: String(i.name ?? ''),
        quantity: typeof i.unitQty === 'number' ? i.unitQty : (i.quantity ?? null),
        size: typeof i.measurementValue === 'number' && typeof i.measurementUnit === 'string' ? `${i.measurementValue}${i.measurementUnit}` : null,
        checked: i.checked === true, category: typeof i.category === 'string' ? i.category : null,
        price: typeof i.price === 'number' ? i.price : null,
      }));
    return { list: { id: list.id, name: String(list.name ?? ''), status: statusOf(list) }, items };
  }

  async createList(name: string) {
    const clean = String(name ?? '').trim().replace(/\s+/g, ' ');
    if (!clean || clean.length > MAX_NAME) throw new ToolError('invalid_input', `name must be 1-${MAX_NAME} characters`);
    const { uid, groupId } = await this.context();
    const clash = (await this.rawLists(groupId)).find((l) => statusOf(l) === 'active' && norm(l.name) === norm(clean));
    if (clash) throw new ToolError('invalid_input', `an active list is already called "${clean}"`, { id: clash.id });
    const list = shapes.buildList(clean, uid, groupId, this.now());
    await this.db.patch(['familyGroups', groupId], { [`lists/${list.id}`]: list });
    return { list: { id: list.id, name: list.name } };
  }

  async addItems(ref: string, inputs: shapes.ItemInput[]) {
    if (!Array.isArray(inputs) || inputs.length === 0) throw new ToolError('invalid_input', 'items must be a non-empty array');
    if (inputs.length > MAX_ITEMS_PER_CALL) throw new ToolError('invalid_input', `at most ${MAX_ITEMS_PER_CALL} items per call`);
    const { uid, groupId } = await this.context();
    const list = this.resolve(ref, await this.rawLists(groupId));
    if (statusOf(list) !== 'active') throw new ToolError('invalid_input', `list "${String(list.name)}" is ${statusOf(list)}; add to an active list`);
    const existing = await this.rawItems(groupId, list.id);
    const seen = new Set(existing.filter((i) => i.checked !== true).map((i) => norm(i.name)));
    let sort = existing.reduce((m, i) => (typeof i.sortOrder === 'number' && i.sortOrder > m ? i.sortOrder : m), -1) + 1;
    const now = this.now();
    const skipped: Array<{ name: string; reason: string }> = [];
    const built: shapes.FbItem[] = [];
    for (const input of inputs) {
      const rawName = typeof input?.name === 'string' ? input.name.trim().replace(/\s+/g, ' ') : '';
      if (!rawName) { skipped.push({ name: String(input?.name ?? ''), reason: 'empty name' }); continue; }
      if (rawName.length > MAX_ITEM_NAME) { skipped.push({ name: rawName.slice(0, 60) + '…', reason: `name over ${MAX_ITEM_NAME} characters` }); continue; }
      const item = shapes.buildItem({ ...input, name: rawName }, list.id, uid, sort, now);
      const key = norm(item.name);
      if (seen.has(key) || seen.has(norm(rawName))) { skipped.push({ name: item.name, reason: 'duplicate' }); continue; }
      seen.add(key);
      seen.add(norm(rawName));
      built.push(item);
      sort++;
    }
    if (built.length) {
      const patch: Record<string, unknown> = {};
      for (const it of built) patch[`items/${it.id}`] = it;
      await this.db.patch(['familyGroups', groupId], patch);
    }
    return {
      list: { id: list.id, name: String(list.name ?? '') },
      added: built.length, skipped,
      items: built.map((i) => ({ id: i.id, name: i.name, quantity: i.unitQty ?? i.quantity, category: i.category })),
    };
  }

  /** Lines in the task 218 shopping-list format; section headings set the category of the lines under them. */
  parseText(text: string): { items: shapes.ItemInput[]; unparsed: string[] } {
    if (typeof text !== 'string' || !text.trim()) throw new ToolError('invalid_input', 'text is empty');
    if (text.length > MAX_TEXT) throw new ToolError('invalid_input', `text over ${MAX_TEXT} characters`);
    let section: string | null = null;
    const items: shapes.ItemInput[] = [];
    const unparsed: string[] = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const item = shapes.parseShoppingLine(line, section);
      if (item) { items.push(item); continue; }
      if (isSectionHeading(line)) { section = line.trim(); continue; }
      if (/^\s*\[/.test(line)) unparsed.push(line.trim().slice(0, 120));
    }
    return { items, unparsed };
  }

  async addShoppingText(ref: string, text: string) {
    const { items, unparsed } = this.parseText(text);
    if (!items.length) throw new ToolError('invalid_input', 'no item lines found (expected lines like "[ ] 2 x Tesco Leeks Loose  £1.38")', { unparsed });
    const res = await this.addItems(ref, items);
    return { ...res, skipped: [...res.skipped, ...unparsed.map((name) => ({ name, reason: 'could not parse' }))] };
  }

  async deleteList(ref: string) {
    const { uid, groupId } = await this.context();
    const list = this.resolve(ref, await this.rawLists(groupId));
    if (list.createdBy !== uid) {
      throw new ToolError('not_created_by_bot', `"${String(list.name)}" was not made by the Claude account, so it will not delete it`);
    }
    await this.db.patch(['familyGroups', groupId], shapes.deleteListPatch({ ...list } as Record<string, unknown>, uid, this.now()));
    return { deleted: list.id, name: String(list.name ?? '') };
  }
}
