// Cloudflare Worker bindings + secrets. Values come from .dev.vars (local) or `wrangler secret`
// (production); see scripts/push-secrets.mjs and .env.

export interface Env {
  DB: D1Database;
  /** R2 bucket for employer uploads (logos, ToR documents). */
  FILES: R2Bucket;
  CORS_ORIGIN?: string;
  JWT_SECRET?: string;
  JWT_ISSUER?: string;
  SCRAPER_INTERNAL_API_KEY?: string;
  APP_BASE_URL?: string;
  LLM_BASE_URL?: string;
  DEEPSEEK_BASE_URL?: string;
  LLM_API_KEY?: string;
  DEEPSEEK_API_KEY?: string;
  LLM_MODEL?: string;
  DEEPSEEK_MODEL?: string;
  SUBSCRIPTION_MONTHLY_SMART_QUERIES?: string;
  MATCH_THRESHOLD?: string;
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  SMTP_TLS?: string;
  SMTP_FROM?: string;
  SMTP_FROM_NAME?: string;
  SMTP_USERNAME?: string;
  SMTP_PASSWORD?: string;
  DEV_TOPUP_KEY?: string;
  DEEPSEEK_CACHE_HIT_COST_PER_TOKEN?: string;
  [key: string]: unknown;
}
