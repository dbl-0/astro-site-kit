import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { handleSubmission } from '../src/contact.ts';
import { asD1, freshDb, mailbox, site } from './helpers.ts';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const good = { name: 'Ann', email: 'ann@example.com', message: 'hello' };
function post(fields: Record<string, string>, init: RequestInit = {}) {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  return new Request('https://example.test/api/contact', { method: 'POST', body, ...init });
}
function setup(extra: object = {}, failOn?: (sql: string) => boolean) {
  const db = freshDb();
  const box = mailbox();
  return {
    ...box,
    env: { DB: asD1(db, failOn), EMAIL: box.EMAIL, ...extra },
    count: () => Number(db.prepare('SELECT COUNT(*) AS n FROM contact_submissions').get()!.n),
    row: () => ({ ...db.prepare('SELECT * FROM contact_submissions').get()! }),
  };
}
async function call(req: Request, env: object) {
  const res = await handleSubmission(req, env, site, 'contact');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  return { status: res.status, ...((await res.json()) as { success: boolean; error?: string }) };
}
const turnstile = { TURNSTILE_SECRET_KEY: 's', TURNSTILE_HOSTNAMES: 'example.test, www.example.test' };
function siteverify(result: object | Error, status = 200) {
  const seen: URLSearchParams[] = [];
  globalThis.fetch = (async (url: unknown, init: RequestInit) => {
    assert.equal(url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
    seen.push(init.body as URLSearchParams);
    if (result instanceof Error) throw result;
    return Response.json(result, { status });
  }) as typeof fetch;
  return seen;
}
const pass = { success: true, action: 'contact', hostname: 'www.example.test' };
const token = { 'cf-turnstile-response': 't' };

test('a good submission is stored, sent and accepted', async () => {
  const t = setup();
  assert.deepEqual(await call(post({ ...good, name: ' Ann\r\n Lee ', message: 'a\r\nb' }), t.env), { status: 200, success: true });
  assert.equal(t.sent.length, 1);
  assert.equal(t.sent[0].subject, 'message from Ann Lee');
  assert.equal(t.row().message, 'a\nb');
});

test('the honeypot answers success and stores nothing', async () => {
  const t = setup();
  assert.equal((await call(post({ ...good, website: 'x' }), t.env)).status, 200);
  assert.equal(t.count(), 0);
});

test('bad input is a 400 that stores nothing', async () => {
  const t = setup();
  const cases: [Record<string, string>, RegExp][] = [
    [{ ...good, message: '  ' }, /required/],
    [{ ...good, email: 'nope' }, /valid email/],
    [{ ...good, email: 'a@b.co,c@d.co' }, /valid email/],
    [{ ...good, email: `${'a'.repeat(250)}@b.co` }, /valid email/],
    ...['a@b..c', 'a@b.co.', 'a@.b.co', '.a@b.co', 'a.@b.co', 'a..b@c.co', 'a@-b.co', 'a@b-.co', 'a\0@b.co', 'a@b.co\u200b', 'a;b@c.co', '<a@b.co>', 'a"b@c.co']
      .map((email): [Record<string, string>, RegExp] => [{ ...good, email }, /valid email/]),
    [{ ...good, name: 'n'.repeat(101) }, /name to 100 characters/],
    [{ ...good, message: 'm'.repeat(4001) }, /message to 4000 characters/],
  ];
  for (const [fields, error] of cases) {
    const r = await call(post(fields), t.env);
    assert.equal(r.status, 400);
    assert.match(r.error!, error);
  }
  assert.equal(t.count(), 0);
});

test('ordinary addresses pass', async () => {
  for (const email of ['a@b.co', "o'neil+x@sub.example.co", 'first.last@xn--bcher-kva.example', 'a_b-c@x1.io']) {
    const t = setup();
    assert.equal((await call(post({ ...good, email }), t.env)).status, 200, email);
    assert.equal(t.sent[0].replyTo, email);
  }
});

test('a message at the limit passes even though CRLF makes it longer on the wire', async () => {
  const t = setup();
  assert.equal((await call(post({ ...good, message: 'a\r\n'.repeat(1999) + 'ab' }), t.env)).status, 200);
});

test('a non-form body is a 400 and an oversized one a 413', async () => {
  const t = setup();
  const url = 'https://example.test/api/contact';
  assert.equal((await call(new Request(url, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }), t.env)).status, 400);
  assert.equal((await call(new Request(url, { method: 'POST' }), t.env)).status, 400);
  // No Content-Length on a stream, so this exercises the byte count.
  const body = new Blob(['x'.repeat(70_000)]).stream();
  assert.equal((await call(new Request(url, { method: 'POST', body, duplex: 'half' } as RequestInit), t.env)).status, 413);
  assert.equal(t.count(), 0);
});

test('Turnstile: a verified token passes, with the visitor IP forwarded', async () => {
  const t = setup(turnstile);
  const seen = siteverify(pass);
  const req = post({ ...good, ...token }, { headers: { 'CF-Connecting-IP': '203.0.113.9' } });
  assert.equal((await call(req, t.env)).status, 200);
  assert.deepEqual(Object.fromEntries(seen[0]), { secret: 's', response: 't', remoteip: '203.0.113.9' });
  assert.equal(t.count(), 1);
});

test('Turnstile: every bad outcome refuses and stores nothing', async () => {
  const t = setup(turnstile);
  const results = [
    { ...pass, success: false }, { ...pass, action: 'other' }, { success: true, hostname: 'example.test' },
    { ...pass, hostname: 'localhost' }, { success: true, action: 'contact' }, new Error('timeout'),
  ];
  for (const result of results) {
    siteverify(result);
    assert.equal((await call(post({ ...good, ...token }), t.env)).status, 403);
  }
  siteverify(pass, 500);
  assert.equal((await call(post({ ...good, ...token }), t.env)).status, 403);
  const seen = siteverify(pass);
  assert.equal((await call(post(good), t.env)).status, 400);
  assert.equal((await call(post({ ...good, 'cf-turnstile-response': 'x'.repeat(2049) }), t.env)).status, 400);
  assert.equal((await call(post({ ...good, ...token }), { ...t.env, TURNSTILE_HOSTNAMES: '' })).status, 403);
  assert.equal(seen.length, 0);
  assert.equal(t.count(), 0);
});

test('a failed insert or a missing binding is a 500, and nothing is sent', async () => {
  const t = setup({}, (sql) => sql.startsWith('INSERT'));
  assert.equal((await call(post(good), t.env)).status, 500);
  assert.equal((await call(post(good), { EMAIL: t.EMAIL })).status, 500);
  assert.equal(t.sent.length, 0);
});

test('a stored submission is accepted when the send, or every later write, fails', async () => {
  const t = setup(mailbox('down'));
  assert.equal((await call(post(good), t.env)).status, 200);
  assert.equal(t.row().send_status, 'failed');
  const u = setup({}, (sql) => sql.startsWith('UPDATE'));
  assert.equal((await call(post(good), u.env)).status, 200);
});

test('toSubmission shapes the row from the whole form', async () => {
  const t = setup();
  const custom = {
    ...site,
    forms: { quote: { ...site.forms.contact, toSubmission: (v: Record<string, string>, d: FormData) =>
      ({ name: v.name, email: v.email, subject: String(d.get('service')), message: `Service\n${v.message}` }) } },
  };
  const res = await handleSubmission(post({ ...good, service: 'Roads' }), t.env, custom, 'quote');
  assert.equal(res.status, 200);
  const { form, subject, message } = t.row();
  assert.deepEqual({ form, subject, message }, { form: 'quote', subject: 'Roads', message: 'Service\nhello' });
});
