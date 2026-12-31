// Port of src/routes/alerts.rs — alert preferences, rejections, the delivery queue and
// the match-refresh job.
import type { RouteDef } from '../http';
import { ok, queryInt, readJson, requireUser } from '../http';
import { badRequest, notFound } from '../error';
import { nairobiToday, nowIso } from '../util';
import type { AppState } from '../state';
import { findAnyJob, queueMatchesForUser } from './jobs';

/// How many notifications one delivery page returns, and the hard ceiling a caller may ask
/// for. A page rather than the whole backlog, so a large queue drains steadily.
const DELIVERY_BATCH = 100;
const DELIVERY_PAGE_MAX = 200;

/// How many matches one refresh may queue per subscriber.
const MATCHES_PER_REFRESH = 5;

/// The `AlertPrefs` struct with serde defaults filled in (every field defaulted).
export function alertPrefs(raw: Record<string, any> | null | undefined): Record<string, any> {
  if (raw === null || raw === undefined) {
    return {
      enabled: false,
      mode: '',
      last_sent_at: '',
      user_disabled: false,
      excluded_employers: [],
      excluded_categories: [],
    };
  }
  return {
    enabled: raw.enabled ?? false,
    mode: raw.mode ?? '',
    last_sent_at: raw.last_sent_at ?? '',
    user_disabled: raw.user_disabled ?? false,
    excluded_employers: raw.excluded_employers ?? [],
    excluded_categories: raw.excluded_categories ?? [],
  };
}

// ---------------------------------------------------------------------------
// Delivery queue
//
// Channel-agnostic on purpose: it returns a user id, and whatever transport sends the
// notification resolves that user's own address. Delivery must never depend on a session
// being held in some other process's memory, or a restart stalls every alert.
// ---------------------------------------------------------------------------

/// What should be sent next, across **every** subscriber. Called with the internal key, so
/// the sender needs no per-user credentials.
async function deliveries(ctx: any): Promise<Response> {
  const state: AppState = ctx.state;
  const limit = Math.min(
    Math.max(queryInt(ctx.query, 'limit', DELIVERY_BATCH), 1),
    DELIVERY_PAGE_MAX,
  );

  // Over-fetch: notifications belonging to users who cannot receive (alerts off) are
  // dropped below, and that must not make the page look empty.
  const candidates = await state.db.notifications.find(
    { sent_at: null },
    { sort: [['created_at', 1]], limit: limit * 3 },
  );
  if (candidates.length === 0) {
    return ok({ deliveries: [], count: 0 });
  }

  // One query for the recipients rather than one per notification.
  const userIds = candidates.map((n: any) => n.user_id);
  const reachable = new Set<string>();
  const users = await state.db.users.find({ _id: { $in: userIds } });
  for (const user of users) {
    const wantsAlerts = user.alerts?.enabled ?? false;
    if (wantsAlerts) reachable.add(user._id);
  }

  const page = candidates.filter((n: any) => reachable.has(n.user_id)).slice(0, limit);

  // One query for the jobs the cards need.
  const jobIds = [...new Set(page.filter((n: any) => n.job_id != null).map((n: any) => n.job_id))];
  const jobs = new Map<string, any>();
  if (jobIds.length > 0) {
    // A notification may point at a job or a tender; the id is all this route has, so it
    // asks whichever collection holds it instead of assuming `jobs`.
    for (const id of jobIds) {
      const job = await findAnyJob(state, id);
      if (job) jobs.set(job._id, job);
    }
  }

  const items = page.map((n: any) => ({
    notificationId: n._id,
    userId: n.user_id,
    title: n.title,
    body: n.body,
    jobId: n.job_id ?? null,
    matchScore: n.match_score ?? null,
    job: n.job_id != null ? (jobs.get(n.job_id) ?? null) : null,
    createdAt: n.created_at,
  }));

  return ok({ deliveries: items, count: items.length });
}

/// Mark a page delivered. Bulk, so a pass costs one request rather than one per message.
async function deliveriesSent(ctx: any): Promise<Response> {
  const state: AppState = ctx.state;
  const body = await readJson(ctx.req);
  const ids: string[] = Array.isArray(body.ids) ? body.ids : [];
  if (ids.length === 0) {
    return ok({ marked: 0 });
  }
  const result = await state.db.notifications.updateMany(
    { _id: { $in: ids } },
    { $set: { sent_at: nowIso() } },
  );

  return ok({ marked: result.modifiedCount });
}

