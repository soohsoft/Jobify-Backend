// Port of src/routes/credits.rs — smart-query credits.
//
// `GET /credits` is the member's own ledger. `POST /credits/topup` is the MANUAL path
// until the WaafiPay gateway lands: it is `x-api-key` only and takes no card details, no
// prices and no payment reference — it adds queries to an account and says so. When a
// gateway exists it will call the same `credits::top_up`, so nothing downstream changes.

import { userForDiscord } from '../assistant';
import * as credits from '../credits';
import { badRequest, notFound } from '../error';
import { ok, readJson, requireUser, type Ctx, type RouteDef } from '../http';
import type { CreditTopupRequest } from '../models';

/** The four numbers a member needs and nothing else: what is left, what the free allowance
 *  is, how much of it is spent, and when it resets. */
async function getCredits(ctx: Ctx): Promise<Response> {
  const user = requireUser(ctx);
  const snapshot = await credits.snapshot(ctx.state, user.id);
  return ok(snapshot);
}

/** The manual top-up. `discord_id` is what the bot knows; `user_id` is what an operator
 *  sees in the database. Exactly one identifies the account. */
async function topUp(ctx: Ctx): Promise<Response> {
  const body = await readJson<CreditTopupRequest>(ctx.req);

  // Rust deserializes `queries` as an i64 before the handler runs; a missing or
  // non-integer value never reaches the positive-number checks. Keep that ordering.
  if (typeof body?.queries !== 'number' || !Number.isInteger(body.queries)) {
    throw badRequest('queries must be a positive number');
  }
  const queries: number = body.queries;

  const rawUserId = typeof body.user_id === 'string' ? body.user_id.trim() : '';
  let userId: string;
  if (rawUserId !== '') {
    const existing = await ctx.state.db.users.findOne({ _id: rawUserId });
    if (!existing) {
      throw notFound('User not found');
    }
    userId = rawUserId;
  } else {
    const rawDiscordId = typeof body.discord_id === 'string' ? body.discord_id.trim() : '';
    if (rawDiscordId === '') {
      throw badRequest('send either discord_id or user_id');
    }
    userId = await userForDiscord(ctx.state, rawDiscordId);
  }

  const snapshot = await credits.topUp(ctx.state, userId, queries);
  console.info(
    `manual credit top-up (no payment provider) user_id=${userId} queries=${queries} balance=${snapshot.balance}`,
  );

  return ok(
    {
      user_id: userId,
      added: queries,
      balance: snapshot.balance,
      monthly_allowance: snapshot.monthly_allowance,
      used_this_period: snapshot.used_this_period,
      period_end: snapshot.period_end,
      remaining_this_period: snapshot.remaining_this_period,
    },
    {
      payment_provider: 'manual',
      message:
        'Added manually — no card was charged. This is the internal path until the WaafiPay gateway is wired.',
    },
  );
}

export const routes: RouteDef[] = [
  { method: 'GET', pattern: '/credits', auth: 'protected', handler: getCredits },
  { method: 'POST', pattern: '/credits/topup', auth: 'internal', handler: topUp },
];
