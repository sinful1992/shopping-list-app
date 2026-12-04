/**
 * Task 220: the connector's shared code has one source each (mcp/src/shapes.ts, _shared/connector/), copied by
 * scripts/sync-connector.mjs. This fails when a copy drifts, so CI catches an edit made in the wrong place.
 */
import { execFileSync } from 'child_process';
import { join } from 'path';

const root = join(__dirname, '../../../../..');

it('scripts/sync-connector.mjs --check: every generated copy is up to date', () => {
  expect(() => execFileSync(process.execPath, [join(root, 'scripts/sync-connector.mjs'), '--check'], { cwd: root, stdio: 'pipe' }))
    .not.toThrow();
});
