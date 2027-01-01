// Port of src/routes/jobs.rs — the public feed + detail, the member's saved list and match
// list, and the internal ingest / sources / deadline-backfill routes.
//
// The visibility rule (`liveJobFilter`), the country gate, the de-duplication and the
// 0–100 matcher score each have ONE definition here, shared by the feed, the matcher and
// every other surface that lists jobs.
import { badRequest, notFound } from '../error';
import { ok, queryBool, queryInt, readJson, requireUser, type Ctx, type RouteDef } from '../http';
import type { AppState } from '../state';
import type { Collection } from '../db';
import type { FeedScope, JobDoc, JobInput } from '../models';
import {
  ALL_COUNTRIES,
  SOMALIA,
  defaultForMember,
  fromLocation,
  isForeignLooking,
} from '../country';
import { escapeRegex, nairobiDaysAgo, nairobiToday, nowIso, uuidId, slugifyTitle } from '../util';
import { categoryFromSlug, categorySlug } from '../categories';

export type { FeedScope };

export const routes: RouteDef[] = [
  // Static segments are registered before `/jobs/:id` so the router picks the literal path
  // (Axum's radix router prefers static segments over `{id}`).
  { method: 'GET', pattern: '/jobs/match', auth: 'protected', handler: matchJobs },
  { method: 'GET', pattern: '/jobs/saved', auth: 'protected', handler: listSaved },
  { method: 'POST', pattern: '/jobs/:id/save', auth: 'protected', handler: saveJob },
  { method: 'DELETE', pattern: '/jobs/:id/save', auth: 'protected', handler: unsaveJob },
  { method: 'GET', pattern: '/jobs', auth: 'optional', cache: true, handler: list },
  { method: 'GET', pattern: '/jobs/:id', auth: 'public', cache: true, handler: getById },

  { method: 'GET', pattern: '/internal/sources', auth: 'internal', handler: sources },
  { method: 'POST', pattern: '/internal/jobs', auth: 'internal', handler: ingestJobs },
  // The bot has no bearer token, so `GET /jobs/match` is unreachable from Discord. This is
  // the same payload shape addressed by the member's Discord identity, which is what
  // "/jobs for me" means in the product.
  { method: 'GET', pattern: '/internal/jobs/for-user/:discord_id', auth: 'internal', handler: jobsForUser },
  // Deadline backfill: a second, slower pass whose only job is to visit postings that
  // publish no closing date on their card and read it off the page itself.
  { method: 'GET', pattern: '/internal/jobs/missing-deadline', auth: 'internal', handler: missingDeadline },
  { method: 'POST', pattern: '/internal/jobs/:id/deadline', auth: 'internal', handler: setDeadline },
];

/// How long a job with no closing date stays visible, counted from `posted_date` and
/// falling back to `created_at` when the board never showed a posting date.
export const UNDATED_JOB_LIFETIME_DAYS = 14;

/// How many rows the feed reads before collapsing and paging them. A page is at most 100
/// rows, so this is the headroom dedupe needs; `meta.scanned` and `meta.total` show when a
/// caller has run into it.
export const FEED_SCAN_CAP = 500;

/// Default cut-off, overridden by `MATCH_THRESHOLD` (see src/config.rs).
export const MATCH_THRESHOLD_DEFAULT = 60;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Rust `str::to_ascii_lowercase` — only A–Z are folded. */
function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function eqIgnoreAscii(a: string, b: string): boolean {
  return asciiLower(a) === asciiLower(b);
}

