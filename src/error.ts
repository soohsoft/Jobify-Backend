// Port of src/error.rs — every failure carries a stable machine-readable `code` alongside
// the human `message`. Response shape: {"status":"error","code":...,"message":...}.

export type ErrorKind =
  | 'bad_request'
  | 'unauthorized'
  | 'not_found'
  | 'conflict'
  | 'forbidden'
  | 'out_of_credits'
  | 'rate_limited'
  | 'llm_unavailable'
  | 'internal_error';

const STATUS: Record<ErrorKind, number> = {
  bad_request: 400,
  unauthorized: 401,
  not_found: 404,
  conflict: 409,
  forbidden: 403,
  out_of_credits: 402,
  rate_limited: 429,
  llm_unavailable: 502,
  internal_error: 500,
};

export class AppError extends Error {
  readonly kind: ErrorKind;
  readonly status: number;
  readonly code: ErrorKind;

  constructor(kind: ErrorKind, message: string) {
    super(message);
    this.kind = kind;
    this.code = kind;
    this.status = STATUS[kind];
  }

  toResponse(): Response {
    return new Response(
      JSON.stringify({ status: 'error', code: this.code, message: this.message }),
      { status: this.status, headers: { 'content-type': 'application/json; charset=utf-8' } },
    );
  }
}

export const badRequest = (m: string) => new AppError('bad_request', m);
export const unauthorized = (m: string) => new AppError('unauthorized', m);
export const notFound = (m: string) => new AppError('not_found', m);
export const conflict = (m: string) => new AppError('conflict', m);
export const forbidden = (m: string) => new AppError('forbidden', m);
export const outOfCredits = (m: string) => new AppError('out_of_credits', m);
export const tooManyRequests = (m: string) => new AppError('rate_limited', m);
export const llmUnavailable = (m: string) => new AppError('llm_unavailable', m);
export const internal = (m: string) => new AppError('internal_error', m);

/** Convert any thrown value into an AppError (unknown errors become 500). */
export function asAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  if (err instanceof DuplicateKeyError) return conflict('Already exists');
  const msg = err instanceof Error ? err.message : String(err);
  return internal(msg);
}

/** Raised by the document store when a UNIQUE index rejects a write. */
export class DuplicateKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DuplicateKeyError';
  }
}
