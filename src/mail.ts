// Port of src/mail.rs — email codes over SMTP. SMTP_HOST empty = console mode (logs the mail),
// exactly like the Rust backend, so the flow stays testable with no credentials.
import { connect } from 'cloudflare:sockets';
import type { Env } from './env';
import { OTP_TTL_MINUTES, RESET_TTL_MINUTES } from './otp';

export type SmtpSecurity = 'starttls' | 'implicit' | 'plain';

export interface MailConfig {
  from: string;
  fromName: string;
  host: string;
  port: number;
  username: string;
  password: string;
  security: SmtpSecurity;
}

export function parseSecurity(value: string): SmtpSecurity {
  const v = (value ?? '').trim().toLowerCase();
  if (v === 'tls' || v === 'ssl' || v === 'implicit') return 'implicit';
  if (v === 'none' || v === 'plain') return 'plain';
  return 'starttls';
}

function s(env: Env, key: string, fallback = ''): string {
  const v = env[key];
  return typeof v === 'string' ? v : fallback;
}

export function mailConfigFromEnv(env: Env): MailConfig {
  const username = s(env, 'SMTP_USERNAME');
  const portRaw = parseInt(s(env, 'SMTP_PORT'), 10);
  const from = s(env, 'SMTP_FROM').trim() !== '' ? s(env, 'SMTP_FROM') : username;
  return {
    from,
    fromName: s(env, 'SMTP_FROM_NAME', 'Jobify') || 'Jobify',
    host: s(env, 'SMTP_HOST'),
    port: Number.isNaN(portRaw) ? 587 : portRaw,
    username,
    password: s(env, 'SMTP_PASSWORD'),
    security: parseSecurity(s(env, 'SMTP_TLS', 'starttls')),
  };
}

export function mailEnabled(cfg: MailConfig): boolean {
  return cfg.host.trim() !== '' && cfg.username.trim() !== '' && cfg.password.trim() !== '';
}

export function awaitingCredentials(cfg: MailConfig): boolean {
  return cfg.host.trim() !== '' && !mailEnabled(cfg);
}

function b64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function wrap76(text: string): string {
  const lines: string[] = [];
  for (let i = 0; i < text.length; i += 76) lines.push(text.slice(i, i + 76));
  return lines.join('\r\n');
}

function encodeHeader(value: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7E]*$/.test(value)) return value;
  return `=?UTF-8?B?${b64(value)}?=`;
}

function buildMessage(cfg: MailConfig, to: string, subject: string, body: string): string {
  const from = `${encodeHeader(cfg.fromName)} <${cfg.from}>`;
  const messageId = `<${crypto.randomUUID()}@${cfg.from.split('@')[1] ?? 'jobify.local'}>`;
  const headers = [
    `From: ${from}`,
    `To: <${to}>`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="utf-8"',
    'Content-Transfer-Encoding: base64',
  ];
  return headers.join('\r\n') + '\r\n\r\n' + wrap76(b64(body));
}

class SmtpConn {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private buf = '';
  private decoder = new TextDecoder();

  constructor(socket: Socket) {
    this.reader = socket.readable.getReader();
    this.writer = socket.writable.getWriter();
  }

  private async line(): Promise<string> {
    for (;;) {
      const nl = this.buf.indexOf('\n');
      if (nl !== -1) {
        const line = this.buf.slice(0, nl).replace(/\r$/, '');
        this.buf = this.buf.slice(nl + 1);
        return line;
      }
      const { value, done } = await this.reader.read();
      if (done) {
        if (this.buf) {
          const line = this.buf;
          this.buf = '';
          return line;
        }
        throw new Error('smtp connection closed');
      }
      this.buf += this.decoder.decode(value, { stream: true });
    }
  }

  async reply(): Promise<{ code: number; text: string }> {
    const lines: string[] = [];
    let code = 0;
    for (;;) {
      const line = await this.line();
      if (line.length < 3) throw new Error(`smtp bad reply: ${line}`);
      code = parseInt(line.slice(0, 3), 10);
      lines.push(line.slice(4));
      if (line.length === 3 || line[3] !== '-') break;
    }
    return { code, text: lines.join('\n') };
  }

  async expect(code: number): Promise<string> {
    const r = await this.reply();
    if (r.code !== code) throw new Error(`smtp expected ${code}, got ${r.code}: ${r.text}`);
    return r.text;
  }