/** Rust `&str::cmp` — bytewise/lexicographic ordering, -1 / 0 / 1. */
function cmpStr(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asArray(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

/** `(total as f64 / limit as f64).ceil() as u64` — 0 when total is 0. */
function totalPages(total: number, limit: number): number {
  return Math.ceil(total / limit);
}

/**
 * The JSON shape of a stored job, matching `JobDoc`'s serde output: snake_case keys, the
 * non-optional strings defaulted to `""`, `deadline` ALWAYS present (null when the board
 * listed none), and the `Option` fields omitted when null.
 */
export function jobDoc(job: JobDoc): Record<string, any> {
  // Jobify is an independent board: the originating scrape source (somalijobs / unjobs /
  // qaranjobs), its external_id and its outbound URL are internal only — never serialised
  // to clients. Clients see the posting itself and its full description.
  const out: Record<string, any> = {
    _id: job._id,
    // The public page path: /jobs/<slug>. Falls back to the id for rows not backfilled yet.
    slug: asString(job.slug) || job._id,
    title: asString(job.title),
    organization: asString(job.organization),
  };
  if (job.location !== null && job.location !== undefined) out.location = job.location;
  // Always serialised, including as null (derived once at ingest from `location`).
  out.country = job.country ?? null;
  out.description = asString(job.description);
  out.requirements = asArray(job.requirements);
  out.qualifications = asArray(job.qualifications);
  if (job.posted_date !== null && job.posted_date !== undefined) out.posted_date = job.posted_date;
  // A client cannot tell "no closing date was listed" from "the field is missing" if the
  // key vanishes, and a job list renders those two differently.
  out.deadline = job.deadline ?? null;
  if (job.deadline_checked_at !== null && job.deadline_checked_at !== undefined) {
    out.deadline_checked_at = job.deadline_checked_at;
  }
  if (job.category !== null && job.category !== undefined) out.category = job.category;
  if (job.employment_type !== null && job.employment_type !== undefined) {
    out.employment_type = job.employment_type;
  }
  if (job.salary !== null && job.salary !== undefined) out.salary = job.salary;
  // The employer's logo/image (from the posting page) — a client displays it on the card.
  if (job.organization_image_url) out.organization_image_url = job.organization_image_url;
  if (job.image_url) out.image_url = job.image_url;
  // ToR / job-description files attached by an employer posting.
  if (Array.isArray(job.attachments) && job.attachments.length > 0) {
    out.attachments = job.attachments;
  }
  out.created_at = asString(job.created_at);
  out.updated_at = asString(job.updated_at);
  return out;
}

// ---------------------------------------------------------------------------
// Feed scope (which collection(s) one read uses)
// ---------------------------------------------------------------------------
//
// This replaces the old `kind` field inside a document: the collection a row lives in IS
// its kind, so a read chooses a destination instead of adding a query clause. Both
// collections are read and merged when the caller asks for both (or says nothing).
//
// The TS spelling of `FeedScope` is the union in models.ts: 'job' | 'tender' | 'all'.

/**
 * The `?kind=` vocabulary. Absent, blank, `both` and `all` mean both collections;
 * anything that is not a job or a tender spelling is a 400, because a typo must not
 * silently widen a list from one kind to two.
 */
export function parseFeedScope(raw: string | null | undefined): FeedScope {
  const value = raw === null || raw === undefined ? '' : asciiLower(raw.trim());
  if (value === '' || value === 'both' || value === 'all') return 'all';
  if (value === 'job' || value === 'jobs') return 'job';
  if (value === 'tender' || value === 'tenders') return 'tender';
  throw badRequest(`kind must be "job" or "tender" — got '${value}'`);
}

/**
 * The stored preference (`users.wants`). Applied leniently: it is data written by an
 * earlier version, so an unrecognised value means both rather than a 400.
 */
export function feedScopeFromPreference(raw: string | null | undefined): FeedScope {
  try {
    return parseFeedScope(raw);
  } catch {
    return 'all';
  }
}

/** The collections this scope reads, each with the label its rows should report. */
export function feedCollections(state: AppState, scope: FeedScope): Array<[string, Collection<JobDoc>]> {
  const jobs = state.db.jobs as unknown as Collection<JobDoc>;
  const tenders = state.db.tenders as unknown as Collection<JobDoc>;
  if (scope === 'job') return [['job', jobs]];
  if (scope === 'tender') return [['tender', tenders]];
  return [
    ['job', jobs],
    ['tender', tenders],
  ];
}

/**
 * Read one document by id from whichever collection holds it. Used by the paths that only
 * have an id in hand — a saved row, a queued notification, "not a fit" — because a client
 * passes the id it was given and must not have to know the kind.
 */
export async function findAnyJob(state: AppState, id: string): Promise<JobDoc | null> {
  const job = await (state.db.jobs as unknown as Collection<JobDoc>).findOne({ _id: id });
  if (job) return job;
  return (state.db.tenders as unknown as Collection<JobDoc>).findOne({ _id: id });
}

// ---------------------------------------------------------------------------
// Country filter
// ---------------------------------------------------------------------------

/**
 * The country a request is asking for: `?country=` when given, otherwise the member's own
 * country, otherwise Somalia. `all` is passed through as its own sentinel and turns the
 * filter off.
 */
export function resolveCountry(
  requested: string | null | undefined,
  memberLocation: string | null | undefined,
): string {
  const raw = typeof requested === 'string' ? requested.trim() : '';
  if (raw === '') return defaultForMember(memberLocation ?? null);
  const lower = asciiLower(raw);
  if (lower === ALL_COUNTRIES) return lower;
  // A two- or three-letter code, nothing else. A typo must not silently answer "all".
  if (lower.length > 3 || !/^[A-Za-z]*$/.test(lower)) {
    throw badRequest(`country must be a short country code or "${ALL_COUNTRIES}" — got '${lower}'`);
  }
  return lower;
}

/**
 * The Mongo clause for a country filter. `undefined` means every country (the `all`
 * escape).
 *
 * The Somali default also admits rows with NO stored country: whether such a row belongs
 * is decided from its location text (`countryAccepts`), because "unknown and
 * foreign-looking" cannot be expressed as a clause without re-implementing the mapping as
 * a regex.
 */
export function countryQueryClause(wanted: string): Record<string, any> | undefined {
  if (wanted === ALL_COUNTRIES) return undefined;
  if (wanted === SOMALIA) {
    return {
      $or: [{ country: SOMALIA }, { country: null }],
    };
  }
  return { country: wanted };
}

/** The country of one job: the stored field when it has one, otherwise the location text. */
function jobCountry(job: JobDoc): string | null {
  const raw = typeof job.country === 'string' ? job.country.trim() : '';
  if (raw !== '') return raw;
  return fromLocation(job.location ?? null) ?? null;
}

/**
 * Whether one job belongs in a list for `wanted`.
 *
 * A job with no derivable country is kept only in the Somali default and only when its
 * location says nothing foreign: the conservative side of the error is "do not show a
 * Djibouti job to a Somali member", so an unknown-but-unforeign row ("Multiple Locations")
 * stays, and an unknown row that names another country does not.
 */
export function countryAccepts(job: JobDoc, wanted: string): boolean {
  if (wanted === ALL_COUNTRIES) return true;
  const code = jobCountry(job);
  if (code !== null) return eqIgnoreAscii(code, wanted);
  return wanted === SOMALIA && !isForeignLooking(job.location ?? null);
}

// ---------------------------------------------------------------------------
// Search tokens
// ---------------------------------------------------------------------------

/** Words a member writes but no advert contains: dropped from the query so they cannot
 * make an otherwise-good search return nothing. */
const SEARCH_STOPWORDS: ReadonlySet<string> = new Set([
  'the',
  'and',
  'for',
  'with',
  'any',
  'all',
  'job',
  'jobs',
  'vacancy',
  'vacancies',
  'in',
  'of',
  'at',
  'on',
  'or',
  'to',
  'a',
  'an',
  'work',
  'working',
]);

const ALNUM = /[\p{L}\p{N}]/u;
const TRIM_NON_ALNUM = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;

/**
 * Splits a typed query into the words that must all be present. At most six, so a pasted
 * paragraph cannot turn into six regex scans per row.
 */
function searchTokens(raw: string): string[] {
  const tokens: string[] = [];
  for (const word of raw.split(/[\s,;/]+/)) {
    const cleaned = word.replace(TRIM_NON_ALNUM, '').toLowerCase();
    if ([...cleaned].length < 3 || SEARCH_STOPWORDS.has(cleaned)) continue;
    if (!tokens.includes(cleaned)) tokens.push(cleaned);
    if (tokens.length === 6) break;
  }
  return tokens;
}

// ---------------------------------------------------------------------------
// Feed ordering
// ---------------------------------------------------------------------------

type FeedSort = 'newest' | 'closing';

/**
 * The `?sort=` vocabulary. Absent/blank means newest; anything else is a 400, because a
 * typo must not silently decide the order a member reads their results in.
 */
function parseFeedSort(raw: string | null | undefined): FeedSort {
  const value = raw === null || raw === undefined ? '' : asciiLower(raw.trim());
  if (value === '' || value === 'newest' || value === 'new') return 'newest';
  if (value === 'closing' || value === 'closing_soon' || value === 'deadline') return 'closing';
  throw badRequest(`sort must be "newest" or "closing" — got '${value}'`);
}

// ---------------------------------------------------------------------------
// De-duplication: the same vacancy carried by two boards
// ---------------------------------------------------------------------------
//
// Two sources routinely carry one posting — somalijobs and unjobs both list "Chief of
// Section, Human Resources Management" — and a member sees the same job twice. There is no
// shared id to join on, so the match is on the only thing both boards agree about: the
// title, the employer, and the place. Anything less certain is kept, because hiding a real
// job is worse than showing one twice.

/**
 * Lowercased alphanumeric words joined by single spaces. Punctuation is dropped, so
 * "Chief of Section, Human Resources Management, P5" and "Chief Of Section Human Resources
 * Management P5" are the same key. Apostrophes are DELETED rather than turned into a space,
 * because the two boards spell the same employer "Children's" and "CHILDRENS" — splitting
 * there would make one employer look like two ("children s" versus "childrens").
 */
export function normalised(value: string): string {
  const words: string[] = [];
  let current = '';
  for (const character of value) {
    if (ALNUM.test(character)) {
      current += character.toLowerCase();
    } else if (character === "'" || character === '\u2019') {
      // Delete the apostrophe, keep the word joined.
    } else if (current !== '') {
      words.push(current);
      current = '';
    }
  }
  if (current !== '') words.push(current);
  return words.join(' ');
}

/**
 * `shorter` is the opening words of `longer` — "UNICEF" against "UNICEF United Nations
 * Childrens Fund". Four characters minimum and a word boundary, so a two-letter stub cannot
 * prefix-match a different employer.
 */
function isWordPrefix(shorter: string, longer: string): boolean {
  return (
    [...shorter].length >= 4 &&
    longer.startsWith(shorter) &&
    longer.charAt(shorter.length) === ' '
  );
}

function atMostOneEdit(left: string, right: string): boolean {
  const a = [...left];
  const b = [...right];
  if (Math.abs(a.length - b.length) > 1) return false;
  const [longer, shorter] = a.length >= b.length ? [a, b] : [b, a];
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < longer.length && j < shorter.length) {
    if (longer[i] === shorter[j]) {
      i += 1;
      j += 1;
      continue;
    }
    edits += 1;
    if (edits > 1) return false;
    if (longer.length === shorter.length) {
      i += 1;
      j += 1;
    } else {
      i += 1;
    }
  }
  return edits + (longer.length - i) + (shorter.length - j) <= 1;
}

/**
 * Two employers are the same when their words are the same (in any order) or one is the
 * opening words of the other. The boards carry "UNICEF" and "UNICEF - United Nations
 * Children's Fund" for one vacancy, and "ICRC (International Committee of the Red Cross)"
 * and "International Committee of the Red Cross (ICRC)" for another.
 */
function organisationsRelated(left: string, right: string): boolean {
  const leftKey = organisationKey(left);
  const rightKey = organisationKey(right);
  if (leftKey === '' || rightKey === '') return leftKey === rightKey;
  if (leftKey === rightKey) return true;
  const leftText = normalised(left);
  const rightText = normalised(right);
  return isWordPrefix(leftText, rightText) || isWordPrefix(rightText, leftText);
}

/**
 * The employer as an order-insensitive key. The boards disagree about where the acronym
 * goes — "ICRC (International Committee of the Red Cross)" and "International Committee of
 * the Red Cross (ICRC)" are one employer — so the words are sorted before comparing.
 */
function organisationKey(value: string): string {
  const words = normalised(value).split(' ');
  words.sort();
  return words.join(' ');
}

/**
 * Two locations name the same place when one is a prefix of the other: "Hargeisa" and
 * "Hargeisa, Somaliland" are one place, while "Garowe" and "Baidoa" are not. A missing
 * location only matches another missing one, because a shared title and employer in two
 * different cities can genuinely be two postings.
 */
function locationsRelated(left: string | null | undefined, right: string | null | undefined): boolean {
  const l = left ? normalised(left) : '';
  const r = right ? normalised(right) : '';
  if (l === '' && r === '') return true;
  if (l === '' || r === '') return false;
  if (l === r) return true;
  // "Mogadishu" opens "Mogadishu, Somalia", and is also contained in "Heliwa, Mogadishu,
  // Somalia" — both are the same place.
  const shorterOpens = isWordPrefix(l, r) || isWordPrefix(r, l);
  const shorterInside = ` ${r} `.includes(` ${l} `) || ` ${l} `.includes(` ${r} `);
  if (shorterOpens || shorterInside) return true;
  // A one-letter spelling difference in the TOWN is the same place:
  // Garowe/Garoowe, Dhobley/Dhoobley, Hargeisa/Hargeysa — including when one board appends
  // the country ("Garoowe, Somalia"). Two different towns ("Garowe"/"Baidoa") are three
  // edits apart, so this cannot merge them.
  const leftTown = l.split(' ')[0] ?? '';
  const rightTown = r.split(' ')[0] ?? '';
  return (
    [...leftTown].length >= 5 &&
    [...rightTown].length >= 5 &&
    atMostOneEdit(leftTown, rightTown)
  );
}

/**
 * Which source wins when two rows are the same vacancy and everything else is equal.
 * Somalijobs is the primary Somalia board, so it holds the canonical URL and description.
 */
function sourceRank(source: unknown): number {
  switch (asciiLower(String(source ?? '').trim())) {
    case 'somalijobs':
      return 0;
    case 'qaranjobs':
      return 1;
    case 'reliefweb':
      return 2;
    case 'unjobs':
      return 3;
    default:
      return 4;
  }
}

export function sameVacancy(left: JobDoc, right: JobDoc): boolean {
  const title = normalised(asString(left.title));
  if (title === '' || title !== normalised(asString(right.title))) return false;
  if (!organisationsRelated(asString(left.organization), asString(right.organization))) return false;
  return locationsRelated(left.location, right.location);
}

/**
 * Collapse duplicate vacancies, keeping one row per vacancy.
 *
 * The winner is the best row for the member, not the first one read: highest `matchScore`,
 * then the newest `created_at`, then the source priority (somalijobs > qaranjobs >
 * reliefweb > unjobs), then the id so the choice is deterministic. The returned count is
 * how many rows were collapsed, which every list reports as `meta.duplicatesRemoved`.
 */
export function dedupeRows(rows: Array<[number, JobDoc]>): [Array<[number, JobDoc]>, number] {
  const ordered = [...rows];
  ordered.sort((a, b) => {
    if (a[0] !== b[0]) return b[0] - a[0];
    const byCreated = cmpStr(asString(b[1].created_at), asString(a[1].created_at));
    if (byCreated !== 0) return byCreated;
    const bySource = sourceRank(a[1].source) - sourceRank(b[1].source);
    if (bySource !== 0) return bySource;
    return cmpStr(asString(b[1]._id), asString(a[1]._id));
  });

  const kept: Array<[number, JobDoc]> = [];
  let collapsed = 0;
  for (const candidate of ordered) {
    if (kept.some(([, winner]) => sameVacancy(winner, candidate[1]))) {
      collapsed += 1;
      continue;
    }
    kept.push(candidate);
  }
  return [kept, collapsed];
}

// ---------------------------------------------------------------------------
// The visibility rule
// ---------------------------------------------------------------------------

// The single definition of "live" for the feed AND the matcher, so the two can never
// disagree about what a user is allowed to see.
//
// A job is live when:
//   - it has a closing date that has not passed, or
//   - it has no closing date and was posted within 14 days — or, when no posting date is
//     known, was first recorded within 14 days.
//
// This is a VISIBILITY rule and nothing more. It deliberately does not write or derive a
// closing date: an undated job keeps `deadline: null` in every response, so no client can
// render a deadline the board never published. Do not turn `UNDATED_JOB_LIFETIME_DAYS`
// into a synthetic deadline.

/** The visibility rule: a job is visible while its closing date has not passed, or while
 * it is recent enough to be plausibly open (see the note above). */
export function liveJobFilter(): Record<string, any> {
  const today = nairobiToday();
  const cutoff = nairobiDaysAgo(UNDATED_JOB_LIFETIME_DAYS);
  const undatedRecent = {
    $or: [
      { posted_date: { $gte: cutoff } },
      // `null` matches both an explicit null and a missing field.
      { posted_date: null, created_at: { $gte: cutoff } },
    ],
  };
  return {
    $or: [
      { deadline: { $gte: today } },
      { deadline: null, $or: undatedRecent.$or },
      { deadline: '', $or: undatedRecent.$or },
    ],
  };
}

// ---------------------------------------------------------------------------
// Feed score (matchScore for the signed-in feed)
// ---------------------------------------------------------------------------

const SCORE_BASE = 20;
/// The member's education, expressed as the category the degree maps to. This is the base of
/// a match: it is knowledge, not a preference.
const SCORE_CATEGORY_EXACT = 25;
/// A nudge, not a filter: the member's chosen employer type when the organisation name looks
/// like it. See `employerTypeMatches`.
const SCORE_EMPLOYER_TYPE = 5;
/// The member picked this sector in "which sectors do you want to be notified about?".
///
/// That answer is a NOTIFICATION preference, not evidence about the job, so it is a nudge
/// worth 10 — never a gate and never enough on its own (a bare row in a picked sector scores
/// 20 + 25 + 10 = 55, below the cut-off). What decides a match is the member's education
/// (the category) and the positions they have actually worked (the keywords).
const SCORE_POSITION_EXACT = 10;
const SCORE_KEYWORD_TITLE = 15;
const SCORE_KEYWORD_TITLE_MAX = 30;
const SCORE_KEYWORD_DESCRIPTION = 5;
const SCORE_KEYWORD_DESCRIPTION_MAX = 10;
const SCORE_MAX = 100;

function stringList(value: unknown): string[] {
  return asArray(value).filter((item) => typeof item === 'string');
}

/** `MatchProfile::effective_categories` — the derived categories plus anything the member
 * picked explicitly as a notification position. `positions` WIDENS the gate. */
function effectiveCategories(profile: any): string[] {
  const out: string[] = [...stringList(profile?.categories)];
  for (const slug of stringList(profile?.positions)) {
    if (!out.some((seen) => eqIgnoreAscii(seen, slug))) out.push(slug);
  }
  return out;
}

/** `MatchProfile::is_blank` — true when the member has nothing to match on yet. */
function isBlankProfile(profile: any): boolean {
  return stringList(profile?.categories).length === 0 && stringList(profile?.positions).length === 0;
}

/**
 * A job's fit for one profile, as a 0–100 percentage.
 *
 * Returns 0 — never a partial score — when the category is not one the member was decided
 * into, so "outside the gate" is distinguishable from "inside it but weak".
 */
export function scoreJob(job: JobDoc, profile: any): number {
  const category = typeof job.category === 'string' ? job.category : null;
  if (category === null) return 0;
  const gate = effectiveCategories(profile);
  if (!gate.some((wanted) => eqIgnoreAscii(wanted, category))) return 0;

  // The gate is `categories ∪ positions`: a row can be admitted by a SECTOR the member ticked
  // without being in the category their education maps to. Only the latter earns the
  // education bonus — paying it on every admitted row is what let a Management/NGO profile
  // "match" surgeon and nutrition posts (25 + 10 + keywords ≈ 65 with no health background).
  let score = SCORE_BASE;
  if (stringList(profile?.categories).some((wanted) => eqIgnoreAscii(wanted, category))) {
    score += SCORE_CATEGORY_EXACT;
  }

  const title = matchable(asString(job.title));
  const description = matchable(asString(job.description));

  let inTitle = 0;
  let inDescription = 0;
  for (const rawKeyword of stringList(profile?.keywords)) {
    const keyword = matchable(rawKeyword);
    if (keyword === '') continue;
    if (title.includes(keyword)) {
      inTitle = Math.min(inTitle + SCORE_KEYWORD_TITLE, SCORE_KEYWORD_TITLE_MAX);
    } else if (description.includes(keyword)) {
      inDescription = Math.min(inDescription + SCORE_KEYWORD_DESCRIPTION, SCORE_KEYWORD_DESCRIPTION_MAX);
    }
  }
  score += inTitle + inDescription;
  if (stringList(profile?.positions).some((position) => eqIgnoreAscii(position, category))) {
    score += SCORE_POSITION_EXACT;
  }
  if (employerTypeMatches(asString(job.organization), stringList(profile?.employer_types))) {
    score += SCORE_EMPLOYER_TYPE;
  }

  return Math.min(Math.max(score, 0), SCORE_MAX);
}

/**
 * Text prepared for keyword matching: lowercase, `&` spelled out, and the spelling variants
 * that separate a member's answer from an advert collapsed to one form.
 */
function matchable(text: string): string {
  const lowered = text.toLowerCase().replace(/&/g, ' and ');
  const words: string[] = [];
  for (const word of lowered.split(/\s+/)) {
    if (word === '') continue;
    let canonical = word;
    if (word === 'programme' || word === 'programmes' || word === 'programs') canonical = 'program';
    else if (word === 'organisation' || word === 'organisations') canonical = 'organization';
    else if (word === 'centre' || word === 'centres') canonical = 'center';
    words.push(canonical);
  }
  return words.join(' ');
}

/**
 * True when the row's organisation looks like one of the employer types the member chose.
 *
 * A job document carries no employer-type field, so this reads the organisation name. It is a
 * NUDGE worth 5 points, never a filter.
 */
function employerTypeMatches(organization: string, wanted: string[]): boolean {
  if (wanted.length === 0) return false;
  const kind = employerTypeOf(organization);
  return wanted.some((choice) => eqIgnoreAscii(choice, kind));
}

const GOVERNMENT_NEEDLES: readonly string[] = [
  'ministry',
  'federal',
  'government',
  'authority',
  'municipal',
  'city council',
  'district',
  'state house',
  'parliament',
  'bureau',
  'administration of',
];
const NGO_NEEDLES: readonly string[] = [
  'united nations',
  ' un ',
  'unicef',
  'unhcr',
  'wfp',
  'who ',
  'fao',
  'undp',
  'unfpa',
  'unops',
  'iom',
  'ocha',
  'unido',
  'un women',
  'world bank',
  'african union',
  'eu ',
  'european union',
  'nrc',
  'drc',
  'irc',
  'oxfam',
  'save the children',
  'care ',
  'mercy corps',
  'msf',
  'medecins',
  'concern',
  'action against hunger',
  'goal',
  'world vision',
  'caritas',
  'red cross',
  'red crescent',
  'foundation',
  'relief',
  'humanitarian',
  'ngo',
  'consortium',
];
const PRIVATE_NEEDLES: readonly string[] = [
  'ltd',
  'limited',
  ' inc',
  ' llc',
  ' plc',
  'company',
  'co.',
  'group',
  'holdings',
  'bank',
  'telecom',
  'hotel',
  'university',
  'college',
  'school',
  'hospital',
  'airlines',
  'logistics',
  'construction',
  'trading',
  'enterprise',
  'industries',
];

/** "government" / "ngo" / "private" from a name, or "" when nothing matches. */
function employerTypeOf(organization: string): string {
  const name = ` ${organization.toLowerCase()} `;
  if (GOVERNMENT_NEEDLES.some((needle) => name.includes(needle))) return 'government';
  if (NGO_NEEDLES.some((needle) => name.includes(needle))) return 'ngo';
  if (PRIVATE_NEEDLES.some((needle) => name.includes(needle))) return 'private';
  return '';
}

// ---------------------------------------------------------------------------
// GET /jobs — the public feed
// ---------------------------------------------------------------------------

async function list(ctx: Ctx): Promise<Response> {
  const { state, query } = ctx;

  // One read for the match profile the feed scores against. A public caller gets none.
  //
  // The stored `users.location` is deliberately NOT used as a fallback filter. Onboarding
  // no longer asks for one (the product is Somalia-wide), but legacy values survive a
  // read — "Kismayo, Mogadishu" is one substring and matches no single stored location,
  // so falling back to it emptied a signed-in member's whole feed and looked like "no
  // jobs". Only an explicit `?location=` narrows the feed, and existing user data is
  // never rewritten.
  const viewer = ctx.user ? await state.db.users.findOne({ _id: ctx.user.id }) : null;

  // The country every row must be in. An absent `?country=` means the member's own
  // country — their stored location when it maps to one — and Somalia when there is no
  // account at all. Browsing is never "the whole world": the product is Somalia-wide.
  const countryWanted = resolveCountry(query.get('country'), viewer?.location ?? null);

  const filter: Record<string, any> = {};
  const locationRaw = query.get('location');
  if (locationRaw !== null && locationRaw.trim() !== '') {
    filter.location = { $regex: escapeRegex(locationRaw), $options: 'i' };
  }
  const organizationRaw = query.get('organization');
  if (organizationRaw !== null && organizationRaw.trim() !== '') {
    filter.organization = { $regex: escapeRegex(organizationRaw), $options: 'i' };
  }
  const categoryRaw = query.get('category');
  if (categoryRaw !== null && categoryRaw.trim() !== '') {
    filter.category = { $regex: escapeRegex(categoryRaw), $options: 'i' };
  }

  // The words this request searches for, kept for the ranking below: a row whose title
  // carries them is a better answer than one that mentions them in the description.
  let queryTokens: string[] = [];
  // `q` is the documented search parameter; `search` is accepted as the same thing so an
  // older client keeps working. An empty `q` wins over `search`, exactly like `Option::or`.
  const rawSearch = query.get('q') ?? query.get('search') ?? null;
  if (rawSearch !== null && rawSearch.trim() !== '') {
    // A member types "wash officer mogadishu" and means all three words. Each word of 3+
    // characters must appear somewhere in the row, and the filler a person writes around
    // it ("jobs in somalia") is dropped rather than required.
    const tokens = searchTokens(rawSearch);
    queryTokens = [...tokens];
    if (tokens.length === 0) {
      const pattern = { $regex: escapeRegex(rawSearch), $options: 'i' };
      filter.$or = [
        { title: pattern },
        { organization: pattern },
        { description: pattern },
      ];
    } else {
      const required: Record<string, any>[] = [];
      for (const token of tokens) {
        // Word boundaries, not bare substrings: `ict` was matching "distrICT", "vICTim"
        // and "restrICTed" and filling the first page with rows that had nothing to do
        // with IT.
        const pattern = { $regex: `\\b${escapeRegex(token)}\\b`, $options: 'i' };
        // The sector slug is matched loosely on purpose: a member typing "ict" or
        // "finance" means the sector, and the stored value is `ict` /
        // `business_and_finance`, where a word boundary never falls.
        const sector = { $regex: escapeRegex(token), $options: 'i' };
        required.push({
          $or: [
            { title: pattern },
            { organization: pattern },
            { description: pattern },
            { category: sector },
          ],
        });
      }
      filter.$and = required;
    }
  }

  // `kind` now selects a COLLECTION rather than adding a clause: a document no longer
  // carries the field, so there is nothing to filter on. Absent/`both` reads both.
  const scope = parseFeedScope(query.get('kind'));

  const clauses: Record<string, any>[] = [];
  if (Object.keys(filter).length > 0) clauses.push(filter);
  clauses.push(liveJobFilter());
  const countryClause = countryQueryClause(countryWanted);
  if (countryClause) clauses.push(countryClause);
  const combined = clauses.length === 1 ? clauses[0] : { $and: clauses };

  const page = Math.max(queryInt(query, 'page', 1), 1);
  const limit = Math.min(Math.max(queryInt(query, 'limit', 20), 1), 100);
  const rawProfile = viewer?.match_profile ?? null;
  const profile =
    rawProfile && typeof rawProfile === 'object' && !isBlankProfile(rawProfile)
      ? rawProfile
      : undefined;

  // De-duplication has to happen BEFORE paging, or page 1 and page 2 can each carry half
  // of the same vacancy and the member still sees it twice. The feed therefore reads one
  // bounded window, collapses it, and pages the collapsed rows in memory. The window is
  // far larger than any page and than anything the boards currently hold; `meta.scanned`
  // reports how much of it was read so a truncated window is visible rather than silent.
  //
  // Secondary sort on _id keeps pagination stable when many jobs share the same
  // created_at second (batch ingest), instead of repeating or skipping rows.
  // "Newest" is the POSTING date, not when the row happened to be ingested: a job posted on
  // the 21st but scraped on the 31st must not lead a feed whose dates say Dec 21. Rows
  // with no posted_date fall back to created_at in the in-memory sort below (SQLite puts
  // NULLs last in DESC, which is exactly the fallback bucket at the end of the window).
  const options = {
    sort: [
      ['posted_date', -1],
      ['created_at', -1],
      ['_id', -1],
    ] as [string, 1 | -1][],
    limit: FEED_SCAN_CAP,
  };

  // Read a bounded window from EACH selected collection, then merge and sort in memory.
  let scanned = 0;
  let rows: Array<[number, JobDoc]> = [];
  for (const [, collection] of feedCollections(state, scope)) {
    const found = await collection.find(combined, options);
    for (const job of found) {
      // The country gate is re-applied here because a row whose `country` was never
      // derived is decided from its location text, which a Mongo clause cannot do.
      if (!countryAccepts(job, countryWanted)) continue;
      scanned += 1;
      const score = profile ? scoreJob(job, profile) : 0;
      rows.push([score, job]);
    }
  }

  const sort = parseFeedSort(query.get('sort'));
  const deduped = dedupeRows(rows);
  rows = deduped[0];
  const duplicatesRemoved = deduped[1];
  // A search is read top-down, so rows whose TITLE carries the words come first and a row
  // that only mentions them deep in the description comes after — "program manager" was
  // leading with a Chief WASH whose description happened to contain both words.
  if (queryTokens.length > 0) {
    // A word in the title counts double; a word that names the row's sector counts once,
    // so "ict" leads with the ICT-sector postings instead of an alphabetical accident.
    const hits = (job: JobDoc): number => {
      const title = asString(job.title).toLowerCase().replace(/&/g, ' and ');
      const sector = asString(job.category).toLowerCase();
      let total = 0;
      for (const token of queryTokens) {
        const inTitle = title.includes(token);
        const inSector = sector.includes(token);
        total += (inTitle ? 1 : 0) * 2 + (inSector && !inTitle ? 1 : 0);
      }
      return total;
    };
    rows.sort((a, b) => hits(b[1]) - hits(a[1]));
  }
  if (sort === 'newest') {
    // Order by posted date first (the date the card shows); rows without one sort by
    // their ingest time, and ties fall back to created_at then id for stable paging.
    const postedKey = (job: JobDoc): string => {
      const posted = asString(job.posted_date);
      return posted || asString(job.created_at).slice(0, 10);
    };
    rows.sort((a, b) => {
      const byPosted = cmpStr(postedKey(b[1]), postedKey(a[1]));
      if (byPosted !== 0) return byPosted;
      const byCreated = cmpStr(asString(b[1].created_at), asString(a[1].created_at));
      if (byCreated !== 0) return byCreated;
      return cmpStr(asString(b[1]._id), asString(a[1]._id));
    });
  } else {
    // A row with no closing date is not "closing soon": it sorts after every dated row
    // instead of sorting first, which an empty string would have done.
    rows.sort((a, b) => {
      const left = a[1].deadline ?? '9999-12-31';
      const right = b[1].deadline ?? '9999-12-31';
      const byDeadline = cmpStr(String(left), String(right));
      if (byDeadline !== 0) return byDeadline;
      return cmpStr(asString(a[1]._id), asString(b[1]._id));
    });
  }

  const total = rows.length;
  // Category counts over the same live, de-duplicated window: the home "Browse by category"
  // tiles show how many jobs are open per sector without firing 41 separate requests. The
  // counts follow the rest of the query, so an unfiltered feed (the home page) reports the
  // whole live board.
  const categoryCounts: Record<string, number> = {};
  for (const [, job] of rows) {
    const category = asString(job.category);
    if (!category) continue;
    categoryCounts[category] = (categoryCounts[category] ?? 0) + 1;
  }
  const skip = (page - 1) * limit;
  const window = rows.slice(skip, skip + limit);

  // The feed keeps its shape — the same job objects and the same `meta` — and adds ONE
  // field per row for a signed-in member with a profile: `matchScore`, the same 0–100 the
  // dedicated list returns, from the same `scoreJob`. Browsing is not the matcher, so the
  // feed is deliberately NOT cut off at the threshold.
  const scoring = profile !== undefined;
  const data = window.map(([score, job]) => {
    const value: Record<string, any> = jobDoc(job);
    if (scoring) value.matchScore = score;
    return value;
  });

  return ok(data, {
    page,
    limit,
    total,
    totalPages: totalPages(total, limit),
    threshold: state.config.matchThreshold,
    country: countryWanted,
    // How many rows this list collapsed as the same vacancy, and how much of the corpus
    // was read to do it.
    duplicatesRemoved,
    scanned,
    // Live-job count per category slug (only categories with at least one live job).
    categories: categoryCounts,
  });
}

// ---------------------------------------------------------------------------
// Public page slugs (/jobs/<title-slug>)
// ---------------------------------------------------------------------------

/**
 * A unique slug for the job's title within its collection. The base title slug is used
 * when free; collisions get base-2, base-3 … so every posting keeps one stable URL.
 * `selfId` lets an existing row keep its own slug when re-allocating.
 */
export async function allocateJobSlug(
  collection: { findOne(filter: Record<string, any>): Promise<any> },
  title: string,
  selfId?: string,
): Promise<string> {
  const base = slugifyTitle(title) || 'job';
  let candidate = base;
  for (let n = 2; n < 500; n += 1) {
    const clash = await collection.findOne({ slug: candidate });
    if (!clash || (selfId && String(clash._id) === String(selfId))) return candidate;
    candidate = `${base}-${n}`;
  }
  return `${base}-${Date.now()}`;
}

// ---------------------------------------------------------------------------
// GET /jobs/:id — accepts the uuid OR the public slug
// ---------------------------------------------------------------------------

async function getById(ctx: Ctx): Promise<Response> {
  // `job`/`tender` (or the plurals) narrows the lookup to one collection. Absent means
  // "either": the id is looked up in `jobs` first, then `tenders`.
  const scope = parseFeedScope(ctx.query.get('kind'));
  const id = ctx.params.id;

  let found: JobDoc | null = null;
  for (const [, collection] of feedCollections(ctx.state, scope)) {
    // Old links carry the uuid; public links carry the title slug. Both resolve.
    const job =
      (await collection.findOne({ _id: id })) ?? (await collection.findOne({ slug: id }));
    if (job) {
      found = job;
      break;
    }
  }
  if (!found) throw notFound('Job not found');

  return ok(jobDoc(found));
}

// ---------------------------------------------------------------------------
// Per-collection paging (routes/common.rs `paginate`)
// ---------------------------------------------------------------------------

async function paginate(
  collection: Collection<any>,
  filter: Record<string, any>,
  page: number,
  limit: number,
  sort: [string, 1 | -1][],
): Promise<{ rows: any[]; total: number }> {
  const total = await collection.count(filter);
  const skip = (page > 0 ? page - 1 : 0) * limit;
  const rows = await collection.find(filter, { sort, skip, limit });
  return { rows, total };
}

// ---------------------------------------------------------------------------
// GET /jobs/saved
// ---------------------------------------------------------------------------

/**
 * The user's saved jobs, newest save first.
 *
 * Deliberately NOT filtered by the live-job rule. That rule exists so nobody is shown a
 * job that closed weeks ago while browsing; a job the user chose to keep is theirs, and
 * dropping it from their own list is silent data loss. Each job carries its own `deadline`
 * untouched, so a client can mark one that has closed.
 */
async function listSaved(ctx: Ctx): Promise<Response> {
  const { state, query } = ctx;
  const user = requireUser(ctx);
  const page = Math.max(queryInt(query, 'page', 1), 1);
  const limit = Math.min(Math.max(queryInt(query, 'limit', 30), 1), 100);
  const { rows, total } = await paginate(
    state.db.savedJobs,
    { user_id: user.id },
    page,
    limit,
    [
      ['created_at', -1],
      ['_id', -1],
    ],
  );

  const ids: string[] = rows.map((row) => row.job_id);
  const byId = new Map<string, JobDoc>();
  if (ids.length > 0) {
    // A saved row can point at either collection: the save route accepted any id it could
    // find, so the read must look in both or a saved tender silently disappears.
    for (const collection of [state.db.jobs, state.db.tenders]) {
      const found = await collection.find({ _id: { $in: ids } });
      for (const job of found) byId.set(String(job._id), job as JobDoc);
    }
  }

  // Walk the save order, not the job order: `$in` returns jobs in index order, which
  // would quietly undo the newest-first sort the page just made.
  const data: Record<string, any>[] = [];
  for (const row of rows) {
    const key = String(row.job_id);
    const job = byId.get(key);
    if (job === undefined) continue;
    byId.delete(key);
    data.push({ job: jobDoc(job), savedAt: row.created_at });
  }

  return ok(data, {
    page,
    limit,
    total,
    totalPages: totalPages(total, limit),
  });
}

// ---------------------------------------------------------------------------
// POST / DELETE /jobs/:id/save
// ---------------------------------------------------------------------------

/**
 * Save a job. Idempotent: saving twice is one save, and the response says which of the two
 * happened so a client can report it honestly.
 */
async function saveJob(ctx: Ctx): Promise<Response> {
  const { state } = ctx;
  const user = requireUser(ctx);
  const id = ctx.params.id;

  // A save of something that does not exist is a client bug, not an empty list to be
  // discovered later from a saved row pointing at nothing. Either collection counts.
  if ((await findAnyJob(state, id)) === null) throw notFound('Job not found');

  const result = await state.db.savedJobs.updateOne(
    { user_id: user.id, job_id: id },
    {
      $setOnInsert: {
        _id: uuidId(),
        user_id: user.id,
        job_id: id,
        created_at: nowIso(),
      },
    },
    { upsert: true },
  );

  return ok({
    saved: true,
    alreadySaved: result.upsertedId === undefined,
    job_id: id,
  });
}

/**
 * Remove a saved job. Also idempotent: removing something already gone succeeds, because
 * the caller's intent ("this should not be saved") is satisfied either way.
 */
async function unsaveJob(ctx: Ctx): Promise<Response> {
  const { state } = ctx;
  const user = requireUser(ctx);
  const id = ctx.params.id;

  const removed = await state.db.savedJobs.deleteOne({ user_id: user.id, job_id: id });

  return ok({ saved: false, removed: removed > 0, job_id: id });
}

// ---------------------------------------------------------------------------
// GET /internal/sources
// ---------------------------------------------------------------------------

async function sources(ctx: Ctx): Promise<Response> {
  const rows = await ctx.state.db.sources.find({});
  // `SourceConfig` serde shape: `_id` and anything unmodelled are not serialised.
  const data = rows.map((source: any) => {
    const selectors = source?.selectors && typeof source.selectors === 'object' ? source.selectors : {};
    return {
      id: asString(source?.id),
      name: asString(source?.name),
      base_url: asString(source?.base_url),
      listing_url: asString(source?.listing_url),
      type: asString(source?.type),
      enabled: Boolean(source?.enabled),
      selectors: {
        card: asString(selectors.card),
        title: asString(selectors.title),
        organization: asString(selectors.organization),
        location: asString(selectors.location),
        description: asString(selectors.description),
        requirements: asString(selectors.requirements),
        posted_date: asString(selectors.posted_date),
        deadline: asString(selectors.deadline),
        image: asString(selectors.image),
        organization_image: asString(selectors.organization_image),
        qualifications: asString(selectors.qualifications),
        category: asString(selectors.category),
        employment_type: asString(selectors.employment_type),
        salary: asString(selectors.salary),
      },
    };
  });
  return ok(data);
}

// ---------------------------------------------------------------------------
// GET /internal/jobs/missing-deadline + POST /internal/jobs/:id/deadline
// ---------------------------------------------------------------------------

/**
 * `GET /internal/jobs/missing-deadline` — the postings a deadline backfill should revisit:
 * no closing date stored, and either never checked or last checked longer ago than
 * `recheck_after_days`.
 */
async function missingDeadline(ctx: Ctx): Promise<Response> {
  const { state, query } = ctx;
  const limit = Math.min(Math.max(queryInt(query, 'limit', 40), 1), 200);
  const recheck = Math.max(queryInt(query, 'recheck_after_days', 7), 0);
  const cutoff = new Date(Date.now() - recheck * 24 * 3600 * 1000)
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z');

  const filter = {
    deadline: null,
    $or: [
      { deadline_checked_at: { $exists: false } },
      { deadline_checked_at: null },
      { deadline_checked_at: { $lt: cutoff } },
    ],
  };

  const rows: Record<string, any>[] = [];
  for (const [label, collection] of feedCollections(state, 'all')) {
    const found = await collection.find(filter, { sort: [['created_at', -1]], limit });
    for (const job of found) {
      rows.push({
        id: job._id,
        url: asString(job.url),
        source: asString(job.source),
        source_name: asString(job.source_name),
        title: asString(job.title),
        kind: label,
      });
    }
    if (rows.length >= limit) break;
  }
  rows.splice(limit);

  return ok(rows);
}

/** `YYYY-MM-DD` that is a real calendar date in 2020..=2100, or null. */
function validDeadlineDate(raw: string): string | null {
  const trimmed = raw.trim();
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 2020 || year > 2100) return null;
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    return null;
  }
  return trimmed;
}

