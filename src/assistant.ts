// Port of src/assistant.rs — the purpose-bound assistant.
//
// This is NOT a chatbot. It answers exactly three kinds of question — job/tender search,
// help with how Jobify works, and the member's own account/credits status — and refuses
// everything else with one fixed sentence. Every fact it states comes from the database or
// from a constant; the model is used to understand the message and, for a search, to
// phrase rows that Rust already selected.
//
// Two cheap calls, temperature 0:
//   1. extraction — message -> `{intent, location, categories, keywords, kind}`, validated
//      here (unknown category slugs are dropped, not repaired). A truncated or unparseable
//      answer — which is what a reasoning model produces when it runs out of output budget
//      mid-object — is retried ONCE with a short nudge before it is read as a refusal; the
//      retry shares the request's single charge.
//   2. phrasing — only for `search`, only after the database returned rows. It receives
//      the rows and nothing else, and is told never to invent a job, employer, deadline
//      or URL. An empty result set never reaches the model at all.
//
// One query is charged per supported answer. `unsupported` answers charge nothing, and a
// provider failure refunds the reservation — a user is never billed for a request that
// produced no grounded answer.

import { CATEGORY_ALL, categoryFromSlug, categorySlug } from './categories';
import { SOMALIA } from './country';
import { charge as chargeCredits, refund, snapshot } from './credits';
import type { Snapshot } from './credits';
import { badRequest, llmUnavailable, notFound, tooManyRequests } from './error';
import { LlmError, systemMessage, userMessage } from './llm';
import type { LlmMessage, LlmReply } from './llm';
import type { JobDoc } from './models';
import {
  countryAccepts,
  countryQueryClause,
  dedupeRows,
  feedCollections,
  liveJobFilter,
} from './routes/jobs';
import { subscriptionFor } from './routes/subscription';
import type { AppState } from './state';
import { escapeRegex, jsonObject, nairobiToday, nowIso, uuidId } from './util';

/// 20 smart queries per user per 10 minutes. In memory on purpose (see `AppState`).
export const RATE_MAX = 20;
export const RATE_WINDOW_MS = 600_000;

/// A search answer is at most three lines, so at most three rows are ever considered.
export const MAX_SEARCH_ROWS = 3;

const MAX_MESSAGE_CHARS = 500;
const MAX_KEYWORDS = 6;
const MAX_TERM_CHARS = 40;
const MAX_CATEGORIES = 5;

/// The routing answer is one small JSON object, but the configured model is a reasoning
/// model: part of every completion budget is spent thinking before the first `{` is
/// emitted. At 300 the answer was cut off on roughly a third of messages (measured against
/// the live provider: 2 of 6 truncated at 300, 0 of 6 at 800), and a truncated answer
/// parsed to `unsupported` — so a job search answered with the refusal sentence. 1000
/// leaves room for the reasoning plus the object; a normal answer still costs ~150-400.
const EXTRACTION_MAX_TOKENS = 1000;
/// The phrasing call writes at most three short lines and needs no reasoning budget.
const PHRASING_MAX_TOKENS = 200;
/// How many extraction calls one message may cost. The second is a retry, not a new
/// question: the same reservation pays for it and it never charges again.
const EXTRACTION_ATTEMPTS = 2;

/// Appended as a second system message on the retry. It says nothing about the message, so
/// the model still has exactly one job — it just stops it re-deriving the routing rules.
const EXTRACTION_RETRY_NUDGE =
  'Your previous answer was cut off. Reply with the JSON object only — no prose, no reasoning.';

/// The only sentence a message outside the three supported purposes ever gets. Fixed, so
/// the bot can rely on it and no model can be argued into answering.
export const UNSUPPORTED_REPLY =
  'I can help with finding jobs and tenders, alerts, your account, or credits. What would you like?';

/// The answer for a search that matched nothing. Deliberately not model-written.
export const NOTHING_MATCHES = 'Nothing live matches that right now.';

/// What a provider failure says. No status code, no upstream body, no key.
export const LLM_FAILURE_MESSAGE =
  'The assistant is unavailable right now. You have not been charged — please try again.';

