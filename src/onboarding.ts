// Port of src/onboarding.rs — education and work history → what the matcher reads.
//
// The Discord interview asks four things (name, education, last position, years) and the
// matching itself stays rule-based — no model call. This module is the whole translation:
//
// - a **level** and a **field of study** are validated against fixed lists, so the stored
//   document can only ever hold a value the rest of the system understands;
// - a field maps to at most one job category, and the union of them becomes
//   `match_profile.categories` — the matcher's query filter;
// - the words of the last position and of any free-text ("Other") field become
//   `match_profile.keywords`, which only re-rank rows the categories already admitted.
//
// Nothing here knows about Discord. It is called from `routes::discord::update_profile`
// and is unit-tested on its own, because a silent change to these lists changes who gets
// sent what.
import { badRequest } from './error';
import type { AlertPrefs, EducationEntry } from './models';
import { MAX_PROFILE_KEYWORDS, MAX_PROFILE_TERM_CHARS } from './routes/auth';
import { categoryFromSlug, categorySlug } from './categories';

/**
 * How many degrees one member may record. The interview offers a fifth "another degree?"
 * round no longer than this, and a payload beyond it is refused rather than truncated: the
 * member clicked for it, so dropping one silently would lose an answer they gave.
 */
export const MAX_EDUCATION_ENTRIES = 4;

/**
 * A last position contributes at most this many search terms. A long job title otherwise
 * floods the keyword list and every keyword is scored against every candidate row.
 * The interview now asks for the last three positions, comma-separated, so each one may
 * contribute a few words without the keyword list turning into noise.
 */
export const MAX_POSITION_TERMS = 3;

/**
 * How many of the listed positions are matched on. A member may type more; only the most
 * recent three are scored, because a job held a decade ago should not outvote the last one.
 */
export const MAX_POSITIONS = 3;

/** The levels the interview offers, in ascending order. Stored verbatim as `education.level`. */
export const LEVELS: readonly string[] = [
  'none',
  'primary',
  'secondary',
  'diploma',
  'bachelor',
  'master',
  'phd',
];

/** Only these ask a follow-up question about the field of study. */
export const DEGREE_LEVELS: readonly string[] = ['bachelor', 'master', 'phd'];

/**
 * One allowed answer to "what did you study?" and the category it matches.
 *
 * The labels are what the member sees and what is stored; the slug is the canonical
 * `Category` slug the matcher filters on. `undefined` means "no category": the free-text
 * answer ("Other") can only ever have keywords, because inventing a category for it would
 * filter the feed down to something the member did not ask for.
 */
export interface FieldSpec {
  label: string;
  category: string | undefined;
}

export const FIELDS: readonly FieldSpec[] = [
  { label: 'Health', category: 'health' },
  { label: 'Education', category: 'education' },
  { label: 'Business administration', category: 'business_and_finance' },
  { label: 'Finance & accounting', category: 'business_and_finance' },
  { label: 'ICT', category: 'ict' },
  { label: 'Engineering', category: 'engineering_and_construction' },
  { label: 'Agriculture', category: 'agriculture' },
  { label: 'Law', category: 'legal_and_regulatory_services' },
  { label: 'Logistics & procurement', category: 'logistics_and_supply_chain' },
  { label: 'Social science & development', category: 'humanitarian_aid_and_emergency_relief' },
  { label: 'WASH', category: 'wash' },
  { label: 'Nutrition', category: 'food_security' },
  { label: 'Other', category: undefined },
  // The academic faculties the bot offers first (owner's list). The older, more job-shaped
  // labels above stay because they are already stored on existing profiles — a re-save has
  // to canonicalise to the same string it was written with.
  { label: 'Management', category: 'business_and_finance' },
  { label: 'Computing', category: 'ict' },
  { label: 'Social Science', category: 'humanitarian_aid_and_emergency_relief' },
  { label: 'Economics', category: 'business_and_finance' },
  { label: 'Accounting', category: 'business_and_finance' },
  { label: 'Health and Medicine', category: 'health' },
];

/**
 * The label used for the free-text escape hatch. An "Other" entry stores the member's own
 * words after this prefix — `Other: Marine biology` — because an education entry is
 * `{level, field}` and the words have to live somewhere the matcher can read them.
 */
export const OTHER_LABEL = 'Other';

/** Words too common to be a search term. Lowercased before the lookup. */
const STOPWORDS: readonly string[] = [
  'and',
  'the',
  'of',
  'in',
  'for',
  'at',
  'a',
  'an',
  'with',
  'to',
  'on',
  'by',
  'or',
  'as',
  'my',
  'i',
  'is',
  'from',
];

function normalize(raw: string): string {
  return raw.trim().toLowerCase();
}

/** Rust `eq_ignore_ascii_case` — only ASCII letters are folded. */
function eqIgnoreAsciiCase(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    let ca = a.charCodeAt(i);
    let cb = b.charCodeAt(i);
    if (ca >= 65 && ca <= 90) ca += 32;
    if (cb >= 65 && cb <= 90) cb += 32;
    if (ca !== cb) return false;
  }
  return true;
}

