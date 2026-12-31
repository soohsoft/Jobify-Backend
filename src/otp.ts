// Port of src/otp.rs — 6-digit codes, SHA-256 hashed, per (user, purpose).
import { sha256Hex } from './util';

export const OTP_TTL_MINUTES = 10;
export const RESET_TTL_MINUTES = 30;
export const PURPOSE_VERIFY = 'verify_email';
export const PURPOSE_RESET = 'reset_password';
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_RESEND_COOLDOWN_SECONDS = 60;
export const MIN_PASSWORD_LENGTH = 8;

export function otpKey(userId: string, purpose: string): string {
  return `${userId}:${purpose}`;
}

export function ttlMinutes(purpose: string): number {
  return purpose === PURPOSE_RESET ? RESET_TTL_MINUTES : OTP_TTL_MINUTES;
}

export function generateCode(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const n =
    ((bytes[0] | (bytes[1] << 8) | (bytes[2] << 16) | (bytes[3] << 24)) >>> 0) % 1_000_000;
  return String(n).padStart(6, '0');
}

export async function hashCode(code: string): Promise<string> {
  return sha256Hex(code.trim());
}

export async function codeMatches(storedHash: string, candidate: string): Promise<boolean> {
  const h = await hashCode(candidate);
  if (storedHash.length !== h.length) return false;
  let acc = 0;
  for (let i = 0; i < h.length; i++) acc |= storedHash.charCodeAt(i) ^ h.charCodeAt(i);
  return acc === 0;
}

export function expiresIn(now: Date, minutes: number): string {
  return new Date(now.getTime() + minutes * 60_000).toISOString();
}

export function validatePassword(password: string): string | null {
  if ([...password].length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters`;
  }
  return null;
}

export function isExpired(expiresAt: string, now: Date): boolean {
  const t = Date.parse(expiresAt);
  if (Number.isNaN(t)) return true;
  return t <= now.getTime();
}

export function resendWaitSeconds(lastSentAt: string, now: Date): number {
  const t = Date.parse(lastSentAt);
  if (Number.isNaN(t)) return 0;
  const elapsed = Math.floor((now.getTime() - t) / 1000);
  return Math.max(0, OTP_RESEND_COOLDOWN_SECONDS - elapsed);
}

export function maskEmail(email: string): string {
  const idx = email.indexOf('@');
  if (idx <= 0) return '***';
  const local = email.slice(0, idx);
  const domain = email.slice(idx + 1);
  if (!local) return '***';
  return `${local[0]}***${local[local.length - 1]}@${domain}`;
}
