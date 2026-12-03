/** Task 220: the static metadata on Firebase Hosting and its headers (DESIGN §4 table, §8). */
import { readFileSync } from 'fs';
import { join } from 'path';
import { spawnSync } from 'child_process';

const root = join(__dirname, '../../../../..');
/** Runs the script's renderTemplate in a child node (this jest can't import ESM). */
function renderTemplate(text: string, v: { project: string; issuer: string; mcpUrl: string }): string {
  const code = `import { renderTemplate } from ${JSON.stringify(join(root, 'scripts/sync-connector.mjs'))};
    let d = ''; process.stdin.on('data', c => d += c).on('end', () => {
      const { text, v } = JSON.parse(d);
      try { process.stdout.write(renderTemplate(text, v)); } catch (e) { process.stderr.write(e.message); process.exit(3); }
    });`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { input: JSON.stringify({ text, v }), encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr || `exit ${r.status}`);
  return r.stdout;
}
const loadScript = async () => ({ renderTemplate });
const fb = JSON.parse(readFileSync(join(root, 'firebase.json'), 'utf8'));
const hdr = (source: string) => Object.fromEntries((fb.hosting.headers.find((h: any) => h.source === source)?.headers ?? []).map((h: any) => [h.key, h.value]));
const V = { project: 'shop-123', issuer: 'https://shop-123.web.app', mcpUrl: 'https://cwpzfsfjrlxekghfyqub.supabase.co/functions/v1/connector-mcp' };

describe('firebase.json hosting', () => {
  it('serves hosting/ and does not ignore dotfiles (.well-known must deploy)', () => {
    expect(fb.hosting.public).toBe('hosting');
    expect(fb.hosting.ignore.some((g: string) => g === '**/.*')).toBe(false);
  });

  it.each(['/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server'])(
    '%s: application/json, CORS *, short public cache', src => {
      expect(hdr(src)).toMatchObject({ 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=300' });
    });

  it('consent page: CSP with frame-ancestors none, no inline script, HSTS, no-referrer', () => {
    const h = hdr('/connect{,/**}');
    expect(h['Content-Security-Policy']).toMatch(/frame-ancestors 'none'/);
    expect(h['Content-Security-Policy']).not.toMatch(/unsafe-inline|unsafe-eval/);
    expect(h['Content-Security-Policy']).toContain('https://__PROJECT__.firebaseapp.com');
    expect(h['Strict-Transport-Security']).toMatch(/max-age=\d{7,}/);
    expect(h['Referrer-Policy']).toBe('no-referrer');
  });
});

describe('protected resource metadata (RFC 9728)', () => {
  it('rendered: resource = the MCP URL exactly, one AS = the issuer, header bearer only, no trailing slash', async () => {
    const { renderTemplate } = await loadScript();
    const prm = JSON.parse(renderTemplate(readFileSync(join(root, 'hosting/.well-known/oauth-protected-resource'), 'utf8'), V));
    expect(prm).toEqual({
      resource: V.mcpUrl, authorization_servers: [V.issuer],
      scopes_supported: ['lists:read', 'lists:write', 'lists:delete', 'offline_access'],
      bearer_methods_supported: ['header'], resource_name: 'Shopping List',
    });
  });
});

describe('renderTemplate', () => {
  it.each([
    ['project with a dot', { ...V, project: 'a.b' }],
    ['project upper case', { ...V, project: 'Shop' }],
    ['http issuer', { ...V, issuer: 'http://shop.web.app' }],
    ['issuer trailing slash', { ...V, issuer: 'https://shop.web.app/' }],
    ['issuer with a query', { ...V, issuer: 'https://shop.web.app?x=1' }],
    ['mcp url with a quote', { ...V, mcpUrl: 'https://x.supabase.co/a"b' }],
    ['not a URL', { ...V, mcpUrl: 'nope' }],
  ])('refuses %s', async (_n, v) => {
    const { renderTemplate } = await loadScript();
    expect(() => renderTemplate('__PROJECT__ __ISSUER__ __MCP_URL__', v)).toThrow();
  });

  it('refuses a template with an unknown placeholder left', async () => {
    const { renderTemplate } = await loadScript();
    expect(() => renderTemplate('__ISSUER__ __TOKEN_URL__', V)).toThrow(/placeholder/);
  });

  it('fills firebase.json into valid JSON with the project in the CSP', async () => {
    const { renderTemplate } = await loadScript();
    const out = JSON.parse(renderTemplate(readFileSync(join(root, 'firebase.json'), 'utf8'), V));
    expect(JSON.stringify(out)).toContain('https://shop-123.firebaseapp.com');
  });
});
