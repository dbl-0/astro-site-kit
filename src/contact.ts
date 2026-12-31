// The form endpoint: bound, validate, verify Turnstile, store, send.

import { insertSubmission, sendOne } from './ledger.ts';
import type { FieldSpec, FormConfig, LedgerEnv, SiteForms, Submission } from './ledger.ts';

export type ContactEnv = Partial<LedgerEnv> & {
  /** Unset skips verification, so a form works before its widget exists. */
  TURNSTILE_SECRET_KEY?: string;
  /** Comma-separated hostnames a token may come from. Required once the secret is set. */
  TURNSTILE_HOSTNAMES?: string;
};

const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
const MAX_TOKEN_LENGTH = 2048;
/** The longest deliverable address. */
const MAX_EMAIL_LENGTH = 254;
// What a browser's type="email" accepts, plus a dot in the domain and no stray
// dots before the @. The address becomes the Reply-To: one the mail service
// refuses would sink every attempt to deliver the message.
const ATOM = "[a-z0-9!#$%&'*+/=?^_`{|}~-]+";
const DOMAIN_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const EMAIL_RE = new RegExp(`^${ATOM}(?:\\.${ATOM})*@${DOMAIN_LABEL}(?:\\.${DOMAIN_LABEL})+$`, 'i');

const accepted = () => reply(200, { success: true });
const rejected = (status: number, error: string) => reply(status, { success: false, error });

/** `bindings` is the `env` export of `cloudflare:workers`. */
export async function handleSubmission(
  request: Request,
  bindings: object,
  site: SiteForms,
  formName: string,
): Promise<Response> {
  const env = bindings as ContactEnv;
  const form = site.forms[formName];
  const failed = form.failed ?? 'Failed to send message. Please try again later.';

  const body = await readCapped(request, form.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
  if (!body) return rejected(413, 'That message is too long. Please shorten it and try again.');

  // A body that is not form data is the caller's mistake: 400, not a 500.
  let data: FormData;
  try {
    data = await new Response(body, {
      headers: { 'Content-Type': request.headers.get('content-type') ?? '' },
    }).formData();
  } catch {
    return rejected(400, 'Expected a form submission.');
  }

  // Honeypot: tell the bot it worked.
  if (data.get('website')) return accepted();

  const parsed = parseFields(form, data);
  if ('error' in parsed) return rejected(400, parsed.error);

  const refusal = await verifyTurnstile(request, env, data.get('cf-turnstile-response'), formName);
  if (refusal) return refusal;

  const { DB, EMAIL, CONTACT_TO } = env;
  if (!DB || !EMAIL) {
    console.error(`${formName}: DB or EMAIL binding missing, so nothing can hold the submission`);
    return rejected(500, failed);
  }

  let row;
  try {
    const submission = form.toSubmission?.(parsed.values, data) ?? defaultSubmission(parsed.values);
    row = await insertSubmission(DB, formName, submission);
  } catch (err) {
    // No row means no record and no retry, so only an error is honest here.
    console.error(`${formName}: ledger insert failed:`, err);
    return rejected(500, failed);
  }

  // From here the submission is stored. A failed send is the cron's to retry,
  // so the visitor is told it was received either way.
  const outcome = await sendOne({ DB, EMAIL, CONTACT_TO }, site, row);
  if (outcome.ok) {
    console.log(`${formName}: sent via cloudflare (messageId=${outcome.messageId})`);
  } else {
    console.error(`${formName}: send failed (${outcome.error}), row ${row.id} queued for retry`);
  }
  return accepted();
}

function defaultSubmission(values: Record<string, string>): Submission {
  return {
    name: values.name ?? '',
    email: values.email ?? '',
    subject: values.subject || null,
    message: values.message ?? '',
  };
}

function parseFields(form: FormConfig, data: FormData): { values: Record<string, string> } | { error: string } {
  const specs = Object.entries(form.fields);
  const values = Object.fromEntries(specs.map(([name, spec]) => [name, readField(data, name, spec)]));

  if (specs.some(([name, spec]) => spec.required && !values[name])) {
    return { error: form.missing ?? 'All fields are required.' };
  }
  for (const [name, spec] of specs) {
    const value = values[name];
    if (spec.type === 'email' && value && (value.length > MAX_EMAIL_LENGTH || !EMAIL_RE.test(value))) {
      return { error: 'Please enter a valid email address.' };
    }
    if (value.length > spec.max) {
      return { error: `Please keep your ${spec.label} to ${spec.max} characters or fewer.` };
    }
  }
  return { values };
}

function readField(data: FormData, name: string, spec: FieldSpec): string {
  const raw = data.get(name);
  if (typeof raw !== 'string') return '';
  if (spec.type === 'email') return raw.trim();
  // Browsers submit a newline as CRLF but count it as one character toward
  // maxlength, so normalise before the length check.
  if (spec.type === 'multiline') return raw.replace(/\r\n?/g, '\n').trim();
  return raw.replace(/\s+/g, ' ').trim();
}

/** The request body, or null once it passes `limit`. Counts the bytes read: a
    chunked request carries no Content-Length to check. */
async function readCapped(request: Request, limit: number): Promise<Blob | null> {
  if (Number(request.headers.get('content-length') ?? 0) > limit) return null;
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new Blob(chunks);
}

interface SiteverifyResult {
  success: boolean;
  action?: string;
  hostname?: string;
  'error-codes'?: string[];
}

/** Null when the visitor passed, otherwise the response to return. */
async function verifyTurnstile(
  request: Request,
  env: ContactEnv,
  token: FormDataEntryValue | null,
  action: string,
): Promise<Response | null> {
  const secret = env.TURNSTILE_SECRET_KEY;
  if (!secret) {
    console.warn(`${action}: TURNSTILE_SECRET_KEY is not set, so submissions are unverified`);
    return null;
  }
  if (typeof token !== 'string' || !token || token.length > MAX_TOKEN_LENGTH) {
    return rejected(400, 'Please complete the verification challenge.');
  }

  // Never list localhost in production: the widget may be registered for it,
  // and a token minted there would then authorise a production submission.
  const hostnames = (env.TURNSTILE_HOSTNAMES ?? '').split(',').map((h) => h.trim()).filter(Boolean);
  if (hostnames.length === 0) {
    console.error(`${action}: TURNSTILE_SECRET_KEY is set but TURNSTILE_HOSTNAMES is empty`);
    return rejected(403, 'Verification is misconfigured. Please try again later.');
  }

  const body = new URLSearchParams({ secret, response: token });
  const clientIp = request.headers.get('CF-Connecting-IP');
  if (clientIp) body.set('remoteip', clientIp);

  let result: SiteverifyResult;
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
      body,
    });
    if (!res.ok) throw new Error(`siteverify ${res.status}`);
    result = (await res.json()) as SiteverifyResult;
  } catch (err) {
    console.error(`${action}: siteverify request failed:`, err);
    return rejected(403, 'Verification failed. Please try again.');
  }

  if (!result.success || result.action !== action || !hostnames.includes(result.hostname ?? '')) {
    console.error(`${action}: Turnstile rejected:`, {
      codes: result['error-codes'],
      action: result.action,
      hostname: result.hostname,
    });
    return rejected(403, 'Verification failed. Please try again.');
  }
  return null;
}

function reply(status: number, body: { success: boolean; error?: string }): Response {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
}
