import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_ATTEMPTS, insertSubmission, renderMail, retryPending, runLedgerTick, sendOne } from '../src/ledger.ts';
import { asD1, freshDb, mailbox, site } from './helpers.ts';

const input = { name: 'Ann', email: 'ann@example.com', subject: null, message: 'hi' };
const rows = (db: ReturnType<typeof freshDb>) =>
  db.prepare('SELECT send_status, attempts, send_error, message_id FROM contact_submissions').all().map((r) => ({ ...r }));

test('a send is stamped sent', async () => {
  const db = freshDb();
  const { EMAIL, sent } = mailbox();
  const row = await insertSubmission(asD1(db), 'contact', input);
  assert.deepEqual(await sendOne({ DB: asD1(db), EMAIL }, site, row), { ok: true, messageId: 'm-1' });
  assert.equal(sent[0].to, 'owner@example.test');
  assert.equal(sent[0].replyTo, 'ann@example.com');
  assert.deepEqual(rows(db), [{ send_status: 'sent', attempts: 1, send_error: null, message_id: 'm-1' }]);
});

test('CONTACT_TO overrides the recipient; a blank email sets no Reply-To', async () => {
  const db = freshDb();
  const { EMAIL, sent } = mailbox();
  const row = await insertSubmission(asD1(db), 'contact', { ...input, email: '' });
  await sendOne({ DB: asD1(db), EMAIL, CONTACT_TO: 'other@example.test' }, site, row);
  assert.equal(sent[0].to, 'other@example.test');
  assert.equal(sent[0].replyTo, undefined);
});

test('a failed send is stamped failed with its reason', async () => {
  const db = freshDb();
  const row = await insertSubmission(asD1(db), 'contact', input);
  const outcome = await sendOne({ DB: asD1(db), ...mailbox('no such domain') }, site, row);
  assert.deepEqual(outcome, { ok: false, error: 'no such domain' });
  assert.deepEqual(rows(db), [{ send_status: 'failed', attempts: 1, send_error: 'no such domain', message_id: null }]);
});

test('a delivered email whose stamp fails is still a success, never relabelled failed', async () => {
  const db = freshDb();
  const { EMAIL, sent } = mailbox();
  const row = await insertSubmission(asD1(db), 'contact', input);
  const DB = asD1(db, (sql) => sql.includes("'sent'"));
  assert.deepEqual(await sendOne({ DB, EMAIL }, site, row), { ok: true, messageId: 'm-1' });
  assert.equal(sent.length, 1);
  assert.equal(rows(db)[0].send_status, 'pending');
});

test('sendOne does not throw when the failure stamp fails too', async () => {
  const db = freshDb();
  const row = await insertSubmission(asD1(db), 'contact', input);
  const DB = asD1(db, (sql) => sql.startsWith('UPDATE'));
  assert.equal((await sendOne({ DB, ...mailbox('down') }, site, row)).ok, false);
});

test('the cron re-sends old unsent rows under the cap and purges expired ones', async () => {
  const db = freshDb();
  const add = db.prepare(
    `INSERT INTO contact_submissions (id, created_at, form, name, email, message, message_length, send_status, attempts)
     VALUES (?, datetime('now', ?), ?, 'n', 'a@b.co', 'm', 1, ?, ?)`,
  );
  add.run('old-pending', '-1 hour', 'contact', 'pending', 0);
  add.run('old-failed', '-2 hours', 'contact', 'failed', 2);
  add.run('capped', '-20 days', 'contact', 'failed', MAX_ATTEMPTS);
  add.run('fresh', '-1 minute', 'contact', 'pending', 0);
  add.run('unknown-form', '-1 hour', 'gone', 'pending', 0);
  add.run('expired', '-13 months', 'contact', 'sent', 1);
  add.run('kept', '-11 months', 'contact', 'sent', 1);
  const { EMAIL, sent } = mailbox();
  await runLedgerTick({ DB: asD1(db), EMAIL }, site);
  assert.equal(sent.length, 2);
  const status = Object.fromEntries(db.prepare('SELECT id, send_status FROM contact_submissions').all().map((r) => [r.id, r.send_status]));
  assert.deepEqual(status, {
    'old-pending': 'sent', 'old-failed': 'sent', capped: 'failed', fresh: 'pending', 'unknown-form': 'failed', kept: 'sent',
  });
});

/** Moves the clock on by backdating every row. */
const age = (db: ReturnType<typeof freshDb>, by: string) =>
  db.prepare(`UPDATE contact_submissions SET created_at = datetime(created_at, ?)`).run(`-${by}`);

