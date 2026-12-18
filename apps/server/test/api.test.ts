import { newSetupCode } from "../src/setupCode";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { makeFixtures, noFfmpeg, startTestServer, type TestServer } from "./helpers";

let server: TestServer;
let token: string;
let media: string;
const json = async (res: Response) => (await res.json()) as any;

beforeAll(async () => {
  media = await makeFixtures();
  server = await startTestServer();
}, 60_000);

afterAll(() => server.services.shutdown());

describe("setup and auth", () => {
  // Each from its own address: sign-ins are rate-limited per client.
  let signIns = 0;
  const signIn = async (username: string, password: string) => {
    const res = await server.request("/api/auth/sign-in/username", { method: "POST", json: { username, password }, ip: `198.51.100.${++signIns}` });
    return { status: res.status, token: res.headers.get("set-auth-token") };
  };

  test("a server without Google keys, an HTTPS address or a fixed port offers only passwords", async () => {
    expect((await json(await server.request("/api/info"))).signIn).toEqual({ google: false, passkey: false, passkeyDomain: null, passkeyAddress: null, passwordReset: false, signUp: false, confirmEmail: false });
    expect((await server.request("/api/auth/sign-in/social", { method: "POST", json: { provider: "google" } })).status).not.toBe(200);
    expect((await server.request("/api/auth/passkey/generate-authenticate-options")).status).toBe(404);
  });

  test("info reports setup required", async () => {
    const info = await json(await server.request("/api/info"));
    expect(info).toMatchObject({ name: "strata", setupRequired: true, apiVersion: 1, mode: "home" });
  });

  test("protected routes need a token", async () => {
    expect((await server.request("/api/home")).status).toBe(401);
    expect((await server.request("/api/admin/status")).status).toBe(401);
  });

  test("first admin is created once, with their household", async () => {
    // Setup always needs the code from the server's log, even from this machine: a reverse
    // proxy on it (or a web page rebinding its domain to 127.0.0.1) would come from here too.
    const setupFrom = (headers: Record<string, string>) =>
      server.request("/api/setup/admin", { method: "POST", ip: "127.0.0.1", headers, json: { username: "evil", password: "evil-password" } });
    expect((await json(await server.request("/api/info", { ip: "127.0.0.1" }))).setupCodeRequired).toBe(true);
    expect((await setupFrom({})).status).toBe(403);
    expect((await setupFrom({ Host: "rebind.evil.example:8420" })).status).toBe(403);
    expect((await server.request("/api/setup/admin", { method: "POST", ip: "127.0.0.1", json: { setupCode: "AAAA-BBBB-CCCC", username: "evil", password: "evil-password" } })).status).toBe(403);
    // Strata.app gets one with the secret it gave the server; nobody else can ask.
    expect((await server.request("/api/launcher/setup-code", { method: "POST", ip: "127.0.0.1" })).status).toBe(404);
    const res = await server.request("/api/setup/admin", { method: "POST", ip: "127.0.0.1", headers: { Origin: "http://localhost:8420" }, json: { setupCode: await newSetupCode(server.services.db), username: "sehal", password: "correct-horse" } });
    expect(res.status).toBe(200);
    token = (await json(res)).token;
    const again = await server.request("/api/setup/admin", { method: "POST", ip: "127.0.0.1", json: { setupCode: await newSetupCode(server.services.db), username: "other", password: "another-pass" } });

    expect(again.status).toBe(409);
  });

  test("sign in by username; the account's only household opens by itself", async () => {
    expect((await signIn("sehal", "nope")).status).toBe(401);
    const ok = await signIn("sehal", "correct-horse");
    expect(ok.status).toBe(200);
    token = ok.token!;
    const me = await json(await server.request("/api/me", { token }));
    expect(me.user).toMatchObject({ username: "sehal", isServerAdmin: true });
    expect(me.household).toMatchObject({ name: "sehal's home", role: "owner" });
  });

  test("Apple's app-site-association file lists the apps only when they're set", async () => {
    expect((await server.request("/.well-known/apple-app-site-association")).status).toBe(404);
    process.env.STRATA_APPLE_APP_IDS = "ABCDE12345.com.sehalsein.strata";
    try {
      const res = await server.request("/.well-known/apple-app-site-association");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.json()).toEqual({ webcredentials: { apps: ["ABCDE12345.com.sehalsein.strata"] } });
    } finally {
      delete process.env.STRATA_APPLE_APP_IDS;
    }
  });

  test("people join a household by invitation only", async () => {
    // Nobody signs up without an invitation.
    const signUp = (email: string, username: string, invitationId?: string) =>
      server.request("/api/auth/sign-up/email", { method: "POST", json: { email, password: "bobs-password", name: username, username, invitationId } });
    expect((await signUp("bob@example.com", "bob")).status).toBe(403);
    const invited = await json(await server.request("/api/auth/organization/invite-member", { method: "POST", token, json: { email: "bob@example.com", role: "member" } }));
    expect(invited.id).toBeTruthy();
    // Whoever holds the link can see who it's for (the apps show it before there's an account).
    const shown = await json(await server.request(`/api/invitations/${invited.id}`));
    expect(shown).toMatchObject({ email: "bob@example.com", role: "member", household: "sehal's home", hasAccount: false });
    expect(shown.link).toStartWith("strata://invite?");
    expect(new URL(shown.link).searchParams.get("id")).toBe(invited.id);
    expect(shown.page).toEndWith(`/invite/${invited.id}`);
    expect((await server.request("/api/invitations/not-a-real-one")).status).toBe(404);
    // Knowing the email isn't enough: the invitation's id (from its link) is.
    expect((await signUp("bob@example.com", "bob")).status).toBe(403);
    expect((await signUp("bob@example.com", "bob", invited.id)).status).toBe(200);
    const bob = (await signIn("bob", "bobs-password")).token!;
    expect((await server.request("/api/auth/organization/accept-invitation", { method: "POST", token: bob, json: { invitationId: invited.id } })).status).toBe(200);
    const me = await json(await server.request("/api/me", { token: bob }));
    expect(me.household).toMatchObject({ role: "member" });
    // Used, it's gone.
    expect((await server.request(`/api/invitations/${invited.id}`)).status).toBe(404);
    // Members watch; they don't run the household.
    expect((await server.request("/api/home", { token: bob })).status).toBe(200);
    expect((await server.request("/api/admin/settings", { token: bob })).status).toBe(403);
    // Nothing in the back office answers them, or anyone signed out, not even a path no route has.
    for (const path of ["/api/admin/catalogue/titles", "/api/admin/logs", "/api/admin/update", "/api/admin/adoption", "/api/admin/no-such-page", "/api/admin"]) {
      expect((await server.request(path, { token: bob })).status).toBe(403);
      expect((await server.request(path)).status).toBe(401);
    }
    expect((await server.request("/api/admin/adoption/run", { method: "POST", token: bob })).status).toBe(403);
  });

  test("the back office moves tracking from before catalogue ids when asked, not on a timer", async () => {
    const none = { titles: 0, tmdbTitles: 0, rows: { progress: 0, myList: 0, ratings: 0, reminders: 0, hidden: 0, picks: 0, files: 0 } };
    expect(await json(await server.request("/api/admin/adoption", { token }))).toEqual(none);
    expect(await json(await server.request("/api/admin/adoption/run", { method: "POST", token }))).toEqual({ titles: 0, rows: 0, gone: 0, left: none });
    const jobs = (await json(await server.request("/api/admin/status", { token }))).jobs.map((j: { name: string }) => j.name);
    expect(jobs).not.toContain("adoptTracking");
  });

  test("a member's QR sign-in code signs a device in as them, once, to watch", async () => {
    const full = await json(await server.request("/api/auth/organization/get-full-organization", { token }));
    const bob = full.members.find((m: any) => m.user.email === "bob@example.com");
    const bobsPhone = (await signIn("bob", "bobs-password")).token!;
    const issued = await json(await server.request(`/api/household/members/${bob.id}/sign-in-code`, { method: "POST", token }));
    expect(issued.link).toStartWith("strata://sign-in?");
    const code = new URL(issued.link).searchParams.get("code")!;
    const verify = () => server.request(`/api/auth/magic-link/verify?token=${encodeURIComponent(code)}`);
    const signedIn = await json(await verify());
    const me = await json(await server.request("/api/me", { token: signedIn.token }));
    expect(me).toMatchObject({ viewerOnly: true, user: { username: "bob" }, household: { id: full.id } });
    // Once only.
    const again = await verify();
    expect(again.status).not.toBe(200);
    expect(again.headers.get("set-auth-token")).toBeNull();
    // Nobody asks for a code from outside; members can't show someone else's.
    expect((await server.request("/api/auth/sign-in/magic-link", { method: "POST", json: { email: "bob@example.com" } })).status).toBe(404);
    const admin = full.members.find((m: any) => m.user.id !== bob.user.id);
    expect((await server.request(`/api/household/members/${admin.id}/sign-in-code`, { method: "POST", token: signedIn.token })).status).toBe(403);
    // Bob's password and other sign-ins still work (Better Auth wipes both for an
    // account whose email isn't marked confirmed).
    expect((await server.request("/api/me", { token: bobsPhone })).status).toBe(200);
    expect((await signIn("bob", "bobs-password")).status).toBe(200);
  });

  test("the household's admins rename a member; members can't", async () => {
    const full = await json(await server.request("/api/auth/organization/get-full-organization", { token }));
    const bob = full.members.find((m: any) => m.user.email === "bob@example.com");
    const renamed = await json(await server.request(`/api/household/members/${bob.id}`, { method: "PATCH", token, json: { name: "Bobby" } }));
    expect(renamed.name).toBe("Bobby");
    const bobs = (await signIn("bob", "bobs-password")).token!;
    expect((await json(await server.request("/api/me", { token: bobs }))).user.name).toBe("Bobby");
    expect((await server.request(`/api/household/members/${bob.id}`, { method: "PATCH", token: bobs, json: { name: "Hacker" } })).status).toBe(403);
    await server.request(`/api/household/members/${bob.id}`, { method: "PATCH", token, json: { name: "bob" } });
  });

  test("profile pictures come from the server's own set, in groups", async () => {
    const { groups } = await json(await server.request("/api/avatars"));
    expect(groups.map((g: any) => g.title)).toEqual(["Animals", "Creatures", "Adventurers", "Moods", "Archetypes", "Snacks & Plants"]);
    const fox = groups[0].avatars.find((a: any) => a.id === "fox");
    expect(fox.url).toBe("/api/avatars/fox.png");
    const png = await server.request(fox.url);
    expect(png.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await png.arrayBuffer()).slice(1, 4)).toEqual(new Uint8Array([0x50, 0x4e, 0x47]));
    expect((await server.request("/api/avatars/nope.png")).status).toBe(404);

    const bobs = (await signIn("bob", "bobs-password")).token!;
    expect((await server.request("/api/auth/update-user", { method: "POST", token: bobs, json: { image: fox.url } })).status).toBe(200);
    expect((await json(await server.request("/api/me", { token: bobs }))).user.image).toBe(fox.url);
    expect((await server.request("/api/auth/update-user", { method: "POST", token: bobs, json: { image: "https://example.com/x.png" } })).status).toBe(400);
    expect((await server.request("/api/auth/update-user", { method: "POST", token: bobs, json: { image: null } })).status).toBe(200);
  });

  test("a household's provider keys are its own: never another's, nor the server's", async () => {
    const h = await server.household();
    process.env.TMDB_API_KEY = "from-the-server";
    await h.settingsStore.setSecret("omdbApiKey", null);
    expect(h.settingsStore.getSecret("omdbApiKey")).toBeUndefined();
    expect(h.settingsStore.getSecret("tmdbApiKey")).toBe("test-key");
    expect((await json(await server.request("/api/admin/settings", { token }))).secrets).toEqual({ tmdbApiKey: true, omdbApiKey: false, torboxApiKey: false });
    delete process.env.TMDB_API_KEY;
  });

  test("forgot password: an emailed link (Resend) sets a new one, only when email is set up", async () => {
    const ask = () => server.request("/api/auth/request-password-reset", { method: "POST", json: { email: "bob@example.com", redirectTo: "/reset-password" } });
    expect((await ask()).status).toBe(404);
    expect((await json(await server.request("/api/info"))).signIn.passwordReset).toBe(false);

    process.env.RESEND_API_KEY = "re_test";
    process.env.STRATA_EMAIL_FROM = "Strata <no-reply@example.com>";
    const realFetch = globalThis.fetch;
    const sent: any[] = [];
    globalThis.fetch = (async (input: any, init?: any) => {
      if (String(input).startsWith("https://api.resend.com/")) {
        sent.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ id: "email-1" }), { status: 200 });
      }
      return realFetch(input, init);
    }) as typeof fetch;
    try {
      expect((await json(await server.request("/api/info"))).signIn.passwordReset).toBe(true);
      expect((await ask()).status).toBe(200);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ to: ["bob@example.com"], subject: "Reset your Strata password" });
      const link = /https?:\/\/\S+reset-password\/(\w+)/.exec(sent[0].text)!;
      // The link checks the token, then opens the page that hands it to the app.
      const emailed = new URL(/https?:\/\/\S+reset-password\/\S+/.exec(sent[0].text)![0]);
      const opened = await server.request(emailed.pathname + emailed.search);
      expect(opened.status).toBe(302);
      expect(opened.headers.get("location")).toEndWith(`/reset-password?token=${link[1]}`);
      const reset = await server.request("/api/auth/reset-password", { method: "POST", json: { newPassword: "bobs-new-password", token: link[1] } });
      expect(reset.status).toBe(200);
      expect((await signIn("bob", "bobs-password")).status).toBe(401);
      expect((await signIn("bob", "bobs-new-password")).status).toBe(200);
      // Accounts without a real address get nothing (and nobody learns which exist).
      await server.request("/api/auth/request-password-reset", { method: "POST", json: { email: "nobody@users.strata", redirectTo: "/reset-password" } });
      expect(sent).toHaveLength(1);
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.RESEND_API_KEY;
      delete process.env.STRATA_EMAIL_FROM;
    }
    // Put Bob's password back for the tests after this one.
    const bobsToken = (await signIn("bob", "bobs-new-password")).token!;
    await server.request("/api/auth/change-password", { method: "POST", token: bobsToken, json: { currentPassword: "bobs-new-password", newPassword: "bobs-password" } });
  });

  test("an admin resets a member to a temporary password; they choose a new one before anything else", async () => {
    const full = await json(await server.request("/api/auth/organization/get-full-organization", { token }));
    const bob = full.members.find((m: any) => m.user.email === "bob@example.com");
    const owner = full.members.find((m: any) => m.user.email !== "bob@example.com" && m.role.includes("owner"));
    const bobsPhone = (await signIn("bob", "bobs-password")).token!;
    // A member can't reset the owner's (or anyone's).
    const refused = await server.request("/api/auth/admin/set-user-password", { method: "POST", token: bobsPhone, json: { userId: owner.userId, newPassword: "hijacked-password" } });
    expect(refused.status).toBe(403);
    // The owner sets a temporary one: every device of Bob's is signed out.
    const reset = await server.request("/api/auth/admin/set-user-password", { method: "POST", token, json: { userId: bob.userId, newPassword: "TEMP-2345-WXYZ" } });
    expect(reset.status).toBe(200);
    expect((await server.request("/api/me", { token: bobsPhone })).status).toBe(401);
    // Signed in with it, only /me answers until he picks a new password.
    const temp = (await signIn("bob", "TEMP-2345-WXYZ")).token!;
    expect((await json(await server.request("/api/me", { token: temp }))).mustChangePassword).toBe(true);
    const blocked = await server.request("/api/home", { token: temp });
    expect(blocked.status).toBe(403);
    expect((await json(blocked)).code).toBe("PASSWORD_CHANGE_REQUIRED");
    const changed = await server.request("/api/auth/change-password", { method: "POST", token: temp, json: { currentPassword: "TEMP-2345-WXYZ", newPassword: "bobs-password" } });
    expect(changed.status).toBe(200);
    const fresh = (await signIn("bob", "bobs-password")).token!;
    expect((await json(await server.request("/api/me", { token: fresh }))).mustChangePassword).toBe(false);
    expect((await server.request("/api/home", { token: fresh })).status).toBe(200);
  });

  test("a household's owner downloads a member's data and deletes their account; a member can't", async () => {
    const invite = await json(await server.request("/api/auth/organization/invite-member", { method: "POST", token, json: { email: "eve@example.com", role: "member" } }));
    await server.request("/api/auth/sign-up/email", { method: "POST", json: { email: "eve@example.com", password: "eves-password", name: "eve", username: "eve", invitationId: invite.id } });
    const eve = (await signIn("eve", "eves-password")).token!;
    await server.request("/api/auth/organization/accept-invitation", { method: "POST", token: eve, json: { invitationId: invite.id } });
    const full = await json(await server.request("/api/auth/organization/get-full-organization", { token }));
    const eveMember = full.members.find((m: any) => m.user.email === "eve@example.com");
    const owner = full.members.find((m: any) => m.role.includes("owner"));

    // Eve can't touch the owner's account.
    expect((await server.request(`/api/household/members/${owner.id}/export`, { token: eve })).status).toBe(403);
    expect((await server.request("/api/auth/admin/remove-user", { method: "POST", token: eve, json: { userId: owner.userId } })).status).toBe(403);

    const exported = await server.request(`/api/household/members/${eveMember.id}/export`, { token });
    expect(exported.status).toBe(200);
    expect(((await exported.json()) as any).account).toMatchObject({ username: "eve" });

    expect((await server.request("/api/auth/admin/remove-user", { method: "POST", token, json: { userId: eveMember.userId } })).status).toBe(200);
    expect((await server.request("/api/me", { token: eve })).status).toBe(401);
    expect((await signIn("eve", "eves-password")).status).toBe(401);
  });

  test("remind me: offered for titles still to come out, saved per person, and off again", async () => {
    const page = async () => json(await server.request("/api/titles/movie/990001", { token }));
    // Out long ago: nothing to remind of.
    expect((await json(await server.request("/api/titles/movie/10378", { token }))).remind).toBeNull();
    expect((await page()).remind).toEqual({ on: false, date: "2099-03-01", airsAt: null, label: "In cinemas" });
    expect((await server.request("/api/reminders", { method: "PUT", token, json: { ref: "tmdb:movie:990001", on: true } })).status).toBe(200);
    expect((await page()).remind.on).toBe(true);
    expect((await server.request("/api/reminders", { method: "PUT", token, json: { ref: "tmdb:movie:990001", on: false } })).status).toBe(200);
    expect((await page()).remind.on).toBe(false);
    expect((await server.request("/api/reminders", { method: "PUT", token, json: { on: true } })).status).toBe(400);
  });

  test("people can download everything kept about them, and delete their account", async () => {
    const invite = await json(await server.request("/api/auth/organization/invite-member", { method: "POST", token, json: { email: "dora@example.com", role: "member" } }));
    await server.request("/api/auth/sign-up/email", { method: "POST", json: { email: "dora@example.com", password: "doras-password", name: "dora", username: "dora", invitationId: invite.id } });
    const dora = (await signIn("dora", "doras-password")).token!;
    await server.request("/api/auth/organization/accept-invitation", { method: "POST", token: dora, json: { invitationId: invite.id } });
    await server.request("/api/watchlist", { method: "PUT", token: dora, json: { type: "movie", tmdbId: 10378, on: true } });
    await server.request("/api/reminders", { method: "PUT", token: dora, json: { ref: "tmdb:movie:990001", on: true } });

    const exported = await server.request("/api/me/export", { token: dora });
    expect(exported.headers.get("content-disposition")).toContain("strata-dora-data.json");
    const file = (await exported.json()) as any;
    expect(file.account).toMatchObject({ username: "dora", email: "dora@example.com" });
    // Titles by their catalogue id.
    const ids = (await server.household()).ids;
    expect(file.myList).toEqual([expect.objectContaining({ titleId: (await ids.linked("tmdb_movie", "10378"))!.titleId })]);
    expect(file.reminders).toEqual([expect.objectContaining({ titleId: (await ids.linked("tmdb_movie", "990001"))!.titleId })]);
    expect((await json(await server.request("/api/watchlist", { token: dora }))).items).toEqual([expect.objectContaining({ type: "movie", tmdbId: 10378 })]);
    expect(file.devices.length).toBeGreaterThan(0);
    expect(JSON.stringify(file)).not.toContain(dora);

    expect((await server.request("/api/auth/delete-user", { method: "POST", token: dora, json: { password: "wrong-password" } })).status).not.toBe(200);
    expect((await server.request("/api/auth/delete-user", { method: "POST", token: dora, json: { password: "doras-password" } })).status).toBe(200);
    expect((await server.request("/api/me", { token: dora })).status).toBe(401);
    expect((await signIn("dora", "doras-password")).status).toBe(401);
    // The server's only admin, who also owns a household with others in it, can't.
    const refused = await server.request("/api/auth/delete-user", { method: "POST", token, json: { password: "test-password" } });
    expect(refused.status).toBe(400);
  });

  test("households don't see each other's library", async () => {
    const mine = await server.services.households.get((await json(await server.request("/api/me", { token }))).household.id);
    await mine.library.upsert({ provider: "local", ref: "/m/Only.Mine.2020.mkv", name: "Only.Mine.2020.mkv", size: 1, parsed: { title: "Only Mine", kind: "movie" } as never });
    // The server admin opens a second household and invites its owner.
    const other = await json(await server.request("/api/auth/organization/create", { method: "POST", token, json: { name: "The Neighbours", slug: "neighbours" } }));
    await server.request("/api/auth/organization/set-active", { method: "POST", token, json: { organizationId: other.id } });
    const invite = await json(await server.request("/api/auth/organization/invite-member", { method: "POST", token, json: { email: "carol@example.com", role: "owner", organizationId: other.id } }));
    await server.request("/api/auth/sign-up/email", { method: "POST", json: { email: "carol@example.com", password: "carols-password", name: "carol", username: "carol", invitationId: invite.id } });
    const carol = (await signIn("carol", "carols-password")).token!;
    await server.request("/api/auth/organization/accept-invitation", { method: "POST", token: carol, json: { invitationId: invite.id } });
    await server.request("/api/auth/organization/set-active", { method: "POST", token: carol, json: { organizationId: other.id } });
    const files = async (t: string) => (await json(await server.request("/api/admin/files", { token: t }))).items.map((f: any) => f.name);
    expect(await files(carol)).toEqual([]);
    // Back to the first household for the rest of the suite.
    await server.request("/api/auth/organization/set-active", { method: "POST", token, json: { organizationId: mine.organizationId } });
    expect(await files(token)).toContain("Only.Mine.2020.mkv");
    await mine.library.markMissing("local", []);
  });

  test("a household's admin manages only people below them, and only in this household", async () => {
    const full = await json(await server.request("/api/auth/organization/get-full-organization", { token }));
    const bobMember = full.members.find((m: any) => m.user.name === "bob");
    const owner = full.members.find((m: any) => m.role.includes("owner"));
    // Carol owns the neighbours' household and joins this one too.
    const invite = await json(await server.request("/api/auth/organization/invite-member", { method: "POST", token, json: { email: "carol@example.com", role: "member" } }));
    // Carol has an account here already: the apps ask only for her password.
    expect((await json(await server.request(`/api/invitations/${invite.id}`))).hasAccount).toBe(true);
    const carol = (await signIn("carol", "carols-password")).token!;
    expect((await server.request("/api/auth/organization/accept-invitation", { method: "POST", token: carol, json: { invitationId: invite.id } })).status).toBe(200);
    const carolId = (await json(await server.request("/api/me", { token: carol }))).user.id;
    // As a member, Bob sees nobody's pending invitations.
    const bobAsMember = (await signIn("bob", "bobs-password")).token!;
    expect((await json(await server.request("/api/auth/organization/get-full-organization", { token: bobAsMember }))).invitations).toEqual([]);
    expect((await server.request("/api/auth/organization/update-member-role", { method: "POST", token, json: { memberId: bobMember.id, role: "admin" } })).status).toBe(200);
    const bob = (await signIn("bob", "bobs-password")).token!;
    // An admin, he still can't point the household at folders on the server's disk…
    expect((await server.request("/api/admin/settings", { method: "PATCH", token: bob, json: { mediaFolders: [{ path: "/etc", kind: "movies" }] } })).status).toBe(403);
    // …or sign the owner's own devices out.
    const ownersDevice = (await json(await server.request("/api/admin/devices", { token }))).items.find((d: any) => d.userId === owner.userId && !d.viewerOnly);
    expect((await server.request(`/api/admin/devices/${ownersDevice.id}`, { method: "DELETE", token: bob })).status).toBe(403);
    // No sign-in code for the owner above him…
    expect((await server.request(`/api/household/members/${owner.id}/sign-in-code`, { method: "POST", token: bob })).status).toBe(403);
    // …and Carol's account isn't this household's alone to reset.
    const reset = await server.request("/api/auth/admin/set-user-password", { method: "POST", token: bob, json: { userId: carolId, newPassword: "hijacked-password" } });
    expect(reset.status).toBe(403);
    expect((await signIn("carol", "carols-password")).status).toBe(200);
    // The server's admin still can.
    const carolMember = (await json(await server.request("/api/auth/organization/get-full-organization", { token }))).members.find((m: any) => m.userId === carolId);
    expect((await server.request(`/api/household/members/${carolMember.id}/sign-in-code`, { method: "POST", token })).status).toBe(200);
    await server.request("/api/auth/organization/update-member-role", { method: "POST", token, json: { memberId: bobMember.id, role: "member" } });
    await server.request("/api/auth/organization/remove-member", { method: "POST", token, json: { memberIdOrEmail: carolMember.id } });
  });

  test("a TV signs in by code once a signed-in phone approves it, and can only watch", async () => {
    const code = await json(await server.request("/api/auth/device/code", { method: "POST", json: { client_id: "strata-apple-tv" } }));
    expect(code.user_code).toBeTruthy();
    const poll = () => server.request("/api/auth/device/token", { method: "POST", json: { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: code.device_code, client_id: "strata-apple-tv" } });
    expect((await json(await poll())).error).toBe("authorization_pending");
    // Only known apps may ask for a code.
    expect((await server.request("/api/auth/device/code", { method: "POST", json: { client_id: "someone-else" } })).status).toBe(400);
    // The phone opens the code (signed in), then approves it.
    expect((await server.request(`/api/auth/device?user_code=${code.user_code}`, { token })).status).toBe(200);
    expect((await server.request("/api/auth/device/approve", { method: "POST", token, json: { userCode: code.user_code } })).status).toBe(200);
    await Bun.sleep(2_100); // the poll interval
    const tv = (await json(await poll())).access_token;
    expect(tv).toBeTruthy();
    const me = await json(await server.request("/api/me", { token: tv }));
    expect(me).toMatchObject({ viewerOnly: true, household: { role: "owner" } });
    expect((await server.request("/api/home", { token: tv })).status).toBe(200);
    expect((await server.request("/api/admin/settings", { token: tv })).status).toBe(403);
  });

  test("a kids' account hides and refuses titles above its limit", async () => {
    const { members } = await json(await server.request("/api/auth/organization/get-full-organization", { token }));
    const bobMember = members.find((m: any) => m.user.name === "bob");
    expect((await json(await server.request(`/api/household/members/${bobMember.id}`, { method: "PATCH", token, json: { isKids: true } })))).toMatchObject({ isKids: true, contentLimit: "kids" });
    const bob = (await signIn("bob", "bobs-password")).token!;
    const titles = async (t: string) => (await json(await server.request("/api/search?q=night", { token: t }))).items.map((i: any) => i.tmdbId);
    expect(await titles(bob)).toEqual([10378]); // R-rated horror is gone; unrated family animation stays
    expect((await server.request("/api/titles/movie/666", { token: bob })).status).toBe(403);
    expect((await server.request("/api/play", { method: "POST", token: bob, json: { mediaType: "movie", tmdbId: 666 } })).status).toBe(403);
    expect((await server.request("/api/titles/movie/10378", { token: bob })).status).toBe(200);
    // Nor named by a "Because you watched" row asked for by id (the title's catalogue id).
    const h0 = await server.household();
    const night = await h0.ids.tmdb(h0.tmdb, "movie", 666);
    const bunny = await h0.ids.tmdb(h0.tmdb, "movie", 10378);
    const because = (id: string, t: string) => server.request(`/api/rows/home/${encodeURIComponent(`because:movie:${id}`)}`, { token: t });
    expect((await because(night, bob)).status).toBe(403);
    expect((await because(bunny, bob)).status).toBe(200);
    expect((await because(night, token)).status).toBe(200);
    // Other spellings of the same title don't get past the check: they aren't rows at all.
    for (const id of [`because:movie:${night}:x`, `because:movie:${night.toUpperCase()}`, `because:movie: ${night}`, "because:movie:666", `because:movie:{${night}}`])
      expect((await server.request(`/api/rows/home/${encodeURIComponent(id)}`, { token: bob })).status).toBe(404);
    // Other accounts are unaffected.
    expect(await titles(token)).toEqual([666, 10378]);
    // Nor the files of those titles, by id.
    const h = await server.household();
    const file = await h.library.upsert({ provider: "local", ref: "/m/Night.mkv", name: "Night.mkv", size: 1, parsed: { title: "Night", kind: "movie" } as never });
    await h.library.setManualMatch(file.id, { id: await h.ids.tmdb(h.tmdb, "movie", 666), type: "movie" });
    expect((await server.request(`/api/files/${file.id}/link`, { method: "POST", token: bob })).status).toBe(403);
    expect((await server.request(`/api/files/${file.id}/content`, { token: bob })).status).toBe(404);
    expect((await server.request(`/api/files/${file.id}/probe`, { method: "POST", token: bob, json: { durationMs: 1, video: [], audio: [], subtitles: [] } })).status).not.toBe(200);
    expect((await server.request(`/api/files/${file.id}/link`, { method: "POST", token })).status).toBe(200);
    await h.library.markMissing("local", []);
  });

  test("launcher proof: only with the launch secret, only from loopback", async () => {
    const challenge = "ab".repeat(16);
    const ask = (ip?: string, headers: Record<string, string> = {}) =>
      server.request("/api/launcher/proof", { ip, headers: { "X-Strata-Challenge": challenge, ...headers } });
    // The test server wasn't started by Strata.app, so there's no secret: always 404.
    expect((await ask("127.0.0.1")).status).toBe(404);
    expect((await ask("192.168.2.40")).status).toBe(404);
  });

  test("home-network devices join without a password, as a member they pick, to watch", async () => {
    const info = async (init: { ip?: string; headers?: Record<string, string> }) => (await json(await server.request("/api/info", init))).localJoin;
    expect(await info({ ip: "192.168.2.40" })).toBe(true);
    expect(await info({ ip: "::ffff:10.0.0.7" })).toBe(true);
    expect(await info({ ip: "203.0.113.9" })).toBe(false);
    // Nor this machine itself: a reverse proxy on it makes everyone come from here, even
    // one that adds no forwarding header.
    expect(await info({ ip: "127.0.0.1", headers: { Host: "192.168.2.10:8420" } })).toBe(false);
    expect(await info({ ip: "::1", headers: { Host: "192.168.2.10:8420" } })).toBe(false);
    expect(await info({})).toBe(false);
    // Behind a proxy every client looks local, so proxied requests never qualify.
    expect(await info({ ip: "127.0.0.1", headers: { "X-Forwarded-For": "203.0.113.9" } })).toBe(false);
    // A web page (it sends Origin) or a DNS-rebound domain in Host can't join for someone.
    expect(await info({ ip: "192.168.2.40", headers: { Origin: "http://evil.example" } })).toBe(false);
    expect(await info({ ip: "192.168.2.40", headers: { Host: "rebind.evil.example:8420" } })).toBe(false);
    expect(await info({ ip: "192.168.2.40", headers: { Host: "strata.local:8420" } })).toBe(true);

    expect((await server.request("/api/join", { method: "POST", ip: "203.0.113.9", json: {} })).status).toBe(403);
    const choices = await json(await server.request("/api/join", { method: "POST", ip: "192.168.2.40", json: {} }));
    expect(choices.members.map((m: any) => m.name)).toEqual(["sehal", "bob"]);
    const bobId = choices.members.find((m: any) => m.name === "bob").id;
    const joined = await json(await server.request("/api/join", { method: "POST", ip: "192.168.2.40", json: { userId: bobId } }));
    const me = await json(await server.request("/api/me", { token: joined.token }));
    expect(me).toMatchObject({ viewerOnly: true, user: { username: "bob" } });
    expect((await server.request("/api/home", { token: joined.token })).status).toBe(200);
    // Someone outside the household can't be picked.
    expect((await server.request("/api/join", { method: "POST", ip: "192.168.2.40", json: { userId: "not-a-member" } })).status).toBe(404);
  });

  test("a device that joined without a password can't administer through Better Auth either", async () => {
    const choices = await json(await server.request("/api/join", { method: "POST", ip: "192.168.2.42", json: {} }));
    const adminId = choices.members.find((m: any) => m.name === "sehal").id;
    const joined = (await json(await server.request("/api/join", { method: "POST", ip: "192.168.2.42", json: { userId: adminId } }))).token;
    const call = (path: string, init: { method?: string; json?: unknown } = {}) => server.request(`/api/auth${path}`, { ...init, token: joined });
    // Watching and its own sign-in still work.
    expect((await server.request("/api/me", { token: joined })).status).toBe(200);
    expect((await call("/organization/list")).status).toBe(200);
    // The server admin's account, from a joined device: no admin plugin, no household changes,
    // no new way in.
    expect((await call("/admin/create-user", { method: "POST", json: { email: "x@example.com", password: "x-password-1", name: "x", role: "admin" } })).status).toBe(403);
    expect((await call("/admin/list-users")).status).toBe(403);
    expect((await call("/admin/set-role", { method: "POST", json: { userId: adminId, role: "admin" } })).status).toBe(403);
    expect((await call("/admin/impersonate-user", { method: "POST", json: { userId: adminId } })).status).toBe(403);
    expect((await call("/organization/invite-member", { method: "POST", json: { email: "x@example.com", role: "owner" } })).status).toBe(403);
    expect((await call("/link-social", { method: "POST", json: { provider: "google" } })).status).toBe(403);
    // Nor the account's other sessions, whose tokens would be full sign-ins.
    expect((await call("/list-sessions")).status).toBe(403);
    expect((await call("/revoke-session", { method: "POST", json: { token: "x" } })).status).toBe(403);
    // Nor the household's pending invitations (an invitation's id signs someone up into its role).
    await server.request("/api/auth/organization/invite-member", { method: "POST", token, json: { email: "pending@example.com", role: "admin" } });
    expect((await json(await call("/organization/get-full-organization"))).invitations).toEqual([]);
    expect((await call("/organization/list-invitations")).status).toBe(403);
    expect((await json(await server.request("/api/auth/organization/get-full-organization", { token }))).invitations.length).toBeGreaterThan(0);
    // The same account signed in with its password still can.
    expect((await server.request("/api/auth/admin/list-users", { token })).status).toBe(200);
  });

  test("the household's admins see every device, whose it is, and can sign it out", async () => {
    const choices = await json(await server.request("/api/join", { method: "POST", ip: "192.168.2.41", json: {} }));
    const bobId = choices.members.find((m: any) => m.name === "bob").id;
    const joined = await json(
      await server.request("/api/join", {
        method: "POST",
        ip: "192.168.2.41",
        json: { userId: bobId },
        headers: { "User-Agent": "Strata/1.0 (AppleTV; tvOS 26)", "X-Strata-Device-Name": "Living Room", "X-Strata-Device-Model": "AppleTV14,1" },
      }),
    );
    let devices = (await json(await server.request("/api/admin/devices", { token }))).items;
    let bobs = devices.find((d: any) => d.userId === bobId && d.userAgent?.includes("AppleTV"));
    expect(bobs).toMatchObject({
      userName: "bob",
      viewerOnly: true,
      isCurrent: false,
      ipAddress: "192.168.2.41",
      location: "Home network",
      deviceName: "Living Room",
      deviceModel: "AppleTV14,1",
    });
    // The device moves (a new address on the network): the list follows it.
    expect((await server.request("/api/me", { token: joined.token, ip: "192.168.2.77" })).status).toBe(200);
    devices = (await json(await server.request("/api/admin/devices", { token }))).items;
    bobs = devices.find((d: any) => d.id === bobs.id);
    expect(bobs).toMatchObject({ ipAddress: "192.168.2.77", location: "Home network", deviceName: "Living Room" });
    expect(devices.some((d: any) => d.isCurrent && d.userName === "sehal")).toBe(true);
    expect(devices.every((d: any) => d.token === undefined)).toBe(true);
    // Members don't see the household's devices.
    expect((await server.request("/api/admin/devices", { token: joined.token })).status).toBe(403);
    expect((await server.request(`/api/admin/devices/${bobs.id}`, { method: "DELETE", token })).status).toBe(200);
    expect((await server.request("/api/me", { token: joined.token })).status).toBe(401);
  });
});

