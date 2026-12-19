import { sql } from "drizzle-orm";
import { rowsOf, type Db } from "./index";

/** Autovacuum's rule for analyzing a table again: this many rows changed, and this share of it. */
const CHANGED_ROWS = 50;
const CHANGED_SHARE = 0.1;

/**
 * Fresh planner statistics for the tables that changed enough since they were last analyzed,
 * as autovacuum would (the bundled database has none). Which tables they were: usually none,
 * and then this is one small read.
 */
export async function analyzeChanged(db: Db): Promise<string[]> {
  const changed = rowsOf<{ name: string }>(
    await db.execute(sql`
      SELECT s.relname AS name FROM pg_stat_user_tables s JOIN pg_class c ON c.oid = s.relid
      WHERE s.schemaname = current_schema() AND s.n_mod_since_analyze > ${sql.raw(`${CHANGED_ROWS} + ${CHANGED_SHARE}`)} * greatest(c.reltuples, 0)
      ORDER BY 1`),
  ).map((r) => r.name);
  if (changed.length) await db.execute(sql`ANALYZE ${sql.join(changed.map((name) => sql.identifier(name)), sql`, `)}`);
  return changed;
}
