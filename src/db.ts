// Document store on Cloudflare D1 — a small MongoDB-shaped API over JSON documents.
//
// Every collection is a table (id TEXT PRIMARY KEY, doc TEXT NOT NULL) where `doc` is the
// exact JSON document the Rust backend stored in MongoDB. Filters are first compiled to a
// SQL prefilter (json_extract / json_each), then — unless the compile is provably exact —
// re-checked in JS with Mongo semantics. Same for sorting and paging.
//
// Supported filter operators: equality, $eq, $ne, $gt/$gte/$lt/$lte, $in, $nin, $exists,
// $regex/$options, $not, $elemMatch, $size, $all, $and, $or, $nor.
// Supported update operators: $set, $setOnInsert, $inc, $unset, $addToSet (with $each).

import { DuplicateKeyError } from './error';

export type Doc = Record<string, any>;
export type Filter = Record<string, any>;
export type Update = Record<string, any>;
export type SortSpec = [string, 1 | -1];

export interface FindOptions {
  sort?: SortSpec | SortSpec[];
  skip?: number;
  limit?: number;
}

export interface UpdateResult {
  matchedCount: number;
  modifiedCount: number;
  upsertedId?: string;
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function bindValue(v: any): any {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Date) return v.toISOString();
  return v;
}

const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;

function assertField(field: string): string {
  if (!FIELD_RE.test(field)) throw new Error(`unsupported field path: ${field}`);
  return field;
}

export function getPath(doc: any, path: string): any {
  let cur = doc;
  for (const seg of path.split('.')) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[seg];
  }
  return cur;
}

function setPath(doc: any, path: string, value: any): void {
  const segs = path.split('.');
  let cur = doc;
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i];
    if (cur[seg] === null || typeof cur[seg] !== 'object' || Array.isArray(cur[seg])) cur[seg] = {};
    cur = cur[seg];
  }
  cur[segs[segs.length - 1]] = value;
}

function unsetPath(doc: any, path: string): void {
  const segs = path.split('.');
  let cur = doc;
  for (let i = 0; i < segs.length - 1; i++) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return;
    cur = cur[segs[i]];
  }
  if (cur !== null && typeof cur === 'object') delete cur[segs[segs.length - 1]];
}

export function deepEqual(a: any, b: any): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return (a ?? null) === (b ?? null);
  if (typeof a !== typeof b) return false;
  if (typeof a !== 'object') return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (const k of ak) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!deepEqual(a[k], b[k])) return false;
  }
  return true;
}

function isOperatorObject(v: any): v is Record<string, any> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).some((k) => k.startsWith('$'));
}

function eqMatch(value: any, cond: any): boolean {
  if (value === undefined) return cond === null;
  if (Array.isArray(value)) {
    return deepEqual(value, cond) || value.some((el) => deepEqual(el, cond));
  }
  return deepEqual(value, cond);
}

function compareValues(value: any, cond: any, op: '$gt' | '$gte' | '$lt' | '$lte'): boolean {
  if (value === undefined || value === null || cond === null || cond === undefined) return false;
  if (Array.isArray(value)) return value.some((el) => compareValues(el, cond, op));
  if (typeof value !== typeof cond) {
    // Mongo compares across BSON types by type rank; the code only ever compares
    // like-for-like (numbers, ISO date strings) — anything else is not a match.
    return false;
  }
  if (typeof value !== 'number' && typeof value !== 'string') return false;
  switch (op) {
    case '$gt':
      return value > cond;
    case '$gte':
      return value >= cond;
    case '$lt':
      return value < cond;
    case '$lte':
      return value <= cond;
  }
}

