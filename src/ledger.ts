// The submission ledger: store a form submission in D1, send it on the
// Cloudflare Email Sending binding, stamp the result on the row, and re-send
// from a cron whatever did not go. The row is the record; the email is a
// delivery of it. A row that uses every attempt stays, for a person to handle.

/** The part of `D1Database` this module uses. */
export interface D1Like {
  prepare(sql: string): D1StatementLike;
}

interface D1StatementLike {
  bind(...values: unknown[]): D1StatementLike;
  run(): Promise<{ meta: { changes: number } }>;
  all<T>(): Promise<{ results: T[] }>;
}

export interface Address {
  name: string;
  email: string;
}

/** The builder overload of the `send_email` binding. */
export interface EmailBinding {
  send(message: {
    from: string | Address;
    to: string | string[];
    subject: string;
    replyTo?: string | Address;
    text?: string;
    html?: string;
  }): Promise<{ messageId: string }>;
}

export interface LedgerEnv {
  DB: D1Like;
  EMAIL: EmailBinding;
  /** Overrides `SiteForms.recipient`. */
  CONTACT_TO?: string;
}

export interface FieldSpec {
  /** Used in "Please keep your <label> to N characters or fewer." */
  label: string;
  /** Mirror the input's `maxlength`. */
  max: number;
  required?: boolean;
  /** `text` (default) collapses whitespace, so the value is safe in a mail header. */
  type?: 'text' | 'email' | 'multiline';
}

export interface Submission {
  name: string;
  /** '' when the form did not collect one. */
  email: string;
  subject: string | null;
  message: string;
}

/** The columns a send needs. */
export interface SubmissionRow extends Submission {
  id: string;
  form: string;
}

type RetryRow = SubmissionRow & { attempts: number };

export interface MailContent {
  subject: string;
  heading: string;
  /** "Label: value" lines between the heading and the message. */
  lines: [label: string, value: string][];
  /** Keep the message's own spacing in the HTML part. */
  preformatted?: boolean;
}

export interface FormConfig {
  fields: Record<string, FieldSpec>;
  /** Shown when a required field is blank. */
  missing?: string;
  /** Shown when the submission could not be stored. */
  failed?: string;
  /** Request-body cap; over it the visitor gets a 413. Default 64 KB. */
  maxBodyBytes?: number;
  /** Maps the validated fields to a row. Default: name, email, subject and message by name. */
  toSubmission?(values: Record<string, string>, data: FormData): Submission;
  mail(row: SubmissionRow): MailContent;
}

export interface SiteForms {
  sender: Address;
  recipient: string | string[];
  /** Keyed by form name: the ledger's `form` column and the Turnstile action. */
  forms: Record<string, FormConfig>;
}

/**
 * How old a row must be for each retry. The first step leaves a new row to its
 * request handler. The 25-hour and 8-day steps outlast Cloudflare's suppression
 * of a bounced recipient: 24 hours for a soft bounce, 7 days for most hard ones.
 */
const RETRY_AGES = ['5 minutes', '1 hour', '6 hours', '25 hours', '3 days', '8 days'];
/** The first send plus the retries. After these the row stays for a person to handle. */
export const MAX_ATTEMPTS = 1 + RETRY_AGES.length;
/** How many of those ages a row has reached. */
const STEPS_SQL = `(${RETRY_AGES.map((age) => `(created_at < datetime('now', '-${age}'))`).join(' + ')})`;
const STAMP_TRIES = 3;
const RETENTION = '-12 months';

/** Store a submission. Its first attempt is already counted, for the caller to send. */
export async function insertSubmission(
  db: D1Like,
  form: string,
  input: Submission,
): Promise<SubmissionRow> {
  const id = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO contact_submissions
         (id, form, name, email, subject, message, message_length, attempts)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
    )
    .bind(id, form, input.name, input.email, input.subject, input.message, input.message.length)
    .run();
  return { id, form, ...input };
}

export type SendOutcome = { ok: true; messageId: string } | { ok: false; error: string };

