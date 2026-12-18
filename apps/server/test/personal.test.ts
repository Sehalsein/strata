import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { user, watchProgress as progressTable } from "../src/db/schema";
import { setUp, startTestServer, type TestServer } from "./helpers";

// Ratings, watch history and stats, and profile PINs: each person's own.
let server: TestServer;
let token: string;
const json = async (res: Response) => (await res.json()) as any;
let signIns = 0;
const signIn = async (username: string, password: string) =>
  (await server.request("/api/auth/sign-in/username", { method: "POST", json: { username, password }, ip: `203.0.113.${++signIns}` })).headers.get("set-auth-token")!;

beforeAll(async () => {
  server = await startTestServer();
  ({ token } = await setUp(server));
}, 60_000);

afterAll(() => server.services.shutdown());

describe("ratings", () => {
  test("a title's page carries this person's rating; it can be changed and taken away", async () => {
    const page = async () => json(await server.request("/api/titles/movie/10378", { token }));
    expect((await page()).myRating).toBeNull();
    const rate = (rating: string | null) => server.request("/api/ratings", { method: "PUT", token, json: { ref: "tmdb:movie:10378", rating } });
    expect((await rate("love")).status).toBe(200);
    expect((await page()).myRating).toBe("love");
    await rate("down");
    expect((await page()).myRating).toBe("down");
    await rate(null);
    expect((await page()).myRating).toBeNull();
    expect((await rate("meh")).status).toBe(400);
  });
});

