import { randomBytes } from 'node:crypto';
import { Pool, type PoolClient, type PoolConfig } from 'pg';

/** All document writers, including import tools, must use this lock. */
export const DOCUMENT_WRITE_LOCK = 1212237134;
export const POSTGRES_DOCUMENT_SCHEMA = `
CREATE SEQUENCE IF NOT EXISTS haevn_document_version;
CREATE TABLE IF NOT EXISTS haevn_documents (
  path TEXT PRIMARY KEY,
  parent_path TEXT NOT NULL,
  collection_id TEXT NOT NULL,
  data JSONB NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  version BIGINT NOT NULL DEFAULT nextval('haevn_document_version')
);
CREATE INDEX IF NOT EXISTS haevn_documents_parent ON haevn_documents(parent_path, path);
CREATE INDEX IF NOT EXISTS haevn_documents_collection ON haevn_documents(collection_id, path);
CREATE INDEX IF NOT EXISTS haevn_documents_data ON haevn_documents USING GIN(data);
`;

export type DocumentData = Record<string, any>;
export type UpdateData<T = DocumentData> = Partial<T> & Record<string, any>;
const TYPE_KEY = '__haevn_type__';
const DELETE = Symbol('delete-field');
const MAX_DOCUMENT_BYTES = 1_048_576;
const MAX_QUERY_DOCUMENTS = 10_000;
const MAX_QUERY_BYTES = 32 * 1_048_576;
const forbiddenKeys = new Set(['__proto__', 'prototype', 'constructor']);
const safeKey = (key: string): void => {
  if (!key || forbiddenKeys.has(key)) throw new Error('Invalid document field.');
};
const plainObject = (value: unknown): value is DocumentData => Boolean(value && typeof value === 'object'
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null));

export class Timestamp {
  constructor(public readonly seconds: number, public readonly nanoseconds: number) {
    if (!Number.isSafeInteger(seconds) || !Number.isInteger(nanoseconds) || nanoseconds < 0 || nanoseconds >= 1e9) {
      throw new Error('Invalid timestamp.');
    }
  }
  static now(): Timestamp { return Timestamp.fromMillis(Date.now()); }
  static fromDate(date: Date): Timestamp { return Timestamp.fromMillis(date.getTime()); }
  static fromMillis(millis: number): Timestamp {
    if (!Number.isFinite(millis)) throw new Error('Invalid timestamp.');
    const seconds = Math.floor(millis / 1000);
    const nanos = Math.round((millis - seconds * 1000) * 1e6);
    return nanos === 1e9 ? new Timestamp(seconds + 1, 0) : new Timestamp(seconds, nanos);
  }
  toMillis(): number { return this.seconds * 1000 + this.nanoseconds / 1e6; }
  toDate(): Date { return new Date(this.toMillis()); }
  isEqual(other: { seconds: number; nanoseconds: number }): boolean {
    return Boolean(other && this.seconds === other.seconds && this.nanoseconds === other.nanoseconds);
  }
  toJSON(): { seconds: number; nanoseconds: number } { return { seconds: this.seconds, nanoseconds: this.nanoseconds }; }
  valueOf(): number { return this.toMillis(); }
}

type TransformKind = 'serverTimestamp' | 'delete' | 'increment' | 'arrayUnion' | 'arrayRemove';
export class FieldValue {
  private constructor(readonly kind: TransformKind, readonly values: unknown[] = []) {}
  static serverTimestamp(): FieldValue { return new FieldValue('serverTimestamp'); }
  static delete(): FieldValue { return new FieldValue('delete'); }
  static increment(value: number): FieldValue {
    if (!Number.isFinite(value)) throw new Error('Increment must be finite.');
    return new FieldValue('increment', [value]);
  }
  static arrayUnion(...values: unknown[]): FieldValue { return new FieldValue('arrayUnion', values); }
  static arrayRemove(...values: unknown[]): FieldValue { return new FieldValue('arrayRemove', values); }
  isEqual(other: FieldValue): boolean { return other instanceof FieldValue && this.kind === other.kind && equal(this.values, other.values); }
}

export class FieldPath {
  readonly segments: string[];
  constructor(...segments: string[]) {
    if (!segments.length) throw new Error('Field path cannot be empty.');
    segments.forEach(safeKey);
    this.segments = segments;
  }
  static documentId(): FieldPath { return new FieldPath('__name__'); }
  isEqual(other: FieldPath): boolean { return other instanceof FieldPath && equal(this.segments, other.segments); }
}

const asTimestamp = (value: unknown): Timestamp | undefined => {
  if (value instanceof Timestamp) return value;
  if (value instanceof Date) return Timestamp.fromDate(value);
  // Accept SDK timestamps while importing the existing database.
  if (value && typeof value === 'object' && typeof (value as { toMillis?: unknown }).toMillis === 'function') {
    const candidate = value as { seconds: number; nanoseconds: number };
    return new Timestamp(candidate.seconds, candidate.nanoseconds);
  }
  return undefined;
};