test('retries are spaced out by age, and stop at the cap', async () => {
  const db = freshDb();
  const DB = asD1(db);
  let tries = 0;
  const EMAIL = { send: async () => { tries += 1; throw new Error('down'); } };
  await sendOne({ DB, EMAIL }, site, await insertSubmission(DB, 'contact', input));
  // Off the exact step, so a second ticking over mid-test changes nothing.
  age(db, '1 minute');
  const triedAt: number[] = [];
  for (let quarter = 1; quarter <= 10 * 24 * 4; quarter++) {
    age(db, '15 minutes');
    const before = tries;
    await retryPending({ DB, EMAIL }, site);
    if (tries > before) triedAt.push(quarter / 4);
  }
  // Hours after the submission.
  assert.deepEqual(triedAt, [0.25, 1, 6, 25, 72, 192]);
  assert.equal(tries, MAX_ATTEMPTS);
  assert.equal(rows(db)[0].attempts, MAX_ATTEMPTS);
});

test('a message still goes out when the mail rail recovers a day later', async () => {
  const db = freshDb();
  const DB = asD1(db);
  const down = { DB, ...mailbox('E_RECIPIENT_SUPPRESSED') };
  await sendOne(down, site, await insertSubmission(DB, 'contact', input));
  for (let hour = 0; hour < 24; hour++) {
    age(db, '1 hour');
    await retryPending(down, site);
  }
  assert.equal(rows(db)[0].send_status, 'failed');
  const { EMAIL, sent } = mailbox();
  age(db, '2 hours');
  await retryPending({ DB, EMAIL }, site);
  assert.equal(sent.length, 1);
  assert.deepEqual({ ...rows(db)[0], attempts: 0 }, { send_status: 'sent', attempts: 0, send_error: null, message_id: 'm-1' });
});

test('a delivered email that can never be stamped is repeated at most up to the cap', async () => {
  const db = freshDb();
  const { EMAIL, sent } = mailbox();
  const DB = asD1(db, (sql) => sql.includes("'sent'"));
  await sendOne({ DB, EMAIL }, site, await insertSubmission(DB, 'contact', input));
  for (const by of ['6 minutes', '1 hour', '5 hours', '19 hours', '2 days', '5 days', '10 days', '10 days']) {
    age(db, by);
    await retryPending({ DB, EMAIL }, site);
  }
  assert.equal(sent.length, MAX_ATTEMPTS);
});

/** Rows as v0.1.0 or a stopped cron could leave them. */
const addRow = (db: ReturnType<typeof freshDb>, id: string, by: string, status: string, attempts: number) =>
  db.prepare(
    `INSERT INTO contact_submissions (id, created_at, form, name, email, message, message_length, send_status, attempts)
     VALUES (?, datetime('now', ?), 'contact', ?, 'a@b.co', 'm', 1, ?, ?)`,
  ).run(id, `-${by}`, id, status, attempts);

test('each retry is due at its age and not before', async () => {
  const steps: [string, string][] = [
    ['4 minutes', '6 minutes'], ['59 minutes', '61 minutes'], ['359 minutes', '361 minutes'],
    ['1499 minutes', '1501 minutes'], ['4319 minutes', '4321 minutes'], ['11519 minutes', '11521 minutes'],
  ];
  for (const [i, [early, due]] of steps.entries()) {
    const db = freshDb();
    addRow(db, 'early', early, 'failed', i + 1);
    addRow(db, 'due', due, 'failed', i + 1);
    const { EMAIL, sent } = mailbox();
    await retryPending({ DB: asD1(db), EMAIL }, site);
    assert.deepEqual(sent.map((m) => m.subject), ['message from due'], due);
  }
});

test('steps missed while the cron was down are skipped, oldest row first', async () => {
  const db = freshDb();
  addRow(db, 'four-days', '4 days', 'failed', 1);
  addRow(db, 'gave-up', '30 days', 'failed', 3);
  addRow(db, 'uncounted', '10 minutes', 'pending', 0);
  const DB = asD1(db);
  const tried: string[] = [];
  const EMAIL = { send: async (m: { subject: string }) => { tried.push(m.subject.replace('message from ', '')); throw new Error('down'); } };
  for (let tick = 0; tick < 5; tick++) await retryPending({ DB, EMAIL }, site);
  assert.deepEqual(tried, ['gave-up', 'four-days', 'uncounted']);
  const attempts = Object.fromEntries(db.prepare('SELECT id, attempts FROM contact_submissions').all().map((r) => [r.id, r.attempts]));
  assert.deepEqual(attempts, { 'four-days': 6, 'gave-up': 7, uncounted: 2 });
});

