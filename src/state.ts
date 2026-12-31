// AppState — the Worker's equivalent of Rust's AppState (db, config, mailer, llm, limiters).
import { DocStore } from './db';
import { loadConfig, type Config } from './config';
import { Mailer, mailConfigFromEnv } from './mail';
import { HttpLlmClient, type LlmClient } from './llm';
import { RateLimiter } from './links';
import type { Env } from './env';

export const ASSISTANT_RATE_WINDOW_MS = 600_000;
export const ASSISTANT_RATE_MAX = 20;
export const MAGIC_LINK_WINDOW_MS = 300_000;
export const MAGIC_LINK_MAX = 15;

export interface AppState {
  env: Env;
  db: DocStore;
  config: Config;
  mailer: Mailer;
  llm: LlmClient;
  magicLimiter: RateLimiter;
  assistantLimiter: RateLimiter;
}

// Limiters are per-isolate in-memory, like the Rust Mutex<HashMap> ones — a restart only
// resets a window that refills on its own.
const magicLimiter = new RateLimiter(MAGIC_LINK_WINDOW_MS, MAGIC_LINK_MAX);
const assistantLimiter = new RateLimiter(ASSISTANT_RATE_WINDOW_MS, ASSISTANT_RATE_MAX);

export function makeState(env: Env, llmOverride?: LlmClient): AppState {
  const config = loadConfig(env);
  return {
    env,
    db: new DocStore(env.DB),
    config,
    mailer: new Mailer(mailConfigFromEnv(env)),
    llm: llmOverride ?? HttpLlmClient.fromConfig(config),
    magicLimiter,
    assistantLimiter,
  };
}
