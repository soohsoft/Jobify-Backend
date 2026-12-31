// Port of src/routes/discord.rs — internal API for the Discord bot process.
//
// The bot is the only signup surface: a member talks to it, and it tells this service who
// they are, what they are looking for, and when to mint a one-time link into the web
// portal. Every route here is `x-api-key` only — nothing in this module is reachable by a
// browser — and identity is always the Discord snowflake, never a name or an email.
import type { RouteDef } from '../http';
import { ok, readJson } from '../http';
import { badRequest, internal, notFound } from '../error';
import { nowIso, uuidId } from '../util';
import { newToken, tokenFingerprint } from '../links';
import { snapshot } from '../credits';
import {
  canonicalEducation,
  canonicalLevel,
  categories as deriveCategories,
  cleanEmployerTypes,
  cleanPositions,
  highestLevel,
  matchKeywords,
  shouldEnableAlerts,
} from '../onboarding';
import { derive, factsKey, profile } from '../profile_llm';
import { MAX_PROFILE_KEYWORDS, MAX_PROFILE_TERM_CHARS, applyCompany } from './auth';
import { matchRows } from './jobs';
import { subscriptionFor } from './subscription';
import { applyAlertPrefs, alertPrefs } from './alerts';

/// A portal link is a convenience, not a credential: 15 minutes by default, and never
/// longer than an hour.
/// Ten minutes. Long enough to open the link on a phone, short enough that a forwarded
/// message stops working quickly.
export const DEFAULT_LINK_TTL_SECS = 600;
export const MIN_LINK_TTL_SECS = 300;
export const MAX_LINK_TTL_SECS = 3600;

/// A Discord snowflake is a decimal string of digits. It is the account's immutable
/// identity, so it is validated as a shape rather than trusted as free text.
const SNOWFLAKE_MIN_CHARS = 5;
const SNOWFLAKE_MAX_CHARS = 32;

/// Mirrors `profile_llm::SOURCE_LLM` / `SOURCE_RULES`.
const SOURCE_LLM = 'llm';
const SOURCE_RULES = 'rules';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function snowflake(raw: string): string {
  const id = String(raw ?? '').trim();
  if (
    id.length < SNOWFLAKE_MIN_CHARS ||
    id.length > SNOWFLAKE_MAX_CHARS ||
    !/^[0-9]+$/.test(id)
  ) {
    throw badRequest('discord_id must be the numeric Discord user id (the snowflake)');
  }
  return id;
}

/// Truncate on a character boundary rather than a byte offset: a Discord display name can
/// contain anything, and slicing bytes panics mid-codepoint.
export function truncate(value: string, max: number): string {
  return [...value].slice(0, max).join('');
}

/// "The interview is finished" means the two mandatory answers are stored: a name and at
/// least one education entry.
///
/// Deliberately NOT "the matcher has a category": a member whose only degree is recorded as
/// "Other: Marine biology" has answered every question they were asked, and refusing to call
/// that complete would re-interview them forever. They still get match keywords (the words of
/// that answer and of their last position), just no category filter.
export function onboardingComplete(user: Record<string, any>): boolean {
  return String(user.name ?? '').trim() !== '' && Array.isArray(user.education) && user.education.length > 0;
}

/// Skills become match keywords. Trimmed, case-insensitively deduped, blanks and
/// over-long entries dropped, capped at the matcher's keyword limit.
///
/// No longer asked by the interview (it asks for the last position instead), but still
/// accepted so a web client that writes skills keeps contributing keywords.
export function cleanSkills(raw: string[]): string[] {
  const skills: string[] = [];
  for (const value of raw ?? []) {
    const trimmed = String(value ?? '').trim();
    if (trimmed === '') continue;
    if ([...trimmed].length > MAX_PROFILE_TERM_CHARS) {
      // Note: over-long skill dropped (the Rust code logs a warning here).
      continue;
    }
    const lowered = trimmed.toLowerCase();
    if (!skills.some((kept) => kept.toLowerCase() === lowered)) {
      skills.push(trimmed);
    }
    if (skills.length >= MAX_PROFILE_KEYWORDS) break;
  }
  return skills;
}