  async write(text: string): Promise<void> {
    await this.writer.write(new TextEncoder().encode(text));
  }

  async cmd(command: string, expectCode: number): Promise<string> {
    await this.write(command + '\r\n');
    return this.expect(expectCode);
  }

  release(): void {
    try {
      this.reader.releaseLock();
    } catch {
      /* already released */
    }
    try {
      this.writer.releaseLock();
    } catch {
      /* already released */
    }
  }
}

export class Mailer {
  constructor(readonly config: MailConfig) {}

  isLive(): boolean {
    return mailEnabled(this.config);
  }

  async send(to: string, subject: string, body: string): Promise<void> {
    if (!this.isLive()) {
      console.log(`mail (console mode) to=${to} subject=${subject} awaiting_credentials=${awaitingCredentials(this.config)}`);
      for (const line of body.split('\n')) console.log(`mail> ${line}`);
      return;
    }
    if (!/^[^\s@]+@[^\s@]+$/.test(to)) throw new Error(`invalid recipient ${to}`);
    const cfg = this.config;
    const secureTransport: 'on' | 'off' | 'starttls' =
      cfg.security === 'implicit' ? 'on' : cfg.security === 'starttls' ? 'starttls' : 'off';
    let socket: Socket = connect({ hostname: cfg.host, port: cfg.port }, { secureTransport, allowHalfOpen: false });
    let conn = new SmtpConn(socket);
    try {
      await conn.expect(220);
      const ehlo = cfg.host.replace(/[^a-zA-Z0-9.-]/g, '') || 'jobify';
      await conn.cmd(`EHLO ${ehlo}`, 250);
      if (cfg.security === 'starttls') {
        await conn.cmd('STARTTLS', 220);
        conn.release();
        socket = socket.startTls();
        conn = new SmtpConn(socket);
        await conn.cmd(`EHLO ${ehlo}`, 250);
      }
      if (cfg.username.trim() !== '') {
        await conn.cmd('AUTH LOGIN', 334);
        await conn.cmd(b64(cfg.username), 334);
        await conn.cmd(b64(cfg.password), 235);
      }
      await conn.cmd(`MAIL FROM:<${cfg.from}>`, 250);
      await conn.cmd(`RCPT TO:<${to}>`, 250);
      await conn.cmd('DATA', 354);
      await conn.write(buildMessage(cfg, to, subject, body) + '\r\n.\r\n');
      await conn.expect(250);
      await conn.write('QUIT\r\n').catch(() => undefined);
    } catch (err) {
      throw new Error(`smtp send to ${to}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      conn.release();
      await socket.close().catch(() => undefined);
    }
  }
}

/** The signup code mail. Plain text on purpose. */
export function verificationEmail(code: string, name: string): [string, string] {
  const subject = `Your Jobify code: ${code}`;
  const greeting = name.trim() === '' ? 'Hi,' : `Hi ${name.trim()},`;
  const body =
    `${greeting}\n\n` +
    `Your Jobify verification code is:\n\n` +
    `${code}\n\n` +
    `Enter it in the app to confirm this email address. The code expires in ` +
    `${OTP_TTL_MINUTES} minutes and can be used once.\n\n` +
    `If you did not create a Jobify account, ignore this email — nothing was activated.\n\n` +
    `— Jobify`;
  return [subject, body];
}

/** The password-reset mail. Says a reset was requested and nothing about the account. */
export function passwordResetEmail(code: string, name: string): [string, string] {
  const subject = `Reset your Jobify password: ${code}`;
  const greeting = name.trim() === '' ? 'Hi,' : `Hi ${name.trim()},`;
  const body =
    `${greeting}\n\n` +
    `Someone asked to reset the password for your Jobify account.\n\n` +
    `Your reset code is:\n\n` +
    `${code}\n\n` +
    `Enter it in the app with your new password. The code expires in ${RESET_TTL_MINUTES} minutes, can be ` +
    `used once, and nothing has changed yet — your current password still works until you ` +
    `finish.\n\n` +
    `If this was not you, ignore this email and consider changing your password; no one can ` +
    `use this code without access to this inbox.\n\n` +
    `— Jobify`;
  return [subject, body];
}
