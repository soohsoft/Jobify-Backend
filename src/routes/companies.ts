// GET /companies — public directory of the organisations with live vacancies.
//
// One row per organisation: the display name, its live-job count, and a one-sentence brief
// from the `organisations` collection (keyed by the normalised name). The /companies page
// renders this list; the briefs are generated offline so a page load never calls the LLM.
import type { Ctx, RouteDef } from '../http';
import { ok } from '../http';
import type { JobDoc } from '../models';
import { FEED_SCAN_CAP, feedCollections, liveJobFilter } from './jobs';

export interface CompanyRow {
  /** Normalised name — stable key for the organisation (also its briefs row id). */
  key: string;
  name: string;
  count: number;
  brief: string;
}

/** Case- and whitespace-insensitive identity: "Concern Worldwide" == "CONCERN  WORLDWIDE". */
export function companyKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Groups live jobs by organisation, joins briefs by key, sorts by count then name. */
export function groupCompanies(
  jobs: JobDoc[],
  briefs: Map<string, string>,
): CompanyRow[] {
  const byKey = new Map<string, { name: string; count: number }>();
  for (const job of jobs) {
    const name = String(job.organization ?? '').trim();
    if (!name) continue;
    const key = companyKey(name);
    const row = byKey.get(key);
    if (row) row.count += 1;
    else byKey.set(key, { name, count: 1 });
  }
  return [...byKey.entries()]
    .map(([key, row]) => ({ key, name: row.name, count: row.count, brief: briefs.get(key) ?? '' }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

async function list(ctx: Ctx): Promise<Response> {
  const { state } = ctx;
  const live = liveJobFilter();
  const jobs: JobDoc[] = [];
  for (const [, collection] of feedCollections(state, 'all')) {
    const rows = await collection.find(live, { limit: FEED_SCAN_CAP });
    for (const job of rows) jobs.push(job);
  }
  const briefRows = await state.db.coll<{ brief?: string }>('organisations').find({});
  const briefs = new Map<string, string>();
  for (const row of briefRows) {
    if (row.brief) briefs.set(String((row as { _id?: string })._id ?? ''), String(row.brief));
  }
  const companies = groupCompanies(jobs, briefs);
  return ok(companies, { total: companies.length });
}

export const routes: RouteDef[] = [
  { method: 'GET', pattern: '/companies', auth: 'public', cache: true, handler: list },
];
