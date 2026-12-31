// Port of src/routes/auth.rs — registration, login, one-time portal links, email OTPs,
// password reset, and the account / company / match-profile writes.
import { asAppError, badRequest, conflict, internal, notFound, tooManyRequests, unauthorized } from '../error';
import { ok, readJson, requireUser, type Ctx, type RouteDef } from '../http';
import type { AppState } from '../state';
import { hashPassword, issueToken, verifyPassword } from '../auth';
import { CATEGORY_ALL, categoryFromSlug, categorySlug } from '../categories';
import { cleanEmployerTypes, cleanPositions } from '../onboarding';
import * as otp from '../otp';
import { tokenFingerprint } from '../links';
import { passwordResetEmail, verificationEmail } from '../mail';
import { nowIso, uuidId } from '../util';
import type {
  CompanyProfile,
  CompanyRequest,
  EmailOtpDoc,
  MatchProfile,
  MatchProfileRequest,
  UserDoc,
  UserResponse,
} from '../models';
import { payload as subscriptionPayload, subscriptionFor } from './subscription';

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export const routes: RouteDef[] = [
  // Public: the user cannot authenticate on these (register/login/magic reset).
  {
    method: 'POST',
    pattern: '/auth/register',
    auth: 'public',
    handler: async (ctx: Ctx) => register(ctx.state, await readJson<Record<string, any>>(ctx.req)),
  },
  {
    method: 'POST',
    pattern: '/auth/login',
    auth: 'public',
    handler: async (ctx: Ctx) => login(ctx.state, await readJson<Record<string, any>>(ctx.req)),
  },
  // The web portal has no signup and no password: the bot mints a one-time link and
  // the portal trades it here for a session.
  {
    method: 'POST',
    pattern: '/auth/magic',
    auth: 'public',
    handler: async (ctx: Ctx) => magicLink(ctx, await readJson<Record<string, any>>(ctx.req)),
  },
  // Both are public by necessity: the user cannot authenticate, that is the problem.
  // Neither confirms whether an address has an account.
  {
    method: 'POST',
    pattern: '/auth/forgot-password',
    auth: 'public',
    handler: async (ctx: Ctx) => forgotPassword(ctx.state, await readJson<Record<string, any>>(ctx.req)),
  },
  {
    method: 'POST',
    pattern: '/auth/reset-password',
    auth: 'public',
    handler: async (ctx: Ctx) => resetPassword(ctx.state, await readJson<Record<string, any>>(ctx.req)),
  },

  // Both verification routes are AUTHENTICATED, not keyed on an email in the body.
  // Register and login already return a token for an unverified account, so the client
  // always has one, and binding the code to the caller means this cannot be aimed at
  // someone else's mailbox.
  {
    method: 'POST',
    pattern: '/auth/verify-email',
    auth: 'protected',
    handler: async (ctx: Ctx) =>
      verifyEmail(ctx.state, requireUser(ctx).id, await readJson<Record<string, any>>(ctx.req)),
  },
  {
    method: 'POST',
    pattern: '/auth/resend-otp',
    auth: 'protected',
    handler: async (ctx: Ctx) => resendOtp(ctx.state, requireUser(ctx).id, await readJson<Record<string, any>>(ctx.req)),
  },

  {
    method: 'GET',
    pattern: '/auth/me',
    auth: 'protected',
    handler: async (ctx: Ctx) => me(ctx.state, requireUser(ctx).id),
  },
  {
    method: 'PATCH',
    pattern: '/auth/me',
    auth: 'protected',
    handler: async (ctx: Ctx) =>
      updateMe(ctx.state, requireUser(ctx).id, await readJson<Record<string, any>>(ctx.req)),
  },
  // The company/vendor profile is its own resource rather than a field on the user:
  // it is the employer side of the account, with its own validation and caps.
  {
    method: 'PATCH',
    pattern: '/me/company',
    auth: 'protected',
    handler: async (ctx: Ctx) =>
      updateCompany(ctx.state, requireUser(ctx).id, await readJson<Record<string, any>>(ctx.req)),
  },
  // The match profile has its own endpoint rather than riding on PATCH /auth/me: it is
  // the one field the matcher and the alert queue read, so it gets its own validation,
  // its own caps and a verb that says "this replaces the whole profile".
  {
    method: 'PUT',
    pattern: '/me/match-profile',
    auth: 'protected',
    handler: async (ctx: Ctx) =>
      putMatchProfile(ctx.state, requireUser(ctx).id, await readJson<Record<string, any>>(ctx.req)),
  },
  {
    method: 'DELETE',
    pattern: '/me/match-profile',
    auth: 'protected',
    handler: async (ctx: Ctx) => deleteMatchProfile(ctx.state, requireUser(ctx).id),
  },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function charCount(value: string): number {
  return [...value].length;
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

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((v) => asString(v)) : [];
}

/**
 * Creates (or replaces) the account's code, stores only its hash, and mails it.
 *
 * Replacing rather than accumulating is deliberate: with one row per (user, purpose), an
 * older code stops working the moment a newer one is issued, so a resend cannot leave two
 * live keys. A mail failure is returned but never fatal to the caller's own operation.
 */
async function issueOtp(
  state: AppState,
  userId: string,
  email: string,
  name: string,
  purpose: string,
): Promise<void> {
  const now = new Date();
  const code = otp.generateCode();
  const key = otp.otpKey(userId, purpose);
  const record: EmailOtpDoc = {
    _id: key,
    user_id: userId,
    purpose,
    email,
    code_hash: await otp.hashCode(code),
    expires_at: otp.expiresIn(now, otp.ttlMinutes(purpose)),
    attempts: 0,
    last_sent_at: now.toISOString(),
    created_at: now.toISOString(),
  };

  await state.db.emailOtps.replaceOne({ _id: key }, record, { upsert: true });

  const [subject, body] =
    purpose === otp.PURPOSE_RESET ? passwordResetEmail(code, name) : verificationEmail(code, name);
  try {
    await state.mailer.send(email, subject, body);
  } catch (err) {
    // The code is stored either way, so a transient mail failure is recoverable with
    // "resend" instead of leaving the account in a state it cannot leave.
    console.warn(
      `email could not be sent: email=${otp.maskEmail(email)} purpose=${purpose} error=${asAppError(err).message}`,
    );
    throw internal('The email could not be sent just now. Please try again in a moment.');
  }
  console.log(`code sent: email=${otp.maskEmail(email)} purpose=${purpose}`);
}

async function register(state: AppState, body: Record<string, any>): Promise<Response> {
  const password = asString(body.password);
  const passwordError = otp.validatePassword(password);
  if (passwordError !== null) throw badRequest(passwordError);

  const email = asString(body.email).trim().toLowerCase();
  if (email === '') throw badRequest('Enter your email address');
  const name = asString(body.name).trim();
  if (name === '') throw badRequest('Enter your name');

  if ((await state.db.users.findOne({ email })) !== null) {
    // 409, not 400: the address is valid, it is already taken.
    throw conflict('Email is already registered');
  }

  const now = nowIso();
  const id = uuidId();
  const user: UserDoc = {
    _id: id,
    name,
    email,
    password_hash: await hashPassword(password),
    provider: 'password',
    email_verified: false,
    role: 'user',
    education: [],
    sectors: [],
    skills: [],
    // A password account has no Discord identity until it is linked.
    created_at: now,
  };

  await state.db.users.insertOne(user);

  const token = await issueToken(state.config.jwtSecret, state.config.jwtIssuer, id, 'user');

  // A failure to mail is reported in the response, not thrown: the account and its token
  // are already valid, and losing them would be worse than an inbox the user has to
  // re-request. The client shows the code screen either way and offers "resend".
  let delivery: Record<string, unknown>;
  try {
    await issueOtp(state, id, email, user.name, otp.PURPOSE_VERIFY);
    delivery = {
      sent: true,
      to: otp.maskEmail(email),
      expires_in_minutes: otp.OTP_TTL_MINUTES,
    };
  } catch (err) {
    delivery = {
      sent: false,
      to: otp.maskEmail(email),
      expires_in_minutes: otp.OTP_TTL_MINUTES,
      error: asAppError(err).message,
    };
  }

  return ok(
    {
      user: userResponse(user),
      token,
      verification: delivery,
    },
    { email_verification_required: true },
    201,
  );
}

async function login(state: AppState, body: Record<string, any>): Promise<Response> {
  const email = asString(body.email).trim().toLowerCase();
  const user = await state.db.users.findOne({ email });
  if (user === null) throw unauthorized('Invalid email or password');

  const provider = asString(user.provider, 'password');
  // An account created through an OAuth provider has no password_hash. Comparing against
  // the empty string would fail anyway, but saying so is the difference between a user
  // retrying and a user finding the right button.
  if (provider !== 'password') {
    throw unauthorized(`This account signs in with ${providerLabel(provider)}. Use that option instead.`);
  }

  if (!(await verifyPassword(asString(body.password), asString(user.password_hash)))) {
    throw unauthorized('Invalid email or password');
  }

  const token = await issueToken(
    state.config.jwtSecret,
    state.config.jwtIssuer,
    user._id ?? user.id,
    asString(user.role),
  );

  return ok({ user: userResponse(user), token });
}

// ---------------------------------------------------------------------------
// Portal sign-in (one-time link)
// ---------------------------------------------------------------------------

/**
 * `POST /auth/magic` — the ONLY way into the web portal, and the only session endpoint
 * that is neither a password nor a signup.
 *
 * The link is a 10-minute window, not a single use: members open it, go back to Telegram,
 * and re-open it — a token that died on the first tap felt broken. The database still
 * decides expiry, in one `find_one_and_update` that requires an unexpired `expires_at` and
 * stamps `used_at` with the latest use for the audit trail. A token past its window gets the
 * same 400 as an unknown one.
 *
 * Every failure answers with the SAME message and status. The endpoint is public, so
 * distinguishing "never existed" from "expired" from "already used" would tell an attacker
 * which guesses were once real. Attempts are logged (by IP, never by token) and a coarse
 * per-IP limit keeps one client from walking the space.
 */
async function magicLink(ctx: Ctx, body: Record<string, any>): Promise<Response> {
  const state = ctx.state;
  const ip = ctx.req.headers.get('cf-connecting-ip') ?? '';
  if (!state.magicLimiter.check(ip)) {
    console.warn(`magic link exchange refused: too many attempts ip=${ip}`);
    throw tooManyRequests('Too many sign-in attempts. Wait a few minutes and try again.');
  }

  const invalid = () => badRequest('This link has expired. Ask the bot for a new one.');

  const raw = asString(body.token).trim();
  if (raw === '') {
    console.log(`magic link exchange with no token ip=${ip}`);
    throw invalid();
  }

  // Link tokens are stored with second-precision ISO timestamps; compare in the same shape.
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const burned = await state.db.linkTokens.findOneAndUpdate(
    { _id: await tokenFingerprint(raw), expires_at: { $gt: now } },
    { $set: { used_at: now } },
  );

  if (burned === null) {
    console.log(`magic link exchange refused: unknown, used or expired ip=${ip}`);
    throw invalid();
  }

  const user = await state.db.users.findOne({ _id: burned.user_id });
  if (user === null) {
    // The token was valid but its account is gone. This is a data problem, not a
    // bad link, so it is reported as an error and not disguised as one.
    console.error(`magic link points at a missing account user_id=${burned.user_id}`);
    throw internal('This link no longer points at an account');
  }

  const userId = user._id ?? user.id;
  const jwt = await issueToken(
    state.config.jwtSecret,
    state.config.jwtIssuer,
    userId,
    asString(user.role),
  );
  const subscription = await subscriptionFor(state, userId);

  console.log(`portal session issued from a one-time link user_id=${userId} ip=${ip}`);
  return ok({
    user: userResponse(user),
    token: jwt,
    subscription: subscriptionPayload(subscription),
  });
}

async function me(state: AppState, userId: string): Promise<Response> {
  const userDoc = await loadUser(state, userId);
  return ok(userResponse(userDoc));
}

/**
 * PATCH /auth/me — what the Settings screen saves. The account is taken from the token,
 * never the body, so this can only ever edit the caller.
 *
 * Absent fields are left alone; a present-but-blank field is cleared. Name is refused when
 * blank because every screen falls back to it, and `""` renders as an empty header.
 */
async function updateMe(state: AppState, userId: string, body: Record<string, any>): Promise<Response> {
  if (body.email !== undefined && body.email !== null) {
    throw badRequest('Email cannot be changed here — it is your sign-in address.');
  }

  const set: Record<string, string> = {};
  const unset: Record<string, string> = {};

  if (body.name !== undefined && body.name !== null) {
    const name = asString(body.name).trim();
    if (name === '') throw badRequest('Name cannot be empty');
    if (charCount(name) > 120) throw badRequest('Name is too long (120 characters maximum)');
    set.name = name;
  }

  for (const field of ['phone', 'location', 'headline'] as const) {
    const value = body[field];
    if (value === undefined || value === null) continue;
    const trimmed = asString(value).trim();
    if (trimmed === '') {
      unset[field] = '';
    } else {
      set[field] = trimmed;
    }
  }

  if (Object.keys(set).length > 0 || Object.keys(unset).length > 0) {
    const update: Record<string, unknown> = {};
    if (Object.keys(set).length > 0) update.$set = set;
    if (Object.keys(unset).length > 0) update.$unset = unset;
    await state.db.users.updateOne({ _id: userId }, update);
  }

  // Read back rather than echo the request: then the response is the stored document,
  // and a client can trust it as the new state.
  const updated = await loadUser(state, userId);
  return ok(userResponse(updated));
}

// ---------------------------------------------------------------------------
// Match profile
// ---------------------------------------------------------------------------

/// Limits on what a profile may hold. Small on purpose: the matcher scores every candidate
/// against every keyword, and each entry is also read on every alert run.
export const MAX_PROFILE_CATEGORIES = 10;
export const MAX_PROFILE_KEYWORDS = 20;
export const MAX_PROFILE_LOCATIONS = 5;
/// A keyword or location is a search term, not a sentence.
export const MAX_PROFILE_TERM_CHARS = 60;

/**
 * Turns a request into the document shape the matcher already understands, or explains
 * which input it will not take.
 *
 * Categories are the matcher's QUERY FILTER, so an unknown slug is refused here by name.
 * Job ingest does the opposite — it nulls an unknown slug and keeps the listing — but that
 * is a scraped board's free text; this is a person typing, and silently dropping half of
 * what they asked for is worse than saying which entry is wrong.
 */
function validateMatchProfile(body: MatchProfileRequest): MatchProfile {
  const categories: string[] = [];
  for (const raw of stringList(body.categories)) {
    const trimmed = raw.trim();
    const category = categoryFromSlug(trimmed);
    if (category === undefined) {
      throw badRequest(
        trimmed === ''
          ? 'A category cannot be blank.'
          : `'${trimmed}' is not a category this app recognises. Pick from the category list.`,
      );
    }
    const slug = categorySlug(category);
    if (!categories.includes(slug)) categories.push(slug);
  }
  if (categories.length > MAX_PROFILE_CATEGORIES) {
    throw badRequest(
      `Choose at most ${MAX_PROFILE_CATEGORIES} categories — you picked ${categories.length}.`,
    );
  }

  const keywords = cleanTerms(stringList(body.keywords), MAX_PROFILE_KEYWORDS, 'keyword');
  const locations = cleanTerms(stringList(body.locations), MAX_PROFILE_LOCATIONS, 'location');
  // Same validation the bot's profile write uses, so the portal and Discord cannot disagree
  // about what a position or an employer type is.
  const employerTypes = cleanEmployerTypes(stringList(body.employer_types));
  const positions = cleanPositions(stringList(body.positions));
  if (positions.length > CATEGORY_ALL.length) {
    throw badRequest('You picked more positions than there are categories.');
  }

  // An empty category list is a valid profile that matches nothing: `GET /jobs/match`
  // already answers `meta.reason = "no_match_profile"` for it, which is the same state a
  // brand-new account is in. Refusing it would leave a client unable to clear its own
  // profile except by calling DELETE.
  //
  // A portal save is the person's own choice about what to be matched on, so it records
  // "rules": the completion-time derivation re-runs on the next onboarding save rather than
  // leaving keywords that no longer belong to these categories.
  //
  // `facts_key` stays empty, and the Rust struct skips empty `facts_key` when serialising,
  // so it is not written here.
  return {
    categories,
    keywords,
    locations,
    category_source: 'rules',
    employer_types: employerTypes,
    positions,
    updated_at: nowIso(),
  };
}

/**
 * Trim, drop blanks, collapse case-insensitive duplicates (keeping the first spelling),
 * refuse anything longer than a term should be, and enforce the cap.
 */
function cleanTerms(raw: string[], cap: number, noun: string): string[] {
  const terms: string[] = [];
  for (const value of raw) {
    const trimmed = value.trim();
    if (trimmed === '') continue;
    if (charCount(trimmed) > MAX_PROFILE_TERM_CHARS) {
      throw badRequest(
        `Each ${noun} must be ${MAX_PROFILE_TERM_CHARS} characters or fewer — '${trimmed}' is ${charCount(trimmed)}.`,
      );
    }
    if (!terms.some((existing) => eqIgnoreAsciiCase(existing, trimmed))) {
      terms.push(trimmed);
    }
  }
  if (terms.length > cap) {
    throw badRequest(`Add at most ${cap} ${noun}s — you entered ${terms.length}.`);
  }
  return terms;
}

/**
 * PUT /me/match-profile — replaces the caller's profile. The account comes from the token,
 * so this can only ever write the caller's own document.
 */
async function putMatchProfile(
  state: AppState,
  userId: string,
  body: MatchProfileRequest,
): Promise<Response> {
  const profile = validateMatchProfile(body);

  await state.db.users.updateOne({ _id: userId }, { $set: { match_profile: profile } });

  // Read back rather than echo: the response is then the stored document, and a client can
  // treat it as the new state (same rule as PATCH /auth/me).
  const updated = await loadUser(state, userId);
  return ok(userResponse(updated));
}

/**
 * DELETE /me/match-profile — removes the field entirely rather than storing an empty
 * profile, so `GET /auth/me` stops echoing one and the matcher answers `no_match_profile`.
 */
async function deleteMatchProfile(state: AppState, userId: string): Promise<Response> {
  await state.db.users.updateOne({ _id: userId }, { $unset: { match_profile: '' } });

  const updated = await loadUser(state, userId);
  return ok(userResponse(updated));
}

// ---------------------------------------------------------------------------
// Company / vendor profile
// ---------------------------------------------------------------------------

/// A company is a shop window, not a CV: ten services with short labels is the whole
/// shape, and a list that grows without limit stops being readable.
export const MAX_COMPANY_SERVICES = 10;
export const MAX_COMPANY_SERVICE_CHARS = 40;
export const MAX_COMPANY_NAME_CHARS = 120;
export const MAX_COMPANY_LOCATION_CHARS = 120;
export const MAX_COMPANY_WEBSITE_CHARS = 300;
export const MAX_COMPANY_DESCRIPTION_CHARS = 1000;

/**
 * Trim, drop blanks, collapse case-insensitive duplicates, and refuse anything over the
 * cap instead of silently keeping ten of twelve: a caller that loses two services without
 * being told will believe they were saved.
 */
function cleanServices(raw: string[]): string[] {
  const services: string[] = [];
  for (const value of raw) {
    const trimmed = value.trim();
    if (trimmed === '') continue;
    if (charCount(trimmed) > MAX_COMPANY_SERVICE_CHARS) {
      throw badRequest(
        `Each service must be ${MAX_COMPANY_SERVICE_CHARS} characters or fewer — '${trimmed}' is ${charCount(trimmed)}.`,
      );
    }
    if (!services.some((existing) => eqIgnoreAsciiCase(existing, trimmed))) {
      services.push(trimmed);
    }
    if (services.length > MAX_COMPANY_SERVICES) {
      throw badRequest(
        `List at most ${MAX_COMPANY_SERVICES} services — you entered ${services.length}.`,
      );
    }
  }
  return services;
}

function normalizeOptional(value: unknown, max: number, noun: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  const trimmed = asString(value).trim();
  if (trimmed === '') return undefined;
  if (charCount(trimmed) > max) {
    throw badRequest(`The ${noun} must be ${max} characters or fewer.`);
  }
  return trimmed;
}

/**
 * The ONE company write — the employer/vendor side of an account.
 *
 * `PATCH /me/company` (Bearer) and the bot's `POST /internal/discord/company` (internal
 * key) both call this, so the caps, the normalization and the clear-on-empty rule cannot
 * drift between the portal and Discord. An empty name CLEARS the company (200, not 400):
 * the portal's company form needs a way to say "I am not a company after all", and a
 * validation error is not that.
 */
export async function applyCompany(
  state: AppState,
  userId: string,
  body: CompanyRequest,
): Promise<UserDoc> {
  const name = asString(body.name).trim();
  if (name === '') {
    await state.db.users.updateOne({ _id: userId }, { $unset: { company: '' } });
    return loadUser(state, userId);
  }

  if (charCount(name) > MAX_COMPANY_NAME_CHARS) {
    throw badRequest(`The company name must be ${MAX_COMPANY_NAME_CHARS} characters or fewer.`);
  }

  const company: CompanyProfile = {
    name,
    services: cleanServices(stringList(body.services)),
  };
  const location = normalizeOptional(body.location, MAX_COMPANY_LOCATION_CHARS, 'location');
  if (location !== undefined) company.location = location;
  const website = normalizeOptional(body.website, MAX_COMPANY_WEBSITE_CHARS, 'website');
  if (website !== undefined) company.website = website;
  const description = normalizeOptional(
    body.description,
    MAX_COMPANY_DESCRIPTION_CHARS,
    'description',
  );
  if (description !== undefined) company.description = description;

  await state.db.users.updateOne({ _id: userId }, { $set: { company } });

  // Read back rather than echo, same rule as every other write in this file.
  return loadUser(state, userId);
}

async function updateCompany(
  state: AppState,
  userId: string,
  body: Record<string, any>,
): Promise<Response> {
  const updated = await applyCompany(state, userId, body);
  return ok(userResponse(updated));
}

async function verifyEmail(
  state: AppState,
  userId: string,
  body: Record<string, any>,
): Promise<Response> {
  const code = asString(body.code).trim();
  if (code === '') throw badRequest('Enter the 6-digit code from your email');

  const verifyKey = otp.otpKey(userId, otp.PURPOSE_VERIFY);
  const stored = await state.db.emailOtps.findOne({ _id: verifyKey });
  if (stored === null) {
    throw badRequest('No code is waiting for this account. Request a new one.');
  }

  const now = new Date();

  const attempts = typeof stored.attempts === 'number' ? stored.attempts : 0;
  if (attempts >= otp.OTP_MAX_ATTEMPTS) {
    throw tooManyRequests('Too many incorrect codes. Request a new one.');
  }
  if (otp.isExpired(asString(stored.expires_at), now)) {
    throw badRequest('That code has expired. Request a new one.');
  }

  if (!(await otp.codeMatches(asString(stored.code_hash), code))) {
    // Keyed on the CODE document ("user_id:purpose"). Keying it on the user id alone
    // matches nothing, which leaves the counter at zero forever and makes the attempt
    // limit decorative.
    await state.db.emailOtps.updateOne({ _id: verifyKey }, { $inc: { attempts: 1 } });
    const left = otp.OTP_MAX_ATTEMPTS - (attempts + 1);
    throw badRequest(
      left > 0
        ? `That code is not correct. ${left} attempt(s) left.`
        : 'That code is not correct, and this code is now used up. Request a new one.',
    );
  }

  // The account update comes FIRST: burning the code without flipping the flag leaves
  // the user verified in the response and unverified in the database, with no code left
  // to retry — the exact state this order prevents.
  await state.db.users.updateOne({ _id: userId }, { $set: { email_verified: true } });
  await state.db.emailOtps.deleteOne({ _id: verifyKey });

  const userDoc = await loadUser(state, userId);
  console.log(`email verified: user_id=${userId}`);
  return ok({ user: userResponse(userDoc), email_verified: true });
}

/**
 * Sends a fresh code. The cooldown prevents this from being turned into a mail bomb
 * aimed at an address the caller does not own.
 */
async function resendOtp(
  state: AppState,
  userId: string,
  _body: Record<string, any>,
): Promise<Response> {
  const userDoc = await loadUser(state, userId);

  if (userDoc.email_verified) {
    return ok({ sent: false, already_verified: true });
  }

  const verifyKey = otp.otpKey(userId, otp.PURPOSE_VERIFY);
  const existing = await state.db.emailOtps.findOne({ _id: verifyKey });
  if (existing !== null) {
    const wait = otp.resendWaitSeconds(asString(existing.last_sent_at), new Date());
    if (wait > 0) {
      throw tooManyRequests(`Please wait ${wait} second(s) before requesting another code.`);
    }
  }

  await issueOtp(
    state,
    userId,
    asString(userDoc.email),
    asString(userDoc.name),
    otp.PURPOSE_VERIFY,
  );

  return ok({
    sent: true,
    to: otp.maskEmail(asString(userDoc.email)),
    expires_in_minutes: otp.OTP_TTL_MINUTES,
  });
}

/**
 * Sends a reset code. The response is identical whether or not the address has an
 * account: an endpoint that answers "no such user" is an account-existence oracle, and
 * this one is unauthenticated.
 */
async function forgotPassword(state: AppState, body: Record<string, any>): Promise<Response> {
  const email = asString(body.email).trim().toLowerCase();
  const generic = 'If that email has a Jobify account, a reset code is on its way.';

  const user = await state.db.users.findOne({ email });
  if (user === null) {
    console.log(`password reset requested for an address with no account: email=${otp.maskEmail(email)}`);
    return ok({ message: generic });
  }

  const provider = asString(user.provider, 'password');
  if (provider !== 'password') {
    console.log(
      `password reset requested for a non-password account: user_id=${user._id ?? user.id} provider=${provider}`,
    );
    return ok({ message: generic });
  }

  // Same cooldown as the signup code, for the same reason: without it this endpoint is a
  // mail bomb aimed at any address a stranger can type.
  const key = otp.otpKey(user._id ?? user.id, otp.PURPOSE_RESET);
  const existing = await state.db.emailOtps.findOne({ _id: key });
  if (existing !== null) {
    const wait = otp.resendWaitSeconds(asString(existing.last_sent_at), new Date());
    if (wait > 0) {
      throw tooManyRequests(`Please wait ${wait} second(s) before requesting another code.`);
    }
  }

  // A mail failure is reported only in the log: telling the caller would reveal that the
  // account exists.
  try {
    await issueOtp(
      state,
      user._id ?? user.id,
      asString(user.email),
      asString(user.name),
      otp.PURPOSE_RESET,
    );
  } catch (err) {
    console.warn(
      `reset email could not be sent: user_id=${user._id ?? user.id} error=${asAppError(err).message}`,
    );
  }

  return ok({
    message: generic,
    expires_in_minutes: otp.RESET_TTL_MINUTES,
  });
}

/**
 * Completes a reset with the mailed code. Public by necessity, so the code is what proves
 * identity — which is why it is single-use, attempt-limited and purpose-scoped.
 */
async function resetPassword(state: AppState, body: Record<string, any>): Promise<Response> {
  const newPassword = asString(body.new_password);
  const passwordError = otp.validatePassword(newPassword);
  if (passwordError !== null) throw badRequest(passwordError);

  const email = asString(body.email).trim().toLowerCase();

  // One message for "no such account", "no code waiting" and "wrong code": the endpoint
  // is unauthenticated, so anything more specific is a probe.
  const invalid = () => badRequest('That reset code is not valid or has expired. Request a new one.');

  const user = await state.db.users.findOne({ email });
  if (user === null) throw invalid();

  const provider = asString(user.provider, 'password');
  if (provider !== 'password') throw invalid();

  const userId = user._id ?? user.id;
  const key = otp.otpKey(userId, otp.PURPOSE_RESET);
  const stored = await state.db.emailOtps.findOne({ _id: key });
  if (stored === null) throw invalid();

  const attempts = typeof stored.attempts === 'number' ? stored.attempts : 0;
  const now = new Date();
  if (attempts >= otp.OTP_MAX_ATTEMPTS || otp.isExpired(asString(stored.expires_at), now)) {
    throw badRequest('That reset code has expired or is used up. Request a new one.');
  }

  if (!(await otp.codeMatches(asString(stored.code_hash), asString(body.code).trim()))) {
    await state.db.emailOtps.updateOne({ _id: key }, { $inc: { attempts: 1 } });
    const left = otp.OTP_MAX_ATTEMPTS - (attempts + 1);
    throw badRequest(
      left > 0
        ? `That reset code is not correct. ${left} attempt(s) left.`
        : 'That reset code is not correct, and it is now used up. Request a new one.',
    );
  }

  await state.db.users.updateOne(
    { _id: userId },
    { $set: { password_hash: await hashPassword(newPassword) } },
  );
  // Burn it: a used reset code is a standing key to the account otherwise.
  await state.db.emailOtps.deleteOne({ _id: key });
  // A pending signup code is moot now — the address is proven by the reset mail.
  await state.db.emailOtps.deleteOne({ _id: otp.otpKey(userId, otp.PURPOSE_VERIFY) });

  console.log(`password reset completed: user_id=${userId}`);
  return ok({
    message: 'Your password has been changed. You can sign in with it now.',
    email,
  });
}

async function loadUser(state: AppState, userId: string): Promise<UserDoc> {
  const user = await state.db.users.findOne({ _id: userId });
  if (user === null) throw notFound('User not found');
  return user as UserDoc;
}

function providerLabel(provider: string): string {
  switch (provider) {
    case 'google':
      return 'Google';
    case 'apple':
      return 'Apple';
    default:
      return provider;
  }
}

/** `UserResponse::from_doc` — the wire shape, with the same omitted-if-empty rules. */
function userResponse(user: Record<string, any>): UserResponse {
  const out: UserResponse = {
    id: user._id ?? user.id ?? '',
    name: typeof user.name === 'string' ? user.name : '',
    email: typeof user.email === 'string' ? user.email : '',
    role: typeof user.role === 'string' ? user.role : '',
    provider: typeof user.provider === 'string' ? user.provider : 'password',
    email_verified: user.email_verified === true,
    location: user.location ?? null,
  };

  for (const key of ['phone', 'headline', 'avatar_url'] as const) {
    if (user[key] !== undefined && user[key] !== null) out[key] = user[key];
  }
  if (user.match_profile !== undefined && user.match_profile !== null) {
    out.match_profile = matchProfileResponse(user.match_profile);
  }
  if (user.alerts !== undefined && user.alerts !== null) out.alerts = user.alerts;
  if (user.education_level !== undefined && user.education_level !== null) {
    out.education_level = user.education_level;
  }
  out.education = Array.isArray(user.education) ? user.education : [];
  if (user.last_position !== undefined && user.last_position !== null) {
    out.last_position = user.last_position;
  }
  if (user.experience_years !== undefined && user.experience_years !== null) {
    out.experience_years = user.experience_years;
  }
  out.sectors = Array.isArray(user.sectors) ? user.sectors : [];
  out.skills = Array.isArray(user.skills) ? user.skills : [];
  if (user.wants !== undefined && user.wants !== null) out.wants = user.wants;
  if (user.company !== undefined && user.company !== null) out.company = companyResponse(user.company);
  if (user.discord_id !== undefined && user.discord_id !== null) out.discord_id = user.discord_id;

  return out;
}

/** `MatchProfile` serialisation: defaults are filled and an empty `facts_key` is omitted. */
function matchProfileResponse(profile: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {
    categories: Array.isArray(profile.categories) ? profile.categories : [],
    keywords: Array.isArray(profile.keywords) ? profile.keywords : [],
    locations: Array.isArray(profile.locations) ? profile.locations : [],
    category_source: typeof profile.category_source === 'string' ? profile.category_source : '',
    employer_types: Array.isArray(profile.employer_types) ? profile.employer_types : [],
    positions: Array.isArray(profile.positions) ? profile.positions : [],
  };
  if (typeof profile.facts_key === 'string' && profile.facts_key !== '') {
    out.facts_key = profile.facts_key;
  }
  out.updated_at = typeof profile.updated_at === 'string' ? profile.updated_at : '';
  return out;
}

/** `CompanyProfile` serialisation: optional fields are absent when unset. */
function companyResponse(company: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {
    name: typeof company.name === 'string' ? company.name : '',
    services: Array.isArray(company.services) ? company.services : [],
  };
  for (const key of ['location', 'website', 'description'] as const) {
    if (company[key] !== undefined && company[key] !== null) out[key] = company[key];
  }
  return out;
}
