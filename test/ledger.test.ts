import { test } from 'node:test';
import assert from 'node:assert/strict';
import { insertSubmission, renderMail, runLedgerTick, sendOne } from '../src/ledger.ts';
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
  add.run('capped', '-2 hours', 'contact', 'failed', 3);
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
