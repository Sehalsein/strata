import { DurableObject } from "cloudflare:workers";
import { createDemo, isSignIn } from "./app";
import { bucketFrom } from "./links";
import type { Fields, Store } from "./store";

interface Env {
  RECORDS: DurableObjectNamespace<DemoRecord>;
  REQUESTS: RateLimit;
  SIGN_INS: RateLimit;
  BUCKET_URL?: string;
  BUCKET_KEY_ID?: string;
  BUCKET_SECRET?: string;
}

/** One record of the store (store.ts), which empties itself when its time is up. */
export class DemoRecord extends DurableObject<Env> {
  async create(fields: Fields, seconds: number) {
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.put(fields);
    await this.ctx.storage.setAlarm(Date.now() + seconds * 1000);
  }

  async read(): Promise<Fields | null> {
    const fields = await this.ctx.storage.list();
    return fields.size ? Object.fromEntries(fields) : null;
  }

  async set(field: string, value: unknown) {
    if (value === null) await this.ctx.storage.delete(field);
    else await this.ctx.storage.put(field, value);
  }

  /** Whether there was anything. No other request gets in between: the object waits for its storage. */
  async clear(): Promise<boolean> {
    const had = (await this.ctx.storage.list({ limit: 1 })).size > 0;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    return had;
  }

  override async alarm() {
    await this.ctx.storage.deleteAll();
  }
}

const storeOf = (env: Env): Store => ({
  create: (id, fields, seconds) => env.RECORDS.getByName(id).create(fields, seconds),
  read: async (id) => (await env.RECORDS.getByName(id).read()) as Fields | null,
  set: (id, field, value) => env.RECORDS.getByName(id).set(field, value),
  remove: (id) => env.RECORDS.getByName(id).clear(),
});

let demo: ReturnType<typeof createDemo> | undefined;

export default {
  async fetch(request, env) {
    const key = request.headers.get("CF-Connecting-IP") ?? "unknown";
    const limits = isSignIn(request) ? [env.REQUESTS, env.SIGN_INS] : [env.REQUESTS];
    for (const limit of limits) {
      if (!(await limit.limit({ key })).success) {
        return Response.json({ error: "The demo server is busy with requests from your network. Try again in a minute." }, { status: 429, headers: { "Retry-After": "60" } });
      }
    }
    demo ??= createDemo({ store: storeOf(env), bucket: bucketFrom(env) });
    return demo.fetch(request);
  },
} satisfies ExportedHandler<Env>;
