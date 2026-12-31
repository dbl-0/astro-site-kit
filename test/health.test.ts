// Every status code GET /api/health can answer, with the Access verifier
// stubbed. The fail-closed cases are the point: an empty AUD, a missing JWT, a
// user session and a verifier error must never reach the ledger.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { handleHealth, ledgerHealth, toIsoUtc } from '../src/health.ts';
import type { D1FirstLike, HealthEnv } from '../src/health.ts';
import type { VerifyAccess } from '../src/access.ts';
import { asD1, freshDb } from './helpers.ts';

const URL_ = 'https://example.test/api/health';
const withJwt = (jwt = 'header.payload.sig') =>
  new Request(URL_, { headers: { 'Cf-Access-Jwt-Assertion': jwt } });

/** A ledger that records whether it was read. */
function ledger(row: { unsent: number; oldest: string | null } | Error) {
  const seen = { reads: 0 };
  const db: D1FirstLike = {
    prepare: () => ({
      first: async <T>() => {
        seen.reads++;
        if (row instanceof Error) throw row;
        return row as T;
      },
    }),
  };
  return { db, seen };
}

const service: VerifyAccess = async () => ({ kind: 'service', principal: 'probe-client-id' });
const user: VerifyAccess = async () => ({ kind: 'user', email: 'someone@example.com' });
const invalid: VerifyAccess = async () => null;
const jwksDown: VerifyAccess = async () => {
  throw new Error('Failed to fetch JWKS: 502');
};

async function call(req: Request, env: HealthEnv, verify: VerifyAccess) {
  const res = await handleHealth(req, env, verify);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.equal(res.headers.get('Content-Type'), 'application/json');
  return { status: res.status, body: await res.json() };
}

test('empty, whitespace or missing AUD: 503, ledger never read', async () => {
  for (const aud of [undefined, '', '   ']) {
    const { db, seen } = ledger({ unsent: 0, oldest: null });
    const r = await call(withJwt(), { DB: db, HEALTH_ACCESS_AUD: aud }, service);
    assert.equal(r.status, 503);
    assert.equal(seen.reads, 0);
  }
});

test('no Cf-Access-Jwt-Assertion: 401, ledger never read', async () => {
  const { db, seen } = ledger({ unsent: 0, oldest: null });
  const r = await call(new Request(URL_), { DB: db, HEALTH_ACCESS_AUD: 'aud' }, service);
  assert.equal(r.status, 401);
  assert.equal(seen.reads, 0);
});

test('a CF_Authorization cookie alone is not accepted: 401', async () => {
  const { db, seen } = ledger({ unsent: 0, oldest: null });
  const req = new Request(URL_, { headers: { Cookie: 'CF_Authorization=header.payload.sig' } });
  const r = await call(req, { DB: db, HEALTH_ACCESS_AUD: 'aud' }, service);
  assert.equal(r.status, 401);
  assert.equal(seen.reads, 0);
});

test('invalid JWT or user session: 403, ledger never read', async () => {
  for (const verify of [invalid, user]) {
    const { db, seen } = ledger({ unsent: 0, oldest: null });
    const r = await call(withJwt(), { DB: db, HEALTH_ACCESS_AUD: 'aud' }, verify);
    assert.equal(r.status, 403);
    assert.equal(seen.reads, 0);
  }
});

test('verifier throws (JWKS unreachable): 503, ledger never read', async () => {
  const { db, seen } = ledger({ unsent: 0, oldest: null });
  const r = await call(withJwt(), { DB: db, HEALTH_ACCESS_AUD: 'aud' }, jwksDown);
  assert.equal(r.status, 503);
  assert.equal(seen.reads, 0);
});

test('the trimmed AUD and the header JWT are what get verified', async () => {
  const got: unknown[] = [];
  const spy: VerifyAccess = async (token, aud) => {
    got.push(token, aud);
    return { kind: 'service', principal: 'p' };
  };
  const { db } = ledger({ unsent: 0, oldest: null });
  await call(withJwt('h.p.s'), { DB: db, HEALTH_ACCESS_AUD: ' the-aud ' }, spy);
  assert.deepEqual(got, ['h.p.s', 'the-aud']);
});