/// What the member asked to be alerted about.
///
/// `null` means "no stored preference", which every reader treats as both kinds — so
/// "both" is stored as absence rather than as a third value that behaves like a missing one.
/// An unknown value is a 400 naming the three accepted answers: this drives a query filter,
/// and "Tender" silently becoming nothing is exactly the kind of quiet bug to avoid.
export function canonicalWants(raw: string): string | null {
  switch (String(raw ?? '').trim().toLowerCase()) {
    case 'jobs':
      return 'jobs';
    case 'tenders':
      return 'tenders';
    case 'both':
    case '':
      return null;
    default:
      throw badRequest('wants must be "jobs", "tenders" or "both"');
  }
}

async function linkFor(state: any, discordId: string): Promise<any> {
  const link = await state.db.discordLinks.findOne({ discord_id: discordId });
  if (!link) throw notFound('This Discord account is not registered with Jobify yet.');
  return link;
}

async function loadUser(state: any, userId: string): Promise<any> {
  const user = await state.db.users.findOne({ _id: userId });
  if (!user) throw notFound('User not found');
  return user;
}

/// Serialise a user document the way `UserResponse::from_doc` does (None-valued optional
/// fields omitted; `education`, `sectors`, `skills` always present).
export function userResponse(doc: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {
    id: doc._id,
    name: doc.name ?? '',
    email: doc.email ?? '',
    role: doc.role ?? '',
    provider: doc.provider ?? 'password',
    email_verified: doc.email_verified ?? false,
    location: doc.location ?? null,
  };
  if (doc.phone != null) out.phone = doc.phone;
  if (doc.headline != null) out.headline = doc.headline;
  if (doc.avatar_url != null) out.avatar_url = doc.avatar_url;
  if (doc.match_profile != null) out.match_profile = matchProfileResponse(doc.match_profile);
  if (doc.alerts != null) out.alerts = alertPrefs(doc.alerts);
  if (doc.education_level != null) out.education_level = doc.education_level;
  out.education = doc.education ?? [];
  if (doc.last_position != null) out.last_position = doc.last_position;
  if (doc.experience_years != null) out.experience_years = doc.experience_years;
  out.sectors = doc.sectors ?? [];
  out.skills = doc.skills ?? [];
  if (doc.wants != null) out.wants = doc.wants;
  if (doc.company != null) out.company = companyResponse(doc.company);
  if (doc.discord_id != null) out.discord_id = doc.discord_id;
  return out;
}

function matchProfileResponse(p: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {
    categories: p.categories ?? [],
    keywords: p.keywords ?? [],
    locations: p.locations ?? [],
    category_source: p.category_source ?? '',
    employer_types: p.employer_types ?? [],
    positions: p.positions ?? [],
  };
  // `facts_key` is skipped when empty (serde skip_serializing_if).
  if (p.facts_key) out.facts_key = p.facts_key;
  out.updated_at = p.updated_at ?? '';
  return out;
}

function companyResponse(c: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {
    name: c.name ?? '',
    services: c.services ?? [],
  };
  if (c.location != null) out.location = c.location;
  if (c.website != null) out.website = c.website;
  if (c.description != null) out.description = c.description;
  return out;
}

