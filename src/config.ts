// Port of src/config.rs — same names, same defaults, same fallbacks.
import type { Env } from './env';

export interface Config {
  corsOrigin: string;
  jwtSecret: string;
  jwtIssuer: string;
  internalApiKey: string;
  appBaseUrl: string;
  llmBaseUrl: string;
  llmApiKey: string;
  llmModel: string;
  monthlySmartQueries: number;
  matchThreshold: number;
}

export const MATCH_THRESHOLD_DEFAULT = 60;

function str(env: Env, key: string, fallback: string): string {
  const v = env[key];
  return typeof v === 'string' ? v : fallback;
}

function first(env: Env, keys: string[], fallback: string): string {
  for (const key of keys) {
    const v = env[key];
    if (typeof v === 'string' && v.trim() !== '') return v;
  }
  return fallback;
}

function int(env: Env, key: string, fallback: number): number {
  const v = env[key];
  if (typeof v === 'string' && v.trim() !== '') {
    const n = parseInt(v.trim(), 10);
    if (!Number.isNaN(n)) return n;
  }
  return fallback;
}

export function loadConfig(env: Env): Config {
  const thresholdRaw = intClamp(env, 'MATCH_THRESHOLD', MATCH_THRESHOLD_DEFAULT, 0, 100);
  return {
    corsOrigin: str(env, 'CORS_ORIGIN', '*'),
    jwtSecret: str(env, 'JWT_SECRET', 'jobify-dev-secret-change-me'),
    jwtIssuer: str(env, 'JWT_ISSUER', 'jobify-backend'),
    internalApiKey: str(env, 'SCRAPER_INTERNAL_API_KEY', 'jobify-scraper-dev-key-change-me'),
    appBaseUrl: str(env, 'APP_BASE_URL', 'http://localhost:5173').replace(/\/+$/, ''),
    llmBaseUrl: first(env, ['LLM_BASE_URL', 'DEEPSEEK_BASE_URL'], '').replace(/\/+$/, ''),
    llmApiKey: first(env, ['LLM_API_KEY', 'DEEPSEEK_API_KEY'], ''),
    llmModel: first(env, ['LLM_MODEL', 'DEEPSEEK_MODEL'], 'deepseek-chat'),
    monthlySmartQueries: Math.min(Math.max(int(env, 'SUBSCRIPTION_MONTHLY_SMART_QUERIES', 30), 0), 1000),
    matchThreshold: thresholdRaw,
  };
}

function intClamp(env: Env, key: string, fallback: number, min: number, max: number): number {
  const v = env[key];
  if (typeof v === 'string' && v.trim() !== '') {
    const n = parseInt(v.trim(), 10);
    if (!Number.isNaN(n)) return Math.min(Math.max(n, min), max);
  }
  return fallback;
}

export function llmConfigured(cfg: Config): boolean {
  return cfg.llmApiKey.trim() !== '' && cfg.llmBaseUrl.trim() !== '';
}