describe("library", () => {
  test("movie detail lists trailers and extras, official trailers first", async () => {
    const movie = await json(await server.request("/api/titles/movie/10378", { token }));
    expect(movie.trailer.key).toBe("official");
    expect(movie.videos.map((v: any) => v.key)).toEqual(["official", "fan", "clip1"]);
    expect(movie.videos[0]).toMatchObject({ type: "Trailer", url: "https://www.youtube.com/watch?v=official", thumbnailUrl: "https://i.ytimg.com/vi/official/hqdefault.jpg" });
  });

  test("settings and folder scan", async () => {
    const res = await server.request("/api/admin/settings", {
      method: "PATCH",
      token,
      json: { mediaFolders: [{ path: join(media, "Movies"), kind: "movies" }, { path: join(media, "Shows"), kind: "shows" }] },
    });
    expect(res.status).toBe(200);
    await server.services.jobs.run("scanLocal");
    const files = (await json(await server.request("/api/admin/files", { token }))).items;
    expect(files).toHaveLength(3);
    expect(files.every((f: any) => f.matchStatus === "matched")).toBe(true);
  });

  test("home: catalog rails with library availability (Recently Added is the catalog's, not the library's)", async () => {
    const { shelves } = await json(await server.request("/api/home", { token }));
    const ids = shelves.map((s: any) => s.id);
    expect(ids).not.toContain("libraryMovies");
    expect(ids).not.toContain("libraryShows");
    const trending = shelves.find((s: any) => s.id === "trendingMovies");
    expect(trending.items[0].available).toEqual(["local"]);
  });

  test("catalog answers say how long the apps may keep them; errors and the rest don't", async () => {
    const cacheControl = async (path: string) => (await server.request(path, { token })).headers.get("cache-control");
    expect(await cacheControl("/api/genres/movie")).toBe("private, max-age=86400, stale-while-revalidate=604800");
    // Pages follow the household's layout: kept only briefly.
    expect(await cacheControl("/api/home/catalog")).toBe("private, max-age=600, stale-while-revalidate=604800");
    expect(await cacheControl("/api/home/profile")).toBe("no-store");
    // Kept answers carry an ETag; asking again with it, an unchanged one is a bodiless 304
    // that renews how long it may be kept. Answers that mustn't be kept have none.
    const first = await server.request("/api/genres/movie", { token });
    const tag = first.headers.get("etag")!;
    expect(tag).toMatch(/^W\/"[0-9a-f]{24}"$/);
    const again = await server.request("/api/genres/movie", { token, headers: { "If-None-Match": tag } });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");
    expect(again.headers.get("cache-control")).toContain("max-age=86400");
    expect((await server.request("/api/genres/movie", { token, headers: { "If-None-Match": 'W/"stale"' } })).status).toBe(200);
    expect((await server.request("/api/home/profile", { token })).headers.get("etag")).toBeNull();
    expect(await cacheControl("/api/home")).toBeNull();
    expect(await cacheControl("/api/genres/nope")).toBeNull();
    expect(await cacheControl("/api/me")).toBeNull();
  });

  test("genres: the list, and rails for one genre (trending, then new)", async () => {
    // Fetched into the catalogue as the page asks: there's no job for it.
    const genres = (await json(await server.request("/api/genres/movie", { token }))).items;
    expect(genres.some((g: any) => g.id === -1)).toBe(false); // anime has its own tab now
    expect(genres).toContainEqual({ id: 35, name: "Comedy" });
    const anime = await json(await server.request("/api/browse/movie/genre/-1", { token }));
    expect(anime.shelves[0].items[0]).toMatchObject({ tmdbId: 129, title: "Spirited Away" });
    const { shelves } = await json(await server.request("/api/browse/movie/genre/16", { token }));
    expect(shelves.map((s: any) => s.id)).toEqual(["trending", "new", "popular", "topRated"]);
    expect(shelves[1].items[0]).toMatchObject({ tmdbId: 10378, available: ["local"] });
    const comedy = await json(await server.request("/api/browse/movie/genre/35", { token }));
    expect(comedy.shelves).toEqual([]);
  });

  test("anime tab: its categories, and unknown ones are refused", async () => {
    const { items } = await json(await server.request("/api/anime/categories", { token }));
    expect(items).toContainEqual({ id: "isekai", name: "Isekai" });
    expect((await server.request("/api/anime?category=../x", { token })).status).toBe(400);
    expect((await server.request("/api/anime", { token })).status).toBe(200);
  });

  test("person page lists their work, deduplicated, by department", async () => {
    const person = await json(await server.request("/api/person/77", { token }));
    expect(person).toMatchObject({ name: "Sacha Goedegebure", knownFor: "Directing", biography: "Dutch animator." });
    // A director's page lists directing/writing/creating, not other crew jobs, each title once.
    expect(person.movies.map((m: any) => m.tmdbId)).toEqual([10378]);
    expect(person.movies[0].role).toBe("Director");
    expect(person.shows.map((s: any) => s.tmdbId)).toEqual([9001]);
  });

  test("season detail marks available episodes", async () => {
    const season = await json(await server.request("/api/titles/show/9001/seasons/1", { token }));
    expect(season.episodes.map((e: any) => e.available)).toEqual([["local"], ["local"]]);
  });
});

