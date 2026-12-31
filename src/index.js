// The Astro integration. Plain JavaScript because Node loads it straight from
// node_modules while reading astro.config, and Node won't strip types there.

import { readFile, writeFile } from 'node:fs/promises';

/** @type {Record<string, string>} */
export const DEFAULT_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'",
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

/** @type {typeof import('./index.d.ts').default} */
export default function siteKit({ turnstile = true, headers = {} } = {}) {
  return {
    name: '@dxj/astro-site-kit',
    hooks: {
      'astro:config:setup': async ({ config }) => {
        if (!turnstile) return;
        const wrangler = parseJsonc(await readFile(new URL('wrangler.jsonc', config.root), 'utf8'));
        // The sitekey is public but needed at build time, where wrangler `vars`
        // don't exist. Without this it silently renders no widget, and the
        // endpoint then rejects every submission.
        process.env.PUBLIC_TURNSTILE_SITE_KEY = checkTurnstile(wrangler);
      },
      'astro:build:done': async ({ dir }) => {
        const file = new URL('_headers', dir);
        const existing = await readFile(file, 'utf8').catch((err) => {
          if (err.code === 'ENOENT') return '';
          throw err;
        });
        await writeFile(file, mergeHeaders(existing, { ...DEFAULT_HEADERS, ...headers }));
      },
    },
  };
}

/**
 * The sitekey, or a build error for a config whose form could never work.
 * @param {any} wrangler
 * @returns {string}
 */
export function checkTurnstile(wrangler) {
  const key = wrangler.vars?.PUBLIC_TURNSTILE_SITE_KEY;
  if (!key) {
    throw new Error('astro-site-kit: wrangler.jsonc has no vars.PUBLIC_TURNSTILE_SITE_KEY. Set it, or pass { turnstile: false }.');
  }
  const listed = String(wrangler.vars.TURNSTILE_HOSTNAMES ?? '').split(',').map((h) => h.trim());
  const missing = (wrangler.routes ?? [])
    .filter((/** @type {any} */ r) => r.custom_domain && !listed.includes(r.pattern))
    .map((/** @type {any} */ r) => r.pattern);
  if (missing.length) {
    throw new Error(`astro-site-kit: vars.TURNSTILE_HOSTNAMES in wrangler.jsonc is missing ${missing.join(', ')}. The form would reject every visitor there.`);
  }
  return key;
}

/**
 * Add `headers` to the `/*` rule of a Workers `_headers` file, keeping any the
 * site already sets. They go inside the existing rule because a second rule
 * with the same path replaces the first.
 * @param {string} existing
 * @param {Record<string, string>} headers
 */
export function mergeHeaders(existing, headers) {
  const lines = existing.split('\n');
  const start = lines.findIndex((line) => line.trim() === '/*');
  const present = new Set();
  // The rule runs to the next path line; comments don't end it. `! Name` removes a header.
  for (let i = start + 1; start !== -1 && i < lines.length && !/^[^\s#]/.test(lines[i]); i++) {
    present.add(lines[i].split(':')[0].replace(/^\s*!/, '').trim().toLowerCase());
  }
  const added = Object.entries(headers)
    .filter(([name]) => !present.has(name.toLowerCase()))
    .map(([name, value]) => `  ${name}: ${value}`);
  if (added.length === 0) return existing;
  if (start !== -1) {
    lines.splice(start + 1, 0, ...added);
    return lines.join('\n');
  }
  const before = existing.trimEnd();
  return `${before}${before ? '\n\n' : ''}/*\n${added.join('\n')}\n`;
}

/**
 * JSON with comments and trailing commas. Strings are matched first, so a `//`
 * inside one survives.
 * @param {string} text
 */
export function parseJsonc(text) {
  const bare = text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === '"' ? m : ''));
  return JSON.parse(bare.replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, (m) => (m === ',' ? '' : m)));
}
