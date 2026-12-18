import { expect, test } from "bun:test";
import { nextCronRun, nextScheduledRun } from "../src/cloudSchedule";

const at = (iso: string) => Date.parse(iso);

test("cron: every N minutes and once a day, in UTC", () => {
  expect(nextCronRun("*/15 * * * *", at("2026-10-31T19:07:00Z"))).toBe(at("2026-10-31T19:15:00Z"));
  expect(nextCronRun("*/15 * * * *", at("2026-10-31T19:15:00Z"))).toBe(at("2026-10-31T19:30:00Z"));
  expect(nextCronRun("17 4 * * *", at("2026-10-31T03:00:00Z"))).toBe(at("2026-10-31T04:17:00Z"));
  expect(nextCronRun("17 4 * * *", at("2026-10-31T19:00:00Z"))).toBe(at("2026-11-01T04:17:00Z"));
  // Every 6 hours: 00:41, 06:41, 12:41 and 18:41.
  expect(nextCronRun("41 */6 * * *", at("2026-10-31T06:41:00Z"))).toBe(at("2026-10-31T12:41:00Z"));
  expect(nextCronRun("41 */6 * * *", at("2026-10-31T06:40:00Z"))).toBe(at("2026-10-31T06:41:00Z"));
  expect(nextCronRun("41 */6 * * *", at("2026-10-31T19:00:00Z"))).toBe(at("2026-11-01T00:41:00Z"));
  expect(nextCronRun("41 */5 * * *", at("2026-10-31T21:00:00Z"))).toBe(at("2026-11-01T00:41:00Z"));
  // The daily jobs go with the 00:41 rails run.
  expect(nextScheduledRun("pruneCatalogCache", at("2026-10-31T19:00:00Z"))).toBe(at("2026-11-01T00:41:00Z"));
  expect(nextScheduledRun("scanLocal")).toBeUndefined();
});

test("the Worker's Cron Triggers are exactly the crons the job table uses", async () => {
  const { CRON_JOBS } = await import("../src/cloudSchedule");
  const raw = await Bun.file(new URL("../../../deploy/cloudflare/wrangler.jsonc", import.meta.url)).text();
  // JSONC: drop comments (none of its strings hold "//").
  const config = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1"));
  expect([...config.triggers.crons].sort()).toEqual(Object.keys(CRON_JOBS).sort());
});
