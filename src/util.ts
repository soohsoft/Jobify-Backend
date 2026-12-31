// Port of src/util.rs.

export function nowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** YYYY-MM-DD in Africa/Nairobi (UTC+3). */
export function nairobiToday(): string {
  return new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);
}

export function nairobiDaysAgo(days: number): string {
  return new Date(Date.now() + 3 * 3600 * 1000 - days * 24 * 3600 * 1000).toISOString().slice(0, 10);
}

export function uuidId(): string {
  return crypto.randomUUID();
}

export function escapeRegex(value: string): string {
  let out = '';
  for (const c of value) {
    if ('.^$*+?()[]{}|\\'.includes(c)) out += '\\';
    out += c;
  }
  return out;
}

/** Extract the outer JSON object from a raw LLM reply (strip prose/fences around it). */
export function jsonObject(raw: string): string | null {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  return raw.slice(start, end + 1);
}

export function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  return crypto.subtle.digest('SHA-256', data).then((buf) => toHex(buf));
}

export function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function b64urlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(input: string): Uint8Array {
  const pad = input.length % 4 === 0 ? '' : '='.repeat(4 - (input.length % 4));
  const b64 = input.replace(/-/g, '+').replace(/_/g, '/') + pad;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * URL path segment for a job: lowercase, hyphenated title, punctuation stripped.
 * Kept short enough to stay readable; a clash is resolved by allocateJobSlug in
 * routes/jobs.ts (base, base-2, base-3 …).
 */
export function slugifyTitle(title: string): string {
  return String(title ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[’'"]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '');
}