/** Code points, like Rust `str::chars().count()`. */
function charCount(value: string): number {
  return [...value].length;
}

/** Rust `trim_start_matches([':', '-', ' '])`. */
function trimLeadingOtherPunctuation(value: string): string {
  let i = 0;
  while (i < value.length && (value[i] === ':' || value[i] === '-' || value[i] === ' ')) i += 1;
  return value.slice(i);
}

/**
 * A level must be one of the seven. Anything else is named in the 400: the bot's buttons can
 * only send these, so a stray value is a wire bug worth seeing rather than a typo to absorb.
 */
export function canonicalLevel(raw: string): string {
  const value = normalize(raw);
  const level = LEVELS.find((candidate) => candidate === value);
  if (level === undefined) {
    throw badRequest(
      `'${raw.trim()}' is not an education level. Use one of: ${LEVELS.join(', ')}.`,
    );
  }
  return level;
}

/** A field of study, canonicalised. */
export interface CanonicalField {
  /** What is stored in `education.field`: the canonical label, or `Other: <words>`. */
  stored: string;
  /** The category slug this field matches, if any. */
  category: string | undefined;
}

export function canonicalField(raw: string): CanonicalField {
  const trimmed = raw.trim();
  const lowered = normalize(trimmed);

  const spec = FIELDS.find((candidate) => normalize(candidate.label) === lowered);
  if (spec !== undefined) {
    return { stored: spec.label, category: spec.category };
  }

  // `Other` with or without the detail the member typed after it.
  if (lowered.startsWith('other')) {
    const rest = trimLeadingOtherPunctuation(lowered.slice('other'.length)).trim();
    if (rest.length === 0) {
      return { stored: OTHER_LABEL, category: undefined };
    }
    const text = trimmed.slice(trimmed.length - rest.length).trim();
    if (charCount(text) > MAX_PROFILE_TERM_CHARS) {
      throw badRequest(
        `The detail for 'Other' must be ${MAX_PROFILE_TERM_CHARS} characters or fewer.`,
      );
    }
    return { stored: `${OTHER_LABEL}: ${text}`, category: undefined };
  }

  const labels = FIELDS.map((candidate) => candidate.label).join(', ');
  throw badRequest(`'${trimmed}' is not a field of study. Use one of: ${labels}.`);
}

/**
 * Validates and canonicalises the whole list, preserving the order the member answered in.
 *
 * A level that does not ask for a field must not carry one — that is the shape the bot
 * sends — and a degree level must. Both are refused by name instead of stored half-filled.
 */
export function canonicalEducation(raw: readonly EducationEntry[]): EducationEntry[] {
  if (raw.length > MAX_EDUCATION_ENTRIES) {
    throw badRequest(
      `Add at most ${MAX_EDUCATION_ENTRIES} education entries — you sent ${raw.length}.`,
    );
  }

  const education: EducationEntry[] = [];
  for (const entry of raw) {
    const level = canonicalLevel(entry.level ?? '');
    if (DEGREE_LEVELS.includes(level)) {
      const field = canonicalField(entry.field ?? '');
      education.push({ level, field: field.stored });
    } else {
      const field = (entry.field ?? '').trim();
      if (field.length > 0) {
        throw badRequest(
          `'${field}' cannot accompany '${level}': a field of study is only asked for ${DEGREE_LEVELS.join(', ')}.`,
        );
      }
      education.push({ level, field: '' });
    }
  }
  return education;
}

/** The employer types the interview offers, in the order they are shown. */
export const EMPLOYER_TYPES: readonly string[] = ['ngo', 'government', 'private'];

/**
 * Validates the member's employer-type choices.
 *
 * Unknown values are refused by name rather than dropped: the bot can only send these three,
 * so anything else is a wire bug worth seeing.
 */
export function cleanEmployerTypes(raw: readonly string[]): string[] {
  const kept: string[] = [];
  for (const value of raw) {
    const normalized = normalize(value);
    if (normalized.length === 0) continue;
    const canonical = EMPLOYER_TYPES.find((candidate) => candidate === normalized);
    if (canonical === undefined) {
      throw badRequest(
        `'${value.trim()}' is not an employer type. Use one of: ${EMPLOYER_TYPES.join(', ')}.`,
      );
    }
    if (!kept.some((seen) => seen === canonical)) {
      kept.push(canonical);
    }
  }
  return kept;
}

/**
 * Validates the categories the member asked to be notified about.
 *
 * Empty means "all of my education categories"; anything present must be a real slug, or the
 * matcher's filter would silently match nothing.
 */
