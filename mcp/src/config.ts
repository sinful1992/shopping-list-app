import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface Config {
  apiKey: string;
  dbUrl: string;
  email: string;
  password: string;
}

export const REQUIRED = ['FIREBASE_API_KEY', 'FIREBASE_DB_URL', 'SHOPPING_BOT_EMAIL', 'SHOPPING_BOT_PASSWORD'] as const;

export type ConfigResult = { ok: true; config: Config } | { ok: false; missing: string[]; problem?: string };

export function defaultEnvPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.SHOPPING_MCP_ENV || path.join(os.homedir(), '.config', 'shopping-mcp', 'env');
}

/** KEY=VALUE lines; `#` comments and blank lines ignored; optional surrounding quotes stripped. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, '');
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && ((value[0] === '"' && value.endsWith('"')) || (value[0] === "'" && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/**
 * Values in the process environment win over the file, so a test or a one-off run can override one.
 * Never returns or logs a secret value in the failure branch: only the names of what is missing.
 */
export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  readFile: (p: string) => string = (p) => fs.readFileSync(p, 'utf8'),
): ConfigResult {
  const file = defaultEnvPath(env);
  let fromFile: Record<string, string> = {};
  let problem: string | undefined;
  try {
    fromFile = parseEnvFile(readFile(file));
  } catch (e) {
    problem = `cannot read ${file} (${(e as NodeJS.ErrnoException).code || 'error'})`;
  }
  const get = (k: string) => (env[k] && env[k]!.trim()) || fromFile[k] || '';
  const missing = REQUIRED.filter((k) => !get(k));
  if (missing.length) return { ok: false, missing, problem };
  const dbUrl = get('FIREBASE_DB_URL').replace(/\/+$/, '');
  if (!/^https:\/\/[^/\s]+$/.test(dbUrl)) {
    return { ok: false, missing: [], problem: 'FIREBASE_DB_URL must be https://<host> with no path' };
  }
  return {
    ok: true,
    config: {
      apiKey: get('FIREBASE_API_KEY'),
      dbUrl,
      email: get('SHOPPING_BOT_EMAIL'),
      password: get('SHOPPING_BOT_PASSWORD'),
    },
  };
}
