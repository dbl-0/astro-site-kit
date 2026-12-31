# astro-site-kit

Contact forms, health checks and security headers for Astro sites on Cloudflare Workers.

A submission is stored in D1 before it is emailed. A send that fails is retried from a cron 5 minutes, 1 hour, 6 hours, 25 hours, 3 days and 8 days after the submission. A message that never went stays in the database and the health count until the 12-month purge.

A site supplies its fields, sender, recipient and mail heading. The kit does the rest: size limits, validation, honeypot, Turnstile, storage, sending, retries, the purge, and a health endpoint that counts undelivered messages.

## Install

```bash
npm install github:dbl-0/astro-site-kit#v0.1.1
```

It ships TypeScript source, which the Astro build compiles. Needs Astro 7 and `@astrojs/cloudflare` 14.

## Set up

**`astro.config.mjs`**: add the integration.

```js
import siteKit from '@dxj/astro-site-kit';

export default defineConfig({
  integrations: [siteKit()],
  adapter: cloudflare(),
});
```

It does two things at build time:

- Inlines `PUBLIC_TURNSTILE_SITE_KEY` from `wrangler.jsonc`, and fails the build if the key is missing or `TURNSTILE_HOSTNAMES` doesn't cover every custom domain. Pass `{ turnstile: false }` on a site with no form.
- Adds default security headers to `_headers`. A header already set under `/*` in `public/_headers` wins. Pass `{ headers: { … } }` to add or replace defaults. These cover static pages only, not pages rendered by the Worker.

**`src/lib/forms.ts`**: describe the site's forms.

```ts
import type { SiteForms } from '@dxj/astro-site-kit/ledger';

export const site: SiteForms = {
  sender: { name: 'Example', email: 'noreply@example.com' },
  recipient: 'hello@example.com',
  forms: {
    contact: {
      fields: {
        name: { label: 'name', max: 100, required: true },
        email: { label: 'email address', max: 254, required: true, type: 'email' },
        message: { label: 'message', max: 4000, required: true, type: 'multiline' },
      },
      mail: (row) => ({
        subject: `example.com: message from ${row.name}`,
        heading: 'New example.com inquiry',
        lines: [['From', `${row.name} <${row.email}>`]],
      }),
    },
  },
};
```

`max` mirrors the input's `maxlength`. A form whose fields don't map straight to name, email, subject and message adds `toSubmission(values, data)`.

**`src/pages/api/contact.ts`**:

```ts
export const prerender = false;

import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { handleSubmission } from '@dxj/astro-site-kit/contact';
import { site } from '../../lib/forms';

export const POST: APIRoute = ({ request }) => handleSubmission(request, env, site, 'contact');
```

It answers `{ success: true }` or `{ success: false, error }`. The page needs a hidden honeypot input named `website`, and a Turnstile widget whose `action` is the form's name.

**`src/pages/api/health.ts`**: put a Cloudflare Access app in front of this route.

```ts
export const prerender = false;

import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { createAccessVerifier } from '@dxj/astro-site-kit/access';
import { handleHealth } from '@dxj/astro-site-kit/health';

const verify = createAccessVerifier('your-team');

export const GET: APIRoute = ({ request }) => handleHealth(request, env, verify);
```

**`src/worker-entry.ts`**: the `main` in `wrangler.jsonc`.

```ts
import server from '@astrojs/cloudflare/entrypoints/server';
import { createWorker } from '@dxj/astro-site-kit/worker';
import { site } from './lib/forms';

export default createWorker(server, site);
```

**`wrangler.jsonc`** needs:

| Setting | Purpose |
|---|---|
| `d1_databases` binding `DB` | The ledger. Apply `migrations/0001_contact_submissions.sql` to it. |
| `send_email` binding `EMAIL` | Cloudflare Email Sending, with the sender's domain set up. |
| `triggers.crons`, such as `*/15 * * * *` | Retries and the purge. |
| `vars.PUBLIC_TURNSTILE_SITE_KEY`, `vars.TURNSTILE_HOSTNAMES` | The widget, and the comma-separated hostnames it may run on. |
| `vars.HEALTH_ACCESS_AUD` | The Access app's AUD tag. |
| `vars.CONTACT_TO` | Optional. Overrides `recipient`. |
| `TURNSTILE_SECRET_KEY` (a secret) | Verification is skipped while it is unset. |

## Resend a message that gave up

The health count stays above zero while any message is undelivered. To see why, run this in the site's repo:

```bash
npx wrangler d1 execute DB --remote --command "SELECT id, form, created_at, attempts, send_error FROM contact_submissions WHERE send_status != 'sent'"
```

A row with fewer than 7 attempts is still being retried. Once the cause is fixed, this makes a row that gave up due again, and the cron sends it within 15 minutes:

```bash
npx wrangler d1 execute DB --remote --command "UPDATE contact_submissions SET attempts = 1 WHERE send_status != 'sent' AND id = '<id>'"
```

`E_RECIPIENT_SUPPRESSED` means Cloudflare is blocking a recipient that bounced. It refuses the whole email when any one recipient is blocked, unless **Drop suppressed recipients** is on for the sending domain (Email Sending > the domain > Settings).

A send whose result can't be recorded is repeated on the same schedule, so a database fault can deliver a message more than once, but never more than 7 times.

## Release

1. Merge to `main` with the new `version` in `package.json`.
2. Tag that commit `vX.Y.Z` and push the tag.
3. Update the tag in each site's `package.json`, run `npm install`, and merge. Each site deploys on its own.

A change to the table needs a new file in `migrations/`, applied to every site's database before the site takes the release.

Don't add `prepare`, `build` or `install` scripts: npm would then install this package's dev dependencies in every site's build.