function isoSeconds(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// ---------------------------------------------------------------------------
// POST /internal/discord/users
// ---------------------------------------------------------------------------

/// Registers a Discord member on first contact and refreshes their handle afterwards.
///
/// Safe to call on every command: the second call for the same snowflake returns the same
/// user with `created: false`. The row is created by an **upsert on `discord_id`**, which
/// the unique index makes race-proof — two simultaneous first messages cannot both insert,
/// and the loser reads the winner's row instead of creating a second account.
async function upsertUser(ctx: any): Promise<Response> {
  const state = ctx.state;
  const body = await readJson(ctx.req);
  const discordId = snowflake(body.discord_id ?? '');
  const now = nowIso();

  const username = truncate(String(body.username ?? '').trim(), 64);
  let globalName: string | null = null;
  if (typeof body.global_name === 'string') {
    const trimmed = body.global_name.trim();
    if (trimmed !== '') globalName = truncate(trimmed, 120);
  }

  const setDoc: Record<string, any> = { username, updated_at: now };
  if (globalName !== null) setDoc.global_name = globalName;

  const update: Record<string, any> = {
    $set: setDoc,
    $setOnInsert: {
      _id: uuidId(),
      discord_id: discordId,
      user_id: uuidId(),
      created_at: now,
    },
  };
  // A display name that was cleared in Discord must not linger here as a stale label.
  if (globalName === null) update.$unset = { global_name: '' };

  let link: any;
  try {
    link = await state.db.discordLinks.findOneAndUpdate(
      { discord_id: discordId },
      update,
      { upsert: true, returnDocument: 'after' },
    );
  } catch {
    // A duplicate-key error means another call inserted the row between our filter and
    // our write. The row exists now, so the same upsert matches and updates it — one retry
    // is enough, and the alternative is failing a signup over a race we created.
    link = await state.db.discordLinks.findOneAndUpdate(
      { discord_id: discordId },
      update,
      { upsert: true, returnDocument: 'after' },
    );
  }
  if (!link) throw internal('The Discord link could not be created');

  const existing = await state.db.users.findOne({ _id: link.user_id });
  const created = existing == null;

  let user: any;
  if (existing) {
    // The mirror field may be missing on a row created before this phase.
    if (existing.discord_id !== discordId) {
      await state.db.users.updateOne(
        { _id: existing._id },
        { $set: { discord_id: discordId } },
      );
      user = await loadUser(state, existing._id);
    } else {
      user = existing;
    }
  } else {
    const displayName =
      globalName ?? (username !== '' ? username : 'Discord user');
    const doc: Record<string, any> = {
      _id: link.user_id,
      name: displayName,
      // A Discord account has no address. `email` stays empty, which the partial
      // unique index on `email` explicitly excludes, so many Discord users can
      // coexist while real addresses stay unique.
      email: '',
      password_hash: '',
      provider: 'discord',
      // Discord has already proven who this is; there is no mailbox to verify.
      email_verified: true,
      role: 'user',
      education: [],
      sectors: [],
      skills: [],
      discord_id: discordId,
      created_at: now,
    };
    try {
      await state.db.users.insertOne(doc);
      user = doc;
    } catch {
      // Same race as above, one level down: the link row now exists, so read the
      // user the other call created.
      user = await loadUser(state, link.user_id);
    }
  }

  return ok({
    user: userResponse(user),
    created,
    onboarding_complete: onboardingComplete(user),
  });
}

// ---------------------------------------------------------------------------
// POST /internal/discord/profile
// ---------------------------------------------------------------------------

/// Writes what the bot collected during onboarding and derives `match_profile` from it.
///
/// The matching inputs are DERIVED here rather than sent by the bot, so there is exactly one
/// definition of them:
///   - `categories` = the union of the categories the recorded fields of study map to
///     (`onboarding::categories`) — this is the matcher's query filter;
///   - `keywords` = the words of `last_position` (at most four), the detail behind any
///     "Other" field, and any skills a web client still sends;
///   - `locations` stays EMPTY, always: Jobify covers all of Somalia, so there is no city to
///     rank by and the interview never asks for one.
///
/// An absent field is left alone and a blank one clears it (same rule as `PATCH /auth/me`),
/// because the bot asks one question at a time and a half-filled profile must not wipe the
/// answers already given. The education list is sent whole on every save, so `Some(list)`
/// replaces it and `None` leaves it untouched — that is what keeps a two-degree history
/// intact while the later steps are still being answered.
async function updateProfile(ctx: any): Promise<Response> {
  const state = ctx.state;
  const body = await readJson(ctx.req);
  const discordId = snowflake(body.discord_id ?? '');
  const link = await linkFor(state, discordId);
  const user = await loadUser(state, link.user_id);

  const yearsRaw = body.experience_years;
  const hasYears = yearsRaw !== undefined && yearsRaw !== null;
  if (hasYears && Number(yearsRaw) > 60) {
    throw badRequest('experience_years must be 60 or fewer');
  }

  // Validate the whole list before ANY write: a bad third entry must not leave the first two
  // stored and the request half-applied.
  let education: any[] | undefined;
  if (body.education !== undefined && body.education !== null) {
    education = canonicalEducation(body.education) as any[];
  }

  const setDoc: Record<string, any> = {};
  const unset: Record<string, any> = {};

  if (typeof body.name === 'string') {
    const name = body.name.trim();
    // A blank name is ignored rather than stored: every screen falls back to it, and an
    // empty one renders as an empty header. Clearing it is not a useful operation.
    if (name !== '') setDoc.name = truncate(name, 120);
  }

  // `undefined` = the bot did not ask; `null` = the member cleared it; `string` = answered.
  // That distinction is what keeps a partial payload non-destructive.
  //
  // A location is still accepted and stored for older clients, but it is no longer part of
  // the match profile: the interview does not ask, and matches are Somalia-wide.
  let locationChange: string | null | undefined;
  if (typeof body.location === 'string') {
    const value = truncate(body.location.trim(), 120);
    locationChange = value !== '' ? value : null;
  }
  if (locationChange === null) {
    unset.location = '';
  } else if (locationChange !== undefined) {
    setDoc.location = locationChange;
  }

  let lastPositionChange: string | null | undefined;
  if (typeof body.last_position === 'string') {
    const value = truncate(body.last_position.trim(), 120);
    lastPositionChange = value !== '' ? value : null;
  }
  if (lastPositionChange === null) {
    unset.last_position = '';
  } else if (lastPositionChange !== undefined) {
    setDoc.last_position = lastPositionChange;
  }

  if (hasYears) {
    setDoc.experience_years = Math.trunc(Number(yearsRaw));
  }

  if (typeof body.wants === 'string') {
    const wants = canonicalWants(body.wants);
    if (wants !== null) {
      setDoc.wants = wants;
    } else {
      // "both" clears the field: absence is what "both" means everywhere it is read.
      unset.wants = '';
    }
  }

  // What the matcher will read after this save.
  const effectiveEducation: any[] = education !== undefined ? education : (user.education ?? []);
  if (education !== undefined) {
    setDoc.education = education;
    // Keep the single field the portal renders in step with the list.
    const level = highestLevel(education);
    if (level) {
      setDoc.education_level = level;
    } else {
      unset.education_level = '';
    }
  } else if (typeof body.education_level === 'string') {
    // An older client sending a bare level: validated through the same list.
    setDoc.education_level = canonicalLevel(body.education_level);
  }

  const effectiveLastPosition =
    lastPositionChange !== undefined ? lastPositionChange : (user.last_position ?? null);

  const rawSkills: string[] = Array.isArray(body.skills) ? body.skills : [];
  const skills: string[] = rawSkills.length === 0 ? (user.skills ?? []) : cleanSkills(rawSkills);

  if (Array.isArray(body.sectors) && body.sectors.length > 0) {
    // The interview replaced sectors with education history. Honouring a stale client's
    // list as match categories would widen the matcher's filter behind the member's back.
    // (Rust logs at debug here.)
  }

  const categories = deriveCategories(effectiveEducation);
  const keywords = matchKeywords(effectiveLastPosition, effectiveEducation, skills);

  // The facts the completion-time derivation reads. Everything below is decided from
  // these, never from what the request happened to carry.
  const effectiveYears = hasYears ? Number(yearsRaw) : (user.experience_years ?? null);
  const effectiveName =
    typeof setDoc.name === 'string' ? setDoc.name : String(user.name ?? '');
  const facts: any = {
    education: effectiveEducation,
    last_position: effectiveLastPosition,
    experience_years: effectiveYears,
    skills,
  };
  const factsFingerprint = await factsKey(facts);
  const completeNow = effectiveName.trim() !== '' && effectiveEducation.length > 0;

  // Reuse is decided by the answers, not by how the last decision was produced: if the
  // facts the derivation read are unchanged, the stored profile IS the decision for them,
  // and paying for the same call again on every partial save is waste. `category_source`
  // must still be set, which is what distinguishes a decision this backend made (or a
  // fallback it recorded) from a legacy document or a portal-authored profile.
  const stored = user.match_profile;
  const reusable =
    stored && completeNow && String(stored.category_source ?? '') !== '' && stored.facts_key === factsFingerprint
      ? stored
      : null;

  let categoryList: string[] = categories;
  let keywordList: string[] = keywords;
  let categorySource = SOURCE_RULES;
  if (reusable) {
    // Facts unchanged: reuse the stored derivation.
    categoryList = reusable.categories ?? [];
    keywordList = reusable.keywords ?? [];
    categorySource = reusable.category_source;
  } else if (completeNow) {
    // One cheap call, and only now: a partial save never spends a query, and the member
    // must never end up unmatched because the model was down.
    try {
      const derived: any = await derive(state.llm, facts);
      if (derived && Array.isArray(derived.categories) && derived.categories.length > 0) {
        // A model that returned areas but no terms must not leave the matcher with
        // nothing to rank by.
        if (Array.isArray(derived.keywords) && derived.keywords.length > 0) {
          keywordList = derived.keywords;
        }
        categoryList = derived.categories;
        categorySource = SOURCE_LLM;
      } else {
        // Derivation returned no usable category, keeping the rules mapping.
      }
    } catch {
      // Derivation unavailable, keeping the rules mapping.
    }
  } else {
    // Mid-interview: the deterministic map, so a half-answered profile already has
    // something to match on. No model call — the answers are still arriving.
  }

  const matchProfile: any = profile(
    categoryList.slice(),
    keywordList,
    categorySource,
    factsFingerprint,
    nowIso(),
  );

  // The two preference lists the interview collects after the last job. They are preferences,
  // not derived facts, so an absent list keeps what is on file and an empty one clears it.
  const previousProfile = user.match_profile ?? {};
  matchProfile.employer_types =
    body.employer_types !== undefined && body.employer_types !== null
      ? cleanEmployerTypes(body.employer_types)
      : (previousProfile.employer_types ?? []);
  matchProfile.positions =
    body.positions !== undefined && body.positions !== null
      ? cleanPositions(body.positions)
      : (previousProfile.positions ?? []);

  // A member who skips the sector screen would otherwise finish the interview with an empty
  // `positions` list — and then score 40 on rows whose category they already qualify for,
  // never reaching the cut-off, i.e. "no jobs found" for a perfectly answered profile. The
  // derived categories are the honest default: they are what the matcher was going to query
  // anyway, and the member can override them on the sector screen at any time.
  if (completeNow && matchProfile.positions.length === 0) {
    // The derivation already caps categories at three, so this is at most three sectors.
    matchProfile.positions = categoryList.slice();
  }

  // `sectors` mirrors the derived categories so the two lists can never disagree.
  setDoc.sectors = categoryList;
  setDoc.skills = skills;
  setDoc.match_profile = matchProfile;

  const update: Record<string, any> = { $set: setDoc };
  if (Object.keys(unset).length > 0) update.$unset = unset;
  await state.db.users.updateOne({ _id: user._id }, update);

  let updated = await loadUser(state, user._id);

  // Finishing the interview switches the daily digest on — unless the member explicitly
  // turned alerts off, which `alerts.user_disabled` remembers across re-runs of `/start`.
  if (shouldEnableAlerts(onboardingComplete(updated), updated.alerts ?? null)) {
    await applyAlertPrefs(state, updated._id, true, 'daily');
    updated = await loadUser(state, user._id);
  }

  const complete = onboardingComplete(updated);
  return ok(userResponse(updated), {
    onboarding_complete: complete,
    alerts_enabled: updated.alerts?.enabled ?? false,
  });
}

// ---------------------------------------------------------------------------
/// `POST /internal/wallet/topup` — adds money to a member's wallet and records it as a
/// top-up transaction, so the account page's ledger shows money in as well as money out.
async function walletTopup(ctx: any): Promise<Response> {
  const state = ctx.state;
  const body = await readJson(ctx.req);
  const discordId = snowflake(typeof body.discord_id === 'string' ? body.discord_id : '');
  const amount = typeof body.amount_usd === 'number' ? body.amount_usd : 0;
  if (!(Number.isFinite(amount) && amount > 0)) {
    throw badRequest('amount_usd must be a positive number');
  }

  const link = await linkFor(state, discordId);
  const now = nowIso();

  await state.db.wallets.updateOne(
    { _id: link.user_id },
    {
      $inc: { balance_usd: amount },
      $set: { updated_at: now },
      $setOnInsert: { auto_deduct: false },
    },
    { upsert: true },
  );

  const reference = `JOBIFY-TOPUP-${uuidId().slice(0, 8)}`;
  const txn = {
    _id: uuidId(),
    user_id: link.user_id,
    amount_usd: amount,
    kind: 'topup',
    reference,
    created_at: now,
  };
  await state.db.walletTxns.insertOne(txn);

  return ok({ amount_usd: amount, reference, user_id: link.user_id });
}

// ---------------------------------------------------------------------------
// POST /internal/discord/link-token
// ---------------------------------------------------------------------------

/// Mints a one-time portal link for a registered member.
///
/// The raw token is returned here and nowhere else: only its SHA-256 is stored, so this
/// response is the single moment the value exists outside the bot's message.
async function mintLinkToken(ctx: any): Promise<Response> {
  const state = ctx.state;
  const body = await readJson(ctx.req);
  const discordId = snowflake(body.discord_id ?? '');
  const link = await linkFor(state, discordId);

  const ttlRaw =
    typeof body.ttl_seconds === 'number' ? Math.trunc(body.ttl_seconds) : DEFAULT_LINK_TTL_SECS;
  const ttlSeconds = Math.min(Math.max(ttlRaw, MIN_LINK_TTL_SECS), MAX_LINK_TTL_SECS);

  const raw = newToken();
  const nowMs = Date.now();
  const expiresMs = nowMs + ttlSeconds * 1000;

  const record = {
    _id: await tokenFingerprint(raw),
    user_id: link.user_id,
    discord_id: discordId,
    created_at: isoSeconds(nowMs),
    expires_at: isoSeconds(expiresMs),
    used_at: null,
  };
  await state.db.linkTokens.insertOne(record);

  const expiresAt = isoSeconds(expiresMs);

  return ok({
    url: `${state.config.appBaseUrl}/enter?t=${raw}`,
    token: raw,
    expires_at: expiresAt,
    expires_in_seconds: ttlSeconds,
  });
}

// ---------------------------------------------------------------------------
// GET /internal/discord/user/{discord_id}
// ---------------------------------------------------------------------------

/// Everything the bot needs to answer `/me`, `/alerts` and `/credits` without a second
/// round trip — and without spending one: reading the ledger is not a query.
async function getUser(ctx: any): Promise<Response> {
  const state = ctx.state;
  const discordId = snowflake(ctx.params.discord_id ?? '');
  const link = await linkFor(state, discordId);
  const user = await loadUser(state, link.user_id);
  const subscription = await subscriptionFor(state, user._id);
  const credits = await snapshot(state, user._id);
  const alerts = alertPrefs(user.alerts);
  const alertsEnabled = alerts.enabled;

  return ok({
    user: userResponse(user),
    subscription_status: subscription.status,
    onboarding_complete: onboardingComplete(user),
    alerts_enabled: alertsEnabled,
    alerts,
    credits,
  });
}

// ---------------------------------------------------------------------------
// GET /internal/discord/matches/{discord_id}
// ---------------------------------------------------------------------------

/// The member's current matches, scored and ordered by the SAME matcher the portal's
/// `GET /jobs/match` uses.
///
/// The bot has no bearer token, so the protected route is unreachable from Discord. Rather
/// than mint a portal link just to read a list, this takes the snowflake and delegates to
/// `jobs::match_rows`. `record=false` always: the first digest is a READ, and reading must
/// never consume the alert queue (that is the same rule `/jobs` follows).
///
/// No profile yet is a normal answer — `reason: "no_match_profile"`, an empty list — not a 404.
async function getMatches(ctx: any): Promise<Response> {
  const state = ctx.state;
  const discordId = snowflake(ctx.params.discord_id ?? '');
  const link = await linkFor(state, discordId);
  const rawLimit = ctx.query.get('limit');
  let limit = rawLimit === null || rawLimit.trim() === '' ? 5 : parseInt(rawLimit, 10);
  if (Number.isNaN(limit)) limit = 5;
  limit = Math.min(Math.max(limit, 1), 20);

  // `scope` is `jobs::FeedScope::Both` (the TS union spells both collections as 'all').
  const outcome = await matchRows(
    state,
    link.user_id,
    limit,
    'all',
    undefined,
    undefined,
  );
  const data = outcome.rows.map(([score, job]) => ({ job, matchScore: score }));

  return ok(data, {
    reason: outcome.reason(),
    threshold: outcome.threshold,
    total: data.length,
    considered: outcome.considered,
    qualified: outcome.qualified,
    categories: outcome.areas.categories,
    categorySource: outcome.areas.source,
  });
}

// ---------------------------------------------------------------------------
// GET /internal/discord/link/{user_id}
// ---------------------------------------------------------------------------

/// The reverse of the link table: a user id (what the delivery queue carries) to the
/// Discord address that can receive a DM.
///
/// 404 — not an empty object — when there is no link: the sender must be able to tell "this
/// account has no Discord address" from "this address is fine" and record the difference.
async function getLink(ctx: any): Promise<Response> {
  const state = ctx.state;
  const userId = String(ctx.params.user_id ?? '').trim();
  if (userId === '') throw badRequest('user_id is required');
  const link = await state.db.discordLinks.findOne({ user_id: userId });
  if (!link) throw notFound('This account has no Discord identity linked.');

  return ok({
    user_id: link.user_id,
    discord_id: link.discord_id,
    username: link.username ?? '',
    global_name: link.global_name ?? null,
  });
}

// ---------------------------------------------------------------------------
// POST /internal/discord/company
// ---------------------------------------------------------------------------

/// The employer side of an account, written from Discord.
///
/// `PATCH /me/company` is Bearer-only and the bot has no bearer token, so this route carries
/// the snowflake instead and delegates to the SAME `apply_company` — one validator, one
/// normalization, one clear-on-empty rule for both surfaces.
async function setCompany(ctx: any): Promise<Response> {
  const state = ctx.state;
  const body = await readJson(ctx.req);
  const discordId = snowflake(body.discord_id ?? '');
  const link = await linkFor(state, discordId);
  const updated = await applyCompany(state, link.user_id, {
    name: body.name ?? '',
    services: body.services ?? [],
    location: body.location ?? null,
    website: body.website ?? null,
    description: body.description ?? null,
  });

  return ok(userResponse(updated), { company_set: updated.company != null });
}

// ---------------------------------------------------------------------------
// POST /internal/discord/alerts
// ---------------------------------------------------------------------------

/// The `/alerts` toggle for a Discord member. Delegates to the same writer as `PUT /alerts`.
async function setAlertPrefs(ctx: any): Promise<Response> {
  const state = ctx.state;
  const body = await readJson(ctx.req);
  const discordId = snowflake(body.discord_id ?? '');
  const link = await linkFor(state, discordId);
  const alerts = await applyAlertPrefs(state, link.user_id, Boolean(body.enabled), body.mode ?? null);

  return ok({ alerts, alerts_enabled: alerts.enabled });
}

export const routes: RouteDef[] = [
  { method: 'POST', pattern: '/internal/discord/users', auth: 'internal', handler: upsertUser },
  { method: 'POST', pattern: '/internal/discord/profile', auth: 'internal', handler: updateProfile },
  { method: 'POST', pattern: '/internal/discord/link-token', auth: 'internal', handler: mintLinkToken },
  { method: 'POST', pattern: '/internal/wallet/topup', auth: 'internal', handler: walletTopup },
  { method: 'GET', pattern: '/internal/discord/user/:discord_id', auth: 'internal', handler: getUser },
  { method: 'GET', pattern: '/internal/discord/matches/:discord_id', auth: 'internal', handler: getMatches },
  { method: 'GET', pattern: '/internal/discord/link/:user_id', auth: 'internal', handler: getLink },
  { method: 'POST', pattern: '/internal/discord/company', auth: 'internal', handler: setCompany },
  { method: 'POST', pattern: '/internal/discord/alerts', auth: 'internal', handler: setAlertPrefs },
];
