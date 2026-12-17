import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { closeDatabase } from "../src/db";
import { setUp, startTestServer, type TestServer } from "./helpers";
import { png } from "./pictures";

let server: TestServer;
let token: string;
let signIns = 0;
const json = async (res: Response) => (await res.json()) as any;
const signIn = async (username: string, password: string) =>
  (await server.request("/api/auth/sign-in/username", { method: "POST", json: { username, password }, ip: `203.0.113.${++signIns}` })).headers.get("set-auth-token")!;
const api = (path: string, init: Parameters<TestServer["request"]>[1] = {}) => server.request(`/api/admin/catalogue${path}`, { token, ...init });

beforeAll(async () => {
  server = await startTestServer();
  ({ token } = await setUp(server));
}, 60_000);
afterAll(async () => {
  await closeDatabase(server.services.db);
  rmSync(server.dataDir, { recursive: true, force: true });
});

test("only the server's admin may use the catalogue", async () => {
  expect((await server.request("/api/admin/catalogue/titles")).status).toBe(401);
  const invite = await json(await server.request("/api/auth/organization/invite-member", { method: "POST", token, json: { email: "kim@example.com", role: "admin" } }));
  await server.request("/api/auth/sign-up/email", { method: "POST", json: { email: "kim@example.com", password: "kims-password", name: "kim", username: "kim", invitationId: invite.id } });
  const kim = await signIn("kim", "kims-password");
  await server.request("/api/auth/organization/accept-invitation", { method: "POST", token: kim, json: { invitationId: invite.id } });
  // A household's admin isn't the server's.
  expect((await server.request("/api/admin/catalogue/titles", { token: kim })).status).toBe(403);
  expect((await api("/titles")).status).toBe(200);
});

test("import from TMDB, find it, change it (locking the field), and let it go again", async () => {
  const { id } = await json(await api("/import", { method: "POST", json: { source: "tmdb", kind: "movie", id: 10378 } }));
  const found = await json(await api("/titles?q=big%20buck"));
  expect(found.items.map((t: { id: string }) => t.id)).toEqual([id]);
  expect((await json(await api("/titles?q=tt1254207"))).total).toBe(1);
  const changed = await json(await api(`/titles/${id}`, { method: "PATCH", json: { title: "Big Buck Bunny (2008)", runtimeMin: 10 } }));
  expect(changed.title.title).toBe("Big Buck Bunny (2008)");
  expect(changed.locks.sort()).toEqual(["runtimeMin", "title"]);
  expect((await api(`/titles/${id}/locks/title`, { method: "DELETE" })).status).toBe(204);
  expect((await json(await api(`/titles/${id}`))).locks).toEqual(["runtimeMin"]);
  // A film's kind is TMDB's to say.
  expect((await api(`/titles/${id}`, { method: "PATCH", json: { kind: "show" } })).status).toBe(409);
  expect((await api(`/titles/${id}`, { method: "PATCH", json: { nonsense: 1 } })).status).toBe(400);
  expect((await api("/titles/not-an-id")).status).toBe(404);
});

test("a show not from TMDB has no TMDB seasons to group", async () => {
  const { id } = await json(await api("/titles", { method: "POST", json: { kind: "show", title: "Grouped By Hand" } }));
  expect(await json(await api(`/titles/${id}/season-grouping`))).toEqual({ grouping: null });
  expect((await api(`/titles/${id}/season-grouping`, { method: "PUT", json: { mode: "tmdb" } })).status).toBe(409);
  expect((await api(`/titles/${id}/season-grouping`, { method: "PUT", json: { mode: "sideways" } })).status).toBe(400);
  // Where TMDB's seasons are is the grouping's to say, not a link to take away.
  expect((await api(`/titles/${id}/links/tmdb_season/1:1`, { method: "DELETE" })).status).toBe(409);
});

test("a show made by hand, with a season, and a poster uploaded for it that anyone can load", async () => {
  const made = await api("/titles", { method: "POST", json: { kind: "show", title: "Only Here", isAnime: true, links: [{ provider: "anilist", externalId: "424242" }] } });
  expect(made.status).toBe(201);
  const { id } = await json(made);
  expect((await api(`/titles/${id}/seasons`, { method: "POST", json: { episodes: 4 } })).status).toBe(201);
  const detail = await json(await api(`/titles/${id}`));
  expect(detail.title.dataSource).toBe("manual");
  expect(detail.seasons).toMatchObject([{ seasonNumber: 1, episodes: 4 }]);
  expect(detail.storage).toBe("folder");
  // AniList hasn't got it; unlinked, there's nothing to refresh it from.
  const refreshed = await api(`/titles/${id}/refresh`, { method: "POST" });
  expect(refreshed.status).toBe(502);
  expect((await json(refreshed)).error).toContain("anilist:424242");
  expect((await api(`/titles/${id}/links/anilist/424242`, { method: "DELETE" })).status).toBe(204);
  expect((await api(`/titles/${id}/refresh`, { method: "POST" })).status).toBe(409);

  // A poster larger than the API's usual limit on a request.
  const big = new Uint8Array(2 * 1024 * 1024);
  big.set(png(2000, 3000));
  const uploaded = await api(`/titles/${id}/images?kind=poster`, { method: "POST", body: big, headers: { "Content-Type": "image/png" } });
  expect(uploaded.status).toBe(201);
  const image = await json(uploaded);
  expect((await api(`/titles/${id}/artwork/poster`, { method: "PUT", json: { imageId: image.id } })).status).toBe(204);
  const res = await server.request(`/api/images/${image.id}/w342`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("image/png");
  expect((await res.arrayBuffer()).byteLength).toBe(big.byteLength);
  expect(existsSync(join(server.dataDir, "images", "titles", id, "images", image.id, "original.png"))).toBe(true);
  expect((await json(await api("/titles?q=only%20here"))).items[0].posterUrl).toBe(`/api/images/${image.id}/w342`);

  // Not a picture; and anything else that large is still refused.
  expect((await api(`/titles/${id}/images?kind=poster`, { method: "POST", body: new TextEncoder().encode("<html>"), headers: { "Content-Type": "image/png" } })).status).toBe(400);
  expect((await api("/titles", { method: "POST", body: big, headers: { "Content-Type": "application/json" } })).status).toBe(413);
  expect((await server.request("/api/images/00000000-0000-7000-8000-000000000000/w342")).status).toBe(404);
});
