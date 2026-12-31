-- Jobify Worker — D1 schema.
-- Every Mongo collection becomes one table of JSON documents: id = doc._id, doc = the exact
-- JSON document the API reads/writes (same field names, same shapes as the Rust backend).
-- Expression indexes on json_extract keep the hot filters fast.

CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tenders (id TEXT PRIMARY KEY, doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS saved_jobs (id TEXT PRIMARY KEY, doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS email_otps (id TEXT PRIMARY KEY, doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS discord_links (id TEXT PRIMARY KEY, doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS link_tokens (id TEXT PRIMARY KEY, doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS subscriptions (id TEXT PRIMARY KEY, doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS payments (id TEXT PRIMARY KEY, doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS wallets (id TEXT PRIMARY KEY, doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS wallet_txns (id TEXT PRIMARY KEY, doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS credits (id TEXT PRIMARY KEY, doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS assistant_usage (id TEXT PRIMARY KEY, doc TEXT NOT NULL);

-- users: one real email per address; empty/missing emails (discord-only accounts) may repeat.
DROP INDEX IF EXISTS users_email_unique;
CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique
  ON users (json_extract(doc, '$.email'))
  WHERE json_extract(doc, '$.email') IS NOT NULL AND json_extract(doc, '$.email') != '';

-- saved_jobs: one row per (user, job) — makes saving idempotent.
CREATE UNIQUE INDEX IF NOT EXISTS saved_jobs_user_job
  ON saved_jobs (json_extract(doc, '$.user_id'), json_extract(doc, '$.job_id'));
CREATE INDEX IF NOT EXISTS saved_jobs_user_created
  ON saved_jobs (json_extract(doc, '$.user_id'), json_extract(doc, '$.created_at') DESC);

-- jobs / tenders: same index set on both listing collections.
CREATE UNIQUE INDEX IF NOT EXISTS jobs_external_source
  ON jobs (json_extract(doc, '$.external_id'), json_extract(doc, '$.source'));
CREATE INDEX IF NOT EXISTS jobs_category_created
  ON jobs (json_extract(doc, '$.category'), json_extract(doc, '$.created_at') DESC);
CREATE INDEX IF NOT EXISTS jobs_created
  ON jobs (json_extract(doc, '$.created_at') DESC);

CREATE UNIQUE INDEX IF NOT EXISTS tenders_external_source
  ON tenders (json_extract(doc, '$.external_id'), json_extract(doc, '$.source'));
CREATE INDEX IF NOT EXISTS tenders_category_created
  ON tenders (json_extract(doc, '$.category'), json_extract(doc, '$.created_at') DESC);
CREATE INDEX IF NOT EXISTS tenders_created
  ON tenders (json_extract(doc, '$.created_at') DESC);

-- notifications: one per (user, job); rows without a job_id (payment notices) don't collide.
CREATE UNIQUE INDEX IF NOT EXISTS notifications_user_job
  ON notifications (json_extract(doc, '$.user_id'), json_extract(doc, '$.job_id'))
  WHERE json_extract(doc, '$.job_id') IS NOT NULL;
CREATE INDEX IF NOT EXISTS notifications_user_created
  ON notifications (json_extract(doc, '$.user_id'), json_extract(doc, '$.created_at') DESC);

-- discord_links: one Jobify user per Discord account (and one link per user).
CREATE UNIQUE INDEX IF NOT EXISTS discord_links_discord_id
  ON discord_links (json_extract(doc, '$.discord_id'));
CREATE UNIQUE INDEX IF NOT EXISTS discord_links_user_id
  ON discord_links (json_extract(doc, '$.user_id'));

CREATE INDEX IF NOT EXISTS link_tokens_expires
  ON link_tokens (json_extract(doc, '$.expires_at'));

CREATE INDEX IF NOT EXISTS credits_user
  ON credits (json_extract(doc, '$.user_id'));
CREATE INDEX IF NOT EXISTS assistant_usage_user_at
  ON assistant_usage (json_extract(doc, '$.user_id'), json_extract(doc, '$.at') DESC);
CREATE INDEX IF NOT EXISTS wallet_txns_user
  ON wallet_txns (json_extract(doc, '$.user_id'), json_extract(doc, '$.created_at') DESC);
CREATE INDEX IF NOT EXISTS payments_user
  ON payments (json_extract(doc, '$.user_id'));
CREATE INDEX IF NOT EXISTS notifications_created
  ON notifications (json_extract(doc, '$.created_at') DESC);
