// Jobify core API — Cloudflare Worker entry point.
// Router + CORS + auth tiers + the 20s anonymous feed cache (port of routes/mod.rs +
// middleware.rs).

import { compileRoutes, matchRoute, errorToResponse, json, type Ctx, type RouteDef } from './http';
import { makeState, type AppState } from './state';
import { routes } from './routes/index';
import { decodeToken, type AuthUser } from './auth';
import { AppError } from './error';
import type { Env } from './env';

const compiled = compileRoutes(routes);

// --- 20s anonymous cache (middleware::cache_public_list) ---------------------
const LIST_CACHE_TTL_MS = 20_000;
const LIST_CACHE_MAX = 512;
const listCache = new Map<string, { at: number; status: number; contentType: string | null; body: string }>();

function readCache(key: string): { status: number; contentType: string | null; body: string } | null {
  const e = listCache.get(key);
  if (!e) return null;
  if (Date.now() - e.at > LIST_CACHE_TTL_MS) {
    listCache.delete(key);
    return null;
  }
  return e;
}

function writeCache(key: string, e: { at: number; status: number; contentType: string | null; body: string }): void {
  if (listCache.size >= LIST_CACHE_MAX) {
    const now = Date.now();
    for (const [k, v] of listCache) if (now - v.at > LIST_CACHE_TTL_MS) listCache.delete(k);
    if (listCache.size >= LIST_CACHE_MAX) listCache.clear();
  }
  listCache.set(key, e);
}

// --- CORS (CorsLayer::permissive or one allowed origin) ----------------------
function addCors(res: Response, state: AppState): Response {
  const headers = new Headers(res.headers);
  const origin = state.config.corsOrigin;
  if (origin === '*') {
    headers.set('access-control-allow-origin', '*');
    headers.set('access-control-allow-methods', '*');
    headers.set('access-control-allow-headers', '*');
  } else {
    headers.set('access-control-allow-origin', origin);
    headers.set('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    headers.set('access-control-allow-headers', 'authorization, content-type, x-api-key');
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

// --- auth helpers ------------------------------------------------------------
function bearerToken(req: Request): string | null {
  const value = req.headers.get('authorization');
  if (!value) return null;
  const idx = value.indexOf(' ');
  if (idx === -1) return null;
  if (value.slice(0, idx).toLowerCase() !== 'bearer') return null;
  return value.slice(idx + 1).trim() || null;
}

async function userFromHeaders(req: Request, state: AppState): Promise<AuthUser | null> {
  const token = bearerToken(req);
  if (!token) return null;
  try {
    return await decodeToken(state.config.jwtSecret, token);
  } catch {
    return null;
  }
}

function requireBearerUser(user: AuthUser | null): AuthUser {
  if (!user) throw new AppError('unauthorized', 'Your session has expired. Please sign in again.');
  return user;
}

async function handle(req: Request, env: Env): Promise<Response> {
  const state = makeState(env);
  const url = new URL(req.url);

  if (req.method === 'OPTIONS') {
    return addCors(new Response(null, { status: 204 }), state);
  }

  const hit = matchRoute(compiled, req.method, url.pathname);
  if (!hit) {
    return addCors(json(404, { status: 'error', code: 'not_found', message: 'Not Found' }), state);
  }
  const { route, params } = hit;

  // auth tiers
  let user: AuthUser | undefined;
  if (route.auth === 'optional') {
    user = (await userFromHeaders(req, state)) ?? undefined;
  } else if (route.auth === 'protected') {
    const token = bearerToken(req);
    if (!token) throw new AppError('unauthorized', 'Sign in to continue.');
    user = await userFromHeaders(req, state) ?? requireBearerUser(null);
  } else if (route.auth === 'internal') {
    const provided = req.headers.get('x-api-key') ?? '';
    if (provided !== state.config.internalApiKey) {
      throw new AppError('unauthorized', 'Invalid internal API key');
    }
  }

  // anonymous feed cache
  const cacheable = route.cache === true && req.method === 'GET' && !req.headers.has('authorization');
  const cacheKey = cacheable ? url.pathname + url.search : '';
  if (cacheable) {
    const cached = readCache(cacheKey);
    if (cached) {
      const headers: Record<string, string> = { 'content-type': cached.contentType ?? 'application/json; charset=utf-8', 'x-cache': 'hit' };
      return addCors(new Response(cached.body, { status: cached.status, headers }), state);
    }
  }

  const ctx: Ctx = { req, env, state, url, params, query: url.searchParams, user };
  let response: Response;
  try {
    response = await route.handler(ctx);
    if (cacheable && response.status === 200) {
      const body = await response.text();
      const ct = response.headers.get('content-type');
      writeCache(cacheKey, { at: Date.now(), status: 200, contentType: ct, body });
      const headers = new Headers(response.headers);
      headers.set('x-cache', 'miss');
      response = new Response(body, { status: 200, headers });
    }
  } catch (err) {
    response = errorToResponse(err);
  }
  return addCors(response, state);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      return await handle(req, env);
    } catch (err) {
      return errorToResponse(err);
    }
  },
} satisfies ExportedHandler<Env>;