/**
 * `POST /internal/jobs/{id}/deadline` — the backfill's write. Sets the closing date when it
 * found one, and always stamps `deadline_checked_at`, so a posting whose page genuinely
 * publishes no date is not visited again on every run.
 */
async function setDeadline(ctx: Ctx): Promise<Response> {
  const { state } = ctx;
  const id = ctx.params.id;
  const body = await readJson<any>(ctx.req);
  const field = body !== null && typeof body === 'object' && !Array.isArray(body) ? body.deadline : undefined;
  if (field !== undefined && field !== null && typeof field !== 'string') {
    throw badRequest('Invalid JSON body');
  }

  // `YYYY-MM-DD`, or null to record "visited, the page publishes no closing date".
  const raw = typeof field === 'string' ? field.trim() : '';
  let deadline: string | null = null;
  if (raw !== '') {
    const valid = validDeadlineDate(raw);
    if (valid === null) throw badRequest('deadline must be YYYY-MM-DD');
    deadline = valid;
  }

  const now = nowIso();
  const set: Record<string, any> = { deadline_checked_at: now, updated_at: now };
  if (deadline !== null) set.deadline = deadline;

  for (const [, collection] of feedCollections(state, 'all')) {
    const result = await collection.updateOne({ _id: id }, { $set: set });
    if (result.matchedCount > 0) {
      return ok({ id, deadline, checked_at: now });
    }
  }

  throw notFound(`job '${id}' not found`);
}

