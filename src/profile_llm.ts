// Port of src/profile_llm.rs — one model call at the end of onboarding: which job areas —
// and which search terms — can this member actually apply for?
//
// The interview collects a name, a degree history, a last job title and a band of years.
// A fixed field-of-study → category map then says "ICT → ict", which is true but useless on
// its own: the member needs the words an advert for those roles actually uses, and the
// matcher needs those terms to rank the ICT rows it was already allowed to return.
// `onboarding` still owns the deterministic map (it is the fallback and the unit of record
// for the field labels); this module is the cheap model call that turns the same facts into
// a small, validated decision.
//
// Three rules shape the file:
// - **The model supplies labels only.** Categories are checked against the canonical
//   taxonomy and dropped when unknown; every list is trimmed, deduped and capped here. The
//   matcher's query filter is never allowed to contain something the model invented.
// - **A failure is not a reason to match nobody.** `derive` throws; the caller keeps the
//   deterministic profile and records `category_source: "rules"`.
// - **1000 output tokens.** The configured model is a reasoning model and truncates a small
//   JSON answer below that (measured on the assistant's routing call: 2 of 6 answers cut
//   off at 300, none at 800). A truncated answer here is an error, never a partial profile.

import {
  CATEGORY_ALL,
  categoryFromSlug,
  categoryLabel,
  categorySlug,
} from './categories';
import { LlmError, systemMessage, userMessage } from './llm';
import type { LlmClient, LlmMessage } from './llm';
import type { MatchProfile } from './models';
import { tokenFingerprint } from './links';
import { jsonObject } from './util';

/// At most three categories. Each one is a query-filter term, and the matcher already reads
/// up to 300 candidate rows per profile.
export const MAX_CATEGORIES = 3;
/// At most eight search terms, the same budget the deterministic keyword builder keeps.
export const MAX_KEYWORDS = 8;
export const MAX_KEYWORD_CHARS = 40;
/// Shared with the assistant's extraction call: enough headroom for the reasoning tokens a
/// reasoning model spends before the first `{`.
export const DERIVATION_MAX_TOKENS = 1000;
/// The two values stored in `match_profile.category_source`.
export const SOURCE_LLM = 'llm';
export const SOURCE_RULES = 'rules';

/** One education entry as stored on the user document (`{level, field}`). */
export interface EducationFact {
  level?: string | null;
  field?: string | null;
}

/// What the derivation read. Built from a `UserDoc` plus the answers in the current request
/// without cloning the whole account.
export interface Facts {
  education?: readonly EducationFact[] | null;
  last_position?: string | null;
  experience_years?: number | null;
  skills?: readonly string[] | null;
}

/// The validated decision. This — not the raw model output — is what gets stored.
export interface Derived {
  categories: string[];
  keywords: string[];
}

/**
 * Whether the answer can replace the deterministic one. A category list is the matcher's
 * query filter: with no valid slug the profile would match nothing at all, so an answer
 * like that is treated exactly like a failure.
 */
export function isUsable(derived: Derived): boolean {
  return derived.categories.length > 0;
}

/// The shape asked for. Every field defaults, so a truncated answer deserializes to
/// something empty rather than failing mid-request.
export interface RawDerivation {
  categories: string[];
  keywords: string[];
}

const asciiLower = (value: string): string => value.replace(/[A-Z]/g, (c) => c.toLowerCase());

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * A fingerprint of the facts the decision was made from.
 *
 * Stored on the profile so a re-save with unchanged answers reuses the decision instead of
 * paying for the model again. Hashed rather than stored raw: it is only ever compared for
 * equality, and the raw string would repeat the whole degree history on every document.
 */
export async function factsKey(facts: Facts): Promise<string> {
  const education = (facts.education ?? [])
    .map(
      (entry) =>
        `${asciiLower(text(entry?.level).trim())}|${asciiLower(text(entry?.field).trim())}`,
    )
    .join(';');
  const position = asciiLower(text(facts.last_position).trim());
  const years =
    facts.experience_years !== null && facts.experience_years !== undefined
      ? String(facts.experience_years)
      : '';
  return tokenFingerprint(`${education}::${position}::${years}`);
}

function cleanLabel(value: string, maxChars: number): string | undefined {
  // Collapse internal runs of whitespace: the model occasionally pads a title, and the
  // matcher looks for a phrase, so "Data  Analyst" would never match "Data Analyst".
  const collapsed = value
    .split(/\s+/)
    .filter((part) => part !== '')
    .join(' ');
  if (collapsed === '' || [...collapsed].length > maxChars) {
    return undefined;
  }
  return collapsed;
}