describe("playback", () => {
  test.skipIf(noFfmpeg)("mp4 + aac direct plays with byte ranges", async () => {
    const play = await json(await server.request("/api/play", { method: "POST", token, json: { mediaType: "episode", tmdbId: 9001, season: 1, episode: 1 } }));
    expect(play.mode).toBe("direct");
    expect(play.nextEpisode).toMatchObject({ season: 1, episode: 2, name: "Second", available: true });
    // The next episode's file gets probed in the background.
    const nextFile = (await json(await server.request("/api/sources?mediaType=episode&tmdbId=9001&season=1&episode=2", { token }))).items[0];
    // Sources carry the labels the apps show as they are.
    expect(nextFile).toMatchObject({ availability: "ready", originLabel: "Library", label: expect.any(String) });
    for (let i = 0; i < 50 && !(await (await server.household()).library.get(nextFile.fileId))?.probeJson; i++) await Bun.sleep(100);
    expect((await (await server.household()).library.get(nextFile.fileId))?.probeJson).toBeTruthy();
    const res = await server.request(play.url, { headers: { Range: "bytes=0-99" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toMatch(/^bytes 0-99\//);
    expect((await res.arrayBuffer()).byteLength).toBe(100);
  });

  test("Continue Watching: removing a title hides it until it's watched again (the kept rails follow each change)", async () => {
    const watch = (positionMs: number) => server.request("/api/progress", { method: "POST", token, json: { mediaType: "movie", tmdbId: 666, positionMs, durationMs: 3_600_000 } });
    const continuing = async () => ((await json(await server.request("/api/home/profile", { token }))).shelves.find((s: any) => s.id === "continue")?.items ?? []).map((c: any) => c.tmdbId);
    await watch(600_000);
    expect(await continuing()).toContain(666);
    expect((await server.request("/api/continue/movie/666", { method: "DELETE", token })).status).toBe(200);
    expect(await continuing()).not.toContain(666);
    await Bun.sleep(5);
    await watch(700_000); // watched again: back, with its progress
    expect(await continuing()).toContain(666);
    expect((await server.request("/api/continue/album/1", { method: "DELETE", token })).status).toBe(400);
    // Home in one answer still has them, after the hero.
    const ids = (await json(await server.request("/api/home", { token }))).shelves.map((s: any) => s.id);
    expect(ids.indexOf("continue")).toBeGreaterThan(-1);
    expect(ids.slice(0, ids.indexOf("continue")).every((id: string) => id === "featured")).toBe(true);
    const catalogIds = (await json(await server.request("/api/home/catalog", { token }))).shelves.map((s: any) => s.id);
    expect(catalogIds).not.toContain("continue");
  });

  test.skipIf(noFfmpeg)("mkv remuxes to HLS from the resume point", async () => {
    await server.request("/api/progress", { method: "POST", token, json: { mediaType: "movie", tmdbId: 10378, positionMs: 90_000, durationMs: 3_600_000 } });
    const play = await json(await server.request("/api/play", { method: "POST", token, json: { mediaType: "movie", tmdbId: 10378 } }));
    expect(play.mode).toBe("remux");
    // Resume is clamped to 10 s before the (30 s) file's end.
    expect(play.startOffsetMs).toBe(20_000);
    const playlist = await server.request(play.url);
    expect(playlist.status).toBe(200);
    const text = await playlist.text();
    expect(text).toContain("#EXT-X-MAP:URI=\"init.mp4\"");
    const segment = await server.request(play.url.replace("stream.m3u8", "seg00000.m4s"));
    expect(segment.status).toBe(200);
    expect((await segment.arrayBuffer()).byteLength).toBeGreaterThan(1000);
    expect((await server.request(`/api/play/${play.sessionId}`, { method: "DELETE", token })).status).toBe(200);
  }, 30_000);

  test.skipIf(noFfmpeg)("the copy someone played is remembered for them, on every device", async () => {
    const sources = await json(await server.request("/api/sources?mediaType=movie&tmdbId=10378", { token }));
    const id = sources.items[0].id;
    expect(sources.items[0].picked).toBeUndefined();
    const first = await json(await server.request("/api/play", { method: "POST", token, json: { mediaType: "movie", tmdbId: 10378, startMs: 0 } }));
    expect(first.remembered).toBe(false);
    await server.request(`/api/play/${first.sessionId}`, { method: "DELETE", token });

    expect((await server.request("/api/play/pick", { method: "POST", token, json: { mediaType: "movie", tmdbId: 10378, candidateId: id } })).status).toBe(200);
    // Choose Source marks it, and Play (with no copy named) goes back to it.
    const marked = await json(await server.request("/api/sources?mediaType=movie&tmdbId=10378", { token }));
    expect(marked.items.find((c: any) => c.id === id).picked).toBe(true);
    const again = await json(await server.request("/api/play", { method: "POST", token, json: { mediaType: "movie", tmdbId: 10378, startMs: 0 } }));
    expect(again.candidate.id).toBe(id);
    expect(again.remembered).toBe(true);
    await server.request(`/api/play/${again.sessionId}`, { method: "DELETE", token });
    // Naming a copy isn't a remembered play.
    const named = await json(await server.request("/api/play", { method: "POST", token, json: { mediaType: "movie", tmdbId: 10378, startMs: 0, candidateId: id } }));
    expect(named.remembered).toBe(false);
    await server.request(`/api/play/${named.sessionId}`, { method: "DELETE", token });
    // It's in the person's data, and a copy that isn't this title's is ignored.
    const data = await json(await server.request("/api/me/export", { token }));
    expect(data.copiesPlayed.map((p: any) => p.candidateId)).toEqual([id]);
    await server.request("/api/play/pick", { method: "POST", token, json: { mediaType: "movie", tmdbId: 10378, candidateId: "file:999999" } });
    expect((await json(await server.request("/api/me/export", { token }))).copiesPlayed.map((p: any) => p.candidateId)).toEqual([id]);

    // Forgotten (it stopped playing): Play is back to the server's choice.
    await server.request("/api/play/pick", { method: "POST", token, json: { mediaType: "movie", tmdbId: 10378, candidateId: null } });
    expect((await json(await server.request("/api/sources?mediaType=movie&tmdbId=10378", { token }))).items[0].picked).toBeUndefined();
    const after = await json(await server.request("/api/play", { method: "POST", token, json: { mediaType: "movie", tmdbId: 10378, startMs: 0 } }));
    expect(after.remembered).toBe(false);
    await server.request(`/api/play/${after.sessionId}`, { method: "DELETE", token });
  }, 30_000);

  test.skipIf(noFfmpeg)("embedded and sidecar subtitles are served as WebVTT", async () => {
    const play = await json(await server.request("/api/play", { method: "POST", token, json: { mediaType: "movie", tmdbId: 10378, startMs: 0 } }));
    const tracks = play.subtitleTracks;
    expect(tracks.map((t: any) => [t.external, t.language, t.forced])).toEqual([
      [false, "eng", false],
      [true, "en", true],
    ]);
    const embedded = await server.request(tracks[0].url);
    expect(embedded.status).toBe(200);
    expect(embedded.headers.get("content-type")).toContain("text/vtt");
    const text = await embedded.text();
    expect(text).toStartWith("WEBVTT");
    expect(text).toContain("Hello from Strata");
    expect(await (await server.request(tracks[1].url)).text()).toContain("Forced sidecar");
    server.services.sessions.stop(play.sessionId);
  }, 30_000);

  test("catalog add-ons: rows on any page, once laid out in Pages, as ordinary titles", async () => {
    const added = await json(await server.request("/api/admin/addons", { method: "POST", token, json: { url: "https://catalog.test/manifest.json" } }));
    const movieRow = `addon:${added.id}:movie/trending`;
    const showRow = `addon:${added.id}:series/popular`;
    try {
      // Catalogs that need a search filled in aren't offered.
      expect(added.resources).toEqual(["catalog"]);
      expect(added.catalogs.map((c: any) => [c.key, c.type])).toEqual([
        ["movie/trending", "movie"],
        ["series/popular", "show"],
      ]);
      // Pages list every page's rows; add-on rows start off, so Home is Strata's and each person's own.
      const pages = (await json(await server.request("/api/admin/pages", { token }))).pages;
      expect(pages.map((p: any) => p.id)).toEqual(["home", "movies", "shows", "anime"]);
      for (const p of pages) expect(p.rows.filter((r: any) => r.source === "addon").every((r: any) => !r.on)).toBe(true);
      expect(pages[0].rows.find((r: any) => r.id === movieRow)).toMatchObject({ source: "addon", addon: "Catalog Test", on: false });
      let ids = (await json(await server.request("/api/home/catalog", { token }))).shelves.map((s: any) => s.id);
      expect(ids).not.toContain(movieRow);

      // Laid out: on, renamed, cut to a count, in the household's order; a row turned off goes.
      const layout = [
        { id: movieRow, on: true, name: "Film night", count: 1 },
        { id: "trendingMovies", on: false },
        { id: showRow, on: true },
      ];
      expect((await server.request("/api/admin/pages/home", { method: "PUT", token, json: { rows: layout } })).status).toBe(200);
      const shelves = (await json(await server.request("/api/home/catalog", { token }))).shelves;
      ids = shelves.map((s: any) => s.id);
      expect(ids).not.toContain("trendingMovies");
      expect(ids.indexOf(movieRow)).toBeLessThan(ids.indexOf(showRow));
      const row = shelves.find((s: any) => s.id === movieRow);
      // Matched to TMDB (by IMDb id), once even when listed twice; the unknown id is left out.
      // The card is TMDB's (what a profile's limit judges); only the poster is the add-on's.
      expect(row.title).toBe("Film night");
      expect(row.items.map((i: any) => [i.ref, i.title, i.posterUrl])).toEqual([["tmdb:movie:10378", "Big Buck Bunny", "https://img.test/bbb.jpg"]]);
      expect(row.items[0]).not.toHaveProperty("addonPosterUrl");
      expect(shelves.find((s: any) => s.id === showRow).items[0].ref).toBe("tmdb:show:9001");
      // Apps that read catalogue ids get the title's own.
      const current = (await json(await server.request("/api/home/catalog", { token, headers: { "X-Strata-Refs": "2" } }))).shelves;
      const bunnyId = (await (await server.household()).ids.linked("tmdb_movie", "10378"))!.titleId;
      expect(current.find((s: any) => s.id === movieRow).items.map((i: any) => [i.ref, i.tmdbId])).toEqual([[bunnyId, undefined]]);
      // Every rail links to its full list, which isn't cut to the rail's count.
      expect(row.seeAll).toBe(`/api/rows/home/${encodeURIComponent(movieRow)}`);
      const full = await json(await server.request(row.seeAll, { token }));
      expect(full).toMatchObject({ title: "Film night" });
      expect(full.items.length).toBeGreaterThanOrEqual(row.items.length);
      expect((await server.request(`/api/rows/home/${encodeURIComponent("nope")}`, { token })).status).toBe(404);
      // A "Because you watched" row opens from the title it follows, even once For you no
      // longer has it (here, it never did: nothing's been watched).
      // Rows are named by the title's catalogue id.
      const bunny = (await (await server.household()).ids.linked("tmdb_movie", "10378"))!.titleId;
      const because = await server.request(`/api/rows/home/${encodeURIComponent(`because:movie:${bunny}`)}`, { token });
      expect(because.status).toBe(200);
      expect(await json(because)).toMatchObject({ title: "Because you watched Big Buck Bunny", items: [] });
      expect((await server.request(`/api/rows/home/${encodeURIComponent("because:movie:x")}`, { token })).status).toBe(404);
      expect((await server.request(`/api/rows/home/${encodeURIComponent("because:movie:10378")}`, { token })).status).toBe(404);
      // Apps that encoded the seeAll path a second time still get the row.
      const twice = await server.request(`/api/rows/home/${encodeURIComponent(encodeURIComponent(`because:movie:${bunny}`))}`, { token });
      expect(twice.status).toBe(200);
      expect((await json(twice)).title).toBe("Because you watched Big Buck Bunny");
      // The pages API says what was saved.
      const home = (await json(await server.request("/api/admin/pages", { token }))).pages[0];
      expect(home.rows.slice(0, 3).map((r: any) => [r.id, r.on, r.name ?? null, r.count ?? null])).toEqual([
        [movieRow, true, "Film night", 1],
        ["trendingMovies", false, null, null],
        [showRow, true, null, null],
      ]);
      expect((await server.request("/api/admin/pages/home", { method: "PUT", token, json: { rows: [{ id: "nope", on: true }] } })).status).toBe(400);
      // A row listed twice is refused; Movies offers movie catalogs and Shows series ones.
      expect((await server.request("/api/admin/pages/home", { method: "PUT", token, json: { rows: [{ id: "forYou", on: true }, { id: "forYou", on: false }] } })).status).toBe(400);
      const [, moviesPage, showsPage] = (await json(await server.request("/api/admin/pages", { token }))).pages;
      expect(moviesPage.rows.map((r: any) => r.id)).toContain(movieRow);
      expect(moviesPage.rows.map((r: any) => r.id)).not.toContain(showRow);
      expect(showsPage.rows.map((r: any) => r.id)).toContain(showRow);
      expect(showsPage.rows.map((r: any) => r.id)).not.toContain(movieRow);
      expect((await server.request("/api/admin/pages/elsewhere", { method: "PUT", token, json: { rows: [] } })).status).toBe(400);

      // A page shows 12 add-on rows at most.
      const many = await json(await server.request("/api/admin/addons", { method: "POST", token, json: { url: "https://many.test/manifest.json" } }));
      try {
        const rows = many.catalogs.map((c: any) => ({ id: `addon:${many.id}:${c.key}`, on: true }));
        const tooMany = await server.request("/api/admin/pages/movies", { method: "PUT", token, json: { rows } });
        expect(tooMany.status).toBe(400);
        expect((await json(tooMany)).error).toContain("up to 12");
        expect((await server.request("/api/admin/pages/movies", { method: "PUT", token, json: { rows: rows.slice(0, 10) } })).status).toBe(200);
      } finally {
        await server.request(`/api/admin/addons/${many.id}`, { method: "DELETE", token });
        await server.request("/api/admin/pages/movies", { method: "PUT", token, json: { rows: [] } });
      }
    } finally {
      await server.request("/api/admin/pages/home", { method: "PUT", token, json: { rows: [] } });
      await server.request(`/api/admin/addons/${added.id}`, { method: "DELETE", token });
    }
  });

  test.skipIf(noFfmpeg)("subtitle add-ons: the server names, picks and serves their subtitles", async () => {
    const added = await json(await server.request("/api/admin/addons", { method: "POST", token, json: { url: "https://subs.test/manifest.json" } }));
    expect(added).toMatchObject({ name: "Subs Test", resources: ["subtitles"] });
    await server.request("/api/admin/settings", { method: "PATCH", token, json: { subtitleLanguages: ["fr"], autoSubtitles: "foreign" } });
    try {
      const play = await json(await server.request("/api/play", { method: "POST", token, json: { mediaType: "movie", tmdbId: 10378, startMs: 0 } }));
      const online = play.subtitleTracks.filter((t: any) => t.id.startsWith("a"));
      // Only French was asked for, and it comes after the file's own tracks.
      expect(online.map((t: any) => [t.id, t.language, t.label])).toEqual([["a0", "fr", "French · Subs Test"]]);
      expect(play.subtitleTracks.map((t: any) => t.label)).toEqual(["English", "English (Forced) · External", "French · Subs Test"]);
      // The file's forced lines win over the add-on's (its audio has no language, so they match it).
      expect(play.selectedSubtitleId).toBe("x0");
      const vtt = await server.request(online[0].url, { token });
      expect(vtt.status).toBe(200);
      expect(vtt.headers.get("content-type")).toContain("text/vtt");
      expect(await vtt.text()).toBe("WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nBonjour de Strata\n");
      // The link doesn't show the add-on's file address, a made-up one isn't this server's,
      // and without signing in there's nothing at all.
      expect(online[0].url).not.toContain("subs.test");
      expect(Buffer.from(online[0].url.replace("/api/subtitles/", "").replace(".vtt", ""), "base64url").toString()).not.toContain("subs.test");
      const forged = Buffer.from(JSON.stringify({ a: added.id, u: "https://subs.test/files/de.srt" })).toString("base64url");
      expect((await server.request(`/api/subtitles/${forged}.vtt`, { token })).status).toBe(404);
      expect((await server.request(online[0].url)).status).toBe(401);
      // An add-on that's off serves nothing.
      await server.request(`/api/admin/addons/${added.id}`, { method: "PATCH", token, json: { enabled: false } });
      expect((await server.request(online[0].url, { token })).status).toBe(404);
      server.services.sessions.stop(play.sessionId);
    } finally {
      await server.request(`/api/admin/addons/${added.id}`, { method: "DELETE", token });
      await server.request("/api/admin/settings", { method: "PATCH", token, json: { subtitleLanguages: [], autoSubtitles: "forced" } });
    }
  }, 30_000);

  test.skipIf(noFfmpeg)("DTS audio is transcoded", async () => {
    const play = await json(await server.request("/api/play", { method: "POST", token, json: { mediaType: "episode", tmdbId: 9001, season: 1, episode: 2 } }));
    expect(play.mode).toBe("remux");
    expect(play.reasons.join(" ")).toContain("audio dts");
    const res = await server.request(play.url.replace("stream.m3u8", "init.mp4"));
    expect(res.status).toBe(200);
    server.services.sessions.stop(play.sessionId);
  }, 30_000);

  test("progress feeds continue watching and next up", async () => {
    await server.request("/api/progress", { method: "POST", token, json: { mediaType: "movie", tmdbId: 10378, positionMs: 90_000, durationMs: 3_600_000 } });
    await server.request("/api/progress", { method: "POST", token, json: { mediaType: "episode", tmdbId: 9001, season: 1, episode: 1, positionMs: 29_000, durationMs: 30_000 } });
    const { shelves } = await json(await server.request("/api/home", { token }));
    const cont = shelves.find((s: any) => s.id === "continue");
    expect(cont.items[0]).toMatchObject({ type: "movie", tmdbId: 10378, positionMs: 90_000 });
    const next = shelves.find((s: any) => s.id === "nextUp");
    expect(next.items[0]).toMatchObject({ type: "show", tmdbId: 9001, episode: { season: 1, episode: 2 } });
  });

  test("finishing a later episode retires an older part-watched one: Next Up, not a stale Continue Watching card", async () => {
    const post = (episode: number, positionMs: number) =>
      server.request("/api/progress", { method: "POST", token, json: { mediaType: "episode", tmdbId: 9001, season: 1, episode, positionMs, durationMs: 30_000 } });
    await post(1, 20_000);
    await Bun.sleep(5);
    await post(2, 29_000);
    // An episode the show doesn't have keeps no progress.
    expect((await post(3, 29_000)).status).toBe(404);
    const { shelves } = await json(await server.request("/api/home", { token }));
    expect(shelves.find((s: any) => s.id === "continue")?.items.some((c: any) => c.tmdbId === 9001) ?? false).toBe(false);
  });

  test("a show with several episodes part-watched is one Continue Watching card, at the latest", async () => {
    const watch = (episode: number) =>
      server.request("/api/progress", { method: "POST", token, json: { mediaType: "episode", tmdbId: 9001, season: 1, episode, positionMs: 120_000, durationMs: 1_800_000 } });
    await watch(1);
    await Bun.sleep(5);
    await watch(2);
    // As the apps ask: by ref, so cards aren't folded together on the way out.
    const { shelves } = await json(await server.request("/api/home/profile", { token, headers: { "X-Strata-Refs": "1" } }));
    const shows = shelves.find((s: any) => s.id === "continue").items.filter((c: any) => c.ref === "tmdb:show:9001");
    expect(shows).toHaveLength(1);
    expect(shows[0].episode).toMatchObject({ season: 1, episode: 2 });
  });

  test("guessing one account's password from many addresses locks that account for a while", async () => {
    const invited = await json(await server.request("/api/auth/organization/invite-member", { method: "POST", token, json: { email: "lock@example.com", role: "member" } }));
    await server.request("/api/auth/sign-up/email", { method: "POST", json: { email: "lock@example.com", password: "locks-password", name: "lock", username: "lock", invitationId: invited.id } });
    const attempt = (password: string, i: number) =>
      server.request("/api/auth/sign-in/username", { method: "POST", ip: `198.51.100.${i % 250}`, json: { username: "lock", password } });
    for (let i = 0; i < 50; i++) expect((await attempt("wrong-guess", i)).status).toBe(401);
    // Even the right password, from somewhere new, waits now; other accounts don't.
    const locked = await attempt("locks-password", 251);
    expect(locked.status).toBe(429);
    expect((await server.request("/api/auth/sign-in/username", { method: "POST", ip: "203.0.113.77", json: { username: "sehal", password: "correct-horse" } })).status).toBe(200);
  }, 60_000);

  test("a household's admin manages the people below them, not the owner", async () => {
    const invited = await json(await server.request("/api/auth/organization/invite-member", { method: "POST", token, json: { email: "deputy@example.com", role: "admin" } }));
    await server.request("/api/auth/sign-up/email", { method: "POST", json: { email: "deputy@example.com", password: "deputy-password", name: "deputy", username: "deputy", invitationId: invited.id } });
    const deputy = (await server.request("/api/auth/sign-in/username", { method: "POST", ip: "203.0.113.80", json: { username: "deputy", password: "deputy-password" } })).headers.get("set-auth-token")!;
    expect((await server.request("/api/auth/organization/accept-invitation", { method: "POST", token: deputy, json: { invitationId: invited.id } })).status).toBe(200);
    const full = await json(await server.request("/api/auth/organization/get-full-organization", { token }));
    const owner = full.members.find((m: any) => m.role.includes("owner"));
    const member = full.members.find((m: any) => m.user.email === "bob@example.com");
    const change = (id: string, patch: object) => server.request(`/api/household/members/${id}`, { method: "PATCH", token: deputy, json: patch });
    expect((await change(owner.id, { isKids: true })).status).toBe(403);
    expect((await change(owner.id, { name: "Not the owner" })).status).toBe(403);
    expect((await change(member.id, { contentLimit: "teen" })).status).toBe(200);
    expect((await change(member.id, { contentLimit: "none" })).status).toBe(200);
  });
});