// ---------------------------------------------------------------------------
// POST /internal/jobs — ingest
// ---------------------------------------------------------------------------

/** A payload value that is a non-blank string, stored verbatim (Rust:
 * `Option<&str>.filter(|s| !s.trim().is_empty())`). */
function presentText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** Only canonical taxonomy slugs are stored (`src/categories.ts`). Anything else — a
 * board's free text, a mis-cased or hallucinated slug — is dropped instead of polluting
 * `GET /jobs?category=`. */
function canonicalCategory(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const found = categoryFromSlug(raw.trim());
  return found === undefined ? null : categorySlug(found);
}

/**
 * The collection an ingest payload is routed to. "tender" is the only alternative to a
 * job; anything else — absent, blank, mis-cased or unknown — is a job, so the label is
 * never a reason to drop a listing.
 */
function canonicalKind(raw: unknown): FeedScope {
  try {
    return parseFeedScope(typeof raw === 'string' ? raw : null) === 'tender' ? 'tender' : 'job';
  } catch {
    return 'job';
  }
}

function looksLikeJobInput(value: any): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof value.external_id === 'string' &&
    typeof value.source === 'string' &&
    typeof value.title === 'string'
  );
}

/** `#[serde(untagged)] enum IngestPayload { Single(JobInput), Many(Vec<JobInput>) }`. */
function parseIngestPayload(payload: any): JobInput[] {
  if (Array.isArray(payload)) {
    if (payload.every(looksLikeJobInput)) return payload as JobInput[];
  } else if (looksLikeJobInput(payload)) {
    return [payload as JobInput];
  }
  throw badRequest('data did not match any variant of untagged enum IngestPayload');
}