/** Lossless storage/wire encoding. Ordinary maps cannot impersonate timestamp tags. */
export const encodeValue = (value: unknown): any => {
  const timestamp = asTimestamp(value);
  if (timestamp) return { [TYPE_KEY]: 'timestamp', seconds: timestamp.seconds, nanoseconds: timestamp.nanoseconds };
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Document numbers must be finite.');
    return value;
  }
  if (Array.isArray(value)) return value.map(item => {
    if (item === undefined) throw new Error('Undefined array elements are not supported.');
    return encodeValue(item);
  });
  if (!plainObject(value) || Object.hasOwn(value, TYPE_KEY)) throw new Error('Unsupported document value.');
  const output: DocumentData = {};
  for (const [key, item] of Object.entries(value)) {
    safeKey(key);
    if (item !== undefined) output[key] = encodeValue(item);
  }
  return output;
};

export const decodeValue = (value: unknown): any => {
  if (Array.isArray(value)) return value.map(decodeValue);
  if (!plainObject(value)) return value;
  if (Object.hasOwn(value, TYPE_KEY)) {
    if (value[TYPE_KEY] !== 'timestamp' || Object.keys(value).some(key => ![TYPE_KEY, 'seconds', 'nanoseconds'].includes(key))) {
      throw new Error('Unknown encoded document type.');
    }
    return new Timestamp(value.seconds, value.nanoseconds);
  }
  const output: DocumentData = {};
  for (const [key, item] of Object.entries(value)) { safeKey(key); output[key] = decodeValue(item); }
  return output;
};

const clone = <T>(value: T): T => value === undefined ? value : decodeValue(encodeValue(value)) as T;
const stable = (value: unknown): string => {
  const sort = (item: any): any => Array.isArray(item) ? item.map(sort) : plainObject(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, sort(item[key])])) : item;
  return JSON.stringify(sort(encodeValue(value)));
};
const equal = (left: unknown, right: unknown): boolean => left === undefined || right === undefined ? left === right : stable(left) === stable(right);

