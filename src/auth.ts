// Port of src/auth.rs — salted SHA-256 passwords and HS256 JWTs (via WebCrypto).
import { b64urlDecode, b64urlEncode, sha256Hex } from './util';

export interface AuthUser {
  id: string;
  role: string;
}

interface Claims {
  sub: string;
  role: string;
  iss: string;
  exp: number;
}

/** Salted SHA-256, `salt$digest` — the format every stored hash already uses. */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomUUID();
  const digest = await sha256Hex(salt + password);
  return `${salt}$${digest}`;
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const idx = encoded.indexOf('$');
  if (idx === -1) return false;
  const salt = encoded.slice(0, idx);
  const hash = encoded.slice(idx + 1);
  const digest = await sha256Hex(salt + password);
  return digest === hash;
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

export async function issueToken(secret: string, issuer: string, userId: string, role: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = b64urlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64urlEncode(
    JSON.stringify({ sub: userId, role, iss: issuer, exp: now + 7 * 24 * 60 * 60 } satisfies Claims),
  );
  const signingInput = `${header}.${payload}`;
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), new TextEncoder().encode(signingInput));
  return `${signingInput}.${b64urlEncode(new Uint8Array(sig))}`;
}

export async function decodeToken(secret: string, token: string): Promise<AuthUser> {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('invalid token');
  const [header, payload, signature] = parts;
  const signingInput = `${header}.${payload}`;
  const sigBytes = b64urlDecode(signature);
  const valid = await crypto.subtle.verify(
    'HMAC',
    await hmacKey(secret),
    sigBytes as unknown as BufferSource,
    new TextEncoder().encode(signingInput),
  );
  if (!valid) throw new Error('invalid signature');
  const headerObj = JSON.parse(new TextDecoder().decode(b64urlDecode(header))) as { alg?: string };
  if (headerObj.alg !== 'HS256') throw new Error('unsupported alg');
  const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(payload))) as Partial<Claims>;
  if (typeof claims.exp !== 'number' || claims.exp <= Math.floor(Date.now() / 1000)) {
    throw new Error('token expired');
  }
  if (!claims.sub) throw new Error('missing subject');
  return { id: claims.sub, role: claims.role ?? 'user' };
}
