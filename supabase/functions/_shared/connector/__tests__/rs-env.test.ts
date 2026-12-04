/** Task 220: staging and production read separate secrets from one Supabase project (CONTRACT, Staging). */
import { readFileSync } from 'fs';
import { join } from 'path';
import { cenv, envVarName, STAGE } from '../env.ts';

const realDeno = (globalThis as any).Deno;
afterEach(() => { (globalThis as any).Deno = realDeno; });
const setEnv = (vars: Record<string, string>) => { (globalThis as any).Deno = { env: { get: (n: string) => vars[n] } }; };

it('the committed source is production', () => expect(STAGE).toBe('production'));

it('the STAGE line is exactly what connector-staging.yml rewrites', () => {
  const src = readFileSync(join(__dirname, '../env.ts'), 'utf8');
  expect(src.match(/^export const STAGE = 'production' as 'production' \| 'staging'$/m)).not.toBeNull();
});

it('production and staging names', () => {
  expect(envVarName('ISSUER', 'production')).toBe('CONNECTOR_ISSUER');
  expect(envVarName('ISSUER', 'staging')).toBe('CONNECTOR_STAGING_ISSUER');
});

it('staging never falls back to the production secret, nor the other way round', () => {
  setEnv({ CONNECTOR_TOKEN_PEPPER: 'prod' });
  expect(cenv('TOKEN_PEPPER', 'staging')).toBe('');
  expect(cenv('TOKEN_PEPPER', 'production')).toBe('prod');
  setEnv({ CONNECTOR_STAGING_TOKEN_PEPPER: 'stg' });
  expect(cenv('TOKEN_PEPPER', 'production')).toBe('');
  expect(cenv('TOKEN_PEPPER', 'staging')).toBe('stg');
});

it('unknown names (e.g. the full-power key) are refused (OPS-T10c)', () => {
  setEnv({ FIREBASE_SERVICE_ACCOUNT: 'x' });
  expect(() => cenv('SERVICE_ACCOUNT' as any)).toThrow();
  expect(() => cenv('../FIREBASE_SERVICE_ACCOUNT' as any)).toThrow();
});

it('no Deno (node) → empty', () => {
  (globalThis as any).Deno = undefined;
  expect(cenv('ISSUER')).toBe('');
});