/** Send one stored row and stamp the result. The attempt must already be counted. Never throws. */
export async function sendOne(env: LedgerEnv, site: SiteForms, row: SubmissionRow): Promise<SendOutcome> {
  // The send and each stamp are guarded separately: a D1 error on a stamp must
  // neither relabel a delivered email as failed nor escape to the caller, where
  // it would 500 a stored submission or abort the whole cron tick.
  let messageId: string;
  try {
    const mail = renderMail(site, row);
    const sent = await env.EMAIL.send({
      from: site.sender,
      to: env.CONTACT_TO || site.recipient,
      replyTo: row.email || undefined,
      ...mail,
    });
    messageId = sent.messageId;
  } catch (err) {
    // The binding's documented `code` field is not populated in practice, so
    // the message is what gets stored.
    const error = err instanceof Error ? err.message : String(err);
    try {
      await env.DB
        .prepare(
          `UPDATE contact_submissions
              SET send_status = 'failed', send_error = ?
            WHERE id = ? AND send_status != 'sent'`,
        )
        .bind(error.slice(0, 1000), row.id)
        .run();
    } catch (stampErr) {
      console.error(`contact-ledger: row ${row.id} failed to send and could not be stamped; the cron will retry it:`, stampErr);
    }
    return { ok: false, error };
  }

  // D1 does not retry writes itself, and a lost stamp means a duplicate email.
  for (let tries = 1; ; tries++) {
    try {
      await env.DB
        .prepare(
          `UPDATE contact_submissions
              SET send_status = 'sent', message_id = ?, sent_at = datetime('now'), send_error = NULL
            WHERE id = ?`,
        )
        .bind(messageId, row.id)
        .run();
      break;
    } catch (stampErr) {
      if (tries < STAMP_TRIES) {
        await new Promise((resolve) => setTimeout(resolve, 100 * tries));
        continue;
      }
      console.error(`contact-ledger: row ${row.id} was sent (messageId=${messageId}) but could not be stamped; the cron may send it again:`, stampErr);
      break;
    }
  }
  return { ok: true, messageId };
}

/**
 * Count an attempt before making it, so that a row whose result can't be
 * stamped still reaches the cap. Steps missed while the cron was down are
 * skipped, not run back to back. False when another tick got there first.
 */
async function claimAttempt(db: D1Like, row: RetryRow): Promise<boolean> {
  const { meta } = await db
    .prepare(
      `UPDATE contact_submissions SET attempts = 1 + ${STEPS_SQL}
        WHERE id = ? AND attempts = ? AND send_status IN ('pending', 'failed')`,
    )
    .bind(row.id, row.attempts)
    .run();
  return meta.changes === 1;
}

/** Re-send the `pending` and `failed` rows that are due a retry, oldest first. */
export async function retryPending(
  env: LedgerEnv,
  site: SiteForms,
  limit = 20,
): Promise<{ retried: number; stillFailed: number }> {
  const { results } = await env.DB
    .prepare(
      `SELECT id, form, name, email, subject, message, attempts
         FROM contact_submissions
        WHERE send_status IN ('pending', 'failed')
          AND max(attempts, 1) <= ${STEPS_SQL}
        ORDER BY created_at ASC
        LIMIT ?`,
    )
    .bind(limit)
    .all<RetryRow>();

  let retried = 0;
  let stillFailed = 0;
  for (const row of results) {
    try {
      if (!(await claimAttempt(env.DB, row))) continue;
      retried += 1;
      if (!(await sendOne(env, site, row)).ok) stillFailed += 1;
    } catch (err) {
      // The attempt may not have been counted, so it is not made.
      console.error(`contact-ledger: row ${row.id} could not be claimed for a retry:`, err);
    }
  }
  return { retried, stillFailed };
}

/** Submissions are personal data: drop them after 12 months. */
export async function purgeOld(db: D1Like): Promise<number> {
  const { meta } = await db
    .prepare(`DELETE FROM contact_submissions WHERE created_at < datetime('now', ?)`)
    .bind(RETENTION)
    .run();
  return meta.changes;
}

/** The cron tick: retry, then purge. */
export async function runLedgerTick(env: LedgerEnv, site: SiteForms): Promise<void> {
  const { retried, stillFailed } = await retryPending(env, site);
  const purged = await purgeOld(env.DB);
  console.log(`contact-ledger: retried ${retried}, still failed ${stillFailed}, purged ${purged}`);
}

export function renderMail(site: SiteForms, row: SubmissionRow): { subject: string; html: string; text: string } {
  const form = Object.hasOwn(site.forms, row.form) ? site.forms[row.form] : undefined;
  if (!form) throw new Error(`no form named "${row.form}" in this site's config`);
  const { subject, heading, lines, preformatted } = form.mail(row);
  const message = escapeHtml(row.message);
  return {
    // A `toSubmission` can pass raw input through; no line break may reach a header.
    subject: subject.replace(/\s+/g, ' ').trim(),
    html: [
      `<h2>${escapeHtml(heading)}</h2>`,
      ...lines.map(([label, value]) => `<p><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}</p>`),
      '<hr />',
      preformatted
        ? `<div style="white-space:pre-wrap">${message}</div>`
        : `<p>${message.replace(/\n/g, '<br />')}</p>`,
      '',
    ].join('\n'),
    // Some clients render only text/plain, and multipart mail scores better
    // with spam filters than HTML alone.
    text: [heading, '', ...lines.map(([label, value]) => `${label}: ${value}`), '', row.message, ''].join('\n'),
  };
}

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