const fieldSegments = (field: string | FieldPath): string[] => {
  const segments = field instanceof FieldPath ? field.segments : field.split('.');
  segments.forEach(safeKey);
  return segments;
};
const fieldValue = (data: DocumentData | undefined, field: string | FieldPath): any => {
  let value: any = data;
  for (const key of fieldSegments(field)) {
    if (!plainObject(value) || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return value;
};
const setField = (data: DocumentData, segments: string[], value: unknown): void => {
  let parent = data;
  for (const segment of segments.slice(0, -1)) {
    if (!plainObject(parent[segment])) parent[segment] = {};
    parent = parent[segment];
  }
  const key = segments.at(-1)!;
  if (value === DELETE) delete parent[key]; else parent[key] = value;
};

const resolveValue = (value: unknown, previous: unknown, now: Timestamp, merge: boolean, allowDelete: boolean): any => {
  if (value instanceof FieldValue) {
    switch (value.kind) {
      case 'serverTimestamp': return now;
      case 'delete': if (!allowDelete) throw new Error('Field deletion requires update or merge.'); return DELETE;
      case 'increment': {
        const result = (typeof previous === 'number' ? previous : 0) + Number(value.values[0]);
        if (!Number.isFinite(result)) throw new Error('Increment overflow.');
        return result;
      }
      case 'arrayUnion': {
        const result = Array.isArray(previous) ? clone(previous) : [];
        for (const item of value.values) if (!result.some(existing => equal(existing, item))) result.push(clone(item));
        return result;
      }
      case 'arrayRemove': return (Array.isArray(previous) ? previous : []).filter(item => !value.values.some(candidate => equal(candidate, item))).map(clone);
    }
  }
  if (Array.isArray(value)) return value.map(item => {
    if (item === undefined || item instanceof FieldValue) throw new Error('Invalid array element.');
    return resolveValue(item, undefined, now, false, false);
  });
  if (plainObject(value)) {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined);
    const result: DocumentData = merge && Object.keys(value).length && plainObject(previous) ? clone(previous) : {};
    for (const [key, item] of entries) {
      safeKey(key);
      const next = resolveValue(item, plainObject(previous) ? previous[key] : undefined, now, merge, allowDelete);
      if (next === DELETE) delete result[key]; else result[key] = next;
    }
    return result;
  }
  return clone(value);
};

export const applyDocumentWrite = (previous: DocumentData | undefined, data: DocumentData, mode: 'set' | 'merge' | 'update', now = Timestamp.now()): DocumentData => {
  if (!plainObject(data)) throw new Error('A document must be an object.');
  if (mode !== 'update') return resolveValue(data, previous, now, mode === 'merge', mode === 'merge');
  if (!previous) throw storeError(5, 'Document does not exist.');
  const result = clone(previous);
  const fields = Object.keys(data).filter(key => data[key] !== undefined).map(key => ({ key, segments: fieldSegments(key) }));
  for (const field of fields) for (const other of fields) {
    if (field !== other && field.segments.length <= other.segments.length
      && field.segments.every((segment, index) => segment === other.segments[index])) throw new Error('Conflicting update field paths.');
  }
  for (const field of fields) {
    setField(result, field.segments, resolveValue(data[field.key], fieldValue(previous, field.key), now, false, true));
  }
  return result;
};

const storeError = (code: number | string, message: string): Error & { code: number | string } => Object.assign(new Error(message), { code });
const validatePath = (path: string, document: boolean): string => {
  if (typeof path !== 'string' || !path || path.length > 1500 || path.includes('\0')) throw new Error('Invalid document path.');
  const parts = path.split('/');
  if (parts.some(part => !part || part === '.' || part === '..') || parts.length % 2 !== (document ? 0 : 1)) throw new Error('Invalid document path.');
  return path;
};
const autoId = (): string => randomBytes(15).toString('base64url');
const timestampFromMicros = (micros: string): Timestamp => {
  const value = BigInt(micros);
  const seconds = value >= 0 ? value / 1_000_000n : (value - 999_999n) / 1_000_000n;
  return new Timestamp(Number(seconds), Number(value - seconds * 1_000_000n) * 1000);
};
interface Row { path: string; data: DocumentData; created_micros: string; updated_micros: string; version: string }
const rowColumns = "path, data, floor(extract(epoch FROM created_at) * 1000000)::text AS created_micros, floor(extract(epoch FROM updated_at) * 1000000)::text AS updated_micros, version::text";

export class DocumentSnapshot<T extends DocumentData = DocumentData> {
  readonly id: string;
  readonly exists: boolean;
  readonly createTime?: Timestamp;
  readonly updateTime?: Timestamp;
  readonly readTime = Timestamp.now();
  readonly version?: string;
  private readonly value?: T;
  constructor(readonly ref: DocumentReference<T>, row?: Row) {
    this.id = ref.id;
    this.exists = Boolean(row);
    if (row) {
      this.value = decodeValue(row.data) as T;
      this.createTime = timestampFromMicros(row.created_micros);
      this.updateTime = timestampFromMicros(row.updated_micros);
      this.version = row.version;
    }
  }
  data(): T | undefined { return clone(this.value); }
  get(field: string | FieldPath): any { return clone(fieldValue(this.value, field)); }
  isEqual(other: DocumentSnapshot): boolean { return this.ref.isEqual(other.ref) && this.version === other.version; }
}
export class QueryDocumentSnapshot<T extends DocumentData = DocumentData> extends DocumentSnapshot<T> {
  declare readonly createTime: Timestamp;
  declare readonly updateTime: Timestamp;
  override data(): T { return super.data()!; }
}
export interface DocumentChange<T extends DocumentData = DocumentData> { type: 'added' | 'modified' | 'removed'; doc: QueryDocumentSnapshot<T>; oldIndex: number; newIndex: number }
export class QuerySnapshot<T extends DocumentData = DocumentData> {
  readonly size: number;
  readonly empty: boolean;
  readonly readTime = Timestamp.now();
  constructor(readonly query: Query<T>, readonly docs: QueryDocumentSnapshot<T>[], private readonly changes?: DocumentChange<T>[]) {
    this.size = docs.length; this.empty = !docs.length;
  }
  forEach(callback: (document: QueryDocumentSnapshot<T>) => void, thisArg?: unknown): void { this.docs.forEach(callback, thisArg); }
  docChanges(): DocumentChange<T>[] { return this.changes || this.docs.map((doc, newIndex) => ({ type: 'added', doc, oldIndex: -1, newIndex })); }
}

export class DocumentReference<T extends DocumentData = DocumentData> {
  readonly id: string;
  readonly parent: CollectionReference;
  constructor(readonly firestore: PostgresStore, readonly path: string) {
    validatePath(path, true); this.id = path.split('/').at(-1)!;
    this.parent = new CollectionReference(firestore, path.split('/').slice(0, -1).join('/'));
  }
  collection(path: string): CollectionReference { return this.firestore.collection(`${this.path}/${path}`); }
  get(): Promise<DocumentSnapshot<T>> { return this.firestore.readDocument(this); }
  set(data: T | DocumentData, options?: SetOptions): Promise<WriteResult> { return this.firestore.write({ kind: 'set', ref: this, data, options }); }
  create(data: T | DocumentData): Promise<WriteResult> { return this.firestore.write({ kind: 'create', ref: this, data }); }
  update(data: UpdateData<T>, precondition?: Precondition): Promise<WriteResult> { return this.firestore.write({ kind: 'update', ref: this, data, precondition }); }
  delete(precondition?: Precondition): Promise<WriteResult> { return this.firestore.write({ kind: 'delete', ref: this, precondition }); }
  isEqual(other: DocumentReference): boolean { return other instanceof DocumentReference && other.firestore === this.firestore && other.path === this.path; }
  listCollections(): Promise<CollectionReference[]> { return this.firestore.listCollections(this.path); }
  onSnapshot(next: (snapshot: DocumentSnapshot<T>) => void, error?: (error: Error) => void): () => void {
    return this.firestore.watch(async () => this.get(), next, error, snapshot => snapshot.version || 'missing');
  }
}

type WhereOperator = '==' | '!=' | '<' | '<=' | '>' | '>=' | 'in' | 'not-in' | 'array-contains' | 'array-contains-any';
interface Filter { field: string | FieldPath; operator: WhereOperator; value: unknown }
interface Order { field: string | FieldPath; direction: 'asc' | 'desc' }
interface QueryPlan { scope: string; group: boolean; filters: Filter[]; orders: Order[]; maximum?: number; after?: unknown[] }
const documentIdField = (field: string | FieldPath): boolean => fieldSegments(field).join('.') === '__name__';
const valueRank = (value: any): number => value === undefined ? -1 : value === null ? 0 : typeof value === 'boolean' ? 1
  : typeof value === 'number' ? 2 : asTimestamp(value) ? 3 : typeof value === 'string' ? 4 : Array.isArray(value) ? 5 : 6;
const compare = (left: any, right: any): number => {
  const delta = valueRank(left) - valueRank(right);
  if (delta) return Math.sign(delta);
  const leftTime = asTimestamp(left), rightTime = asTimestamp(right);
  if (leftTime && rightTime) return Math.sign(leftTime.seconds - rightTime.seconds) || Math.sign(leftTime.nanoseconds - rightTime.nanoseconds);
  if (left === right) return 0;
  if (Array.isArray(left)) {
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
      const difference = compare(left[index], right[index]); if (difference) return difference;
    }
    return Math.sign(left.length - right.length);
  }
  if (plainObject(left)) {
    const leftKeys = Object.keys(left).sort(), rightKeys = Object.keys(right).sort();
    for (let index = 0; index < Math.min(leftKeys.length, rightKeys.length); index++) {
      const difference = compare(leftKeys[index], rightKeys[index]) || compare(left[leftKeys[index]], right[rightKeys[index]]);
      if (difference) return difference;
    }
    return Math.sign(leftKeys.length - rightKeys.length);
  }
  return left < right ? -1 : 1;
};
const matches = (actual: unknown, filter: Filter): boolean => {
  if (actual === undefined) return false;
  switch (filter.operator) {
    case '==': return equal(actual, filter.value);
    case '!=': return filter.value !== null && actual !== null && !equal(actual, filter.value);
    case '<': return valueRank(actual) === valueRank(filter.value) && compare(actual, filter.value) < 0;
    case '<=': return valueRank(actual) === valueRank(filter.value) && compare(actual, filter.value) <= 0;
    case '>': return valueRank(actual) === valueRank(filter.value) && compare(actual, filter.value) > 0;
    case '>=': return valueRank(actual) === valueRank(filter.value) && compare(actual, filter.value) >= 0;
    case 'in': return (filter.value as unknown[]).some(value => equal(actual, value));
    case 'not-in': return actual !== null && !(filter.value as unknown[]).includes(null) && !(filter.value as unknown[]).some(value => equal(actual, value));
    case 'array-contains': return Array.isArray(actual) && actual.some(value => equal(value, filter.value));
    case 'array-contains-any': return Array.isArray(actual) && actual.some(value => (filter.value as unknown[]).some(candidate => equal(value, candidate)));
  }
};