async function ingestJobs(ctx: Ctx): Promise<Response> {
  const { state } = ctx;
  const payload = await readJson<any>(ctx.req);
  const jobs = parseIngestPayload(payload);

  if (jobs.length === 0) throw badRequest('No jobs provided');

  const received = jobs.length;
  let persisted = 0;
  let created = 0;
  let updated = 0;
  let failed = 0;

  for (const input of jobs) {
    const externalId = asString(input.external_id);
    const source = asString(input.source);
    if (externalId.trim() === '' || source.trim() === '') {
      failed += 1;
      continue;
    }

    // A category the taxonomy doesn't know is dropped, not guessed at. The job itself
    // is still good, so this is a warning rather than a failure.
    if (presentText(input.category) !== null && canonicalCategory(input.category) === null) {
      // tracing::warn!("ingest: unrecognized category slug, storing null")
    }

    const now = nowIso();
    const setOnInsert = { _id: uuidId(), created_at: now };

    // Only overwrite fields the payload actually carries. The scraper is not guaranteed
    // to send everything every cycle — enrichment can be disabled, a detail page can
    // fail, a board can stop exposing a field — and a full `$set` would blank whatever
    // an earlier, richer run had stored. Keys the payload always provides (identity,
    // title, url) stay unconditional; the tradeoff is that an empty value can no longer
    // clear a stored one.
    const set: Record<string, any> = {};
    set.external_id = input.external_id;
    set.source = input.source;
    set.title = input.title;
    set.url = asString(input.url);
    set.updated_at = now;

    const sourceName = presentText(input.source_name);
    if (sourceName !== null) set.source_name = sourceName;
    const organization = presentText(input.organization);
    if (organization !== null) set.organization = organization;
    const description = presentText(input.description);
    if (description !== null) set.description = description;
    const location = presentText(input.location);
    if (location !== null) {
      set.location = location;
      // The country is derived from the SAME text, in the same write, so a row can
      // never carry a location and a contradicting country. `null` when the text
      // names no known place: an unrecognised location is not guessed at.
      set.country = fromLocation(location) ?? null;
    }
    const postedDate = presentText(input.posted_date);
    if (postedDate !== null) set.posted_date = postedDate;
    const deadline = presentText(input.deadline);
    if (deadline !== null) set.deadline = deadline;
    const imageUrl = presentText(input.image_url);
    if (imageUrl !== null) set.image_url = imageUrl;
    const organizationImageUrl = presentText(input.organization_image_url);
    if (organizationImageUrl !== null) set.organization_image_url = organizationImageUrl;
    // An absent, blank, or unrecognized slug is skipped rather than written, so a junk
    // value cannot blank a category a previous run got right.
    const category = canonicalCategory(input.category);
    if (category !== null) set.category = category;
    const employmentType = presentText(input.employment_type);
    if (employmentType !== null) set.employment_type = employmentType;
    const salary = presentText(input.salary);
    if (salary !== null) set.salary = salary;
    if (Array.isArray(input.requirements) && input.requirements.length > 0) {
      set.requirements = input.requirements;
    }
    if (Array.isArray(input.qualifications) && input.qualifications.length > 0) {
      set.qualifications = input.qualifications;
    }

    // The kind is a DESTINATION, not a stored field. A tender is upserted into its own
    // collection; anything else is a job. The upsert key (external_id, source) is the
    // same in both, so re-ingesting one listing stays idempotent wherever it lives.
    const scope = canonicalKind(input.kind);
    const collection = scope === 'tender' ? state.db.tenders : state.db.jobs;
    // A stable public slug from the title: assigned once, never regenerated on title edits
    // (changing a link that is already shared/sitemapped is worse than a slightly stale
    // slug). Existing rows without a slug are backfilled on their next ingest.
    const current = await collection.findOne({ external_id: input.external_id, source: input.source });
    if (!current?.slug) {
      set.slug = await allocateJobSlug(collection, input.title, current ? String(current._id) : undefined);
    }
    // A listing has exactly ONE home. Re-ingesting the same (external_id, source) with a
    // different kind would otherwise leave a copy behind in the other collection, so the
    // row is removed from the collection it no longer belongs to, in the same pass that
    // stores it here.
    const other = scope === 'tender' ? state.db.jobs : state.db.tenders;

    // `kind` is removed rather than merely not written: a row ingested before the split
    // still carries it, and re-ingesting is the cheapest moment to drop the stale field.
    const update = {
      $set: set,
      $setOnInsert: setOnInsert,
      $unset: { kind: '' },
    };

    try {
      const result = await collection.updateOne(
        { external_id: input.external_id, source: input.source },
        update,
        { upsert: true },
      );
      try {
        await other.deleteMany({ external_id: input.external_id, source: input.source });
      } catch {
        // `let _ = other.delete_many(...).await;` — best effort.
      }
      // `upsertedId` distinguishes a listing the feed has never carried from one that was
      // already stored and merely had its fields refreshed.
      if (result.upsertedId !== undefined) created += 1;
      else updated += 1;
      persisted += 1;
    } catch {
      // tracing::warn!(… "ingest: job could not be persisted")
      failed += 1;
    }
  }

  return ok({ received, persisted, created, updated, failed });
}

