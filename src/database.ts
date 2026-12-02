import { DatabaseSync, type SQLInputValue } from "node:sqlite";

let database: DatabaseSync;
let afterRollback: Array<() => void> | undefined;
let afterCommit: Array<() => void> | undefined;

export function openDatabase(file: string): DatabaseSync {
  database = new DatabaseSync(file);
  database.exec("PRAGMA busy_timeout = 5000");
  return database;
}

export function sql(): DatabaseSync {
  if (!database) throw new Error("Database has not been initialized");
  return database;
}

export function transaction<T>(work: () => T): T {
  if (afterCommit) return work();
  database.exec("BEGIN IMMEDIATE");
  afterCommit = [];
  afterRollback = [];
  let result: T;
  try {
    result = work();
    if (result instanceof Promise) throw new Error("Database transactions must be synchronous");
    database.exec("COMMIT");
  } catch (error) {
    afterCommit = undefined;
    if (database.isTransaction) database.exec("ROLLBACK");
    afterRollback.reverse().forEach((callback) => callback());
    afterRollback = undefined;
    throw error;
  }
  afterRollback = undefined;
  const callbacks = afterCommit;
  afterCommit = undefined;
  callbacks?.forEach((callback) => callback());
  return result;
}

export function onCommit(callback: () => void): void {
  if (afterCommit) afterCommit.push(callback);
  else callback();
}

type Key = string | number;
type Bind = SQLInputValue;
type Row = Record<string, Bind>;

// All identifiers come from the schema below or from typed application queries.
function identifier(name: string): string {
  if (!/^[a-z_][a-z_0-9]*$/i.test(name)) throw new Error("Invalid SQL identifier");
  return '"' + name + '"';
}

export class Table<K extends Key, T extends object> {
  private originals = new WeakMap<T, Row>();
  private json: Set<string>;
  private boolean: Set<string>;
  private optional: Set<string>;
  private externalKey: boolean;
  private columns?: string[];

  get fields(): string[] {
    return this.columns ??= sql().prepare(`PRAGMA table_info(${this.name})`).all()
      .map((column) => String(column.name));
  }

  constructor(
    readonly name: string,
    readonly key: string,
    readonly definition: string,
    { json = "", boolean = "", optional = "", externalKey = false }:
      { json?: string; boolean?: string; optional?: string; externalKey?: boolean } = {},
  ) {
    this.externalKey = externalKey;
    this.json = new Set(json.split(" "));
    this.boolean = new Set(boolean.split(" "));
    this.optional = new Set(optional.split(" "));
  }

  create(): void {
    sql().exec(`CREATE TABLE ${this.name} (${this.definition}) STRICT`);
  }

  private encode(value: T): Row {
    const row: Row = {};
    for (const field of this.fields) {
      if (field === this.key && this.externalKey) continue;
      const v = value[field as keyof T];
      if (v === undefined || v === null) {
        row[field] = null;
      } else if (this.json.has(field)) {
        const expectsArray =
          field !== "options" &&
          field !== "server_cookies" &&
          field !== "concurrency" &&
          field !== "default_ai" &&
          field !== "oauth_registration" &&
          field !== "social_oauth_apps";
        if (typeof v !== "object" || Array.isArray(v) !== expectsArray) {
          throw new Error(`Invalid structured field in ${this.name}: ${field}`);
        }
        row[field] = JSON.stringify(v);
      } else if (this.boolean.has(field)) {
        if (typeof v !== "boolean") throw new Error(`Invalid boolean in ${this.name}: ${field}`);
        row[field] = Number(v);
      } else {
        row[field] = v as Bind;
      }
    }
    return row;
  }

  private decode(row: Row): T {
    const value: Record<string, unknown> = {};
    for (const [field, v] of Object.entries(row)) {
      if (this.externalKey && field === this.key) continue;
      if (v === null && this.optional.has(field)) continue;
      if (this.json.has(field) && v !== null) value[field] = JSON.parse(String(v));
      else if (this.boolean.has(field)) value[field] = Boolean(v);
      else value[field] = v;
    }
    const record = value as T;
    this.originals.set(record, row);
    return record;
  }

  get(id: K): T | undefined {
    const row = sql().prepare(`SELECT * FROM ${this.name} WHERE ${this.key} = ?`).get(id);
    return row && this.decode(row);
  }

  has(id: K): boolean {
    return !!sql().prepare(`SELECT 1 FROM ${this.name} WHERE ${this.key} = ?`).get(id);
  }

  get size(): number {
    return Number(sql().prepare(`SELECT count(*) AS count FROM ${this.name}`).get()!.count);
  }

  entries(): Array<[K, T]> {
    return sql().prepare(`SELECT * FROM ${this.name} ORDER BY rowid`).all()
      .map((row) => [row[this.key] as K, this.decode(row)]);
  }

  values(): T[] {
    return this.entries().map(([, value]) => value);
  }

  where(field: keyof T & string, value: Bind): T[] {
    return sql().prepare(`SELECT * FROM ${this.name} WHERE ${identifier(field)} = ? ORDER BY rowid`).all(value)
      .map((row) => this.decode(row));
  }

  set(id: K, value: T): void {
    const row = this.encode(value);
    if (!this.externalKey && id !== row[this.key]) throw new Error(`Key mismatch in ${this.name}`);
    row[this.key] = id;
    const fields = Object.keys(row);
    const updates = fields.filter((f) => f !== this.key).map((f) => `${identifier(f)} = excluded.${identifier(f)}`);
    sql().prepare(`INSERT INTO ${this.name} (${fields.map(identifier)}) VALUES (${fields.map(() => "?")})
      ON CONFLICT (${this.key}) DO UPDATE SET ${updates.join(", ")}`).run(...Object.values(row));
    this.remember(value, row);
  }

  private remember(value: T, row: Row): void {
    const previous = this.originals.get(value);
    afterRollback?.push(() => {
      if (previous) this.originals.set(value, previous);
      else this.originals.delete(value);
    });
    this.originals.set(value, row);
  }

  // Workers can hold a row across awaits. Persist only the fields changed by this reader.
  update(value: T): void {
    const original = this.originals.get(value);
    if (!original) throw new Error(`Cannot update a detached ${this.name} record`);
    const row = this.encode(value);
    const fields = Object.keys(row).filter((f) => f !== this.key && row[f] !== original[f]);
    if (!fields.length) return;
    sql().prepare(`UPDATE ${this.name} SET ${fields.map((f) => identifier(f) + " = ?").join(", ")} WHERE ${this.key} = ?`)
      .run(...fields.map((f) => row[f]), original[this.key]);
    this.remember(value, { ...original, ...row });
  }

  delete(id: K): boolean {
    return Number(sql().prepare(`DELETE FROM ${this.name} WHERE ${this.key} = ?`).run(id).changes) > 0;
  }
}
