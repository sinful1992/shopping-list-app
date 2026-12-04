#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config';
import { FetchFn, FirebaseClient } from './firebase';
import { buildServer, ServiceOrProblem } from './server';
import { ShoppingService } from './service';

export function makeService(env: NodeJS.ProcessEnv = process.env, fetchFn: FetchFn = fetch as unknown as FetchFn): ServiceOrProblem {
  const cfg = loadConfig(env);
  if (!cfg.ok) {
    const parts = [cfg.problem, cfg.missing.length ? `missing ${cfg.missing.join(', ')}` : ''].filter(Boolean);
    return { problem: `shopping-mcp config: ${parts.join('; ')}` };
  }
  return new ShoppingService(new FirebaseClient(cfg.config, fetchFn));
}

/* istanbul ignore next -- process entry point */
if (require.main === module) {
  const service = makeService();
  const server = buildServer(() => service);
  server.connect(new StdioServerTransport()).catch((e) => {
    process.stderr.write(`shopping-mcp failed to start: ${(e as Error).message}\n`);
    process.exit(1);
  });
}
