// The Worker entry: the Astro adapter's server exports only `fetch`, and the
// ledger's retry cron needs a `scheduled` handler on the same module.

import { runLedgerTick } from './ledger.ts';
import type { LedgerEnv, SiteForms } from './ledger.ts';

/** `server` is the default export of `@astrojs/cloudflare/entrypoints/server`. */
export function createWorker<Fetch>(server: { fetch: Fetch }, site: SiteForms) {
  return {
    fetch: server.fetch,
    async scheduled(
      _controller: unknown,
      env: LedgerEnv,
      ctx: { waitUntil(promise: Promise<unknown>): void },
    ): Promise<void> {
      ctx.waitUntil(runLedgerTick(env, site));
    },
  };
}