function opsMatch(value: any, ops: Record<string, any>): boolean {
  for (const [op, arg] of Object.entries(ops)) {
    switch (op) {
      case '$options':
        break;
      case '$eq':
        if (!eqMatch(value, arg)) return false;
        break;
      case '$ne':
        if (eqMatch(value, arg)) return false;
        break;
      case '$gt':
      case '$gte':
      case '$lt':
      case '$lte':
        if (!compareValues(value, arg, op)) return false;
        break;
      case '$in':
        if (!(arg as any[]).some((x) => eqMatch(value, x))) return false;
        break;
      case '$nin':
        if ((arg as any[]).some((x) => eqMatch(value, x))) return false;
        break;
      case '$exists':
        if ((value !== undefined) !== !!arg) return false;
        break;
      case '$regex': {
        if (value === undefined || value === null) return false;
        const opts = typeof ops.$options === 'string' ? ops.$options : '';
        const re = new RegExp(String(arg), opts.replace(/[^imsux]/g, ''));
        const target = Array.isArray(value) ? value.map(String).join(' ') : String(value);
        if (!re.test(target)) return false;
        break;
      }
      case '$not':
        if (isOperatorObject(arg) ? opsMatch(value, arg) : eqMatch(value, arg)) return false;
        break;
      case '$elemMatch': {
        if (!Array.isArray(value)) return false;
        const ok = value.some((el) => (isOperatorObject(arg) ? opsMatch(el, arg) : matches(el, arg)));
        if (!ok) return false;
        break;
      }
      case '$size':
        if (!Array.isArray(value) || value.length !== arg) return false;
        break;
      case '$all':
        if (!Array.isArray(value) || !(arg as any[]).every((c) => eqMatch(value, c))) return false;
        break;
      default:
        return false;
    }
  }
  return true;
}

