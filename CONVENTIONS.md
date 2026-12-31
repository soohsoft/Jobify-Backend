# Porting conventions — Rust (`Jobify-Backend` branch `backend`) → Cloudflare Worker (TS)

Source of truth: `/home/ubuntu/projects/jobify/backend/src/**` (Rust/Axum/MongoDB).
Target: `/home/ubuntu/projects/jobify/backend-worker/src/**` (TypeScript, Cloudflare Workers, D1).

**This is a faithful 1:1 port.** Same paths, same methods, same auth tier, same JSON body
shapes (snake_case keys, `_id`), same HTTP status codes, same error `code` + `message`
strings, same ordering, same caps/limits/edge cases. When in doubt, re-read the Rust file and
match it — do not redesign, rename or "improve" anything. Comments in the Rust explain *why*;
carry the important ones over.

## Core files (already written — import them, do not rewrite them)

- `src/env.ts` — `Env` (Worker bindings + secrets).
- `src/config.ts` — `loadConfig(env): Config` (fields camelCase: `jwtSecret`, `llmBaseUrl`…).
- `src/error.ts` — `AppError` + throwers: `badRequest(msg)`, `unauthorized(msg)`,
  `notFound(msg)`, `conflict(msg)`, `forbidden(msg)`, `outOfCredits(msg)`,
  `tooManyRequests(msg)`, `llmUnavailable(msg)`, `internal(msg)`.
  Handlers throw these; the router turns them into `{status:"error",code,message}`.
- `src/http.ts` — `Ctx`, `Handler`, `RouteDef`, `ok(data, meta?, status?)`,
  `okBody(data, meta?)`, `json(status, body)`, `readJson<T>(req)`, `requireUser(ctx)`,
  `queryInt(query, key, fallback)`, `queryBool(query, key)`.
- `src/db.ts` — the D1 document store. See below.
- `src/util.ts` — `nowIso`, `nairobiToday`, `nairobiDaysAgo`, `uuidId`, `escapeRegex`,
  `jsonObject`, `sha256Hex`.
- `src/auth.ts` — `AuthUser {id, role}`, `hashPassword`, `verifyPassword`, `issueToken`,
  `decodeToken` (all async).
- `src/otp.ts` — OTP constants + `otpKey`, `ttlMinutes`, `generateCode`, `hashCode`,
  `codeMatches`, `expiresIn`, `validatePassword`, `isExpired`, `resendWaitSeconds`,
  `maskEmail`.
- `src/links.ts` — `newToken`, `tokenFingerprint`, `RateLimiter` (`check(key): boolean`).
- `src/mail.ts` — `Mailer` (`send(to, subject, body)`), `mailConfigFromEnv(env)`,
  `verificationEmail(code, name)`, `passwordResetEmail(code, name)`,
  `mailEnabled`, `awaitingCredentials`, `MailConfig`.
- `src/llm.ts` — `LlmMessage`, `LlmRequest {messages, maxTokens, jsonMode?}`, `LlmReply
  {content, usage, finishReason}`, `LlmError` (`.detail()`, `.kind`), `LlmClient`
  (`complete(request)`), `HttpLlmClient.fromConfig(config)`, `systemMessage`, `userMessage`.
- `src/state.ts` — `AppState {env, db, config, mailer, llm, magicLimiter,
  assistantLimiter}`, `makeState(env)`.
- `src/models.ts` — permissive type aliases (`JobDoc`, `UserDoc`, … all `Record<string,any>`).
- `src/routes/health.ts` — `routes: RouteDef[]` (example of the route shape).
- `src/routes/index.ts` — concatenates every module's `routes` export.
- `src/index.ts` — router, CORS, auth tiers, 20s anonymous cache, error handling.

## Route registration

Every route module exports:

```ts
import type { RouteDef } from '../http';

export const routes: RouteDef[] = [
  { method: 'GET', pattern: '/jobs/:id', auth: 'optional', cache: true, handler: async (ctx) => { ... } },
];
```

- `pattern`: Axum `{id}` becomes TS `:id`. Same path strings otherwise.
- `auth`: `'public'` | `'optional'` | `'protected'` (Bearer JWT → `ctx.user`) | `'internal'`
  (`x-api-key`). The router already enforces it — handlers do not check tokens.
- `cache: true` only on the public feed routes (`GET /jobs`, `GET /jobs/:id`,
  `GET /categories`) — matches the Rust `feed` router's cache layer.
- A handler returns a `Response` (`ok(...)`, `json(status, body)`) or throws an `AppError`.

## Document store (`ctx.state.db`)

`db` is a `DocStore` with collection getters: `jobs`, `tenders`, `users`, `notifications`,
`savedJobs`, `emailOtps`, `sources`, `discordLinks`, `linkTokens`, `subscriptions`,
`payments`, `wallets`, `walletTxns`, `credits`, `assistantUsage`, plus `db.coll('name')`.

