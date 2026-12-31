// Port of src/routes/subscription.rs — the $1/month subscription: one row per user, plus
// the honest "pending" payment row that a future gateway phase will settle.
//
// Nothing in this module gates the feed, the alerts or the matcher. Whether a listing or
// a match requires a live subscription is still an open product decision, so this phase
// only records and reports state.

import { snapshot } from '../credits';
import { ok, readJson, requireUser, type Ctx, type RouteDef } from '../http';
import type { PaymentDoc, SubscriptionDoc, WalletDoc } from '../models';
import type { AppState } from '../state';
import { nowIso, uuidId } from '../util';

// Rust constants from `models.rs`.
export const SUBSCRIPTION_ACTIVE = 'active';
export const SUBSCRIPTION_EXPIRED = 'expired';
export const SUBSCRIPTION_NONE = 'none';
export const SUBSCRIPTION_AMOUNT_USD = 1.0;

const RFC3339_RE = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/;

/** RFC3339 → epoch millis, or null when the value is not a date chrono would accept. */
function parseRfc3339(value: string | null | undefined): number | null {
  if (typeof value !== 'string') return null;
  if (!RFC3339_RE.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

function isoSeconds(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** What `SubscriptionDoc::none_for` builds: an honest `none`, not a 404. */
function noneFor(userId: string): SubscriptionDoc {
  return {
    _id: userId,
    status: SUBSCRIPTION_NONE,
    period_start: null,
    period_end: null,
    amount_usd: SUBSCRIPTION_AMOUNT_USD,
    provider: null,
    auto_renew: false,
    updated_at: '',
  };
}

/**
 * The caller's subscription, normalized for reading.
 *
 * Absent means `none` — not a 404: every account has a subscription *state*, and most
 * accounts have never had a row. A stored `active` whose period has already ended is
 * reported as `expired` here rather than waiting for a job to flip it, so a client never
 * has to do date arithmetic to know whether the month is current.
 */
export async function subscriptionFor(
  state: AppState,
  userId: string,
): Promise<SubscriptionDoc> {
  const found = await state.db.subscriptions.findOne({ _id: userId });
  if (!found) return noneFor(userId);

  const subscription: SubscriptionDoc = {
    _id: found._id ?? userId,
    status: found.status ?? SUBSCRIPTION_NONE,
    period_start: found.period_start,
    period_end: found.period_end,
    amount_usd:
      typeof found.amount_usd === 'number' ? found.amount_usd : SUBSCRIPTION_AMOUNT_USD,
    provider: found.provider,
    auto_renew: found.auto_renew === true,
    updated_at: found.updated_at ?? '',
  };

  if (subscription.status === SUBSCRIPTION_ACTIVE && typeof subscription.period_end === 'string') {
    const end = parseRfc3339(subscription.period_end);
    if (end !== null && end <= Date.now()) {
      subscription.status = SUBSCRIPTION_EXPIRED;
    }
  }

  return subscription;
}

/**
 * The shape both `GET /subscription` and the `POST /auth/magic` session use, so the portal
 * cannot show two different ideas of the same subscription.
 */
export function payload(subscription: SubscriptionDoc): Record<string, unknown> {
  return {
    status: subscription.status,
    period_start: subscription.period_start ?? null,
    period_end: subscription.period_end ?? null,
    amount_usd: subscription.amount_usd,
    auto_renew: subscription.auto_renew,
    provider: subscription.provider ?? null,
    days_left: daysLeft(subscription.period_end),
  };
}

/**
 * Whole days remaining, rounded up: an hour left is still "1 day", and nothing left is 0
 * rather than a negative number a client would render as "-3 days".
 */
function daysLeft(periodEnd: string | null | undefined): number {
  const end = parseRfc3339(periodEnd);
  if (end === null) return 0;
  const seconds = Math.trunc((end - Date.now()) / 1000);
  if (seconds <= 0) return 0;
  return Math.floor((seconds + 86_399) / 86_400);
}

async function getSubscription(ctx: Ctx): Promise<Response> {
  const user = requireUser(ctx);
  const subscription = await subscriptionFor(ctx.state, user.id);
  return ok(payload(subscription));
}

/** The member's wallet, created empty on first read so the page never shows "unknown". */
async function walletFor(state: AppState, userId: string): Promise<WalletDoc> {
  const existing = await state.db.wallets.findOne({ _id: userId });
  if (existing) return existing as WalletDoc;
  const wallet: WalletDoc = {
    _id: userId,
    balance_usd: 0,
    auto_deduct: false,
    updated_at: nowIso(),
  };
  // Rust does `let _ = insert_one(...)`: a concurrent first read losing the insert race
  // is fine, both callers get the same empty wallet.
  try {
    await state.db.wallets.insertOne(wallet);
  } catch {
    // swallowed like the Rust `let _ =`
  }
  return wallet;
}

/**
 * The rule the wallet exists for: when the month is due and the balance covers it, renew
 * without asking. Returns the wallet after any charge, and whether a charge happened.
 */
async function autoRenewFromWallet(
  state: AppState,
  userId: string,
): Promise<[WalletDoc, boolean]> {
  const wallet = await walletFor(state, userId);
  const subscription = await subscriptionFor(state, userId);
  if (
    !shouldChargeWallet(
      subscription.status,
      wallet.auto_deduct === true,
      Number(wallet.balance_usd ?? 0),
    )
  ) {
    return [wallet, false];
  }

  const now = Date.now();
  const periodEnd = now + 30 * 86_400_000;
  wallet.balance_usd = Math.max(Number(wallet.balance_usd ?? 0) - SUBSCRIPTION_AMOUNT_USD, 0);
  wallet.updated_at = nowIso();
  await state.db.wallets.updateOne(
    { _id: userId },
    { $set: { balance_usd: wallet.balance_usd, updated_at: wallet.updated_at } },
  );

  const payment: PaymentDoc = {
    _id: uuidId(),
    user_id: userId,
    amount_usd: SUBSCRIPTION_AMOUNT_USD,
    tokens: 0,
    status: 'paid',
    reference: `JOBIFY-WALLET-${uuidId().slice(0, 8)}`,
    provider_ref: '',
    provider: 'wallet',
    created_at: nowIso(),
    updated_at: nowIso(),
  };
  await state.db.payments.insertOne(payment);

  // The month is paid: any bill that was still waiting for the member is no longer owed.
  await state.db.payments.updateMany(
    { user_id: userId, status: 'pending' },
    { $set: { status: 'void', updated_at: nowIso() } },
  );

  const renewed: SubscriptionDoc = {
    ...subscription,
    _id: userId,
    status: SUBSCRIPTION_ACTIVE,
    period_start: isoSeconds(now),
    period_end: isoSeconds(periodEnd),
    amount_usd: SUBSCRIPTION_AMOUNT_USD,
    auto_renew: true,
    provider: 'wallet',
  };
  await state.db.subscriptions.replaceOne({ _id: userId }, renewed, { upsert: true });

  console.info(`subscription renewed from wallet balance user_id=${userId}`);
  return [wallet, true];
}

/**
 * The whole auto-deduct rule, as a pure decision: charge only when the month is actually
 * due, the switch is on, and the balance covers it (a cent short is not a payment).
 */
function shouldChargeWallet(status: string, autoDeduct: boolean, balanceUsd: number): boolean {
  const due = status === SUBSCRIPTION_EXPIRED || status === SUBSCRIPTION_NONE;
  return due && autoDeduct && balanceUsd + 1e-9 >= SUBSCRIPTION_AMOUNT_USD;
}

/** The auto-deduct switch on the account page. */
async function setAutoDeduct(ctx: Ctx): Promise<Response> {
  const user = requireUser(ctx);
  const body = await readJson<Record<string, unknown>>(ctx.req);
  const enabled = body?.enabled === true;
  const wallet = await walletFor(ctx.state, user.id);
  wallet.auto_deduct = enabled;
  wallet.updated_at = nowIso();
  await ctx.state.db.wallets.replaceOne({ _id: user.id }, wallet, { upsert: true });
  return ok({ auto_deduct: wallet.auto_deduct });
}

/**
 * `GET /billing` — everything the account page shows, in one answer.
 *
 * `history` is the payments ledger newest-first: what was charged, its reference and
 * whether it settled. `pending` is the one unpaid row the member can act on, or null.
 */
async function getBilling(ctx: Ctx): Promise<Response> {
  const user = requireUser(ctx);
  // The wallet rule runs on read: a member who left auto-deduct on is renewed the moment
  // they look at the page, not only when a background job happens to run.
  const [wallet, charged] = await autoRenewFromWallet(ctx.state, user.id);
  const subscription = await subscriptionFor(ctx.state, user.id);
  const credits = await snapshot(ctx.state, user.id);

  const payments = await ctx.state.db.payments.find(
    { user_id: user.id },
    { sort: [['created_at', -1]], limit: 24 },
  );
  let history: Record<string, any>[] = [];
  let pending: Record<string, any> | null = null;
  for (const payment of payments) {
    // Money OUT: a subscription charge, negative in the ledger.
    const row = {
      id: payment._id,
      reference: payment.reference,
      amount_usd: payment.amount_usd,
      kind: 'subscription',
      status: payment.status,
      provider: payment.provider ?? null,
      created_at: payment.created_at,
    };
    if (pending === null && payment.status === 'pending') {
      pending = { ...row };
    }
    history.push(row);
  }

  // Money IN: wallet top-ups, positive in the same ledger.
  const txns = await ctx.state.db.walletTxns.find(
    { user_id: user.id },
    { sort: [['created_at', -1]], limit: 24 },
  );
  for (const txn of txns) {
    history.push({
      id: txn._id,
      reference: txn.reference,
      amount_usd: txn.amount_usd,
      kind: 'topup',
      status: 'paid',
      provider: 'waafipay',
      created_at: txn.created_at,
    });
  }

  // A bill is only "due" while the month is not covered; an active plan owes nothing, and
  // any bill left waiting from before the plan was paid is closed rather than shown.
  if (subscription.status === SUBSCRIPTION_ACTIVE && pending !== null) {
    await ctx.state.db.payments.updateMany(
      { user_id: user.id, status: 'pending' },
      { $set: { status: 'void', updated_at: nowIso() } },
    );
    for (const row of history) {
      if (row.status === 'pending') row.status = 'void';
    }
    pending = null;
  }

  // One timeline, newest first.
  history.sort((a, b) => {
    const left = typeof a.created_at === 'string' ? a.created_at : '';
    const right = typeof b.created_at === 'string' ? b.created_at : '';
    if (right < left) return -1;
    if (right > left) return 1;
    return 0;
  });
  history = history.slice(0, 24);

  return ok(
    {
      subscription: payload(subscription),
      credits,
      pending,
      history,
      wallet: {
        balance_usd: wallet.balance_usd,
        auto_deduct: wallet.auto_deduct,
        renewed_now: charged,
      },
    },
    { gateway_wired: false },
  );
}

/**
 * Creates (or returns) the pending $1.00 manual payment for this account.
 *
 * There is no gateway in this phase, and this endpoint says so rather than pretending:
 * it records what would be charged, leaves the subscription untouched, and answers 200
 * with `meta.gateway_wired: false`. A 501 would be more literal but a client cannot tell
 * "not built yet" from "broken" — the flag is checkable, the status code is ambiguous.
 * Repeating the call reuses the same pending row instead of stacking duplicates.
 */
async function startSubscription(ctx: Ctx): Promise<Response> {
  const user = requireUser(ctx);
  const existing = await ctx.state.db.payments.findOne({
    user_id: user.id,
    status: 'pending',
    provider: 'manual',
    amount_usd: SUBSCRIPTION_AMOUNT_USD,
  });

  let payment: PaymentDoc;
  if (existing) {
    payment = existing as PaymentDoc;
  } else {
    const now = nowIso();
    const reference = `JOBIFY-SUB-${Date.now()}-${uuidId().slice(0, 8)}`;
    payment = {
      _id: uuidId(),
      user_id: user.id,
      amount_usd: SUBSCRIPTION_AMOUNT_USD,
      // A subscription buys access, not tokens: the legacy `tokens` field is
      // present for shape compatibility and zero because nothing is credited.
      tokens: 0,
      status: 'pending',
      reference,
      provider_ref: reference,
      provider: 'manual',
      created_at: now,
      updated_at: now,
    };
    await ctx.state.db.payments.insertOne(payment);
  }

  const subscription = await subscriptionFor(ctx.state, user.id);
  console.info(
    `subscription checkout requested with no gateway wired user_id=${user.id} payment_id=${payment._id}`,
  );

  return ok(
    {
      payment_id: payment._id,
      amount_usd: payment.amount_usd,
      currency: 'USD',
      provider: 'manual',
      payment_status: payment.status,
      checkout_url: null,
      subscription: payload(subscription),
    },
    {
      gateway_wired: false,
      message:
        'No payment gateway is wired yet. The $1.00 charge is recorded as a pending manual payment; the subscription is not activated by this endpoint.',
    },
  );
}

export const routes: RouteDef[] = [
  { method: 'GET', pattern: '/subscription', auth: 'protected', handler: getSubscription },
  { method: 'POST', pattern: '/subscription/start', auth: 'protected', handler: startSubscription },
  // One read for the whole account page: plan, credits, the unpaid bill and the
  // ledger behind it. Three round trips for one screen invited three ideas of the
  // same account; this is the single shape the portal renders.
  { method: 'GET', pattern: '/billing', auth: 'protected', handler: getBilling },
  { method: 'POST', pattern: '/wallet/auto-deduct', auth: 'protected', handler: setAutoDeduct },
];
