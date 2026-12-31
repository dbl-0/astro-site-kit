// The submission ledger: store a form submission in D1, send it on the
// Cloudflare Email Sending binding, stamp the result on the row, and re-send
// from a cron whatever did not go. The row is the record; the email is a
// delivery of it. The failure mode is delay, never loss.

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

/** After this many failed sends the row stays `failed` for a person to handle. */
export const MAX_ATTEMPTS = 3;
/** Younger rows still belong to the request handler, so the cron leaves them alone. */
const RETRY_MIN_AGE = '-5 minutes';
const RETENTION = '-12 months';

export async function insertSubmission(
  db: D1Like,
  form: string,
  input: Submission,
): Promise<SubmissionRow> {
  const id = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO contact_submissions
         (id, form, name, email, subject, message, message_length)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, form, input.name, input.email, input.subject, input.message, input.message.length)
    .run();
  return { id, form, ...input };
}

export type SendOutcome = { ok: true; messageId: string } | { ok: false; error: string };

/** Send one stored row and stamp the result. Never throws. */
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
              SET send_status = 'failed', send_error = ?, attempts = attempts + 1
            WHERE id = ?`,
        )
        .bind(error.slice(0, 1000), row.id)
        .run();
    } catch (stampErr) {
      console.error(`contact-ledger: row ${row.id} failed to send and could not be stamped; the cron will retry it:`, stampErr);
    }
    return { ok: false, error };
  }

  try {
    await env.DB
      .prepare(
        `UPDATE contact_submissions
            SET send_status = 'sent', message_id = ?, sent_at = datetime('now'),
                send_error = NULL, attempts = attempts + 1
          WHERE id = ?`,
      )
      .bind(messageId, row.id)
      .run();
  } catch (stampErr) {
    console.error(`contact-ledger: row ${row.id} was sent (messageId=${messageId}) but could not be stamped; the cron will send it again:`, stampErr);
  }
  return { ok: true, messageId };
}

/** Re-send `pending` and `failed` rows under the attempt cap, oldest first. */
export async function retryPending(
  env: LedgerEnv,
  site: SiteForms,
  limit = 20,
): Promise<{ retried: number; stillFailed: number }> {
  const { results } = await env.DB
    .prepare(
      `SELECT id, form, name, email, subject, message
         FROM contact_submissions
        WHERE send_status IN ('pending', 'failed')
          AND attempts < ?
          AND created_at < datetime('now', ?)
        ORDER BY created_at ASC
        LIMIT ?`,
    )
    .bind(MAX_ATTEMPTS, RETRY_MIN_AGE, limit)
    .all<SubmissionRow>();

  let stillFailed = 0;
  for (const row of results) {
    if (!(await sendOne(env, site, row)).ok) stillFailed += 1;
  }
  return { retried: results.length, stillFailed };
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