export class Query<T extends DocumentData = DocumentData> {
  constructor(readonly firestore: PostgresStore, readonly plan: QueryPlan) {}
  where(field: string | FieldPath, operator: string, value: unknown): Query<T> {
    fieldSegments(field);
    if (!['==', '!=', '<', '<=', '>', '>=', 'in', 'not-in', 'array-contains', 'array-contains-any'].includes(operator)) throw new Error('Unsupported query operator.');
    if (['in', 'not-in', 'array-contains-any'].includes(operator) && (!Array.isArray(value) || !value.length || value.length > 30)) throw new Error('Invalid query comparison list.');
    if (value === undefined) throw new Error('Undefined query value.');
    if (!documentIdField(field)) encodeValue(value);
    return new Query(this.firestore, { ...this.plan, filters: [...this.plan.filters, { field, operator: operator as WhereOperator, value }] });
  }
  orderBy(field: string | FieldPath, direction: 'asc' | 'desc' = 'asc'): Query<T> {
    fieldSegments(field);
    if (direction !== 'asc' && direction !== 'desc') throw new Error('Unsupported query order.');
    return new Query(this.firestore, { ...this.plan, orders: [...this.plan.orders, { field, direction }] });
  }
  limit(maximum: number): Query<T> {
    if (!Number.isInteger(maximum) || maximum < 1 || maximum > MAX_QUERY_DOCUMENTS) throw new Error('Invalid query limit.');
    return new Query(this.firestore, { ...this.plan, maximum });
  }
  startAfter(...after: unknown[]): Query<T> {
    if (!after.length) throw new Error('Cursor cannot be empty.');
    if (!(after[0] instanceof DocumentSnapshot) && after.length > (this.plan.orders.length || 1)) throw new Error('Too many cursor values.');
    return new Query(this.firestore, { ...this.plan, after });
  }
  get(): Promise<QuerySnapshot<T>> { return this.firestore.readQuery(this); }
  count(): { get: () => Promise<{ data: () => { count: number } }> } {
    return { get: async () => { const snapshot = await this.get(); return { data: () => ({ count: snapshot.size }) }; } };
  }
  onSnapshot(next: (snapshot: QuerySnapshot<T>) => void, error?: (error: Error) => void): () => void {
    let previous: QuerySnapshot<T> | undefined;
    return this.firestore.watch(async () => this.get(), snapshot => {
      const before = previous?.docs || [];
      const changes: DocumentChange<T>[] = [];
      for (let oldIndex = 0; oldIndex < before.length; oldIndex++) {
        if (!snapshot.docs.some(doc => doc.ref.path === before[oldIndex].ref.path)) changes.push({ type: 'removed', doc: before[oldIndex], oldIndex, newIndex: -1 });
      }
      snapshot.docs.forEach((doc, newIndex) => {
        const oldIndex = before.findIndex(item => item.ref.path === doc.ref.path);
        if (oldIndex < 0 || before[oldIndex].version !== doc.version) changes.push({ type: oldIndex < 0 ? 'added' : 'modified', doc, oldIndex, newIndex });
      });
      previous = snapshot;
      next(new QuerySnapshot(this, snapshot.docs, changes));
    }, error, snapshot => snapshot.docs.map(doc => `${doc.ref.path}:${doc.version}`).join('|'));
  }
}