/// Whether a failure means "this address will never work again".
export function isTerminalFailure(reason: string): boolean {
  return [
    'blocked',
    'deactivated',
    'chat_not_found',
    'unsubscribed',
    'invalid_subscription',
    'gone',
  ].includes(reason);
}

/// Mark a page failed, with per-item reasons.
///
/// A terminal reason means the address will never work again, so alerts are paused for
/// that user rather than retried forever; a transient reason leaves the row for the next
/// pass. An endless retry loop looks identical to a healthy one from the outside.
async function deliveriesFailed(ctx: any): Promise<Response> {
  const state: AppState = ctx.state;
  const body = await readJson(ctx.req);
  const failures: any[] = Array.isArray(body.failures) ? body.failures : [];
  let marked = 0;
  let paused = 0;

  for (const failure of failures) {
    const reason = String(failure.reason ?? '').trim().toLowerCase();
    const notification = await state.db.notifications.findOneAndUpdate(
      { _id: failure.id },
      { $set: { sent_at: nowIso(), failed_reason: reason } },
    );

    if (!notification) continue;
    marked += 1;

    if (isTerminalFailure(reason)) {
      const res = await state.db.users.updateOne(
        { _id: notification.user_id },
        { $set: { 'alerts.enabled': false } },
      );
      if (res.modifiedCount > 0) paused += 1;
    }
  }

  return ok({ marked, alertsPaused: paused });
}

// ---------------------------------------------------------------------------
// User-facing: alert preferences and rejections
// ---------------------------------------------------------------------------

async function loadUser(state: AppState, userId: string): Promise<any> {
  const user = await state.db.users.findOne({ _id: userId });
  if (!user) throw notFound('User not found');
  return user;
}

async function getAlerts(ctx: any): Promise<Response> {
  const auth = requireUser(ctx);
  const user = await loadUser(ctx.state, auth.id);
  return ok(alertPrefs(user.alerts));
}

/// The ONE alert-preference write, shared by `PUT /alerts` (Bearer) and the bot's
/// `POST /internal/discord/alerts` (internal key), so the mode validation and the
/// `last_sent_at` stamping cannot differ between the portal and Discord.
export async function applyAlertPrefs(
  state: AppState,
  userId: string,
  enabled: boolean,
  mode?: string | null,
): Promise<Record<string, any>> {
  // Only two modes exist; anything else would silently never fire on the daily path, so
  // an unknown value is rejected rather than stored.
  const effectiveMode = mode ?? 'daily';
  if (effectiveMode !== 'daily' && effectiveMode !== 'instant') {
    throw badRequest('mode must be "daily" or "instant"');
  }

  // Enabling clears the marker so today's run can fire; disabling stamps it so a later
  // re-enable does not immediately fire a stale batch.
  const lastSentAt = enabled ? '' : nowIso();

  await state.db.users.updateOne(
    { _id: userId },
    {
      $set: {
        'alerts.enabled': enabled,
        'alerts.mode': effectiveMode,
        'alerts.last_sent_at': lastSentAt,
        // Remember that this was the member's own decision, so finishing (or
        // re-running) onboarding cannot switch alerts back on behind their back.
        'alerts.user_disabled': !enabled,
      },
    },
  );

  const user = await loadUser(state, userId);
  return alertPrefs(user.alerts);
}

async function setAlerts(ctx: any): Promise<Response> {
  const auth = requireUser(ctx);
  const body = await readJson(ctx.req);
  const alerts = await applyAlertPrefs(ctx.state, auth.id, Boolean(body.enabled), body.mode ?? null);
  return ok(alerts);
}

