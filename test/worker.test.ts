import { test } from 'node:test';
import assert from 'node:assert/strict';
import { insertSubmission } from '../src/ledger.ts';
import { createWorker } from '../src/worker.ts';
import { asD1, freshDb, mailbox, site } from './helpers.ts';

test('the worker keeps the server fetch and retries from the cron', async () => {
  const fetch = () => new Response();
  const worker = createWorker({ fetch }, site);
  assert.equal(worker.fetch, fetch);

  const db = freshDb();
  const { EMAIL, sent } = mailbox();
  await insertSubmission(asD1(db), 'contact', { name: 'Ann', email: '', subject: null, message: 'hi' });
  db.exec("UPDATE contact_submissions SET created_at = datetime('now', '-1 hour')");
  const waiting: Promise<unknown>[] = [];
  await worker.scheduled({}, { DB: asD1(db), EMAIL }, { waitUntil: (p) => waiting.push(p) });
  await Promise.all(waiting);
  assert.equal(sent.length, 1);
});