// ---------------------------------------------------------------------------
// Matching: ranked candidates, queued notifications, match_rows
// ---------------------------------------------------------------------------

export interface Ranked {
  rows: Array<[number, JobDoc]>;
  considered: number;
  qualified: number;
  duplicatesRemoved: number;
}

/** The narrowing one matcher read applies, as one value so the call sites cannot pass the
 * country and the kind scope in the wrong order. */
export interface Ranking {
  limit: number;
  threshold: number;
  scope: FeedScope;
  country: string;
}

/**
 * Candidates for a profile, scored, cut off and sorted.
 *
 * The single place that decides what is eligible: the live-job rule, the profile's
 * categories, the user's own rejections, the kind scope, what has already been queued
 * and — the last line — the fit cut-off. The portal list and the automated alert path both
 * come through here, so a row cannot be good enough for one and not the other.
 *
 * `considered` counts every admitted row that was scored; `qualified` counts those at or
 * above `threshold` BEFORE `limit` is applied.
 */
async function rankedCandidates(
  state: AppState,
  profile: any,
  exclusions: any,
  excludeJobIds: string[],
  ranking: Ranking,
): Promise<Ranked> {
  const { limit, threshold, country, scope } = ranking;
  const filter: Record<string, any> = liveJobFilter();

  // What the member asked for, and where they are. Applied as its own `$and` element
  // because `liveJobFilter` already owns the top-level `$or`, and a Document cannot hold
  // one key twice; `?country=all` adds nothing.
  const extra: Record<string, any>[] = [];
  const countryClause = countryQueryClause(country);
  if (countryClause) extra.push(countryClause);
  if (extra.length > 0) filter.$and = extra;

  const gate = effectiveCategories(profile);
  const categories: Record<string, any> = { $in: gate };
  // A rejected category is applied to the query rather than filtered after scoring, so
  // it cannot occupy one of the returned slots.
  const excludedCategories = stringList(exclusions?.excluded_categories);
  if (excludedCategories.length > 0) categories.$nin = excludedCategories;
  filter.category = categories;

  if (excludeJobIds.length > 0) filter._id = { $nin: excludeJobIds };

  // "Not a fit" on an employer, case-insensitive, built from escaped literals so a
  // company name containing regex metacharacters cannot corrupt the pattern.
  const excludedEmployers = stringList(exclusions?.excluded_employers);
  if (excludedEmployers.length > 0) {
    const names = excludedEmployers.map((name) => escapeRegex(name));
    filter.organization = {
      $not: { $regex: `^(${names.join('|')})$`, $options: 'i' },
    };
  }

  // Both collections are read into ONE pool and scored together before the cut-off, the
  // dedupe, the sort and the limit. Scoring each collection and merging afterwards would
  // truncate one kind before the other had a chance to compete for the same slots.
  const options = { limit: 300 };
  let scored: Array<[number, JobDoc]> = [];
  let considered = 0;
  for (const [, collection] of feedCollections(state, scope)) {
    const found = await collection.find(filter, options);
    for (const job of found) {
      // Country first: a member in Somalia is never shown a Djibouti row, and a row
      // whose country was never derived is decided from its location text.
      if (!countryAccepts(job, country)) continue;
      considered += 1;
      const score = scoreJob(job, profile);
      // A 0 means the category gate rejected the row (the query already excludes those,
      // so this is the hand-built-document case). Either way it can never be shown.
      if (score < threshold) continue;
      scored.push([score, job]);
    }
  }

  // Two boards carrying the same vacancy are one row here too, and BEFORE the limit slices
  // the list: otherwise a duplicate can occupy a slot a real job would have taken.
  const deduped = dedupeRows(scored);
  scored = deduped[0];
  const duplicatesRemoved = deduped[1];
  const qualified = scored.length;

  // Recency, then id, as tie-breakers so paging is stable.
  scored.sort((a, b) => {
    if (a[0] !== b[0]) return b[0] - a[0];
    const byCreated = cmpStr(asString(b[1].created_at), asString(a[1].created_at));
    if (byCreated !== 0) return byCreated;
    return cmpStr(asString(b[1]._id), asString(a[1]._id));
  });
  // Rust `scored.truncate(limit as usize)`: a negative limit cast to usize is huge (no
  // truncation), 0 empties the list.
  if (limit >= 0) scored = scored.slice(0, limit);

  return { rows: scored, considered, qualified, duplicatesRemoved };
}

