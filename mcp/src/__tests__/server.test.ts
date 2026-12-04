import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ToolError } from '../errors';
import { ShapeError } from '../shapes';
import { FirebaseClient } from '../firebase';
import { makeService } from '../index';
import { buildServer, fail, ServiceOrProblem } from '../server';
import { ShoppingService } from '../service';
import { CONFIG, FakeFirebase, familyTree } from './fakeFirebase';

async function connect(get: () => ServiceOrProblem) {
  const server = buildServer(get);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    return { isError: r.isError === true, body: JSON.parse(r.content[0].text) };
  };
  return { client, call };
}

function live() {
  const fake = new FakeFirebase({ tree: familyTree() });
  const svc = new ShoppingService(new FirebaseClient(CONFIG, fake.fetch), () => 7000);
  return { fake, svc };
}

describe('MCP server end to end (client → server → fake Firebase)', () => {
  it('lists the six tools with read-only hints on the readers', async () => {
    const { client } = await connect(() => live().svc);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['list_lists', 'get_list', 'create_list', 'add_items', 'add_shopping_text', 'delete_list']);
    const ro = Object.fromEntries(tools.map((t) => [t.name, t.annotations?.readOnlyHint]));
    expect(ro).toEqual({ list_lists: true, get_list: true, create_list: false, add_items: false, add_shopping_text: false, delete_list: false });
    expect(tools.find((t) => t.name === 'delete_list')!.annotations!.destructiveHint).toBe(true);
  });

  it('throwaway flow: create, add, read, delete', async () => {
    const { svc, fake } = live();
    const { call } = await connect(() => svc);
    const c = await call('create_list', { name: 'Claude test — delete me' });
    expect(c.isError).toBe(false);
    const id = c.body.list.id;
    const a = await call('add_items', { list: id, items: [{ name: 'Milk', quantity: 2 }, { name: 'Bread', quantity: '1', note: 'wholemeal' }] });
    expect(a.body.added).toBe(2);
    const g = await call('get_list', { list: 'claude test — delete me' });
    expect(g.body.items).toHaveLength(2);
    const l = await call('list_lists');
    expect(l.body.lists.map((x: any) => x.name)).toContain('Claude test — delete me');
    const d = await call('delete_list', { list: id });
    expect(d.body).toEqual({ deleted: id, name: 'Claude test — delete me' });
    expect(fake.tree.familyGroups.G1.lists[id].status).toBe('deleted');
  });

  it('add_shopping_text through the protocol', async () => {
    const { svc } = live();
    const { call } = await connect(() => svc);
    const r = await call('add_shopping_text', { list: 'L1', text: 'MEAT\n[ ] 2 x Tesco Beef 500g  £7.00\n' });
    expect(r.body.added).toBe(1);
  });

  it('tool errors come back as isError with a code', async () => {
    const { svc } = live();
    const { call } = await connect(() => svc);
    expect(await call('delete_list', { list: 'Weekly shop' })).toMatchObject({ isError: true, body: { error: 'not_created_by_bot' } });
    expect(await call('get_list', { list: 'nope' })).toMatchObject({ isError: true, body: { error: 'not_found' } });
    const amb = await call('create_list', { name: 'weekly shop' });
    expect(amb).toMatchObject({ isError: true, body: { error: 'invalid_input', details: { id: 'L1' } } });
  });

  it('schema validation refuses bad input before the service runs', async () => {
    const { svc, fake } = live();
    const { call, client } = await connect(() => svc);
    const n = fake.calls.length;
    const r: any = await client.callTool({ name: 'add_items', arguments: { list: 'L1', items: [] } });
    expect(r.isError).toBe(true);
    const r2: any = await client.callTool({ name: 'create_list', arguments: { name: 'x'.repeat(101) } });
    expect(r2.isError).toBe(true);
    const r3: any = await client.callTool({ name: 'add_items', arguments: { list: 'L1', items: [{ quantity: 2 }] } });
    expect(r3.isError).toBe(true);
    expect(fake.calls.length).toBe(n);
    void call;
  });

  it('a config problem reports not_signed_in on every tool, without secrets', async () => {
    const svc = makeService({ SHOPPING_MCP_ENV: '/definitely/missing', SHOPPING_BOT_PASSWORD: 'hunter2' });
    const { call } = await connect(() => svc);
    for (const name of ['list_lists', 'create_list']) {
      const r = await call(name, name === 'create_list' ? { name: 'x' } : {});
      expect(r.isError).toBe(true);
      expect(r.body.error).toBe('not_signed_in');
      expect(r.body.message).toContain('missing FIREBASE_API_KEY, FIREBASE_DB_URL, SHOPPING_BOT_EMAIL');
      expect(JSON.stringify(r.body)).not.toContain('hunter2');
    }
  });
});

describe('makeService', () => {
  it('builds a ShoppingService from a complete env', () => {
    const s = makeService({ SHOPPING_MCP_ENV: '/missing', FIREBASE_API_KEY: 'k', FIREBASE_DB_URL: 'https://h', SHOPPING_BOT_EMAIL: 'e', SHOPPING_BOT_PASSWORD: 'p' });
    expect(s).toBeInstanceOf(ShoppingService);
  });
  it('a bad DB URL is a problem, not a crash', () => {
    const s = makeService({ SHOPPING_MCP_ENV: '/missing', FIREBASE_API_KEY: 'k', FIREBASE_DB_URL: 'http://h', SHOPPING_BOT_EMAIL: 'e', SHOPPING_BOT_PASSWORD: 'p' });
    expect(s).toEqual({ problem: 'shopping-mcp config: FIREBASE_DB_URL must be https://<host> with no path' });
  });
});

describe('fail', () => {
  it('maps unexpected errors to firebase_error, truncated, and non-errors to a generic message', () => {
    expect(JSON.parse(fail(new Error('x'.repeat(500))).content[0].text).message).toHaveLength(200);
    expect(JSON.parse(fail('weird').content[0].text)).toEqual({ error: 'firebase_error', message: 'unexpected error' });
    expect(JSON.parse(fail(new ToolError('not_found', 'm')).content[0].text)).toEqual({ error: 'not_found', message: 'm' });
    expect(JSON.parse(fail(new ShapeError('bad')).content[0].text)).toEqual({ error: 'invalid_input', message: 'bad' });
  });
});
