import { defaultEnvPath, loadConfig, parseEnvFile } from '../config';

const FULL = 'FIREBASE_API_KEY=k\nFIREBASE_DB_URL=https://x.firebasedatabase.app\nSHOPPING_BOT_EMAIL=b@e.com\nSHOPPING_BOT_PASSWORD=s3cret-value\n';

describe('parseEnvFile', () => {
  it('reads KEY=VALUE, skips comments, blanks and lines without =', () => {
    expect(parseEnvFile('# c\n\nA=1\nnot a line\n=nokey\nB = two words \n')).toEqual({ A: '1', B: 'two words' });
  });
  it('strips matching quotes and export, keeps = inside values, handles CRLF', () => {
    expect(parseEnvFile('export A="x=y"\r\nB=\'q\'\r\nC="unbalanced\r\n')).toEqual({ A: 'x=y', B: 'q', C: '"unbalanced' });
  });
});

describe('defaultEnvPath', () => {
  it('uses SHOPPING_MCP_ENV when set, else ~/.config/shopping-mcp/env', () => {
    expect(defaultEnvPath({ SHOPPING_MCP_ENV: '/tmp/e' })).toBe('/tmp/e');
    expect(defaultEnvPath({})).toMatch(/\.config[\\/]shopping-mcp[\\/]env$/);
  });
});

describe('loadConfig', () => {
  it('loads every value from the file and drops a trailing slash on the DB URL', () => {
    const r = loadConfig({ SHOPPING_MCP_ENV: '/e' }, () => FULL.replace('app\n', 'app/\n'));
    expect(r).toEqual({ ok: true, config: { apiKey: 'k', dbUrl: 'https://x.firebasedatabase.app', email: 'b@e.com', password: 's3cret-value' } });
  });
  it('process env wins over the file', () => {
    const r = loadConfig({ SHOPPING_MCP_ENV: '/e', SHOPPING_BOT_EMAIL: 'other@e.com' }, () => FULL);
    expect(r.ok && r.config.email).toBe('other@e.com');
  });
  it('blank env values do not override the file', () => {
    const r = loadConfig({ SHOPPING_MCP_ENV: '/e', SHOPPING_BOT_EMAIL: '  ' }, () => FULL);
    expect(r.ok && r.config.email).toBe('b@e.com');
  });
  it('names what is missing, never a value', () => {
    const r = loadConfig({ SHOPPING_MCP_ENV: '/e' }, () => 'FIREBASE_API_KEY=k\nSHOPPING_BOT_PASSWORD=s3cret-value\n');
    expect(r).toEqual({ ok: false, missing: ['FIREBASE_DB_URL', 'SHOPPING_BOT_EMAIL'], problem: undefined });
    expect(JSON.stringify(r)).not.toContain('s3cret');
  });
  it('an unreadable file is reported by its error code', () => {
    const r = loadConfig({ SHOPPING_MCP_ENV: '/nope' }, () => { const e: any = new Error('x'); e.code = 'EACCES'; throw e; });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.problem).toBe('cannot read /nope (EACCES)');
    expect(!r.ok && r.missing).toHaveLength(4);
  });
  it('an unreadable file without a code still reports', () => {
    const r = loadConfig({ SHOPPING_MCP_ENV: '/nope' }, () => { throw new Error('x'); });
    expect(!r.ok && r.problem).toBe('cannot read /nope (error)');
  });
  it('env alone is enough when there is no file', () => {
    const r = loadConfig({ SHOPPING_MCP_ENV: '/nope', FIREBASE_API_KEY: 'k', FIREBASE_DB_URL: 'https://h', SHOPPING_BOT_EMAIL: 'e', SHOPPING_BOT_PASSWORD: 'p' },
      () => { throw new Error('ENOENT'); });
    expect(r.ok).toBe(true);
  });
  it.each(['http://x.app', 'https://x.app/path', 'x.app', 'https://x app'])('refuses a DB URL like %s', (url) => {
    const r = loadConfig({ SHOPPING_MCP_ENV: '/e', FIREBASE_DB_URL: url }, () => FULL);
    expect(r).toEqual({ ok: false, missing: [], problem: 'FIREBASE_DB_URL must be https://<host> with no path' });
  });
});