/// Help is a constant: the rules of the product do not change per user, and a model asked
/// to explain billing is a model that can invent a price.
export const HELP_TEXT =
  'Here is how Jobify works.\n' +
  '• Register: message the bot once. It creates your account from your Discord id — no email needed.\n' +
  '• What it does: it finds live jobs and tenders and sends you the ones that match your profile.\n' +
  "• Alerts: set your sectors, skills and location with the bot's profile command, and alerts start automatically. You can pause them any time.\n" +
  '• Search: ask me things like "warehouse jobs in Hargeisa" or "tenders for construction".\n' +
  '• Credits: each smart question costs 1 query. You get 30 free queries every 30 days; after that you buy credits. Use the Buy Credits action in the bot to top up.';

export type Intent = 'search' | 'help' | 'status' | 'unsupported';

/** `Intent::as_str`. */
export function intentAsStr(intent: Intent): string {
  return intent;
}

export type SearchKind = 'job' | 'tender' | 'both';

/// The validated routing decision. This — not the raw model output — drives the query.
export interface Routed {
  intent: Intent;
  location: string | null;
  categories: string[];
  keywords: string[];
  kind: SearchKind;
}

function routedUnsupported(): Routed {
  return {
    intent: 'unsupported',
    location: null,
    categories: [],
    keywords: [],
    kind: 'both',
  };
}

/// The shape the extraction call is asked for. Every field defaults so a truncated or
/// partial answer degrades to `unsupported` instead of failing the request.
interface RawExtraction {
  intent: string;
  location: string | null;
  categories: string[];
  keywords: string[];
  kind: string | null;
}

const asciiLower = (value: string): string => value.replace(/[A-Z]/g, (c) => c.toLowerCase());

const charCount = (value: string): number => [...value].length;

function cleanTerm(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed === '' || charCount(trimmed) > MAX_TERM_CHARS) {
    return undefined;
  }
  return trimmed;
}

