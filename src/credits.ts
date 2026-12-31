// Port of src/credits.rs — the smart-query ledger.
//
// Units are QUERIES, not tokens. A smart question costs exactly one, taken from the free
// monthly allowance first and from the purchased balance second; when both are empty the
// caller gets a 402 with `out_of_credits`, which is the signal the bot turns into a Buy
// Credits button.
//
// Every read and write is keyed on `user_id`, never on `_id`: the nine legacy documents
// in the live `credits` collection are keyed by a string uuid, and a row created by a raw
// upsert would carry an ObjectId. Both shapes answer a `user_id` filter, and this module
// deliberately never reads `_id`, so neither shape can break it.

import { badRequest, outOfCredits } from './error';
import type { CreditDoc } from './models';
import type { AppState } from './state';
import { nowIso, uuidId } from './util';

/// The allowance window. 30 days, matching `SUBSCRIPTION_MONTHLY_SMART_QUERIES`.
export const PERIOD_DAYS = 30;

/// The exact sentence the bot shows with the Buy Credits action. One constant so the
/// client, the bot and the tests cannot drift.
export const OUT_OF_CREDITS_MESSAGE =
  'You have used your free queries this month. Buy more credits to keep going.';

/** What `GET /credits` returns, and what every assistant answer carries so the bot can
 *  render the remaining count without a second call. Keys are the wire shape (snake_case). */
export interface Snapshot {
  /** Purchased queries. Survives a period rollover. */
  balance: number;
  monthly_allowance: number;
  used_this_period: number;
  /** RFC3339, end of the current 30-day allowance period. */
  period_end: string;
  /** `monthly_allowance - used_this_period`, never negative. */
  remaining_this_period: number;
}

/** Which bucket one charge landed in. Carried so a failed request refunds the bucket it
 *  actually took from rather than guessing. The value IS the bucket name. */
export type Charge = 'allowance' | 'balance';

/** Rust `Charge::bucket()`. */
export function chargeBucket(charge: Charge): string {
  return charge;
}

const RFC3339_RE = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/;

/** Strict-enough RFC3339 parse: a bare date or garbage is not a date, matching chrono's
 *  `DateTime::parse_from_rfc3339`. Returns epoch millis or null. */
