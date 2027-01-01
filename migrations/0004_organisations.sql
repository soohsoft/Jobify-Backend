-- Organisation briefs for the public /companies directory.
-- One row per organisation, keyed by the normalised (lowercased, single-spaced) name that
-- also identifies its group in the live feed. `doc` = { _id, name, brief, updated_at }.
-- Briefs are written offline (scripts/company-briefs.ts); the Worker only reads them.
CREATE TABLE IF NOT EXISTS organisations (id TEXT PRIMARY KEY, doc TEXT NOT NULL);
