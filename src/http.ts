// HTTP helpers + the tiny router. Response envelope (same as the Rust API):
//   success: {"status":"success","data":...,"meta":...}
//   error:   {"status":"error","code":...,"message":...}
import { AppError, asAppError } from './error';
import type { AuthUser } from './auth';
import type { AppState } from './state';
import type { Env } from './env';

export interface Ctx {
  req: Request;
  env: Env;
  state: AppState;
  url: URL;
  params: Record<string, string>;
  query: URLSearchParams;
  user?: AuthUser;
}

export type Handler = (ctx: Ctx) => Promise<Response>;

export type AuthTier = 'public' | 'optional' | 'protected' | 'internal';

export interface RouteDef {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** `:name` segments are captured into ctx.params. */
  pattern: string;
  auth: AuthTier;
  /** Cache GET 200 responses for anonymous callers for 20s (feed + taxonomy). */
  cache?: boolean;
  handler: Handler;
}

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

export function ok(data: unknown, meta?: unknown, status = 200): Response {
  const body: Record<string, unknown> = { status: 'success', data };
  if (meta !== undefined) body.meta = meta;
  return json(status, body);
}

export function okBody(data: unknown, meta?: unknown): Record<string, unknown> {
  const body: Record<string, unknown> = { status: 'success', data };
  if (meta !== undefined) body.meta = meta;
  return body;
}

export async function readJson<T = Record<string, any>>(req: Request): Promise<T> {
  try {
    const text = await req.text();
    if (!text.trim()) return {} as T;
    return JSON.parse(text) as T;
  } catch {
    throw new AppError('bad_request', 'Invalid JSON body');
  }
}

export function requireUser(ctx: Ctx): AuthUser {
  if (!ctx.user) throw new AppError('unauthorized', 'Sign in to continue.');
  return ctx.user;
}

export function queryInt(query: URLSearchParams, key: string, fallback: number): number {
  const raw = query.get(key);
  if (raw === null || raw.trim() === '') return fallback;
  const n = parseInt(raw, 10);
  return Number.isNaN(n) ? fallback : n;
}

export function queryBool(query: URLSearchParams, key: string): boolean | undefined {
  const raw = query.get(key);
  if (raw === null) return undefined;
  const v = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  return undefined;
}

// ---------------------------------------------------------------------------
// Route matching
// ---------------------------------------------------------------------------

interface CompiledRoute extends RouteDef {
  regex: RegExp;
  keys: string[];
}

export function compileRoutes(routes: RouteDef[]): CompiledRoute[] {
  return routes.map((r) => {
    const keys: string[] = [];
    const source = r.pattern
      .split('/')
      .map((seg) => {
        if (seg.startsWith(':')) {
          keys.push(seg.slice(1));
          return '([^/]+)';
        }
        return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      })
      .join('/');
    return { ...r, keys, regex: new RegExp(`^${source}$`) };
  });
}

export function matchRoute(
  routes: CompiledRoute[],
  method: string,
  pathname: string,
): { route: CompiledRoute; params: Record<string, string> } | null {
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  for (const route of routes) {
    if (route.method !== method) continue;
    const m = route.regex.exec(normalized);
    if (!m) continue;
    const params: Record<string, string> = {};
    route.keys.forEach((k, i) => {
      try {
        params[k] = decodeURIComponent(m[i + 1]);
      } catch {
        params[k] = m[i + 1];
      }
    });
    return { route, params };
  }
  return null;
}

export function errorToResponse(err: unknown): Response {
  return asAppError(err).toResponse();
}