MongoDB-shaped API (all async):

```ts
coll.find(filter?, { sort?: [[field, 1|-1], ...] | [field, 1|-1], skip?, limit? })  // → Doc[]
coll.findOne(filter?, { sort? })                                                  // → Doc | null
coll.count(filter?)                                                                // → number
coll.insertOne(doc)          // auto-adds _id (uuid) if missing; returns id
coll.insertMany(docs)
coll.updateOne(filter, update, { upsert?: boolean })  // → {matchedCount, modifiedCount, upsertedId?}
coll.updateMany(filter, update)                       // → {modifiedCount}
coll.deleteOne(filter) / coll.deleteMany(filter)      // → count
coll.replaceOne(filter, replacement, { upsert? })
coll.findOneAndUpdate(filter, update, { upsert?, returnDocument?: 'before' | 'after' })
```

- Filters are plain JS objects with Mongo operators: equality, `$eq`, `$ne`, `$gt`, `$gte`,
  `$lt`, `$lte`, `$in`, `$nin`, `$exists`, `$regex` + `$options`, `$not`, `$elemMatch`,
  `$size`, `$all`, `$and`, `$or`, `$nor`.
- Updates: `$set`, `$setOnInsert`, `$inc`, `$unset`, `$addToSet` (incl. `$each`), and bare
  fields. Dot paths (`"alerts.jobs"`) work.
- Unique-index violations throw `DuplicateKeyError` (from `../error`); `asAppError` maps it to
  409, but where the Rust code catches a duplicate-key error specifically (e.g. an upsert race
  retry), catch `DuplicateKeyError` (`instanceof`).
- Documents are the exact JSON docs (with `_id`). `findOne` replaces `find_one(...).await?`.

## Style rules for the TS code

- Port the *logic*, keep the messages/status codes identical. Use `const`/`let`, `async/await`.
- TS names: functions `camelCase` of the Rust fn (`match_rows` → `matchRows`), types
  `PascalCase` of the Rust struct. **JSON/DB keys stay snake_case** — they are wire format.
- Rust `Result` → TS `throw AppError` / return value. `?` → just `await` (throws propagate).
- Rust `Option<T>` → `T | undefined | null` (use `??`/`?.`).
- AuthUser id: Rust code uses `user.id`; DB docs use `_id`.
- When returning JSON that Rust built with `json!({...})`, build the same object in TS with the
  same key names and values (numbers stay numbers, etc.).
- Keep the same field validation order, same validation messages.
- Do not add new behaviour, do not omit checks, do not "fix" quirks. If something seems wrong,
  port it as-is and note it.
- No extra npm dependencies. Only Web APIs + `cloudflare:sockets` (mail already wraps it).
- Never print secrets.

## Cross-module contract (exported helpers)

| Module | Exports other modules import |
|---|---|
| `src/categories.ts` | taxonomy types/consts as `pub` in Rust (`Category`, `CategoryGroup`, …) |
| `src/country.ts` | `ALL_COUNTRIES`, `SOMALIA`, `fromLocation`, `defaultForMember`, `isForeignLooking` … |
| `src/onboarding.ts` | `canonicalLevel`, `canonicalEducation`, `cleanEmployerTypes`, `cleanPositions`, `categories`, `highestLevel`, `matchKeywords`, `shouldEnableAlerts` |
| `src/credits.ts` | `loadOrCreate`, `snapshot`, `charge`, `refund`, `topUp` + `Snapshot`, `Charge` types |
| `src/profile_llm.ts` | `factsKey`, `derive`, `profile` (+ `Facts`, `Derived`) |
| `src/assistant.ts` | `answer`, `userForDiscord`, `RATE_MAX`, `RATE_WINDOW_MS`, message constants |
| `src/routes/auth.ts` | `routes` + `applyCompany` + `MAX_PROFILE_KEYWORDS` |
| `src/routes/jobs.ts` | `routes` + `liveJobFilter`, `matchRows` |
| `src/routes/subscription.ts` | `routes` + `subscriptionFor`, `payload` |
| every other route module | `routes` |

Signature rule: same parameter order as Rust (`&AppState` → `state: AppState`,
`&str` → `string`), async when the Rust fn is async, errors thrown as `AppError`.
Types shared across modules live in `src/models.ts` (permissive), local types stay in their
module and are exported when another module needs them.

## Checking your work

From `/home/ubuntu/projects/jobify/backend-worker`:

```bash
npx tsc --noEmit 2>&1 | grep -E 'src/(your|files)' # focus on your files
```

Other modules may still be in progress — don't edit files outside your assignment.