/**
 * Queue one job_match notification per job. A duplicate-key error means the partial
 * unique index caught a repeat, which is the intended outcome rather than a failure (the
 * Rust code treats ANY insert error that way — `.is_ok()`).
 *
 * The cut-off is re-checked here even though `rankedCandidates` already applied it: this is
 * the function that writes the digest, and a row under the threshold reaching a member's
 * phone is the one failure this feature exists to prevent.
 */
async function queueNotifications(
  state: AppState,
  userId: string,
  scored: Array<[number, JobDoc]>,
  threshold: number,
): Promise<number> {
  const now = nowIso();
  let queued = 0;
  for (const [score, job] of scored) {
    if (score < threshold) continue;
    const notification: Record<string, any> = {
      _id: uuidId(),
      user_id: userId,
      notification_type: 'job_match',
      job_id: job._id,
      title: asString(job.title),
      body: asString(job.description),
      match_score: score,
      read: false,
      created_at: now,
    };
    try {
      await state.db.notifications.insertOne(notification);
      queued += 1;
    } catch {
      // Duplicate key (or any other insert error): not counted, not fatal.
    }
  }
  return queued;
}

/** Job ids already queued for a user, so the automated path never repeats one. */
async function queuedJobIds(state: AppState, userId: string): Promise<string[]> {
  const rows = await state.db.notifications.find({ user_id: userId, job_id: { $exists: true } });
  const ids: string[] = [];
  for (const notification of rows) {
    if (notification.job_id !== null && notification.job_id !== undefined) {
      ids.push(notification.job_id);
    }
  }
  return ids;
}

/**
 * The automated path for one user, with no HTTP caller — the alert refresh runs this per
 * subscriber. Returns how many notifications were newly queued.
 *
 * Never queues a row under `MATCH_THRESHOLD`: a member with nothing above the cut-off gets
 * zero rows, which is a correct answer, not a failure.
 */
export async function queueMatchesForUser(state: AppState, userId: string, limit: number): Promise<number> {
  const user = await state.db.users.findOne({ _id: userId });
  if (!user) return 0;
  // No profile means nothing to match on yet: a normal state, not an error.
  const rawProfile = user.match_profile ?? null;
  const profile =
    rawProfile && typeof rawProfile === 'object' && !isBlankProfile(rawProfile) ? rawProfile : null;
  if (profile === null) return 0;
  const threshold = state.config.matchThreshold;
  const exclusions = user.alerts && typeof user.alerts === 'object' ? user.alerts : {};
  const exclude = await queuedJobIds(state, userId);
  // A member who asked for tenders only must not be queued jobs they will never be sent.
  const scope = feedScopeFromPreference(user.wants ?? null);
  // The digest is a Somalia-only list unless the member's own location says otherwise:
  // the same country default the portal and `/jobs` use.
  const countryWanted = defaultForMember(user.location ?? null);
  const ranked = await rankedCandidates(state, profile, exclusions, exclude, {
    limit,
    threshold,
    scope,
    country: countryWanted,
  });
  return queueNotifications(state, userId, ranked.rows, threshold);
}

/** What one matcher read produced, for a caller that must report the decision as well as
 * the rows. `areas` is the stored decision (possibly empty = no usable profile). */
export interface MatchAreas {
  categories: string[];
  source: string;
}

