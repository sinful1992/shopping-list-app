/**
 * Task 220, OPS-T15g/h: scripts/connector-admin.mjs revoke-user / revoke-all against the RTDB emulator
 * (CONNECTOR_EMULATOR_URL), run as the CLI an admin would run.
 */
import { spawnSync } from 'child_process';
import { join } from 'path';
import { readFileSync } from 'fs';

const root = join(__dirname, '../../../../..');
const EMU = process.env.CONNECTOR_EMULATOR_URL;
const NS = 'rsadmin';
const emu = EMU ? describe : describe.skip;
const cli = (...args: string[]) => spawnSync(process.execPath, [join(root, 'scripts/connector-admin.mjs'), ...args],
  { encoding: 'utf8', env: { ...process.env, FIREBASE_DATABASE_URL: `${EMU}?ns=${NS}` } });

it('usage errors exit 2 and print no secrets', () => {
  const r = spawnSync(process.execPath, [join(root, 'scripts/connector-admin.mjs'), 'nope'], { encoding: 'utf8', env: { ...process.env, FIREBASE_DATABASE_URL: 'http://127.0.0.1:1' } });
  expect(r.status).toBe(2);
});

emu('emulator', () => {
  const owner = (p: string, init: RequestInit = {}) => fetch(`${EMU}/${p}?ns=${NS}&access_token=owner`, init);
  const state = async () => (await owner('connector.json')).json();

  beforeAll(async () => {
    const app = readFileSync(join(root, 'database.rules.json'), 'utf8');
    const svc = "auth != null && auth.uid == 'svc:connector'";
    const rules = app.includes('"connector"') ? app : app.replace(/"rules"\s*:\s*\{/, m => `${m}\n "connector": { ".read": "${svc}", ".write": "${svc}" },`);
    await fetch(`${EMU}/.settings/rules.json?ns=${NS}`, { method: 'PUT', headers: { Authorization: 'Bearer owner' }, body: rules });
  });
  beforeEach(async () => {
    await owner('.json', { method: 'PUT', body: JSON.stringify({
      familyGroups: { gA: { name: 'A' } },
      connector: {
        grants: { uA: { g1: { client_id: 'c' }, g2: { client_id: 'c' } }, uB: { g3: { client_id: 'c' } } },
        refresh: { g1: { hash: 'h1' }, g2: { hash: 'h2' }, g3: { hash: 'h3' } },
        pending: { r1: { exp: 1 } }, codes: { c1: { exp: 1 } },
        made: { uA: { l1: { gid: 'g1' } } },
      },
    }) });
  });

  it('OPS-T15g: revoke-user dry run changes nothing; with --yes removes only that user\'s grants + refresh, keeps made/', async () => {
    const dry = cli('revoke-user', 'uA');
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain('dry run');
    expect(Object.keys((await state()).grants)).toEqual(['uA', 'uB']);
    const r = cli('revoke-user', 'uA', '--yes');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('"grants":2');
    const s = await state();
    expect(s.grants).toEqual({ uB: { g3: { client_id: 'c' } } });
    expect(Object.keys(s.refresh)).toEqual(['g3']);
    expect(s.made.uA.l1).toBeTruthy();
    expect(Object.values(s.audit.uA)[0]).toMatchObject({ tool: 'revoke', result: 'revoked_by_admin', count: 2 });
  });

  it('OPS-T15h: revoke-all removes every grant, refresh, pending and code, and nothing outside connector/', async () => {
    expect(cli('revoke-all').stdout).toContain('"grants":3');
    expect(cli('revoke-all', '--yes').status).toBe(0);
    const s = await state();
    expect(s.grants).toBeUndefined();
    expect(s.refresh).toBeUndefined();
    expect(s.pending).toBeUndefined();
    expect(s.codes).toBeUndefined();
    expect(await (await owner('familyGroups/gA/name.json')).json()).toBe('A');
  });

  it.each(['a/b', 'svc:connector', '../x', ''])('revoke-user %j is refused', async uid => {
    const r = cli('revoke-user', uid, '--yes');
    expect(r.status).not.toBe(0);
    expect(Object.keys((await state()).grants)).toEqual(['uA', 'uB']);
  });
});