test('service token, healthy ledger: 200 {unsent: 0, oldest: null}', async () => {
  const { db } = ledger({ unsent: 0, oldest: null });
  const r = await call(withJwt(), { DB: db, HEALTH_ACCESS_AUD: 'aud' }, service);
  assert.deepEqual(r, { status: 200, body: { unsent: 0, oldest: null } });
});

test('service token, unsent rows: 200 with a JSON-number count', async () => {
  const { db } = ledger({ unsent: 2, oldest: '2026-12-03 07:15:00' });
  const r = await call(withJwt(), { DB: db, HEALTH_ACCESS_AUD: 'aud' }, service);
  assert.deepEqual(r, { status: 200, body: { unsent: 2, oldest: '2026-12-03T07:15:00Z' } });
});

test('no DB binding or a D1 error: 503', async () => {
  const r1 = await call(withJwt(), { HEALTH_ACCESS_AUD: 'aud' }, service);
  assert.equal(r1.status, 503);
  const { db } = ledger(new Error('D1_ERROR'));
  const r2 = await call(withJwt(), { DB: db, HEALTH_ACCESS_AUD: 'aud' }, service);
  assert.equal(r2.status, 503);
});

let seq = 0;
function insert(db: DatabaseSync, status: string, createdAt: string, attempts = 0): void {
  db.prepare(
    `INSERT INTO contact_submissions
       (id, created_at, form, name, email, message, message_length, send_status, attempts)
     VALUES (?, ?, 'contact', '', 'x@example.com', 'm', 1, ?, ?)`,
  ).run(`row-${++seq}`, createdAt, status, attempts);
}

test('empty ledger: unsent 0, oldest null', async () => {
  assert.deepEqual(await ledgerHealth(asD1(freshDb())), { unsent: 0, oldest: null });
});

test('only sent rows: unsent 0, oldest null', async () => {
  const db = freshDb();
  insert(db, 'sent', '2026-12-01 10:00:00', 1);
  insert(db, 'sent', '2026-12-02 10:00:00', 2);
  assert.deepEqual(await ledgerHealth(asD1(db)), { unsent: 0, oldest: null });
});

test('pending + failed counted, capped rows included, sent excluded', async () => {
  const db = freshDb();
  insert(db, 'sent', '2026-11-01 08:00:00', 1); // older than every unsent row: must not be `oldest`
  insert(db, 'pending', '2026-12-05 12:00:00', 0);
  insert(db, 'failed', '2026-12-04 09:30:00', 1);
  insert(db, 'failed', '2026-12-03 07:15:00', 3); // out of attempts: still unsent
  assert.deepEqual(await ledgerHealth(asD1(db)), {
    unsent: 3,
    oldest: '2026-12-03T07:15:00Z',
  });
});

test('default created_at (datetime(now)) comes back as ISO 8601 UTC', async () => {
  const db = freshDb();
  db.prepare(
    `INSERT INTO contact_submissions (id, form, name, email, message, message_length)
     VALUES ('d', 'contact', '', 'x@example.com', 'm', 1)`,
  ).run();
  const h = await ledgerHealth(asD1(db));
  assert.equal(h.unsent, 1);
  assert.match(h.oldest ?? '', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
});

test('toIsoUtc leaves a non-SQLite timestamp untouched', () => {
  assert.equal(toIsoUtc('2026-12-03 07:15:00'), '2026-12-03T07:15:00Z');
  assert.equal(toIsoUtc('2026-12-03T07:15:00Z'), '2026-12-03T07:15:00Z');
});

test('a D1 error propagates (the route answers 503)', async () => {
  const broken: D1FirstLike = {
    prepare: () => ({ first: async () => { throw new Error('D1_ERROR'); } }),
  };
  await assert.rejects(ledgerHealth(broken), /D1_ERROR/);
});