export interface MatchOutcome {
  rows: Array<[number, JobDoc]>;
  areas: MatchAreas;
  /** Rows the gate admitted and the matcher scored, before the cut-off. */
  considered: number;
  /** Rows at or above the cut-off, before `limit`. */
  qualified: number;
  threshold: number;
  /** The country this read was filtered to, so a caller can report it. */
  country: string;
  /** Rows collapsed as the same vacancy carried by two boards. */
  duplicatesRemoved: number;
  /**
   * `no_match_profile` when nothing was decided to match on, `below_threshold` when there
   * is a profile but nothing cleared the cut-off (an honest empty list, not an error), and
   * `ok` otherwise.
   */
  reason: () => 'no_match_profile' | 'ok' | 'no_candidates' | 'below_threshold';
}

function matchOutcomeReason(outcome: {
  areas: MatchAreas;
  rows: Array<[number, JobDoc]>;
  considered: number;
}): 'no_match_profile' | 'ok' | 'no_candidates' | 'below_threshold' {
  if (outcome.areas.categories.length === 0) return 'no_match_profile';
  if (outcome.rows.length > 0) return 'ok';
  // Nothing was even admitted for the profile: an empty tender corpus, or a kind filter
  // with no stock. Reporting `below_threshold` here would claim rows scored low when none
  // were scored.
  if (outcome.considered === 0) return 'no_candidates';
  return 'below_threshold';
}

function makeOutcome(init: Omit<MatchOutcome, 'reason'>): MatchOutcome {
  const outcome: MatchOutcome = { ...init, reason: () => matchOutcomeReason(outcome) };
  return outcome;
}

/**
 * The matcher for a stored account, with no HTTP caller.
 *
 * `GET /jobs/match` (bearer), `GET /internal/jobs/for-user/{discord_id}` and the bot's
 * `GET /internal/discord/matches/{discord_id}` all come through here, so the portal and
 * Discord cannot disagree about what matches — the same reason `liveJobFilter` exists.
 * It always reads, never queues.
 *
 * `scope` selects which collection(s) are read: 'job', 'tender', or 'all' merged into one
 * candidate pool. An empty category list is the "no usable profile" state, which is normal
 * on the way into onboarding.
 */
export async function matchRows(
  state: AppState,
  userId: string,
  limit: number,
  scope: FeedScope,
  countryRequested: string | null | undefined,
  thresholdOverride: number | null | undefined,
): Promise<MatchOutcome> {
  // Browsing passes 0: the member asked what is live in their areas, so every admitted row
  // is listed and ranked rather than hidden under the alert cut-off.
  const threshold =
    thresholdOverride !== null && thresholdOverride !== undefined
      ? Math.min(Math.max(thresholdOverride, 0), 100)
      : state.config.matchThreshold;
  const empty = (country: string): MatchOutcome =>
    makeOutcome({
      rows: [],
      areas: { categories: [], source: '' },
      considered: 0,
      qualified: 0,
      threshold,
      country,
      duplicatesRemoved: 0,
    });

  const user = await state.db.users.findOne({ _id: userId });
  if (!user) return empty(SOMALIA);
  // An explicit `?country=` wins, otherwise the member's own country, otherwise Somalia.
  const countryWanted = resolveCountry(countryRequested, user.location ?? null);
  const exclusions = user.alerts && typeof user.alerts === 'object' ? user.alerts : {};
  const rawProfile = user.match_profile ?? null;
  const profile =
    rawProfile &&
    typeof rawProfile === 'object' &&
    stringList(rawProfile.categories).length > 0
      ? rawProfile
      : null;
  if (profile === null) return empty(countryWanted);

  const ranked = await rankedCandidates(state, profile, exclusions, [], {
    limit,
    threshold,
    scope,
    country: countryWanted,
  });
  const areas: MatchAreas = {
    categories: [...stringList(profile.categories)],
    source: asString(profile.category_source),
  };
  return makeOutcome({
    rows: ranked.rows,
    areas,
    considered: ranked.considered,
    qualified: ranked.qualified,
    threshold,
    country: countryWanted,
    duplicatesRemoved: ranked.duplicatesRemoved,
  });
}

// ---------------------------------------------------------------------------
// GET /jobs/match (protected)
// ---------------------------------------------------------------------------

async function matchJobs(ctx: Ctx): Promise<Response> {
  const { state, query } = ctx;
  const user = requireUser(ctx);
  const limit = Math.min(Math.max(queryInt(query, 'limit', 5), 1), 20);

  const userDoc = await state.db.users.findOne({ _id: user.id });
  const rawProfile = userDoc?.match_profile ?? null;
  const profile = rawProfile && typeof rawProfile === 'object' ? rawProfile : null;
  const exclusions = userDoc?.alerts && typeof userDoc.alerts === 'object' ? userDoc.alerts : {};

  // No profile (or no categories yet) is a normal state on the way in, not an error: the
  // caller branches on `reason` instead of parsing a failure.
  if (profile === null || isBlankProfile(profile)) {
    return ok([], {
      reason: 'no_match_profile',
      threshold: state.config.matchThreshold,
      total: 0,
      considered: 0,
      qualified: 0,
      queued: 0,
    });
  }

  // Already-queued jobs are excluded only on the automated path. The manual list is a
  // live view and keeps showing what the user has already seen.
  const record = queryBool(query, 'record') === true;
  const exclude = record ? await queuedJobIds(state, user.id) : [];
  const threshold = state.config.matchThreshold;
  const countryWanted = resolveCountry(query.get('country'), userDoc?.location ?? null);
  const ranked = await rankedCandidates(state, profile, exclusions, exclude, {
    limit,
    threshold,
    scope: 'all',
    country: countryWanted,
  });
  const queuedCount = record
    ? await queueNotifications(state, user.id, ranked.rows, threshold)
    : 0;

  const data = ranked.rows.map(([score, job]) => ({ job: jobDoc(job), matchScore: score }));

  // An empty list after the cut-off is a normal answer, not an error: `reason` says so and
  // `considered` shows the member the decision was made on real rows rather than none.
  // Same vocabulary as `MatchOutcome::reason`: nothing admitted is `no_candidates`, not a
  // low fit.
  const reason =
    data.length > 0 ? 'ok' : ranked.considered === 0 ? 'no_candidates' : 'below_threshold';
  const total = data.length;
  return ok(data, {
    reason,
    threshold,
    total,
    considered: ranked.considered,
    qualified: ranked.qualified,
    queued: queuedCount,
    country: countryWanted,
    duplicatesRemoved: ranked.duplicatesRemoved,
    // The categories the search actually used: what the interview derived plus whatever
    // the member picked as notification positions.
    categories: effectiveCategories(profile),
    categorySource: asString(profile.category_source),
  });
}

// ---------------------------------------------------------------------------
// GET /internal/jobs/for-user/:discord_id
// ---------------------------------------------------------------------------

function queryIntOpt(query: URLSearchParams, key: string): number | null {
  const raw = query.get(key);
  if (raw === null || raw.trim() === '') return null;
  const n = parseInt(raw, 10);
  return Number.isNaN(n) ? null : n;
}

/**
 * `GET /internal/jobs/for-user/{discord_id}` — the member's own list, addressed by the
 * identity the bot actually holds.
 *
 * The payload is deliberately IDENTICAL to `GET /jobs/match` (`data: [{job, matchScore}]`,
 * the same `meta` keys), so the bot has one shape to render and the portal keeps its own
 * authoritative route. Nothing is queued: this is a read, and `/jobs` must not consume the
 * alert state the daily digest owns.
 *
 * An unknown snowflake is a 404. "No profile yet" is NOT: it is
 * `meta.reason: "no_match_profile"` with an empty list, exactly like the portal.
 */
async function jobsForUser(ctx: Ctx): Promise<Response> {
  const { state, query } = ctx;
  const discordId = ctx.params.discord_id.trim();
  const limit = Math.min(Math.max(queryInt(query, 'limit', 5), 1), 20);
  // `both` is spelled out by a caller that has a stored preference, so accept it. An
  // unknown value is a 400: this is a caller instruction, not stored data.
  const scope = parseFeedScope(query.get('kind'));

  // The snowflake is the account's identity, so an unknown one means no account.
  const link = await state.db.discordLinks.findOne({ discord_id: discordId });
  if (!link) {
    throw notFound('This Discord account is not registered with Jobify yet.');
  }

  const outcome = await matchRows(
    state,
    String(link.user_id),
    limit,
    scope,
    query.get('country'),
    queryIntOpt(query, 'threshold'),
  );
  const data = outcome.rows.map(([score, job]) => ({ job: jobDoc(job), matchScore: score }));

  return ok(data, {
    reason: outcome.reason(),
    threshold: outcome.threshold,
    total: data.length,
    considered: outcome.considered,
    qualified: outcome.qualified,
    queued: 0,
    country: outcome.country,
    duplicatesRemoved: outcome.duplicatesRemoved,
    categories: outcome.areas.categories,
    categorySource: outcome.areas.source,
  });
}
