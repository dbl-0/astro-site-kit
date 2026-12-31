import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import siteKit, { DEFAULT_HEADERS, checkTurnstile, mergeHeaders, parseJsonc } from '../src/index.js';

test('parseJsonc handles comments and trailing commas but not string contents', () => {
  const text = `{
    // line
    "url": "https://x.test/a//b", /* block, */
    "tricky": "a, ] // \\" }",
    "list": [1, 2, ], // end
  }`;
  assert.deepEqual(parseJsonc(text), { url: 'https://x.test/a//b', tricky: 'a, ] // " }', list: [1, 2] });
});

test('checkTurnstile returns the key only when every custom domain is allowed', () => {
  const config = (hostnames?: string, key: string | undefined = 'k') => ({
    vars: { PUBLIC_TURNSTILE_SITE_KEY: key, TURNSTILE_HOSTNAMES: hostnames },
    routes: [{ pattern: 'a.test', custom_domain: true }, { pattern: 'www.a.test', custom_domain: true }],
  });
  assert.equal(checkTurnstile(config('a.test, www.a.test')), 'k');
  assert.throws(() => checkTurnstile(config('a.test')), /missing www\.a\.test/);
  assert.throws(() => checkTurnstile(config()), /missing a\.test, www\.a\.test/);
  assert.throws(() => checkTurnstile(config('a.test,www.a.test', '')), /PUBLIC_TURNSTILE_SITE_KEY/);
});

test('mergeHeaders creates a rule, or extends the existing one in place', () => {
  const fresh = mergeHeaders('', DEFAULT_HEADERS);
  assert.match(fresh, /^\/\*\n  X-Content-Type-Options: nosniff\n/);
  assert.equal(mergeHeaders(fresh, DEFAULT_HEADERS), fresh);

  const other = '# note\n/fonts/*\n  Cache-Control: immutable\n';
  assert.equal(mergeHeaders(other, { A: '1' }), '# note\n/fonts/*\n  Cache-Control: immutable\n\n/*\n  A: 1\n');

  const own = '/*\n  x-frame-options: SAMEORIGIN\n/fonts/*\n  Cache-Control: immutable\n';
  assert.equal(
    mergeHeaders(own, { 'X-Frame-Options': 'DENY', A: '1' }),
    '/*\n  A: 1\n  x-frame-options: SAMEORIGIN\n/fonts/*\n  Cache-Control: immutable\n',
  );

  const commented = '/*\n  B: 1\n# framed by our own tool\n  X-Frame-Options: SAMEORIGIN\n  ! Referrer-Policy\n';
  assert.equal(mergeHeaders(commented, { 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'x' }), commented);
});

test('the hooks inline the sitekey and write _headers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kit-'));
  const root = pathToFileURL(`${dir}/`);
  const run = async (options?: object) => {
    const { hooks } = siteKit(options) as { hooks: Record<string, (arg: object) => Promise<void>> };
    await hooks['astro:config:setup']({ config: { root } });
    await hooks['astro:build:done']({ dir: root });
  };
  delete process.env.PUBLIC_TURNSTILE_SITE_KEY;
  await writeFile(join(dir, 'wrangler.jsonc'), '{}');
  await assert.rejects(run(), /PUBLIC_TURNSTILE_SITE_KEY/);
  await run({ turnstile: false, headers: { 'X-Frame-Options': 'SAMEORIGIN' } });
  assert.equal(process.env.PUBLIC_TURNSTILE_SITE_KEY, undefined);
  assert.match(await readFile(join(dir, '_headers'), 'utf8'), /nosniff\n  X-Frame-Options: SAMEORIGIN\n/);
  await writeFile(join(dir, 'wrangler.jsonc'), '{ "vars": { "PUBLIC_TURNSTILE_SITE_KEY": "k" }, }');
  await run();
  assert.equal(process.env.PUBLIC_TURNSTILE_SITE_KEY, 'k');
});