/** Exact Mongo filter evaluation in JS. */
export function matches(doc: any, filter: Filter): boolean {
  if (!filter) return true;
  for (const [key, cond] of Object.entries(filter)) {
    if (key === '$and') {
      if (!(cond as Filter[]).every((f) => matches(doc, f))) return false;
      continue;
    }
    if (key === '$or') {
      if (!(cond as Filter[]).some((f) => matches(doc, f))) return false;
      continue;
    }
    if (key === '$nor') {
      if ((cond as Filter[]).some((f) => matches(doc, f))) return false;
      continue;
    }
    if (key.startsWith('$')) continue;
    const value = getPath(doc, key);
    if (isOperatorObject(cond) ? !opsMatch(value, cond) : !eqMatch(value, cond)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// SQL prefilter compilation (a superset of the exact filter, or exact)
// ---------------------------------------------------------------------------

interface Compiled {
  clause: string;
  params: any[];
  exact: boolean;
}

function compileField(field: string, cond: any): Compiled | null {
  if (!FIELD_RE.test(field)) return null;
  const col = `json_extract(doc, '$.${field}')`;
  const each = (inner: string) => `EXISTS (SELECT 1 FROM json_each(doc, '$.${field}') e WHERE ${inner})`;

  if (cond === null) return { clause: `${col} IS NULL`, params: [], exact: true };
  if (typeof cond === 'string' || typeof cond === 'number' || typeof cond === 'boolean') {
    const v = bindValue(cond);
    return { clause: `(${col} = ? OR ${each('e.value = ?')})`, params: [v, v], exact: true };
  }
  if (typeof cond !== 'object' || Array.isArray(cond)) return null;
  if (!isOperatorObject(cond)) return null; // deep object equality → JS

  const parts: string[] = [];
  const params: any[] = [];
  for (const [op, val] of Object.entries(cond)) {
    if (op === '$options') continue;
    if (op === '$eq') {
      if (val === null) {
        parts.push(`${col} IS NULL`);
      } else if (val !== null && typeof val === 'object') {
        return null;
      } else {
        const v = bindValue(val);
        parts.push(`(${col} = ? OR ${each('e.value = ?')})`);
        params.push(v, v);
      }
    } else if (op === '$in') {
      if (!Array.isArray(val) || val.some((x) => x !== null && typeof x === 'object')) return null;
      const subs: string[] = [];
      const ps: any[] = [];
      if (val.includes(null)) subs.push(`${col} IS NULL`);
      const scalars = val.filter((x) => x !== null);
      if (scalars.length) {
        const ph = scalars.map(() => '?').join(',');
        subs.push(`${col} IN (${ph})`);
        subs.push(each(`e.value IN (${ph})`));
        const sv = scalars.map(bindValue);
        ps.push(...sv, ...sv);
      }
      if (!subs.length) return { clause: '0', params: [], exact: true };
      parts.push(`(${subs.join(' OR ')})`);
      params.push(...ps);
    } else if (op === '$ne') {
      if (val !== null && typeof val === 'object') return null;
      if (val === null) {
        parts.push(`${col} IS NOT NULL`);
      } else {
        const v = bindValue(val);
        parts.push(`(${col} IS NOT ? AND NOT ${each('e.value = ?')})`);
        params.push(v, v);
      }
    } else if (op === '$gt' || op === '$gte' || op === '$lt' || op === '$lte') {
      if (val === null || typeof val === 'object') return null;
      const sym = op === '$gt' ? '>' : op === '$gte' ? '>=' : op === '$lt' ? '<' : '<=';
      parts.push(`${col} ${sym} ?`);
      params.push(bindValue(val));
    } else if (op === '$exists') {
      parts.push(val ? `json_type(doc, '$.${field}') IS NOT NULL` : `json_type(doc, '$.${field}') IS NULL`);
    } else {
      return null; // $regex, $not, $elemMatch, $size, $all, $nin — leave to JS
    }
  }
  if (!parts.length) return null;
  return { clause: parts.join(' AND '), params, exact: true };
}

function compileFilter(filter: Filter | undefined | null): Compiled {
  const parts: string[] = [];
  const params: any[] = [];
  let exact = true;
  for (const [key, cond] of Object.entries(filter ?? {})) {
    if (key === '$and') {
      for (const sub of cond as Filter[]) {
        const c = compileFilter(sub);
        if (c.clause) {
          parts.push(`(${c.clause})`);
          params.push(...c.params);
        } else {
          exact = false;
        }
        if (!c.exact) exact = false;
      }
      continue;
    }
    if (key === '$or') {
      const subs = (cond as Filter[]).map(compileFilter);
      if (subs.length && subs.every((c) => c.clause !== '')) {
        parts.push(`(${subs.map((c) => `(${c.clause})`).join(' OR ')})`);
        for (const c of subs) params.push(...c.params);
        if (!subs.every((c) => c.exact)) exact = false;
      } else {
        exact = false; // can't push a partial OR — JS applies the real filter
      }
      continue;
    }
    if (key === '$nor') {
      exact = false;
      continue;
    }
    if (key.startsWith('$')) {
      exact = false;
      continue;
    }
    const c = compileField(key, cond);
    if (c) {
      parts.push(`(${c.clause})`);
      params.push(...c.params);
      if (!c.exact) exact = false;
    } else {
      exact = false;
    }
  }
  return { clause: parts.join(' AND '), params, exact };
}

// ---------------------------------------------------------------------------
// updates
// ---------------------------------------------------------------------------

function applyUpdate(doc: Doc, update: Update, isInsert = false): Doc {
  for (const [key, val] of Object.entries(update)) {
    if (key === '$set') {
      for (const [p, v] of Object.entries(val)) setPath(doc, p, v);
    } else if (key === '$setOnInsert') {
      if (isInsert) for (const [p, v] of Object.entries(val)) setPath(doc, p, v);
    } else if (key === '$inc') {
      for (const [p, v] of Object.entries(val)) {
        const cur = getPath(doc, p);
        setPath(doc, p, (typeof cur === 'number' ? cur : 0) + Number(v));
      }
    } else if (key === '$unset') {
      for (const p of Object.keys(val)) unsetPath(doc, p);
    } else if (key === '$addToSet') {
      for (const [p, v] of Object.entries(val)) {
        let arr = getPath(doc, p);
        if (!Array.isArray(arr)) {
          arr = [];
          setPath(doc, p, arr);
        }
        const vAny = v as any;
        const items = vAny && typeof vAny === 'object' && Array.isArray(vAny.$each) ? vAny.$each : [v];
        for (const item of items) if (!arr.some((e: any) => deepEqual(e, item))) arr.push(item);
      }
    } else if (!key.startsWith('$')) {
      setPath(doc, key, val);
    }
  }
  return doc;
}

function equalitySeed(filter: Filter): Doc {
  const seed: Doc = {};
  for (const [k, v] of Object.entries(filter ?? {})) {
    if (k.startsWith('$')) continue;
    if (v === null || typeof v !== 'object') seed[k] = v;
  }
  return seed;
}

function isUniqueError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /UNIQUE constraint failed/i.test(msg) || /constraint failed: UNIQUE/i.test(msg);
}

// ---------------------------------------------------------------------------
// Collection
// ---------------------------------------------------------------------------

export class Collection<T extends Doc = Doc> {
  constructor(
    private readonly db: D1Database,
    private readonly name: string,
  ) {}

  private orderSql(sort?: SortSpec | SortSpec[]): string {
    if (!sort) return '';
    const specs: SortSpec[] = Array.isArray(sort[0]) ? (sort as SortSpec[]) : [sort as SortSpec];
    if (!specs.length) return '';
    return (
      ' ORDER BY ' +
      specs
        .map(([f, dir]) => `json_extract(doc, '$.${assertField(f)}') ${dir === -1 ? 'DESC' : 'ASC'}`)
        .join(', ')
    );
  }

  private async all(sql: string, params: any[]): Promise<T[]> {
    const res = await this.db
      .prepare(sql)
      .bind(...params.map(bindValue))
      .all<{ doc: string }>();
    return (res.results ?? []).map((r) => JSON.parse(r.doc) as T);
  }

  private async run(sql: string, params: any[]): Promise<D1Result> {
    try {
      return await this.db
        .prepare(sql)
        .bind(...params.map(bindValue))
        .run();
    } catch (err) {
      if (isUniqueError(err)) throw new DuplicateKeyError(err instanceof Error ? err.message : String(err));
      throw err;
    }
  }

  async find(filter: Filter = {}, opts: FindOptions = {}): Promise<T[]> {
    const { clause, params, exact } = compileFilter(filter);
    const where = clause ? ` WHERE ${clause}` : '';
    const order = this.orderSql(opts.sort);
    if (exact) {
      let sql = `SELECT doc FROM ${this.name}${where}${order}`;
      if (opts.limit !== undefined || opts.skip) {
        sql += ` LIMIT ${opts.limit ?? -1} OFFSET ${opts.skip ?? 0}`;
      }
      return this.all(sql, params);
    }
    // SQL gives an ordered superset; JS applies the exact filter and then pages.
    const rows = await this.all(`SELECT doc FROM ${this.name}${where}${order}`, params);
    let out = rows.filter((d) => matches(d, filter));
    if (opts.skip) out = out.slice(opts.skip);
    if (opts.limit !== undefined) out = out.slice(0, opts.limit);
    return out;
  }

  async findOne(filter: Filter = {}, opts: Omit<FindOptions, 'limit' | 'skip'> = {}): Promise<T | null> {
    const rows = await this.find(filter, { ...opts, limit: 1 });
    return rows[0] ?? null;
  }

  async count(filter: Filter = {}): Promise<number> {
    const { clause, params, exact } = compileFilter(filter);
    const where = clause ? ` WHERE ${clause}` : '';
    if (exact) {
      const res = await this.db
        .prepare(`SELECT COUNT(*) AS n FROM ${this.name}${where}`)
        .bind(...params.map(bindValue))
        .first<{ n: number }>();
      return Number(res?.n ?? 0);
    }
    const rows = await this.all(`SELECT doc FROM ${this.name}${where}`, params);
    return rows.filter((d) => matches(d, filter)).length;
  }

  async insertOne(doc: T): Promise<string> {
    const d = doc as Doc;
    if (!d._id) d._id = crypto.randomUUID();
    else d._id = String(d._id);
    await this.run(`INSERT INTO ${this.name} (id, doc) VALUES (?, ?)`, [d._id, JSON.stringify(d)]);
    return d._id as string;
  }

  async insertMany(docs: T[]): Promise<void> {
    for (const doc of docs) await this.insertOne(doc);
  }

  private async writeDoc(doc: Doc): Promise<void> {
    await this.run(`UPDATE ${this.name} SET doc = ? WHERE id = ?`, [JSON.stringify(doc), String(doc._id)]);
  }

  async updateOne(filter: Filter, update: Update, opts: { upsert?: boolean } = {}): Promise<UpdateResult> {
    const found = await this.find(filter, { limit: 1 });
    if (found.length) {
      const next = applyUpdate(found[0], update);
      await this.writeDoc(next);
      return { matchedCount: 1, modifiedCount: 1 };
    }
    if (opts.upsert) {
      const seed = equalitySeed(filter);
      if (!seed._id) seed._id = crypto.randomUUID();
      const next = applyUpdate(seed, update, true);
      if (!next._id) next._id = crypto.randomUUID();
      await this.insertOne(next as T);
      return { matchedCount: 0, modifiedCount: 0, upsertedId: String(next._id) };
    }
    return { matchedCount: 0, modifiedCount: 0 };
  }

  async updateMany(filter: Filter, update: Update): Promise<{ modifiedCount: number }> {
    const found = await this.find(filter);
    for (const doc of found) {
      const next = applyUpdate(doc, update);
      await this.writeDoc(next);
    }
    return { modifiedCount: found.length };
  }

  async deleteOne(filter: Filter): Promise<number> {
    const found = await this.find(filter, { limit: 1 });
    if (!found.length) return 0;
    await this.run(`DELETE FROM ${this.name} WHERE id = ?`, [String(found[0]._id)]);
    return 1;
  }

  async deleteMany(filter: Filter = {}): Promise<number> {
    const found = await this.find(filter);
    for (const doc of found) {
      await this.run(`DELETE FROM ${this.name} WHERE id = ?`, [String(doc._id)]);
    }
    return found.length;
  }

  async replaceOne(filter: Filter, replacement: T, opts: { upsert?: boolean } = {}): Promise<UpdateResult> {
    const found = await this.find(filter, { limit: 1 });
    if (found.length) {
      const next = { ...replacement, _id: found[0]._id } as T;
      await this.writeDoc(next);
      return { matchedCount: 1, modifiedCount: 1 };
    }
    if (opts.upsert) {
      await this.insertOne(replacement);
      return { matchedCount: 0, modifiedCount: 0, upsertedId: String((replacement as Doc)._id) };
    }
    return { matchedCount: 0, modifiedCount: 0 };
  }

  async findOneAndUpdate(
    filter: Filter,
    update: Update,
    opts: { upsert?: boolean; returnDocument?: 'before' | 'after' } = {},
  ): Promise<T | null> {
    const found = await this.find(filter, { limit: 1 });
    if (found.length) {
      const before = JSON.parse(JSON.stringify(found[0])) as T;
      const next = applyUpdate(found[0], update) as T;
      await this.writeDoc(next);
      return opts.returnDocument === 'after' ? next : before;
    }
    if (opts.upsert) {
      const seed = equalitySeed(filter);
      if (!seed._id) seed._id = crypto.randomUUID();
      const next = applyUpdate(seed, update, true) as Doc;
      if (!next._id) next._id = crypto.randomUUID();
      await this.insertOne(next as T);
      return opts.returnDocument === 'after' ? (next as T) : null;
    }
    return null;
  }
}

/** Root document store — one Collection per collection name. */
export class DocStore {
  constructor(private readonly db: D1Database) {}

  coll<T extends Doc = Doc>(name: string): Collection<T> {
    return new Collection<T>(this.db, name);
  }

  get jobs() {
    return this.coll('jobs');
  }
  get tenders() {
    return this.coll('tenders');
  }
  get users() {
    return this.coll('users');
  }
  get notifications() {
    return this.coll('notifications');
  }
  get savedJobs() {
    return this.coll('saved_jobs');
  }
  get emailOtps() {
    return this.coll('email_otps');
  }
  get sources() {
    return this.coll('sources');
  }
  get discordLinks() {
    return this.coll('discord_links');
  }
  get linkTokens() {
    return this.coll('link_tokens');
  }
  get subscriptions() {
    return this.coll('subscriptions');
  }
  get payments() {
    return this.coll('payments');
  }
  get wallets() {
    return this.coll('wallets');
  }
  get walletTxns() {
    return this.coll('wallet_txns');
  }
  get credits() {
    return this.coll('credits');
  }
  get assistantUsage() {
    return this.coll('assistant_usage');
  }
}