test('a slow send that fails late does not undo a retry that delivered', async () => {
  const db = freshDb();
  const DB = asD1(db);
  const { EMAIL, sent } = mailbox();
  const row = await insertSubmission(DB, 'contact', input);
  let fail = (_: Error) => {};
  const hung = { send: () => new Promise<never>((_, reject) => { fail = reject; }) };
  const inline = sendOne({ DB, EMAIL: hung }, site, row);
  age(db, '6 minutes');
  await retryPending({ DB, EMAIL }, site);
  fail(new Error('timeout'));
  await inline;
  assert.equal(rows(db)[0].send_status, 'sent');
  age(db, '1 hour');
  await retryPending({ DB, EMAIL }, site);
  assert.equal(sent.length, 1);
});

test('a row sent after the tick read it is not sent again', async () => {
  const db = freshDb();
  addRow(db, 'a', '1 hour', 'pending', 1);
  const DB = asD1(db);
  const { EMAIL, sent } = mailbox();
  const racing = { prepare(sql: string) {
    if (sql.includes('SET attempts')) db.exec(`UPDATE contact_submissions SET send_status = 'sent'`);
    return DB.prepare(sql);
  } };
  assert.deepEqual(await retryPending({ DB: racing, EMAIL }, site), { retried: 0, stillFailed: 0 });
  assert.equal(sent.length, 0);
});

test('one failed stamp is written again, so nothing is sent twice', async () => {
  const db = freshDb();
  const { EMAIL, sent } = mailbox();
  let failures = 1;
  const DB = asD1(db, (sql) => sql.includes("'sent'") && failures-- > 0);
  await sendOne({ DB, EMAIL }, site, await insertSubmission(DB, 'contact', input));
  age(db, '20 days');
  await retryPending({ DB, EMAIL }, site);
  assert.equal(sent.length, 1);
  assert.equal(rows(db)[0].send_status, 'sent');
});

test('an attempt that cannot be counted is not sent, and does not stop the tick', async () => {
  const db = freshDb();
  const { EMAIL, sent } = mailbox();
  await insertSubmission(asD1(db), 'contact', input);
  await insertSubmission(asD1(db), 'contact', input);
  age(db, '1 hour');
  let failures = 1;
  const DB = asD1(db, (sql) => sql.startsWith('UPDATE') && failures-- > 0);
  assert.deepEqual(await retryPending({ DB, EMAIL }, site), { retried: 1, stillFailed: 0 });
  assert.equal(sent.length, 1);
});

test('two overlapping ticks send a row once', async () => {
  const db = freshDb();
  const DB = asD1(db);
  const { EMAIL, sent } = mailbox();
  await insertSubmission(DB, 'contact', input);
  age(db, '1 hour');
  await Promise.all([retryPending({ DB, EMAIL }, site), retryPending({ DB, EMAIL }, site)]);
  assert.equal(sent.length, 1);
});

test('a long message is stored whole', async () => {
  const db = freshDb();
  await insertSubmission(asD1(db), 'contact', { ...input, message: 'x'.repeat(9000) });
  const r = db.prepare('SELECT length(message) AS stored, message_length FROM contact_submissions').get();
  assert.deepEqual({ ...r }, { stored: 9000, message_length: 9000 });
});

test('mail escapes HTML and carries a text part', () => {
  const mail = renderMail(site, { id: '1', form: 'contact', name: '<b>', email: 'a@b.co', subject: null, message: 'one\n<script>' });
  assert.match(mail.html, /&lt;b&gt; &lt;a@b\.co&gt;/);
  assert.match(mail.html, /one<br \/>&lt;script&gt;/);
  assert.equal(mail.text, 'New inquiry\n\nFrom: <b> <a@b.co>\n\none\n<script>\n');
});

test('a preformatted mail escapes its heading and message, and its subject is one line', () => {
  const custom = { ...site, forms: { contact: { ...site.forms.contact, mail: () =>
    ({ subject: 'a\r\nBcc: v@evil.test', heading: '<h>', lines: [], preformatted: true }) } } };
  const mail = renderMail(custom, { id: '1', form: 'contact', name: 'n', email: '', subject: null, message: 'one\n  <two>' });
  assert.equal(mail.subject, 'a Bcc: v@evil.test');
  assert.match(mail.html, /<h2>&lt;h&gt;<\/h2>/);
  assert.match(mail.html, /pre-wrap">one\n  &lt;two&gt;<\/div>/);
});
