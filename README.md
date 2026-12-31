# Jobify Backend — Cloudflare Worker (TypeScript)

A 1:1 port of the Jobify Rust/Axum backend (`soohsoft/Jobify-Backend`, branch `backend`) to a
Cloudflare Worker written in TypeScript. Same routes, same JSON bodies (snake_case, `_id`),
same status codes, same error codes/messages.

- Runtime: Cloudflare Workers (`src/index.ts`, `compatibility_flags = ["nodejs_compat"]`)
- Storage: **Cloudflare D1** (`JobifyDB`, binding `DB`) — one table per Mongo collection,
  documents stored as the exact JSON the Rust backend used (see `migrations/0001_init.sql`).
  Workers cannot open a MongoDB TCP connection, so D1 replaces MongoDB.
- Mail: SMTP over `cloudflare:sockets` (STARTTLS / implicit TLS / plain) — with `SMTP_HOST`
  empty it logs the mail (console mode), exactly like the Rust backend.
- LLM: hand-rolled OpenAI-compatible `fetch` (same as `llm.rs`).

## Layout

```
src/
  index.ts        worker entry — router, CORS, auth tiers, 20s anonymous feed cache
  env.ts          Worker bindings + secrets
  config.ts       port of config.rs
  error.ts        AppError + code/status mapping
  http.ts         Ctx/RouteDef + ok()/json() helpers + route matcher
  db.ts           D1 document store (Mongo-shaped find/update/delete API)
  models.ts       permissive doc/request types (snake_case field names)
  auth.ts         salted SHA-256 passwords + HS256 JWT (WebCrypto)
  otp.ts, links.ts, mail.ts, llm.ts, state.ts, util.ts
  categories.ts, country.ts, onboarding.ts, credits.ts, assistant.ts, profile_llm.ts
  routes/         health, categories, auth, jobs, alerts, notifications,
                  subscription, credits, assistant, discord  (each exports routes: RouteDef[])
migrations/0001_init.sql   D1 schema + indexes
scripts/push-secrets.mjs   uploads .env values as Worker secrets
CONVENTIONS.md              porting rules + core API for contributors
```

## Credentials

All values live in `.env` (git-ignored):

- Backend config/secrets: `JWT_SECRET`, `JWT_ISSUER`, `SCRAPER_INTERNAL_API_KEY`,
  `APP_BASE_URL`, `CORS_ORIGIN`, `LLM_*`/`DEEPSEEK_*`, `SMTP_*`, `DEV_TOPUP_KEY`,
  `SUBSCRIPTION_MONTHLY_SMART_QUERIES`, `MATCH_THRESHOLD`, …
- Cloudflare: `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `D1_DATABASE_NAME`,
  `D1_DATABASE_ID`.
- `MONGODB_*`, `WAAFI_*`, `HOST`, `PORT` are legacy (not read by the Worker).

Local dev reads `.dev.vars` (same content as `.env`). Production secrets are pushed from
`.env` with:

```bash
npm run secrets    # wrangler secret bulk (.env → Worker secrets)
```

## Develop / deploy

```bash
npm install
npm run migrate:local     # apply migrations/0001_init.sql to local D1
npm run dev               # wrangler dev (local Worker + local D1)
npx tsc --noEmit          # typecheck

npm run migrate:remote    # create tables/indexes in the remote D1
npm run secrets           # push .env values as Worker secrets
npm run deploy            # wrangler deploy
```

Smoke test: `GET /health`, `GET /categories`, `GET /jobs`, `GET /internal/sources`
(needs `x-api-key: $SCRAPER_INTERNAL_API_KEY`), `POST /auth/register`.
