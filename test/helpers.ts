import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import type { D1Like, EmailBinding, SiteForms } from '../src/ledger.ts';

export function freshDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../migrations/0001_contact_submissions.sql', import.meta.url), 'utf8'));
  return db;
}

/** D1's shape over node:sqlite. `failOn` makes matching statements throw. */
export function asD1(db: DatabaseSync, failOn: (sql: string) => boolean = () => false) {
  return {
    prepare(sql: string) {
      let args: any[] = [];
      const guard = () => {
        if (failOn(sql)) throw new Error('D1_ERROR');
        return db.prepare(sql);
      };
      const statement = {
        bind(...values: unknown[]) {
          args = values;
          return statement;
        },
        run: async () => ({ meta: { changes: Number(guard().run(...args).changes) } }),
        all: async <T>() => ({ results: guard().all(...args) as T[] }),
        first: async <T>() => (guard().get(...args) as T | undefined) ?? null,
      };
      return statement;
    },
  } satisfies D1Like;
}

export type SentMail = Parameters<EmailBinding['send']>[0];

export function mailbox(error?: string) {
  const sent: SentMail[] = [];
  const EMAIL: EmailBinding = {
    async send(message) {
      if (error) throw new Error(error);
      sent.push(message);
      return { messageId: `m-${sent.length}` };
    },
  };
  return { EMAIL, sent };
}

export const site: SiteForms = {
  sender: { name: 'Example', email: 'noreply@example.test' },
  recipient: 'owner@example.test',
  forms: {
    contact: {
      fields: {
        name: { label: 'name', max: 100, required: true },
        email: { label: 'email address', max: 254, required: true, type: 'email' },
        message: { label: 'message', max: 4000, required: true, type: 'multiline' },
      },
      mail: (row) => ({
        subject: `message from ${row.name}`,
        heading: 'New inquiry',
        lines: [['From', `${row.name} <${row.email}>`]],
      }),
    },
  },
};
