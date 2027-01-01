// GET /companies — public directory of the organisations with live vacancies.
//
// One row per organisation: the display name, its live-job count, and a one-sentence brief
// from the `organisations` collection (keyed by the normalised name). The /companies page
// renders this list; the briefs are generated offline so a page load never calls the LLM.
import { notFound } from '../error';
import type { Ctx, RouteDef } from '../http';
import { ok } from '../http';
import type { JobDoc } from '../models';
import {
  FEED_SCAN_CAP,
  countryAccepts,
  dedupeRows,
  feedCollections,
  jobDoc,
  liveJobFilter,
  resolveCountry,
} from './jobs';

export interface CompanyRow {
  /** Normalised name — stable key for the organisation (also its briefs row id). */
  key: string;
  name: string;
  count: number;
  brief: string;
  /** Employer logo URL from the job postings ('' when the board never carried one). */
  logo: string;
}

/** The employer logo a posting carries, if any. */
export function jobLogo(job: JobDoc): string {
  for (const field of ['organization_image_url', 'image_url'] as const) {
    const value = job[field];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return '';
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
  const byKey = new Map<string, { name: string; count: number; logo: string }>();
  for (const job of jobs) {
    const name = String(job.organization ?? '').trim();
    if (!name) continue;
    const key = companyKey(name);
    const row = byKey.get(key);
    const logo = jobLogo(job);
    if (row) {
      row.count += 1;
      if (!row.logo && logo) row.logo = logo;
    } else byKey.set(key, { name, count: 1, logo });
  }
  return [...byKey.entries()]
    .map(([key, row]) => ({
      key,
      name: row.name,
      count: row.count,
      brief: briefs.get(key) ?? '',
      logo: row.logo,
    }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

async function list(ctx: Ctx): Promise<Response> {
  const { state } = ctx;
  const live = liveJobFilter();
  const country = resolveCountry(null, null);
  const jobs: JobDoc[] = [];
  for (const [, collection] of feedCollections(state, 'all')) {
    const rows = await collection.find(live, { limit: FEED_SCAN_CAP });
    for (const job of rows) {
      if (!countryAccepts(job, country)) continue;
      jobs.push(job);
    }
  }
  // Collapse the same vacancy posted by two boards, exactly like the feed does, so the
  // counts here add up to the feed's total.
  const deduped = dedupeRows(jobs.map((job) => [0, job] as [number, JobDoc]))[0].map(([, job]) => job);
  const briefRows = await state.db.coll<{ brief?: string }>('organisations').find({});
  const briefs = new Map<string, string>();
  for (const row of briefRows) {
    if (row.brief) briefs.set(String((row as { _id?: string })._id ?? ''), String(row.brief));
  }
  const companies = groupCompanies(deduped, briefs);
  return ok(companies, { total: companies.length });
}

// GET /companies/:key — one organisation: its brief and its live jobs, newest first.
async function detail(ctx: Ctx): Promise<Response> {
  const { state } = ctx;
  const key = companyKey(ctx.params.key);
  const live = liveJobFilter();
  const country = resolveCountry(null, null);
  const liveJobs: JobDoc[] = [];
  for (const [, collection] of feedCollections(state, 'all')) {
    const rows = await collection.find(live, { limit: FEED_SCAN_CAP });
    for (const job of rows) {
      if (!countryAccepts(job, country)) continue;
      liveJobs.push(job);
    }
  }
  // Same dedupe as the feed: the same vacancy posted by two boards is one listing.
  const unique = dedupeRows(liveJobs.map((job) => [0, job] as [number, JobDoc]))[0].map(([, job]) => job);
  const jobs = unique.filter((job) => companyKey(String(job.organization ?? '')) === key);
  const briefRow = await state.db
    .coll<{ brief?: string; name?: string }>('organisations')
    .findOne({ _id: key });
  if (jobs.length === 0 && !briefRow) throw notFound('Organisation not found');
  const postedKey = (job: JobDoc): string => {
    const posted = String(job.posted_date ?? '');
    return posted || String(job.created_at ?? '').slice(0, 10);
  };
  jobs.sort((a, b) => {
    const byPosted = postedKey(b).localeCompare(postedKey(a));
    if (byPosted !== 0) return byPosted;
    const byCreated = String(b.created_at ?? '').localeCompare(String(a.created_at ?? ''));
    if (byCreated !== 0) return byCreated;
    return String(b._id ?? '').localeCompare(String(a._id ?? ''));
  });
  const name =
    (briefRow && typeof briefRow.name === 'string' && briefRow.name) ||
    String(jobs[0]?.organization ?? ctx.params.key);
  const brief = briefRow && typeof briefRow.brief === 'string' ? briefRow.brief : '';
  const logo = jobs.map(jobLogo).find((url) => url !== '') ?? '';
  return ok(
    { company: { key, name, count: jobs.length, brief, logo }, jobs: jobs.map(jobDoc) },
    { total: jobs.length },
  );
}

export const routes: RouteDef[] = [
  { method: 'GET', pattern: '/companies', auth: 'public', cache: true, handler: list },
  { method: 'GET', pattern: '/companies/:key', auth: 'public', cache: true, handler: detail },
];
