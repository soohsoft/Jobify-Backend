#!/usr/bin/env node
// Push every credential/config value in .env to the Worker as a secret.
// Usage: npm run secrets   (reads .env, calls `wrangler secret bulk`)
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const KEYS = [
  'CORS_ORIGIN',
  'JWT_SECRET',
  'JWT_ISSUER',
  'SCRAPER_INTERNAL_API_KEY',
  'APP_BASE_URL',
  'LLM_BASE_URL',
  'LLM_API_KEY',
  'LLM_MODEL',
  'DEEPSEEK_BASE_URL',
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_MODEL',
  'SUBSCRIPTION_MONTHLY_SMART_QUERIES',
  'MATCH_THRESHOLD',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_TLS',
  'SMTP_FROM',
  'SMTP_FROM_NAME',
  'SMTP_USERNAME',
  'SMTP_PASSWORD',
  'DEV_TOPUP_KEY',
  'DEEPSEEK_CACHE_HIT_COST_PER_TOKEN',
  'RUST_ENV',
];

function parseEnv(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

const env = parseEnv(readFileSync('.env', 'utf8'));
const secrets = {};
for (const key of KEYS) {
  if (env[key] !== undefined) secrets[key] = env[key];
}
if (Object.keys(secrets).length === 0) {
  console.error('No credentials found in .env');
  process.exit(1);
}

mkdirSync('.wrangler', { recursive: true });
const file = '.wrangler/secrets.json';
writeFileSync(file, JSON.stringify(secrets, null, 2), { mode: 0o600 });
try {
  execFileSync('npx', ['wrangler', 'secret', 'bulk', file], {
    stdio: 'inherit',
    env: {
      ...process.env,
      CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID ?? process.env.CLOUDFLARE_ACCOUNT_ID,
      CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN ?? process.env.CLOUDFLARE_API_TOKEN,
    },
  });
  console.log(`pushed ${Object.keys(secrets).length} secrets: ${Object.keys(secrets).join(', ')}`);
} finally {
  rmSync(file, { force: true });
}