export function cleanPositions(raw: readonly string[]): string[] {
  const kept: string[] = [];
  for (const value of raw) {
    const slug = normalize(value);
    if (slug.length === 0) continue;
    const category = categoryFromSlug(slug);
    if (category === undefined) {
      throw badRequest(`'${slug}' is not a job category.`);
    }
    const canonical = categorySlug(category);
    if (!kept.some((seen) => seen === canonical)) {
      kept.push(canonical);
    }
  }
  return kept;
}

/** The category slug a stored field maps to, if any. */
export function categoryForField(field: string): string | undefined {
  try {
    return canonicalField(field).category;
  } catch {
    return undefined;
  }
}

/**
 * The union of the categories the recorded fields map to, in entry order, deduped.
 *
 * This is `match_profile.categories`. An all-"Other" history yields an empty list — a real
 * state the matcher reports as `no_match_profile` rather than an error — and the account is
 * still onboarding-complete, because they answered every question they were asked.
 */
export function categories(education: readonly EducationEntry[]): string[] {
  const out: string[] = [];
  for (const entry of education) {
    const slug = categoryForField(entry.field ?? '');
    if (slug !== undefined && !out.some((kept) => kept === slug)) {
      out.push(slug);
    }
  }
  return out;
}

function rank(level: string): number {
  const index = LEVELS.findIndex((candidate) => candidate === normalize(level));
  return index === -1 ? 0 : index + 1;
}

/**
 * The highest level recorded, so the single `education_level` field the portal renders keeps
 * saying something true after the interview writes a whole list.
 */
export function highestLevel(education: readonly EducationEntry[]): string | undefined {
  let best: string | undefined;
  let bestRank = 0;
  for (const entry of education) {
    const level = LEVELS.find((candidate) => candidate === normalize(entry.level ?? ''));
    if (level === undefined) continue;
    const r = rank(level);
    // `max_by_key` in Rust keeps the last of equal maxima.
    if (best === undefined || r >= bestRank) {
      best = level;
      bestRank = r;
    }
  }
  return best;
}

/** The member's own words for an "Other" entry, if the entry has any. */
export function otherText(field: string): string | undefined {
  const trimmed = field.trim();
  if (trimmed.length < OTHER_LABEL.length) return undefined;
  const rest = trimmed.slice(0, OTHER_LABEL.length);
  if (!eqIgnoreAsciiCase(rest, OTHER_LABEL)) return undefined;
  const detail = trimLeadingOtherPunctuation(trimmed.slice(OTHER_LABEL.length)).trim();
  return detail.length === 0 ? undefined : detail;
}

/**
 * The answer to "list the last three positions" is one field: titles separated by commas,
 * semicolons, slashes or newlines. The first three keep their order (most recent first).
 */
function splitPositions(text: string): string[] {
  return text
    .split(/[,;/\n]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .slice(0, MAX_POSITIONS);
}

function words(text: string): string[] {
  return text
    .split(/[^\p{L}\p{N}]+/u)
    .map((word) => word.trim().replace(/[A-Z]/g, (c) => c.toLowerCase()))
    .filter((word) => charCount(word) >= 2 && !STOPWORDS.includes(word));
}

function addTerm(terms: string[], term: string): void {
  const trimmed = term.trim();
  if (trimmed.length === 0 || charCount(trimmed) > MAX_PROFILE_TERM_CHARS) return;
  if (terms.length >= MAX_PROFILE_KEYWORDS) return;
  if (!terms.some((kept) => eqIgnoreAsciiCase(kept, trimmed))) {
    terms.push(trimmed);
  }
}

/**
 * `match_profile.keywords`: the words of the last position (capped), the detail behind every
 * "Other" field, then any skills still sent by another client. Total is capped at the
 * matcher's keyword limit — these are scored against every candidate row.
 */
export function matchKeywords(
  lastPosition: string | null | undefined,
  education: readonly EducationEntry[],
  skills: readonly string[],
): string[] {
  const terms: string[] = [];

  if (lastPosition !== null && lastPosition !== undefined) {
    for (const one of splitPositions(lastPosition)) {
      for (const word of words(one).slice(0, MAX_POSITION_TERMS)) {
        addTerm(terms, word);
      }
    }
  }

  for (const entry of education) {
    const detail = otherText(entry.field ?? '');
    if (detail !== undefined) {
      for (const word of words(detail)) {
        addTerm(terms, word);
      }
    }
  }

  for (const skill of skills) {
    addTerm(terms, skill);
  }

  return terms;
}

/**
 * Whether finishing the interview must switch the daily digest on.
 *
 * Enabling alerts is the product's default, but an explicit switch-off (`/stop`,
 * `/alerts off`) has to survive a re-run of onboarding: `alerts.user_disabled` is that
 * promise. A member who already has alerts on is left exactly as they are, so a re-run
 * cannot silently change an "instant" cadence back to daily.
 */
export function shouldEnableAlerts(
  complete: boolean,
  alerts: AlertPrefs | null | undefined,
): boolean {
  if (!complete) return false;
  if (alerts === null || alerts === undefined) return true;
  return !alerts.user_disabled && !alerts.enabled;
}