/// Records a rejection. Stored on the user rather than inferred, so the signal is visible,
/// reversible, and applied by the matcher as a query filter.
async function notAFit(ctx: any): Promise<Response> {
  const state: AppState = ctx.state;
  const auth = requireUser(ctx);
  const jobId = ctx.params.id;
  // The Rust handler takes an optional JSON body; an absent body is the same as `{}`.
  const body = await readJson(ctx.req);
  const scope =
    body && typeof body.scope === 'string' && body.scope !== null ? body.scope : 'employer';
  if (scope !== 'employer' && scope !== 'category') {
    throw badRequest('scope must be "employer" or "category"');
  }

  const job = await findAnyJob(state, jobId);
  if (!job) throw notFound('Job not found');

  let field: string;
  let raw: any;
  if (scope === 'category') {
    field = 'excluded_categories';
    raw = job.category;
  } else {
    field = 'excluded_employers';
    raw = job.organization;
  }
  const value = raw === null || raw === undefined ? '' : String(raw).trim();
  if (value === '') {
    throw badRequest(`This job has no ${scope} to exclude`);
  }

  await state.db.users.updateOne(
    { _id: auth.id },
    {
      $addToSet: { [`alerts.${field}`]: value },
      // Rejecting a job is an active "keep sending me things", so it clears the
      // explicit switch-off marker as well as switching alerts on.
      $set: {
        'alerts.enabled': true,
        'alerts.mode': 'daily',
        'alerts.user_disabled': false,
      },
    },
  );

  return ok({ scope, excluded: value });
}

// ---------------------------------------------------------------------------
// Queueing
// ---------------------------------------------------------------------------

/// Queues matches for every subscriber who is due. WHO and WHAT to notify is decided here,
/// in one place, so the daily cap and the dedupe cannot be circumvented by a second caller.
///
/// Channel-agnostic: no transport has to exist. Alerts accumulate as pending rows and go
/// out whenever something drains them.
async function refreshMatches(ctx: any): Promise<Response> {
  const state: AppState = ctx.state;
  const today = nairobiToday();
  const subscribers = await state.db.users.find({ 'alerts.enabled': true });

  let queuedTotal = 0;
  const results: any[] = [];
  // Members who are due but have no listing above the cut-off. Counted so the run logs the
  // fact ONCE, at info, instead of a line per subscriber: "nothing scored 70+" is a normal
  // answer, not a failure, and the digest must never be sent with an empty list.
  const belowThreshold: string[] = [];
  for (const user of subscribers) {
    const prefs = alertPrefs(user.alerts);
    // Daily runs at most once per Nairobi day. Instant is bounded by how often the
    // caller polls rather than by a stored timestamp.
    const due = prefs.mode === 'instant' ? true : !prefs.last_sent_at.startsWith(today);
    if (!due) {
      results.push({ userId: user._id, queued: 0, skipped: 'already sent today' });
      continue;
    }

    const queued = await queueMatchesForUser(state, user._id, MATCHES_PER_REFRESH);
    queuedTotal += queued;
    if (queued === 0) belowThreshold.push(user._id);
    await state.db.users.updateOne(
      { _id: user._id },
      { $set: { 'alerts.last_sent_at': nowIso() } },
    );
    // `reason` tells a caller why a member got nothing: below the cut-off is an answer,
    // not an error, and naming it stops a sender from "helpfully" filling the gap.
    results.push({
      userId: user._id,
      queued,
      reason: queued === 0 ? 'below_threshold' : 'ok',
    });
  }

  // (Rust logs once at info when belowThreshold is non-empty.)

  return ok({
    subscribers: subscribers.length,
    queuedTotal,
    belowThreshold: belowThreshold.length,
    threshold: state.config.matchThreshold,
    users: results,
  });
}

export const routes: RouteDef[] = [
  { method: 'POST', pattern: '/internal/matches/refresh', auth: 'internal', handler: refreshMatches },
  { method: 'GET', pattern: '/internal/deliveries', auth: 'internal', handler: deliveries },
  { method: 'POST', pattern: '/internal/deliveries/sent', auth: 'internal', handler: deliveriesSent },
  { method: 'POST', pattern: '/internal/deliveries/failed', auth: 'internal', handler: deliveriesFailed },
  { method: 'GET', pattern: '/alerts', auth: 'protected', handler: getAlerts },
  { method: 'PUT', pattern: '/alerts', auth: 'protected', handler: setAlerts },
  { method: 'POST', pattern: '/jobs/:id/not-a-fit', auth: 'protected', handler: notAFit },
];