function pushUnique(target: string[], value: string, cap: number): void {
  if (target.length >= cap) {
    return;
  }
  if (!target.some((kept) => asciiLower(kept) === asciiLower(value))) {
    target.push(value);
  }
}

/**
 * Validate and cap a raw answer. Unknown category slugs are DROPPED, never repaired: a
 * guessed slug would filter the feed down to nothing, while dropping it returns more rows.
 */
export function sanitize(raw: RawDerivation): Derived {
  const categories: string[] = [];
  for (const value of raw.categories ?? []) {
    const category = categoryFromSlug(String(value).trim());
    if (category !== undefined) {
      pushUnique(categories, categorySlug(category), MAX_CATEGORIES);
    }
  }

  const keywords: string[] = [];
  for (const value of raw.keywords ?? []) {
    const term = cleanLabel(String(value), MAX_KEYWORD_CHARS);
    if (term !== undefined) {
      pushUnique(keywords, term, MAX_KEYWORDS);
    }
  }

  return { categories, keywords };
}

/**
 * Parse a model answer. `undefined` means there was no JSON object at all (prose, or an
 * answer cut off before the opening brace) — the caller falls back to rules either way, but
 * the two cases are logged differently.
 */
export function parse(raw: string): RawDerivation | undefined {
  const object = jsonObject(raw);
  if (object === null) return undefined;
  // Hand-rolled rather than a typed parse so that one unexpected field type cannot throw
  // the whole answer away: `{"categories":"ict"}` is a model mistake, and the keywords it
  // also wrote are still worth keeping.
  let value: unknown;
  try {
    value = JSON.parse(object);
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  const list = (key: string): string[] => {
    const items = source[key];
    if (!Array.isArray(items)) return [];
    return items.filter((item): item is string => typeof item === 'string');
  };
  return {
    categories: list('categories'),
    keywords: list('keywords'),
  };
}

function slugCatalogue(): string {
  return CATEGORY_ALL.map(
    (category) => `${categorySlug(category)} — ${categoryLabel(category)}`,
  ).join('\n');
}

function messages(facts: Facts): LlmMessage[] {
  const system =
    `You decide which job areas a candidate on a Somali jobs and tenders board can actually apply for, from their education and work history. Reply with ONE JSON object and nothing else:\n` +
    `{"categories":["slug"],"keywords":["term"]}\n` +
    `Rules:\n` +
    `- categories: 1 to ${MAX_CATEGORIES} slugs, and ONLY from this list:\n${slugCatalogue()}\n` +
    `- keywords: up to ${MAX_KEYWORDS} short terms (tools, skills, sector words, job titles) that appear in adverts for those roles — for example "data analyst", "SQL", "programme officer".\n` +
    `- Use what the person actually studied and actually did. Do not invent a field they did not study or a job they did not hold. A master's in business administration on top of an ICT degree with a data job means both areas.\n` +
    `- Most adverts are NGO, UN agency, telecom, bank or government roles in Mogadishu, Hargeisa, Garowe or Kismayo.`;

  // Key order matches the Rust `json!` object (serde_json's default map sorts keys).
  const user = JSON.stringify({
    education: facts.education ?? [],
    experience_years: facts.experience_years ?? null,
    last_position: facts.last_position ?? null,
    skills: facts.skills ?? [],
  });

  return [systemMessage(system), userMessage(user)];
}

function debugOption(value: string | null | undefined): string {
  return value === null || value === undefined ? 'None' : `Some(${JSON.stringify(value)})`;
}

/// The one call. A thrown Error carries a log-safe detail (never the key, never the prompt).
export async function derive(llm: LlmClient, facts: Facts): Promise<Derived> {
  let reply;
  try {
    reply = await llm.complete({
      messages: messages(facts),
      maxTokens: DERIVATION_MAX_TOKENS,
      jsonMode: true,
    });
  } catch (err) {
    throw new Error(err instanceof LlmError ? err.detail() : err instanceof Error ? err.message : String(err));
  }

  const raw = parse(reply.content);
  if (raw === undefined) {
    throw new Error(`no JSON object in the answer (finish_reason=${debugOption(reply.finishReason)})`);
  }
  return sanitize(raw);
}

/**
 * The profile a completed interview is matched on.
 *
 * `categories` are the gate, `keywords` rank inside it. `source` says which of the two
 * paths produced them, and `facts_key` fingerprints the answers so the next save can skip
 * the model.
 */
export function profile(
  categories: string[],
  keywords: string[],
  source: string,
  facts_key: string,
  updated_at: string,
): MatchProfile {
  return {
    categories,
    keywords,
    // Somalia-wide: the interview never asks for a city, and the matcher has no location
    // signal to rank on.
    locations: [],
    employer_types: [],
    positions: [],
    category_source: source,
    facts_key,
    updated_at,
  };
}
