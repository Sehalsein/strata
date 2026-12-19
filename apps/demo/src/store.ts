/**
 * The little the demo remembers: a record per sign-in (whose it is, and what they did:
 * progress, My List, ratings) and one per TV sign-in code. Each goes away by itself.
 * In memory under Bun; on Cloudflare, a Durable Object per record (worker.ts).
 */
export type Fields = Record<string, unknown>;

export interface Store {
  /** Makes a record that lasts `seconds`. */
  create(id: string, fields: Fields, seconds: number): Promise<void>;
  /** The record, or null when there's none (any more). */
  read(id: string): Promise<Fields | null>;
  /** Sets one field, or takes it away (null). Fields are set one by one, so two requests at once can't undo each other. */
  set(id: string, field: string, value: unknown): Promise<void>;
  /** Takes the record away; whether there was one. Of two requests at once, only one is told there was. */
  remove(id: string): Promise<boolean>;
}

export class MemoryStore implements Store {
  private readonly records = new Map<string, { fields: Fields; until: number }>();

  async create(id: string, fields: Fields, seconds: number) {
    this.records.set(id, { fields: { ...fields }, until: Date.now() + seconds * 1000 });
  }

  async read(id: string) {
    const record = this.records.get(id);
    if (!record) return null;
    if (record.until > Date.now()) return { ...record.fields };
    this.records.delete(id);
    return null;
  }

  async set(id: string, field: string, value: unknown) {
    const fields = this.records.get(id)?.fields;
    if (!fields) return;
    if (value === null) delete fields[field];
    else fields[field] = value;
  }

  async remove(id: string) {
    return this.records.delete(id);
  }
}