function parseRfc3339(value: string | null | undefined): number | null {
  if (typeof value !== 'string') return null;
  if (!RFC3339_RE.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

function isoSeconds(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** The 30-day window starting now. */
function periodBounds(nowMs: number): [string, string] {
  const start = isoSeconds(nowMs);
  const end = isoSeconds(nowMs + PERIOD_DAYS * 86_400_000);
  return [start, end];
}

function isFuture(value: string | null | undefined): boolean {
  const end = parseRfc3339(value);
  if (end === null) return false;
  return end > Date.now();
}

/**
 * Read the ledger, creating it or rolling the period over as needed.
 *
 * A legacy row has neither `period_end` nor `allowance_used`, so "no period yet" and
 * "the period ended" take the same branch: they start a fresh 30-day window. Only
 * `allowance_used` is reset — the purchased `queries` balance and the legacy `tokens`
 * field are left alone.
 */
export async function loadOrCreate(state: AppState, userId: string): Promise<CreditDoc> {
  const now = Date.now();
  const [start, end] = periodBounds(now);

  const existing = await state.db.credits.findOne({ user_id: userId });
  if (existing) {
    const credit: CreditDoc = {
      user_id: existing.user_id ?? userId,
      queries: existing.queries ?? 0,
      allowance_used: existing.allowance_used ?? 0,
      period_start: existing.period_start ?? '',
      period_end: existing.period_end,
      created_at: existing.created_at ?? '',
      updated_at: existing.updated_at ?? '',
    };
    if (!isFuture(credit.period_end)) {
      await state.db.credits.updateOne(
        { user_id: userId },
        {
          $set: {
            period_start: start,
            period_end: end,
            allowance_used: 0,
            updated_at: nowIso(),
          },
        },
      );
      credit.period_start = start;
      credit.period_end = end;
      credit.allowance_used = 0;
    }
    return credit;
  }

  // `$setOnInsert` rather than `insert_one`, so two concurrent first questions cannot
  // both create a row; the filter is `user_id`, the identity both _id shapes share.
  await state.db.credits.updateOne(
    { user_id: userId },
    {
      $setOnInsert: {
        _id: uuidId(),
        user_id: userId,
        queries: 0,
        allowance_used: 0,
        period_start: start,
        period_end: end,
        created_at: nowIso(),
        updated_at: nowIso(),
      },
    },
    { upsert: true },
  );

  return {
    user_id: userId,
    queries: 0,
    allowance_used: 0,
    period_start: start,
    period_end: end,
    created_at: '',
    updated_at: '',
  };
}

export async function snapshot(state: AppState, userId: string): Promise<Snapshot> {
  const credit = await loadOrCreate(state, userId);
  const allowance = state.config.monthlySmartQueries;
  const used = credit.allowance_used ?? 0;
  return {
    balance: Math.max(credit.queries ?? 0, 0),
    monthly_allowance: allowance,
    used_this_period: Math.max(used, 0),
    period_end: credit.period_end ?? '',
    remaining_this_period: Math.max(allowance - used, 0),
  };
}

/**
 * Take one query: the free allowance first, then the balance.
 *
 * Both decrements are guarded `$inc`s whose filter carries the precondition, so two
 * concurrent requests cannot spend the same last query — the loser's update matches
 * nothing and falls through to the next bucket (or to the 402).
 */
export async function charge(state: AppState, userId: string): Promise<Charge> {
  // Ensures the document exists and the period fields are present before a `$lt` filter
  // is used: a missing field is neither less than nor greater than the allowance.
  await loadOrCreate(state, userId);
  const allowance = state.config.monthlySmartQueries;
  const now = nowIso();

  const fromAllowance = await state.db.credits.updateOne(
    { user_id: userId, allowance_used: { $lt: allowance } },
    { $inc: { allowance_used: 1 }, $set: { updated_at: now } },
  );
  if (fromAllowance.matchedCount > 0) return 'allowance';

  const fromBalance = await state.db.credits.updateOne(
    { user_id: userId, queries: { $gt: 0 } },
    { $inc: { queries: -1 }, $set: { updated_at: now } },
  );
  if (fromBalance.matchedCount > 0) return 'balance';

  throw outOfCredits(OUT_OF_CREDITS_MESSAGE);
}

/**
 * Put a charge back after a failed request. Refunds the bucket that was actually debited;
 * a refund failure is logged and swallowed, because the caller is already being told the
 * request failed and nothing good comes from turning that into a different error.
 */
export async function refund(state: AppState, userId: string, charge: Charge): Promise<void> {
  try {
    if (charge === 'allowance') {
      await state.db.credits.updateOne(
        { user_id: userId, allowance_used: { $gt: 0 } },
        { $inc: { allowance_used: -1 }, $set: { updated_at: nowIso() } },
      );
    } else {
      await state.db.credits.updateOne(
        { user_id: userId },
        { $inc: { queries: 1 }, $set: { updated_at: nowIso() } },
      );
    }
  } catch (err) {
    console.error(`credit refund failed user_id=${userId} bucket=${chargeBucket(charge)}`, err);
  }
}

/**
 * The manual top-up path until a payment gateway exists. Adds purchased queries; it does
 * not touch the allowance or the period.
 */
export async function topUp(state: AppState, userId: string, queries: number): Promise<Snapshot> {
  if (queries <= 0) {
    throw badRequest('queries must be a positive number');
  }
  if (queries > 100_000) {
    throw badRequest('queries must be 100000 or fewer');
  }
  await loadOrCreate(state, userId);
  await state.db.credits.updateOne(
    { user_id: userId },
    { $inc: { queries }, $set: { updated_at: nowIso() } },
  );
  return snapshot(state, userId);
}