describe("history and stats", () => {
  test("plays at the same moment aren't split across pages, so none is skipped", async () => {
    const { progress } = server.services;
    const userId = "history-ties";
    await server.services.db.insert(user).values({ id: userId, name: "ties", email: "ties@example.com", emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
    // Four films of the catalogue's own (made here, in this order: their ids sort the same way).
    const films: string[] = [];
    for (const n of [1, 2, 3, 4]) films.push(await server.services.catalogue.editor.create({ kind: "movie", title: `Tie ${n}` }));
    const [a, b, c, d] = films as [string, string, string, string];
    for (const titleId of [a, b, c]) await progress.record(userId, { titleId, episodeId: null }, 5_400_000, 5_500_000);
    await server.services.db.update(progressTable).set({ updatedAt: 2000 }).where(eq(progressTable.userId, userId));
    await progress.record(userId, { titleId: d, episodeId: null }, 5_400_000, 5_500_000);
    await server.services.db.update(progressTable).set({ updatedAt: 1000 }).where(and(eq(progressTable.userId, userId), eq(progressTable.titleId, d)));

    // A limit of 1 lands in the middle of the three at 2000: the page takes all three.
    const first = await progress.historyPage(userId, { limit: 1 });
    expect(first.rows.map((r) => r.titleId)).toEqual([a, b, c]);
    expect(first.full).toBe(true);
    const second = await progress.historyPage(userId, { before: first.rows.at(-1)!.updatedAt, limit: 1 });
    expect(second.rows.map((r) => r.titleId)).toEqual([d]);
    expect((await progress.historyPage(userId, { before: 1000, limit: 1 })).rows).toEqual([]);
  });


  test("what was watched, newest first, a page at a time, and the numbers", async () => {
    await server.request("/api/progress", { method: "POST", token, json: { ref: "tmdb:movie:10378", positionMs: 5_400_000, durationMs: 5_500_000 } });
    const history = await json(await server.request("/api/history?limit=10", { token }));
    expect(history.items).toEqual([expect.objectContaining({ ref: "tmdb:movie:10378", completed: true, watchedAt: expect.any(String) })]);
    // By catalogue id, for apps that read them.
    const bunny = (await server.services.catalogue.ids.linked("tmdb_movie", "10378"))!.titleId;
    const current = await json(await server.request("/api/history?limit=10", { token, headers: { "X-Strata-Refs": "2" } }));
    expect(current.items).toEqual([expect.objectContaining({ ref: bunny, completed: true })]);
    expect(history.next).toBeNull();
    // A page that ends exactly at the limit says where the next starts.
    const one = await json(await server.request("/api/history?limit=1", { token }));
    expect(one.next).toEqual(expect.any(Number));
    expect((await json(await server.request(`/api/history?before=${one.next}`, { token }))).items).toEqual([]);

    const stats = await json(await server.request("/api/stats", { token }));
    expect(stats.allTime).toMatchObject({ movies: 1, minutes: 92 });
    expect(stats.byMonth).toHaveLength(12);
    expect(stats.topShows).toEqual([]);
    expect(Array.isArray(stats.topGenres)).toBe(true);
  });
});

describe("profile PIN", () => {
  test("set, checked, changed only with the current one, locked after five wrong tries, removed by an admin", async () => {
    const invite = await json(await server.request("/api/auth/organization/invite-member", { method: "POST", token, json: { email: "kim@example.com", role: "member" } }));
    await server.request("/api/auth/sign-up/email", { method: "POST", json: { email: "kim@example.com", password: "kims-password", name: "kim", username: "kim", invitationId: invite.id } });
    const kim = await signIn("kim", "kims-password");
    await server.request("/api/auth/organization/accept-invitation", { method: "POST", token: kim, json: { invitationId: invite.id } });
    const me = async () => json(await server.request("/api/me", { token: kim }));
    expect((await me()).hasPin).toBe(false);
    // No PIN: any answer opens the profile.
    expect((await server.request("/api/me/pin/verify", { method: "POST", token: kim, json: { pin: "0000" } })).status).toBe(200);

    expect((await server.request("/api/me/pin", { method: "PUT", token: kim, json: { pin: "12a4" } })).status).toBe(400);
    expect((await server.request("/api/me/pin", { method: "PUT", token: kim, json: { pin: "1234" } })).status).toBe(200);
    expect((await me()).hasPin).toBe(true);
    expect(JSON.stringify(await me())).not.toContain("argon");

    const verify = (pin: string, t = kim) => server.request("/api/me/pin/verify", { method: "POST", token: t, json: { pin } });
    expect((await verify("1234")).status).toBe(200);
    expect((await verify("4321")).status).toBe(403);
    // Changing it takes the current one.
    expect((await server.request("/api/me/pin", { method: "PUT", token: kim, json: { pin: "5555" } })).status).toBe(403);
    expect((await server.request("/api/me/pin", { method: "PUT", token: kim, json: { pin: "5555", currentPin: "1234" } })).status).toBe(200);

    // Five wrong ones lock this device, even for the right one, but not another device.
    for (let i = 0; i < 4; i++) expect((await verify("0000")).status).toBe(403);
    expect((await verify("0000")).status).toBe(429);
    expect((await verify("5555")).status).toBe(429);
    const kimElsewhere = await signIn("kim", "kims-password");
    expect((await verify("5555", kimElsewhere)).status).toBe(200);
    // Guesses sent all at once are counted before they're checked: still only five get looked at.
    const kimThird = await signIn("kim", "kims-password");
    const burst = await Promise.all(["0001", "0002", "0003", "0004", "0005", "0006", "0007", "0008"].map((p) => verify(p, kimThird)));
    expect(burst.filter((r) => r.status === 403).length).toBe(4);
    expect(burst.filter((r) => r.status === 429).length).toBe(4);
    expect((await verify("5555", kimThird)).status).toBe(429);

    // The household's admin sees who has one and can remove it (never set it).
    const kimMember = (await json(await server.request("/api/auth/organization/list-members", { token }))).members.find((m: any) => m.user.name === "kim");
    expect((await json(await server.request("/api/household/members/pins", { token }))).memberIds).toEqual([kimMember.id]);
    expect((await server.request("/api/household/members/pins", { token: kim })).status).toBe(403);
    expect((await server.request(`/api/household/members/${kimMember.id}`, { method: "PATCH", token, json: { removePin: true } })).status).toBe(200);
    expect((await me()).hasPin).toBe(false);
    expect((await json(await server.request("/api/me/export", { token: kim }))).account.hasProfilePin).toBe(false);
  });
});
