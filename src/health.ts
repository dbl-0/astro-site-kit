// GET /api/health: how many submissions are stored but not delivered. Meant to
// sit behind a Cloudflare Access app that admits one probe service token.
//
//   200  the count ran: {"unsent": N, "oldest": ts|null}
//   401  no Cf-Access-Jwt-Assertion header (the request bypassed Access)
//   403  the JWT is invalid, for another app, or not a service token
//   503  HEALTH_ACCESS_AUD unset, signing keys unreachable, or a D1 error

import type { VerifiedAccess, VerifyAccess } from './access.ts';

/** The one D1 call this module makes. */
export interface D1FirstLike {
  prepare(sql: string): { first<T>(): Promise<T | null> };
}

export interface HealthEnv {
  DB?: D1FirstLike;
  /** AUD tag of the Access app in front of this route: a plain var, not a secret. */
  HEALTH_ACCESS_AUD?: string;
}

export interface LedgerHealth {
  unsent: number;
  /** `created_at` of the oldest unsent row, ISO 8601 UTC; null when unsent is 0. */
  oldest: string | null;
}

/** `bindings` is the `env` export of `cloudflare:workers`. */
export async function handleHealth(request: Request, bindings: object, verify: VerifyAccess): Promise<Response> {
  const env = bindings as HealthEnv;
  const aud = env.HEALTH_ACCESS_AUD?.trim();
  if (!aud) return json(503, { error: 'health route not configured' });

  // Header only: Access sets it on every request it forwards. The
  // CF_Authorization cookie is a browser artefact this route never needs.
  const jwt = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!jwt) return json(401, { error: 'unauthorized' });

  let verified: VerifiedAccess | null;
  try {
    verified = await verify(jwt, aud);
  } catch (err) {
    console.error('health: JWKS fetch failed', err);
    return json(503, { error: 'cannot verify access token' });
  }
  if (verified?.kind !== 'service') return json(403, { error: 'forbidden' });

  if (!env.DB) return json(503, { error: 'ledger unavailable' });
  try {
    return json(200, await ledgerHealth(env.DB));
  } catch (err) {
    console.error('health: ledger read failed', err);
    return json(503, { error: 'ledger unavailable' });
  }
}

/** Counts rows that used all their attempts too: those are the ones the cron
    will never retry. No personal data leaves here. Throws on a D1 error. */
export async function ledgerHealth(db: D1FirstLike): Promise<LedgerHealth> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS unsent, MIN(created_at) AS oldest
         FROM contact_submissions
        WHERE send_status IN ('pending', 'failed')`,
    )
    .first<{ unsent: number | null; oldest: string | null }>();
  const unsent = Number(row?.unsent ?? 0);
  if (!Number.isFinite(unsent)) throw new Error(`ledger health: bad count ${String(row?.unsent)}`);
  return { unsent, oldest: unsent > 0 && row?.oldest ? toIsoUtc(row.oldest) : null };
}

/** SQLite's `datetime('now')` is UTC with no zone marker: add the Z. Anything
    else passes through untouched rather than guessed at. */
export function toIsoUtc(sqliteTs: string): string {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/.exec(sqliteTs);
  return m ? `${m[1]}T${m[2]}Z` : sqliteTs;
}

function json(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}