export class CollectionReference<T extends DocumentData = DocumentData> extends Query<T> {
  readonly id: string;
  constructor(firestore: PostgresStore, readonly path: string) {
    validatePath(path, false); super(firestore, { scope: path, group: false, filters: [], orders: [] });
    this.id = path.split('/').at(-1)!;
  }
  get parent(): DocumentReference | null {
    const parts = this.path.split('/').slice(0, -1); return parts.length ? this.firestore.doc(parts.join('/')) : null;
  }
  doc(path = autoId()): DocumentReference<T> { return new DocumentReference<T>(this.firestore, `${this.path}/${path}`); }
  async add(data: T): Promise<DocumentReference<T>> { const ref = this.doc(); await ref.create(data); return ref; }
  async listDocuments(): Promise<DocumentReference<T>[]> { return (await this.get()).docs.map(doc => doc.ref); }
}

interface SetOptions { merge?: boolean }
interface Precondition { exists?: boolean; lastUpdateTime?: Timestamp }
interface Write { kind: 'set' | 'update' | 'create' | 'delete'; ref: DocumentReference; data?: DocumentData; options?: SetOptions; precondition?: Precondition }
export interface WriteResult { writeTime: Timestamp }

export class Transaction {
  private readonly writes: Write[] = [];
  private closed = false;
  constructor(readonly firestore: PostgresStore, readonly client: PoolClient) {}
  get<T extends DocumentData>(ref: DocumentReference<T>): Promise<DocumentSnapshot<T>>;
  get<T extends DocumentData>(query: Query<T>): Promise<QuerySnapshot<T>>;
  get<T extends DocumentData>(target: DocumentReference<T> | Query<T>): Promise<DocumentSnapshot<T> | QuerySnapshot<T>> {
    this.assertOpen();
    if (this.writes.length) throw new Error('Transaction reads must precede writes.');
    return target instanceof DocumentReference ? this.firestore.readDocument(target, this.client) : this.firestore.readQuery(target, this.client);
  }
  async getAll<T extends DocumentData>(...refs: DocumentReference<T>[]): Promise<DocumentSnapshot<T>[]> { return Promise.all(refs.map(ref => this.get(ref))); }
  set(ref: DocumentReference, data: DocumentData, options?: SetOptions): this { return this.enqueue({ kind: 'set', ref, data, options }); }
  update(ref: DocumentReference, data: DocumentData, precondition?: Precondition): this { return this.enqueue({ kind: 'update', ref, data, precondition }); }
  create(ref: DocumentReference, data: DocumentData): this { return this.enqueue({ kind: 'create', ref, data }); }
  delete(ref: DocumentReference, precondition?: Precondition): this { return this.enqueue({ kind: 'delete', ref, precondition }); }
  private assertOpen(): void { if (this.closed) throw new Error('Transaction is already complete.'); }
  private enqueue(write: Write): this {
    this.assertOpen(); this.firestore.assertReference(write.ref);
    if (this.writes.length >= 500) throw new Error('A transaction cannot exceed 500 writes.');
    this.writes.push(write); return this;
  }
  async flush(): Promise<WriteResult[]> {
    this.assertOpen(); this.closed = true;
    const now = Timestamp.now();
    const result: WriteResult[] = [];
    for (const write of this.writes) result.push(await this.firestore.applyWrite(write, this.client, now));
    return result;
  }
}