const hasOwn = (value: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

/**
 * The `serde` deserialization of `RawExtraction`: a missing field takes its default, but a
 * present field of the wrong type fails the whole object (which is what a truncated answer
 * looks like). Returns `null` on failure.
 */
function parseRawExtraction(object: string): RawExtraction | null {
  let value: unknown;
  try {
    value = JSON.parse(object);
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;

  let intent = '';
  if (hasOwn(source, 'intent')) {
    if (typeof source.intent !== 'string') return null;
    intent = source.intent;
  }

  let location: string | null = null;
  if (hasOwn(source, 'location') && source.location !== null) {
    if (typeof source.location !== 'string') return null;
    location = source.location;
  }

  const list = (key: string): string[] | null => {
    if (!hasOwn(source, key)) return [];
    const items = source[key];
    if (!Array.isArray(items)) return null;
    const out: string[] = [];
    for (const item of items) {
      if (typeof item !== 'string') return null;
      out.push(item);
    }
    return out;
  };
  const categories = list('categories');
  if (categories === null) return null;
  const keywords = list('keywords');
  if (keywords === null) return null;

  let kind: string | null = null;
  if (hasOwn(source, 'kind') && source.kind !== null) {
    if (typeof source.kind !== 'string') return null;
    kind = source.kind;
  }

  return { intent, location, categories, keywords, kind };
}

/**
 * Parse AND validate the extraction answer.
 *
 * A category slug the taxonomy does not know is dropped rather than repaired: the query
 * then simply does not filter on it, which returns more rows instead of silently
 * returning none for a slug nobody stores.
 *
 * `null` means the answer was not a routing decision at all — no JSON object, or an object
 * that does not deserialize (which is what a truncated answer looks like). That is a
 * retryable failure, unlike an object that says `unsupported`, which is the model's own
 * verdict and must NOT be retried. `parseExtraction` is the degrading wrapper for callers
 * that only want the decision.
 */
export function parseAnswer(raw: string): Routed | null {
  const object = jsonObject(raw);
  if (object === null) return null;
  const extraction = parseRawExtraction(object);
  if (extraction === null) return null;

  const intentValue = asciiLower(extraction.intent.trim());
  const intent: Intent =
    intentValue === 'search'
      ? 'search'
      : intentValue === 'help'
        ? 'help'
        : intentValue === 'status'
          ? 'status'
          : 'unsupported';
  if (intent === 'unsupported') {
    return routedUnsupported();
  }

  const categories: string[] = [];
  for (const value of extraction.categories) {
    const category = categoryFromSlug(value.trim());
    if (category !== undefined) {
      const slug = categorySlug(category);
      if (!categories.includes(slug)) {
        categories.push(slug);
      }
    }
    if (categories.length >= MAX_CATEGORIES) {
      break;
    }
  }

  const keywords: string[] = [];
  for (const value of extraction.keywords) {
    const term = cleanTerm(value);
    if (term === undefined) {
      continue;
    }
    if (!keywords.some((kept) => asciiLower(kept) === asciiLower(term))) {
      keywords.push(term);
    }
    if (keywords.length >= MAX_KEYWORDS) {
      break;
    }
  }

  const cleanLocation =
    extraction.location !== null ? cleanTerm(extraction.location) : undefined;
  const location =
    cleanLocation !== undefined ? [...cleanLocation].slice(0, 80).join('') : null;

  const kindRaw = extraction.kind !== null ? asciiLower(extraction.kind.trim()) : undefined;
  const kind: SearchKind =
    kindRaw === 'tender' ? 'tender' : kindRaw === 'job' ? 'job' : 'both';

  return {
    intent,
    location,
    categories,
    keywords,
    kind,
  };
}

/// The routing decision, degrading any unparseable answer to `unsupported`.
export function parseExtraction(raw: string): Routed {
  return parseAnswer(raw) ?? routedUnsupported();
}

function canonicalSlugList(): string {
  return CATEGORY_ALL.map((category) => categorySlug(category)).join(', ');
}

export function extractionMessages(message: string): LlmMessage[] {
  const system =
    `You route ONE message for the Jobify assistant. Jobify helps people find jobs and tenders in Somalia and the region, understand their account, and buy credits. Reply with a single JSON object and nothing else:\n` +
    `{"intent":"search|help|status|unsupported","location":null,"categories":[],"keywords":[],"kind":"job|tender|both"}\n` +
    `Rules:\n` +
    `- search: the member is looking for jobs or tenders. Fill location when a place is named. Fill categories only with slugs from the list below. Put the role or skill words in keywords (at most 4, keep them short). kind is "tender" only when they asked for tenders, "job" when they explicitly excluded tenders, otherwise "both".\n` +
    `- help: how to register, what the bot does, how alerts work, how to change preferences, what credits are, how to buy them.\n` +
    `- status: their own subscription, their own credits, or what was sent to them today.\n` +
    `- unsupported: anything else — general knowledge, opinions, coding, news, chit-chat, writing, translation, or anything not about Jobify's jobs, tenders, alerts, account or credits.\n` +
    `Canonical category slugs: ${canonicalSlugList()}`;
  return [systemMessage(system), userMessage(message)];
}

/**
 * One row of a grounded search answer. Built from `JobDoc`, so every field exists in the
 * database — this structure is the ONLY thing the phrasing call is allowed to talk about.
 *
 * `url` is the exception: it is the job's real source link, carried so the bot can render
 * it, and deliberately EXCLUDED from `renderRows`, which is the row block the phrasing
 * call receives. The model is only ever asked to phrase, never to produce a link, so it
 * cannot rewrite or invent one; the route attaches the URL to the payload after the reply.
 */
export interface SearchRow {
  job_id: string;
  title: string;
  organization: string;
  location: string | null;
  kind: string;
  deadline: string | null;
  url: string | null;
}

/** `SearchRow::to_json` — the wire shape of one row. */
export function searchRowJson(row: SearchRow): Record<string, any> {
  return {
    job_id: row.job_id,
    title: row.title,
    organization: row.organization,
    location: row.location,
    kind: row.kind,
    deadline: row.deadline,
    url: row.url,
  };
}

/**
 * The deterministic rendering used both as the fallback and in the prompt's row block.
 *
 * Carries no URL on purpose: this string is what the phrasing call sees, and a link in the
 * prompt is a link the model could paraphrase or replace. The real source URL travels on
 * `SearchRow.url` to the client instead.
 */
export function renderRows(rows: readonly SearchRow[]): string {
  return rows
    .map((row, index) => {
      const location = row.location ?? 'location not listed';
      const deadline = row.deadline ?? 'no deadline listed';
      return `${index + 1}. ${row.title} — ${row.organization} — ${location} — ${row.kind} — deadline: ${deadline}`;
    })
    .join('\n');
}

/**
 * The phrasing call. The system prompt carries the grounding rules; the user message
 * carries ONLY the rows the database selected. There is deliberately no conversation
 * history, no user profile and no database access behind this call.
 */
export function phrasingMessages(rows: readonly SearchRow[]): LlmMessage[] {
  const system =
    'You write short search-result summaries for Jobify. Use ONLY the rows in the user message. Never invent a job, employer, location, deadline, salary or URL that is not in them, and never add advice or commentary. Write at most 3 short lines, one line per row, plain text. If the rows list is empty, reply exactly: Nothing live matches that right now.';
  const body =
    rows.length === 0 ? 'Rows:\n(no rows)' : `Rows:\n${renderRows(rows)}`;
  return [systemMessage(system), userMessage(body)];
}

/**
 * Keep the model's phrasing only when it stays inside the grounding rules; otherwise use
 * the deterministic rendering of the same rows. A URL is rejected outright because the
 * rows never carry one, so any URL is invented.
 */
export function groundedReply(raw: string, rows: readonly SearchRow[]): string {
  const text = raw.trim();
  const lines = text.split('\n').filter((line) => line.trim() !== '').length;
  if (text === '' || lines === 0 || lines > MAX_SEARCH_ROWS || text.includes('http')) {
    return renderRows(rows);
  }
  return text;
}

/// One answer, as the route returns it.
export interface Answer {
  intent: Intent;
  reply: string;
  rows: SearchRow[];
  credits: Snapshot;
  charged_queries: number;
}

/// Words that carry no discriminating power in a job-search message. Dropping them is what
/// lets an extracted keyword like `"programme officer jobs"` behave like `"programme officer"`.
const STOPWORDS: readonly string[] = [
  'and',
  'in',
  'for',
  'the',
  'of',
  'with',
  'jobs',
  'job',
  'work',
  'vacancy',
  'vacancies',
  'tender',
  'tenders',
  'any',
  'all',
];

/// A pasted paragraph must not turn the query into a huge scan, so only this many
/// discriminating terms are ever used from one message.
const MAX_QUERY_TERMS = 8;

/// The searchable fields, in the order a match is looked for. Title and organization are the
/// ones a user means; location and description are what turns a near-miss into a hit.
const SEARCH_FIELDS: readonly string[] = ['title', 'organization', 'location', 'description'];

const isAlnum = (c: string): boolean => /[\p{L}\p{N}]/u.test(c);

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

/**
 * Split one extracted keyword into the terms that must ALL be present.
 *
 * `"programme officer"` -> `["programme", "officer"]`, `"jobs in the"` -> `[]`. An empty
 * result means the keyword said nothing searchable and must be dropped: an empty AND-group
 * would match every row, which is the bug in the other direction.
 */
export function keywordTerms(keyword: string): string[] {
  const terms: string[] = [];
  for (const raw of keyword.split(/\s+/)) {
    if (raw === '') continue;
    const chars = [...raw];
    let start = 0;
    let end = chars.length;
    const trimmable = (c: string): boolean => !isAlnum(c) && c !== '-' && c !== "'";
    while (start < end && trimmable(chars[start])) start += 1;
    while (end > start && trimmable(chars[end - 1])) end -= 1;
    const term = asciiLower(chars.slice(start, end).join(''));
    // Rust checks `term.len()` (bytes) against the character cap.
    if (term === '' || utf8Length(term) > MAX_TERM_CHARS || STOPWORDS.includes(term)) {
      continue;
    }
    if (!terms.includes(term)) {
      terms.push(term);
    }
  }
  return terms;
}

/// Group the routed keywords into AND-groups of terms, ORed across keywords and capped.
export function searchTerms(keywords: readonly string[]): string[][] {
  const groups: string[][] = [];
  let budget = MAX_QUERY_TERMS;
  for (const keyword of keywords) {
    if (budget === 0) {
      break;
    }
    const terms: string[] = [];
    for (const term of keywordTerms(keyword)) {
      if (budget === 0) {
        break;
      }
      if (terms.includes(term)) {
        continue;
      }
      terms.push(term);
      budget -= 1;
    }
    if (terms.length > 0) {
      groups.push(terms);
    }
  }
  return groups;
}

/// The keyword clause: every term of a keyword must appear in one of the searchable fields,
/// and any one keyword may satisfy the query. Returns `undefined` when nothing searchable
/// is left, so the caller drops the clause instead of letting it match everything.
export function keywordClause(keywords: readonly string[]): Record<string, any> | undefined {
  const groups = searchTerms(keywords);
  if (groups.length === 0) {
    return undefined;
  }
  const alternatives: Record<string, any>[] = [];
  for (const terms of groups) {
    const perTerm: Record<string, any>[] = [];
    for (const term of terms) {
      const pattern = { $regex: escapeRegex(term), $options: 'i' };
      const fields: Record<string, any>[] = [];
      for (const field of SEARCH_FIELDS) {
        fields.push({ [field]: { ...pattern } });
      }
      perTerm.push({ $or: fields });
    }
    alternatives.push(perTerm.length === 1 ? perTerm[0] : { $and: perTerm });
  }
  return alternatives.length === 1 ? alternatives[0] : { $or: alternatives };
}

/**
 * Live rows for the routed filters. The visibility rule is `liveJobFilter()` — the same
 * function the feed and the matcher use, so the assistant can never offer a job the feed
 * itself would hide.
 */
export async function searchJobs(state: AppState, routed: Routed): Promise<SearchRow[]> {
  const clauses: Record<string, any>[] = [liveJobFilter()];

  if (routed.location !== null && routed.location !== undefined) {
    clauses.push({
      location: { $regex: escapeRegex(routed.location), $options: 'i' },
    });
  }
  if (routed.categories.length > 0) {
    clauses.push({ category: { $in: routed.categories.slice() } });
  }
  const keyword = keywordClause(routed.keywords);
  if (keyword !== undefined) {
    clauses.push(keyword);
  }
  // The same Somalia-first default the feed uses. A free-text answer is a list too, and a
  // Djibouti row must not reach a Somali member through the assistant.
  const countryClause = countryQueryClause(SOMALIA);
  if (countryClause !== undefined) {
    clauses.push(countryClause);
  }
  // The kind is a destination, not a stored field: a search reads the collection(s) the
  // extraction routed to, and each row reports the collection it came from.
  const scope = routed.kind === 'both' ? 'all' : routed.kind === 'tender' ? 'tender' : 'job';

  const filter = clauses.length === 1 ? clauses[0] : { $and: clauses };
  const options = { sort: [['created_at', -1], ['_id', -1]] as [string, 1 | -1][], limit: MAX_SEARCH_ROWS };

  const labels = new Map<string, string>();
  const found: Array<[number, JobDoc]> = [];
  for (const [label, collection] of feedCollections(state, scope)) {
    const jobs = await collection.find(filter, options);
    for (const job of jobs) {
      // A row whose country was never derived is decided from its location text,
      // exactly as the feed and the matcher do it.
      if (!countryAccepts(job, SOMALIA)) {
        continue;
      }
      labels.set(String(job._id), label);
      found.push([0, job]);
    }
  }

  // The same vacancy from two boards is one answer: an assistant reply must not repeat a
  // job. `0` for every row means "no score", so the tie-breaks pick the newest row and
  // then the preferred source.
  const [kept] = dedupeRows(found);
  return kept.map(([, job]) => {
    // A blank URL is no URL: the payload says `null` rather than an empty string a
    // client would render as a dead link.
    const rawUrl = typeof job.url === 'string' ? job.url : '';
    const url = rawUrl.trim() === '' ? null : (job.url as string);
    // The row's kind is the collection it came out of, so the reply keeps the same
    // `kind` field the client has always read.
    const kind = labels.get(String(job._id)) ?? 'job';
    return {
      job_id: String(job._id),
      title: typeof job.title === 'string' ? job.title : '',
      organization: typeof job.organization === 'string' ? job.organization : '',
      location: typeof job.location === 'string' ? job.location : null,
      kind,
      deadline: typeof job.deadline === 'string' ? job.deadline : null,
      url,
    };
  });
}

// Strict RFC3339 date-time shape (what chrono's parse_from_rfc3339 accepts).
const RFC3339_SHAPE =
  /^(\d{4}-\d{2}-\d{2})[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;

/// Rust `date_only`: parse RFC3339 and format `%Y-%m-%d` in the value's own offset, or
/// return the value unchanged when it is not a date.
function dateOnly(value: string): string {
  const match = RFC3339_SHAPE.exec(value);
  return match ? match[1] : value;
}

/// The account answer, built from the member's own rows only.
async function statusReply(state: AppState, userId: string, credits: Snapshot): Promise<string> {
  const subscription: any = await subscriptionFor(state, userId);
  const lines: string[] = [
    `Credits: ${credits.remaining_this_period} of ${credits.monthly_allowance} free queries left this period (ends ${dateOnly(credits.period_end)}), plus ${credits.balance} purchased credits.`,
  ];
  lines.push(
    subscription.status === 'active'
      ? `Subscription: active until ${
          typeof subscription.period_end === 'string'
            ? dateOnly(subscription.period_end)
            : 'the end of the period'
        }.`
      : 'Subscription: none — use Buy Credits to start one.',
  );

  const today = nairobiToday();
  const alertsToday = await state.db.notifications.count({
    user_id: userId,
    created_at: { $gte: today },
  });
  if (alertsToday > 0) {
    const notifications = await state.db.notifications.find(
      { user_id: userId, created_at: { $gte: today } },
      { limit: 3 },
    );
    const titles = notifications.map((notification) =>
      typeof notification.title === 'string' ? notification.title : '',
    );
    lines.push(`I sent you ${alertsToday} alert(s) today: ${titles.join('; ')}.`);
  } else {
    lines.push('I have not sent you any alerts today.');
  }

  return lines.join('\n');
}

async function recordUsage(
  state: AppState,
  userId: string,
  intent: Intent,
  promptTokens: number,
  completionTokens: number,
  charged: number,
  outcome: string,
): Promise<void> {
  const row = {
    _id: uuidId(),
    user_id: userId,
    at: nowIso(),
    intent: intentAsStr(intent),
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    charged_queries: charged,
    outcome,
  };
  // Usage is bookkeeping: a failed insert must not fail an answer the member already has.
  try {
    await state.db.assistantUsage.insertOne(row);
  } catch (err) {
    console.warn(
      `assistant usage row not recorded user_id=${userId} error=${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function llmDetail(err: unknown): string {
  if (err instanceof LlmError) return err.detail();
  return err instanceof Error ? err.message : String(err);
}

/**
 * The one function both `POST /assistant/query` and `POST /internal/assistant/query` call.
 *
 * Order matters: rate limit, then reserve, then work. The reservation means a 402 lands
 * before any provider call, and every failure after it refunds.
 */
export async function answer(state: AppState, userId: string, message: string): Promise<Answer> {
  const text = (typeof message === 'string' ? message : '').trim();
  if (text === '') {
    throw badRequest('message must not be empty');
  }
  if (charCount(text) > MAX_MESSAGE_CHARS) {
    throw badRequest(`message must be ${MAX_MESSAGE_CHARS} characters or fewer`);
  }
  if (!state.assistantLimiter.check(userId)) {
    throw tooManyRequests('You are asking too quickly. Please wait a few minutes and try again.');
  }

  const reserved = await chargeCredits(state, userId);

  // Extraction, with at most one retry. A reasoning model can spend the whole output
  // budget thinking and leave the JSON unfinished; that answer is not a refusal, so it is
  // re-asked once rather than answered with the refusal sentence. The reservation above is
  // shared by both attempts, so a retry costs the user nothing extra.
  const messages: LlmMessage[] = extractionMessages(text);
  let routed: Routed | null = null;
  let promptTokens = 0;
  let completionTokens = 0;
  for (let attempt = 1; attempt <= EXTRACTION_ATTEMPTS; attempt++) {
    let reply: LlmReply;
    try {
      reply = await state.llm.complete({
        messages: messages.slice(),
        maxTokens: EXTRACTION_MAX_TOKENS,
        jsonMode: true,
      });
    } catch (err) {
      console.warn(
        `assistant extraction failed user_id=${userId} attempt=${attempt} error=${llmDetail(err)}`,
      );
      await refund(state, userId, reserved);
      throw llmUnavailable(LLM_FAILURE_MESSAGE);
    }
    promptTokens += reply.usage?.promptTokens ?? 0;
    completionTokens += reply.usage?.completionTokens ?? 0;

    const truncated = reply.finishReason === 'length';
    const decision = parseAnswer(reply.content ?? '');
    if (decision !== null) {
      // A finished answer, or the best one available after the final attempt. Only the
      // last attempt accepts a `length` stop: on the first it is what the retry exists for.
      if (!truncated || attempt === EXTRACTION_ATTEMPTS) {
        routed = decision;
        break;
      }
    }
    // The raw prefix is logged (never the key, never a whole response): enough to see a
    // cut-off object or prose, without turning the log into a copy of the provider body.
    const rawPrefix = [...(reply.content ?? '')].slice(0, 200).join('');
    console.warn(
      `assistant extraction was truncated or unparseable user_id=${userId} attempt=${attempt} finish_reason=${
        reply.finishReason === null || reply.finishReason === undefined
          ? 'None'
          : `Some(${reply.finishReason})`
      } raw_prefix=${rawPrefix}`,
    );
    if (attempt < EXTRACTION_ATTEMPTS) {
      messages.push(systemMessage(EXTRACTION_RETRY_NUDGE));
    }
  }
  const decision = routed ?? routedUnsupported();

  // Outside the three purposes: fixed sentence, nothing charged. The reservation is put
  // back exactly where it came from.
  if (decision.intent === 'unsupported') {
    await refund(state, userId, reserved);
    const snap = await snapshot(state, userId);
    console.info(`assistant: unsupported message refused, nothing charged user_id=${userId}`);
    return {
      intent: 'unsupported',
      reply: UNSUPPORTED_REPLY,
      rows: [],
      credits: snap,
      charged_queries: 0,
    };
  }

  let replyText: string;
  let rows: SearchRow[];
  let outcome: string;
  if (decision.intent === 'help') {
    replyText = HELP_TEXT;
    rows = [];
    outcome = 'help';
  } else if (decision.intent === 'status') {
    const snap = await snapshot(state, userId);
    replyText = await statusReply(state, userId, snap);
    rows = [];
    outcome = 'status';
  } else if (decision.intent === 'search') {
    rows = await searchJobs(state, decision);
    if (rows.length === 0) {
      // No provider call at all: an empty result set cannot be phrased into
      // something, and the constant cannot invent a row.
      replyText = NOTHING_MATCHES;
      outcome = 'search_empty';
    } else {
      let phrased: LlmReply;
      try {
        phrased = await state.llm.complete({
          messages: phrasingMessages(rows),
          maxTokens: PHRASING_MAX_TOKENS,
          jsonMode: false,
        });
      } catch (err) {
        console.warn(`assistant phrasing failed user_id=${userId} error=${llmDetail(err)}`);
        await refund(state, userId, reserved);
        throw llmUnavailable(LLM_FAILURE_MESSAGE);
      }
      promptTokens += phrased.usage?.promptTokens ?? 0;
      completionTokens += phrased.usage?.completionTokens ?? 0;
      replyText = groundedReply(phrased.content ?? '', rows);
      outcome = 'search_results';
    }
  } else {
    throw new Error('unreachable: unsupported intent handled above');
  }

  await recordUsage(state, userId, decision.intent, promptTokens, completionTokens, 1, outcome);
  const snap = await snapshot(state, userId);

  return {
    intent: decision.intent,
    reply: replyText,
    rows,
    credits: snap,
    charged_queries: 1,
  };
}

/// Resolve a Discord snowflake to the Jobify user id. The bot's only identity input.
export async function userForDiscord(state: AppState, discordId: string): Promise<string> {
  const id = (typeof discordId === 'string' ? discordId : '').trim();
  if (id === '') {
    throw badRequest('discord_id is required');
  }
  const link = await state.db.discordLinks.findOne({ discord_id: id });
  if (!link) {
    throw notFound('This Discord account is not registered with Jobify yet.');
  }
  return String(link.user_id);
}
