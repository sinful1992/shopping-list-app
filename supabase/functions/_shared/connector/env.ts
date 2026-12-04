// Connector settings (task 220, CONTRACT "Staging and release"). Supabase secrets are project-wide and staging
// runs in the real project, so every connector setting goes through cenv():
//   production: CONNECTOR_<NAME>        staging: CONNECTOR_STAGING_<NAME>
// connector-staging.yml rewrites the STAGE line below to 'staging' in the staging copies only (and fails if
// the line is missing). Shared by both stages: CONNECTOR_DB_SERVICE_ACCOUNT, FIREBASE_DATABASE_URL (db.ts).
export const STAGE = 'production' as 'production' | 'staging'

export type SettingName = 'SIGNING_JWK' | 'TOKEN_PEPPER' | 'ISSUER' | 'MCP_URL' | 'CONSENT_ORIGINS' | 'CLIENTS'
const NAMES: readonly string[] = ['SIGNING_JWK', 'TOKEN_PEPPER', 'ISSUER', 'MCP_URL', 'CONSENT_ORIGINS', 'CLIENTS']

export function envVarName(name: SettingName, stage: 'production' | 'staging' = STAGE): string {
  if (!NAMES.includes(name)) throw new Error('unknown connector setting')
  return stage === 'staging' ? `CONNECTOR_STAGING_${name}` : `CONNECTOR_${name}`
}

/** The setting for this stage, '' when unset. Never falls back to the other stage's value. */
export function cenv(name: SettingName, stage: 'production' | 'staging' = STAGE): string {
  const d = (globalThis as { Deno?: { env: { get(n: string): string | undefined } } }).Deno
  return d?.env.get(envVarName(name, stage)) || ''
}