export class WriteBatch {
  private readonly writes: Write[] = [];
  private committed = false;
  constructor(readonly firestore: PostgresStore) {}
  private enqueue(write: Write): this {
    if (this.committed || this.writes.length >= 500) throw new Error('Invalid or completed write batch.');
    this.firestore.assertReference(write.ref); this.writes.push(write); return this;
  }
  set(ref: DocumentReference, data: DocumentData, options?: SetOptions): this { return this.enqueue({ kind: 'set', ref, data, options }); }
  update(ref: DocumentReference, data: DocumentData, precondition?: Precondition): this { return this.enqueue({ kind: 'update', ref, data, precondition }); }
  create(ref: DocumentReference, data: DocumentData): this { return this.enqueue({ kind: 'create', ref, data }); }
  delete(ref: DocumentReference, precondition?: Precondition): this { return this.enqueue({ kind: 'delete', ref, precondition }); }
  async commit(): Promise<WriteResult[]> {
    if (this.committed) throw new Error('Write batch already committed.');
    this.committed = true;
    return this.firestore.mutate(async client => {
      const now = Timestamp.now(), result: WriteResult[] = [];
      for (const write of this.writes) result.push(await this.firestore.applyWrite(write, client, now));
      return result;
    });
  }
}

export class PostgresStore {
  readonly pool: Pool;
  private initialization?: Promise<void>;
  private terminated = false;
  private readonly watchers = new Set<() => void>();
  private readonly watchStops = new Set<() => void>();
  constructor(databaseUrl: string, options: PoolConfig = {}) {
    if (!databaseUrl) throw new Error('DATABASE_URL is required for the HAEVN database.');
    this.pool = new Pool({ connectionString: databaseUrl, max: 8, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000, ...options });
    // pg emits idle-client errors outside a request; never crash without context.
    this.pool.on('error', error => console.error('HAEVN database idle connection failed.', { code: (error as NodeJS.ErrnoException).code }));
  }
  settings(options: { ignoreUndefinedProperties?: boolean }): void {
    if (Object.keys(options).some(key => key !== 'ignoreUndefinedProperties') || options.ignoreUndefinedProperties === false) throw new Error('Unsupported database settings.');
  }
  initialize(): Promise<void> {
    if (this.terminated) return Promise.reject(new Error('Database is closed.'));
    if (!this.initialization) {
      this.initialization = (async () => {
        const client = await this.pool.connect();
        let locked = false, broken = false;
        try {
          await client.query("SET statement_timeout = '30s'");
          await client.query('SELECT pg_advisory_lock($1)', [DOCUMENT_WRITE_LOCK]); locked = true;
          await client.query('BEGIN');
          await client.query(POSTGRES_DOCUMENT_SCHEMA);
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK').catch(() => { broken = true; });
          throw error;
        } finally {
          if (locked) await client.query('SELECT pg_advisory_unlock($1)', [DOCUMENT_WRITE_LOCK]).catch(() => { broken = true; });
          if (!broken) await client.query('RESET statement_timeout').catch(() => { broken = true; });
          client.release(broken);
        }
      })().catch(error => { this.initialization = undefined; throw error; });
    }
    return this.initialization;
  }
  doc(path: string): DocumentReference { return new DocumentReference(this, path); }
  collection(path: string): CollectionReference { return new CollectionReference(this, path); }
  collectionGroup(collectionId: string): Query {
    if (!collectionId || collectionId.includes('/')) throw new Error('Invalid collection group.');
    return new Query(this, { scope: collectionId, group: true, filters: [], orders: [] });
  }
  batch(): WriteBatch { return new WriteBatch(this); }
  async getAll(...refs: DocumentReference[]): Promise<DocumentSnapshot[]> { return this.read(client => Promise.all(refs.map(ref => this.readDocument(ref, client)))); }
  assertReference(ref: DocumentReference): void { if (!(ref instanceof DocumentReference) || ref.firestore !== this) throw new Error('Reference belongs to another database.'); }
  private async read<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    await this.initialize();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query("SET LOCAL statement_timeout = '15s'");
      const result = await work(client); await client.query('COMMIT'); return result;
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; }
    finally { client.release(); }
  }
  async readDocument<T extends DocumentData>(ref: DocumentReference<T>, client?: PoolClient): Promise<DocumentSnapshot<T>> {
    this.assertReference(ref);
    if (!client) return this.read(connection => this.readDocument(ref, connection));
    const result = await client.query<Row>(`SELECT ${rowColumns} FROM haevn_documents WHERE path = $1`, [ref.path]);
    return new DocumentSnapshot(ref, result.rows[0]);
  }
  async readQuery<T extends DocumentData>(query: Query<T>, client?: PoolClient): Promise<QuerySnapshot<T>> {
    if (query.firestore !== this) throw new Error('Query belongs to another database.');
    if (!client) return this.read(connection => this.readQuery(query, connection));
    const { plan } = query;
    const parameters: unknown[] = [plan.scope];
    const predicates = [plan.group ? 'collection_id = $1' : 'parent_path = $1'];
    // Apply equality predicates in PostgreSQL before the bounded in-memory sort.
    for (const filter of plan.filters) {
      if (documentIdField(filter.field) || !['==', 'in', 'array-contains'].includes(filter.operator)) continue;
      parameters.push(fieldSegments(filter.field)); const expression = `(data #> $${parameters.length}::text[])`;
      if (filter.operator === 'in') {
        const alternatives = (filter.value as unknown[]).map(value => { parameters.push(JSON.stringify(encodeValue(value))); return `${expression} = $${parameters.length}::jsonb`; });
        predicates.push(`(${alternatives.join(' OR ')})`);
      } else {
        parameters.push(JSON.stringify(encodeValue(filter.operator === 'array-contains' ? [filter.value] : filter.value)));
        predicates.push(`${expression} ${filter.operator === 'array-contains' ? '@>' : '='} $${parameters.length}::jsonb`);
      }
    }
    const where = predicates.join(' AND ');
    // The same repeatable-read transaction protects the size check from races.
    const size = await client.query<{ total: string; bytes: string }>(`SELECT count(*)::text AS total, coalesce(sum(octet_length(data::text)), 0)::text AS bytes FROM haevn_documents WHERE ${where}`, parameters);
    if (Number(size.rows[0].total) > MAX_QUERY_DOCUMENTS || Number(size.rows[0].bytes) > MAX_QUERY_BYTES) throw storeError('resource-exhausted', 'Document query exceeds its safe processing limit.');
    const result = await client.query<Row>(`SELECT ${rowColumns} FROM haevn_documents WHERE ${where} ORDER BY path COLLATE "C"`, parameters);
    let docs = result.rows.map(row => new QueryDocumentSnapshot(new DocumentReference<T>(this, row.path), row));
    const valueFor = (doc: DocumentSnapshot, field: string | FieldPath): any => documentIdField(field) ? doc.ref.path : doc.get(field);
    const normalizeId = (value: unknown): unknown => value instanceof DocumentReference ? value.path
      : typeof value === 'string' && !plan.group && !value.includes('/') ? `${plan.scope}/${value}` : value;
    docs = docs.filter(doc => plan.filters.every(filter => matches(valueFor(doc, filter.field), documentIdField(filter.field)
      ? { ...filter, value: Array.isArray(filter.value) ? filter.value.map(normalizeId) : normalizeId(filter.value) } : filter)));
    const orders: Order[] = [...plan.orders];
    // Match implicit inequality ordering, then use full document paths for ties.
    if (!orders.length) {
      const inequality = plan.filters.find(filter => ['<', '<=', '>', '>=', '!=', 'not-in'].includes(filter.operator));
      if (inequality) orders.push({ field: inequality.field, direction: 'asc' });
    }
    if (!orders.some(order => documentIdField(order.field))) orders.push({ field: FieldPath.documentId(), direction: orders.at(-1)?.direction || 'asc' });
    docs = docs.filter(doc => orders.every(order => valueFor(doc, order.field) !== undefined));
    const compareValues = (left: unknown[], right: unknown[]): number => {
      for (let index = 0; index < right.length; index++) {
        const difference = compare(left[index], right[index]) * (orders[index].direction === 'asc' ? 1 : -1);
        if (difference) return difference;
      }
      return 0;
    };
    docs.sort((left, right) => compareValues(orders.map(order => valueFor(left, order.field)), orders.map(order => valueFor(right, order.field))));
    if (plan.after) {
      const cursor = plan.after[0] instanceof DocumentSnapshot ? orders.map(order => valueFor(plan.after![0] as DocumentSnapshot, order.field))
        : plan.after.map((value, index) => documentIdField(orders[index].field) ? normalizeId(value) : value);
      if (cursor.some(value => value === undefined)) throw new Error('Cursor lacks an ordered field.');
      docs = docs.filter(doc => compareValues(orders.map(order => valueFor(doc, order.field)), cursor) > 0);
    }
    if (plan.maximum) docs = docs.slice(0, plan.maximum);
    return new QuerySnapshot(query, docs);
  }
  async listCollections(parent = ''): Promise<CollectionReference[]> {
    if (parent) validatePath(parent, true);
    return this.read(async client => {
      const result = await client.query<{ parent_path: string }>('SELECT DISTINCT parent_path FROM haevn_documents WHERE parent_path = $1 OR starts_with(parent_path, $2) LIMIT 10001', [parent, parent ? `${parent}/` : '']);
      if (result.rows.length > MAX_QUERY_DOCUMENTS) throw new Error('Too many collections.');
      const base = parent ? parent.split('/').length : 0;
      return [...new Set(result.rows.map(row => row.parent_path.split('/').slice(0, base + 1).join('/')))].map(path => this.collection(path));
    });
  }
  async mutate<T>(work: (client: PoolClient) => Promise<T>, maxAttempts = 5): Promise<T> {
    await this.initialize();
    for (let attempt = 0; ; attempt++) {
      const client = await this.pool.connect();
      let locked = false, broken = false;
      try {
        // Acquire BEFORE BEGIN: waiting on an xact lock inside SERIALIZABLE can
        // establish a snapshot older than a committed membership revocation.
        await client.query("SET statement_timeout = '30s'");
        await client.query('SELECT pg_advisory_lock($1)', [DOCUMENT_WRITE_LOCK]); locked = true;
        await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
        await client.query("SET LOCAL idle_in_transaction_session_timeout = '30s'");
        const result = await work(client);
        await client.query('COMMIT');
        for (const notify of this.watchers) queueMicrotask(notify);
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => { broken = true; });
        const code = (error as { code?: string }).code;
        if (!['40001', '40P01'].includes(code || '') || attempt >= maxAttempts - 1) throw error;
      } finally {
        if (locked) await client.query('SELECT pg_advisory_unlock($1)', [DOCUMENT_WRITE_LOCK]).catch(() => { broken = true; });
        if (!broken) await client.query('RESET statement_timeout').catch(() => { broken = true; });
        client.release(broken);
      }
    }
  }
  async runTransaction<T>(work: (transaction: Transaction) => Promise<T>, options?: { maxAttempts?: number }): Promise<T> {
    const attempts = options?.maxAttempts ?? 5;
    if (!Number.isInteger(attempts) || attempts < 1 || attempts > 10) throw new Error('Invalid transaction retry count.');
    return this.mutate(async client => { const transaction = new Transaction(this, client); const result = await work(transaction); await transaction.flush(); return result; }, attempts);
  }
  write(write: Write): Promise<WriteResult> { return this.mutate(client => this.applyWrite(write, client, Timestamp.now())); }
  async applyWrite(write: Write, client: PoolClient, now: Timestamp): Promise<WriteResult> {
    this.assertReference(write.ref);
    if (write.options && Object.keys(write.options).some(key => key !== 'merge')) throw new Error('Unsupported set options.');
    if (write.precondition && Object.keys(write.precondition).some(key => !['exists', 'lastUpdateTime'].includes(key))) throw new Error('Unsupported write precondition.');
    const previous = await this.readDocument(write.ref, client);
    if (write.precondition?.exists !== undefined && write.precondition.exists !== previous.exists) throw storeError(9, 'Write existence precondition failed.');
    if (write.precondition?.lastUpdateTime && !previous.updateTime?.isEqual(write.precondition.lastUpdateTime)) throw storeError(9, 'Document changed since it was read.');
    if (write.kind === 'create' && previous.exists) throw storeError(6, 'Document already exists.');
    if (write.kind === 'delete') { await client.query('DELETE FROM haevn_documents WHERE path = $1', [write.ref.path]); return { writeTime: now }; }
    const data = applyDocumentWrite(previous.data(), write.data!, write.kind === 'update' ? 'update' : write.options?.merge ? 'merge' : 'set', now);
    const encoded = JSON.stringify(encodeValue(data));
    if (Buffer.byteLength(encoded) > MAX_DOCUMENT_BYTES) throw storeError('resource-exhausted', 'Document exceeds 1 MiB.');
    const result = await client.query<Row>(`INSERT INTO haevn_documents(path, parent_path, collection_id, data) VALUES ($1, $2, $3, $4::jsonb)
      ON CONFLICT(path) DO UPDATE SET data = EXCLUDED.data, updated_at = GREATEST(clock_timestamp(), haevn_documents.updated_at + interval '1 microsecond'), version = nextval('haevn_document_version') RETURNING ${rowColumns}`,
    [write.ref.path, write.ref.parent.path, write.ref.parent.id, encoded]);
    return { writeTime: timestampFromMicros(result.rows[0].updated_micros) };
  }
  watch<T>(read: () => Promise<T>, next: (snapshot: T) => void, error: ((error: Error) => void) | undefined, fingerprint: (snapshot: T) => string): () => void {
    let stopped = false, running = false, again = false, previous: string | undefined;
    const stop = () => { stopped = true; clearInterval(timer); this.watchers.delete(poll); this.watchStops.delete(stop); };
    const poll = async () => {
      if (stopped) return;
      if (running) { again = true; return; }
      running = true;
      try {
        const snapshot = await read(); const current = fingerprint(snapshot);
        if (!stopped && current !== previous) { previous = current; next(snapshot); }
      } catch (cause) {
        stop(); if (error) error(cause instanceof Error ? cause : new Error('Database listener failed.'));
        else console.error('HAEVN database listener failed.');
      } finally { running = false; if (again && !stopped) { again = false; queueMicrotask(poll); } }
    };
    const timer = setInterval(poll, 1000); timer.unref();
    this.watchers.add(poll); this.watchStops.add(stop); queueMicrotask(poll);
    return stop;
  }
  async terminate(): Promise<void> { this.terminated = true; for (const stop of this.watchStops) stop(); await this.pool.end(); }
}

export const createPostgresStore = (databaseUrl: string, options?: PoolConfig): PostgresStore => new PostgresStore(databaseUrl, options);
