CREATE TABLE contact_submissions (
  id             TEXT PRIMARY KEY,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  form           TEXT NOT NULL,             -- the form's name in the site config
  name           TEXT NOT NULL,
  email          TEXT NOT NULL,
  subject        TEXT,
  message        TEXT NOT NULL,
  message_length INTEGER NOT NULL,
  source         TEXT,
  send_status    TEXT NOT NULL DEFAULT 'pending',   -- 'pending' | 'sent' | 'failed'
  send_rail      TEXT NOT NULL DEFAULT 'cloudflare',
  message_id     TEXT,
  sent_at        TEXT,
  send_error     TEXT,
  attempts       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_contact_submissions_status ON contact_submissions(send_status, created_at);
