import { createHmac, randomBytes } from "node:crypto";
import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  account,
  continueHiddenTitles,
  invitation,
  legacyContinueHidden,
  legacyProgress,
  legacyRatings,
  legacyReminders,
  legacySourcePicks,
  legacyWatchlist,
  member,
  organization,
  passkey,
  session,
  sourceChoices,
  titleRatings as ratingsTable,
  titleReminders,
  user,
  watchlistTitles,
  watchProgress as progressTable,
} from "../../db/schema";
import { emailConfigured } from "../../email";
import { API_VERSION, API_VERSIONS, VERSION } from "../../version";
import { body, permissions, requireAuth, requireHousehold, requireHouseholdAdmin, type Env } from "../context";
import { CONTENT_LIMITS } from "../../catalog/contentRating";
import { clientAddress, isLocalRequest, isLoopbackRequest } from "../localNetwork";
import { checkSetupCode, clearSetupCode, newSetupCode } from "../../setupCode";
import { PIN_PER_SESSION, retryMessage, SETUP_PER_ADDRESS, STARTS_PER_ADDRESS } from "../../throttle";
import { publicCapabilities } from "../../profile";
import { launchSecret } from "../../platform/launcher";
import { sameSecret } from "../../secrets";
import { dashboardUrls } from "../../platform/network";
import { describeDevice } from "../deviceInfo";
import { roleRank } from "../../auth/permissions";
import { assertMayManage, SIGN_IN_CODE_HEADER, SIGN_IN_CODE_SECONDS, signInCodeSecret, signInMethods, takeIssuedCode } from "../../auth/betterAuth";

/**
 * Strata's own account routes, around Better Auth (mounted at /api/auth/*, which does
 * sign-in, households, members, invitations, TV codes and switching between saved
 * sign-ins): server info, first-run setup, the home server's password-less join, "me",
 * and the household's settings for each member (kids, content limit).
 */

/** A profile PIN: four digits. */
const pinSchema = z.string().regex(/^\d{4}$/, "A PIN is four digits");

/** Whether this account has a profile PIN, and its hash. */
async function profilePinOf(c: Context<Env>, userId: string): Promise<string | null> {
  const [row] = await c.var.services.db.select({ profilePin: user.profilePin }).from(user).where(eq(user.id, userId));
  return row?.profilePin ?? null;
}

/**
 * Checks a PIN against this account's, counting tries per signed-in device (the throttle
 * key is a hash of its session token, never the token). Each try is counted before the PIN
 * is checked, in one statement, so guesses sent at once can't get past five. Throws 429
 * while locked, 403 for a wrong PIN.
 */
async function checkPin(c: Context<Env>, pin: string, hash: string) {
  const s = c.var.services;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(c.var.session.token)));
  const key = `pin:${[...digest.slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  const { wait, left } = await s.throttle.take(key, PIN_PER_SESSION);
  if (wait) throw new HTTPException(429, { message: retryMessage(wait) });
  const ctx = await s.auth.$context;
  if (await ctx.password.verify({ hash, password: pin })) {
    await s.throttle.reset(key);
    return;
  }
  // The fifth wrong one: the device is locked out now. (Asked of this try, not of the key:
  // with guesses sent at once, the fifth may lock it before the others are checked.)
  if (left === 0) throw new HTTPException(429, { message: retryMessage(PIN_PER_SESSION.lockMs) });
  throw new HTTPException(403, { message: "That's not the PIN." });
}

const usernameSchema = z.string().trim().min(2).max(64).regex(/^[a-zA-Z0-9_.-]+$/, "Usernames can use letters, numbers, dots, dashes and underscores");

async function canJoinLocally(c: Context<Env>): Promise<boolean> {
  const s = c.var.services;
  return s.profile.homeNetworkJoin && s.settings.get().localJoin && isLocalRequest(c) && (await s.hasAccounts());
}

/** Counts a password-less start (a home join) from this address; 429 past the limit. */
async function countStart(c: Context<Env>, what: string) {
  const key = `${what}:${clientAddress(c)}`;
  const throttle = c.var.services.throttle;
  const wait = await throttle.retryAfter(key);
  if (wait) throw new HTTPException(429, { message: retryMessage(wait) });
  await throttle.fail(key, STARTS_PER_ADDRESS);
}

/** A session for `userId` in `organizationId`, made by the server (home join). */
async function sessionFor(c: Context<Env>, userId: string, organizationId: string, viewerOnly: boolean): Promise<string> {
  const ctx = await c.var.services.auth.$context;
  const created = await ctx.internalAdapter.createSession(userId, false);
  // Made here rather than by Better Auth, so the device (for the Devices page) is set here too.
  await ctx.internalAdapter.updateSession(created.token, { activeOrganizationId: organizationId, viewerOnly, ...describeDevice(c) });
  return created.token;
}

/**
 * The address a device should use for this server: the public one when set, else the one
 * this page was opened at, unless that's this machine itself (then its home-network address).
 */
function addressForDevices(c: Context<Env>): string {
  if (process.env.STRATA_PUBLIC_URL) return process.env.STRATA_PUBLIC_URL.replace(/\/+$/, "");
  const url = new URL(c.req.url);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host !== "localhost" && host !== "::1" && !host.startsWith("127.")) return url.origin;
  const { host: bind, port } = c.var.services.config;
  return dashboardUrls(bind, port).find((u) => !/\/\/(localhost|127\.|\[::1\])/.test(u)) ?? url.origin;
}

/**
 * Everything this server keeps about one person, as one JSON file (GDPR access and
 * portability): for the person themself, or for their household's admins answering a
 * request. Tokens and password hashes are never included.
 */
async function exportFor(c: Context<Env>, id: string): Promise<Response> {
  const db = c.var.services.db;
    const [person] = await db
    .select({ id: user.id, name: user.name, username: user.username, email: user.email, createdAt: user.createdAt, updatedAt: user.updatedAt, role: user.role })
    .from(user)
    .where(eq(user.id, id));
  const memberships = await db
    .select({ household: organization.name, role: member.role, contentLimit: member.contentLimit, isKids: member.isKids, joinedAt: member.createdAt })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .where(eq(member.userId, id));
  const devices = await db
    .select({
      device: session.deviceName,
      model: session.deviceModel,
      userAgent: session.userAgent,
      ipAddress: session.ipAddress,
      location: session.location,
      signedInAt: session.createdAt,
      lastActiveAt: session.updatedAt,
      expiresAt: session.expiresAt,
      watchOnly: session.viewerOnly,
    })
    .from(session)
    .where(eq(session.userId, id));
  const signInMethods = await db.select({ provider: account.providerId, connectedAt: account.createdAt }).from(account).where(eq(account.userId, id));
  const savedPasskeys = await db.select({ name: passkey.name, createdAt: passkey.createdAt }).from(passkey).where(eq(passkey.userId, id));
  // Titles by their catalogue id; rows from before catalogue ids that are still waiting to
  // be moved (see TrackingAdoption) name theirs by TMDB or AniList id, and are in too.
  const both = async <A extends { userId: unknown }, B extends { userId: unknown }>(now: Promise<A[]>, before: Promise<B[]>) => [...(await now), ...(await before)];
  const watchProgress = await both(db.select().from(progressTable).where(eq(progressTable.userId, id)), db.select().from(legacyProgress).where(eq(legacyProgress.userId, id)));
  const myList = await both(db.select().from(watchlistTitles).where(eq(watchlistTitles.userId, id)), db.select().from(legacyWatchlist).where(eq(legacyWatchlist.userId, id)));
  const releaseReminders = await both(db.select().from(titleReminders).where(eq(titleReminders.userId, id)), db.select().from(legacyReminders).where(eq(legacyReminders.userId, id)));
  const hiddenFromContinueWatching = await both(db.select().from(continueHiddenTitles).where(eq(continueHiddenTitles.userId, id)), db.select().from(legacyContinueHidden).where(eq(legacyContinueHidden.userId, id)));
  const copiesPlayed = await both(db.select().from(sourceChoices).where(eq(sourceChoices.userId, id)), db.select().from(legacySourcePicks).where(eq(legacySourcePicks.userId, id)));
  const titleRatings = await both(db.select().from(ratingsTable).where(eq(ratingsTable.userId, id)), db.select().from(legacyRatings).where(eq(legacyRatings.userId, id)));
  const [pin] = await db.select({ profilePin: user.profilePin }).from(user).where(eq(user.id, id));
  const strip = <T extends { userId?: unknown }>(rows: T[]) => rows.map(({ userId: _, ...r }) => r);
  const file = {
    exportedAt: new Date().toISOString(),
    server: c.var.services.settings.get().serverName,
    account: { ...person, hasProfilePin: !!pin?.profilePin },
    households: memberships,
    devices,
    signInMethods: signInMethods.map((m) => ({ ...m, provider: m.provider === "credential" ? "password" : m.provider })),
    passkeys: savedPasskeys,
    watchProgress: strip(watchProgress),
    myList: strip(myList),
    reminders: strip(releaseReminders),
    hiddenFromContinueWatching: strip(hiddenFromContinueWatching),
    copiesPlayed: strip(copiesPlayed),
    ratings: strip(titleRatings),
  };
  return new Response(JSON.stringify(file, null, 2), {
    headers: { "Content-Type": "application/json", "Content-Disposition": `attachment; filename="strata-${person?.username ?? "account"}-data.json"` },
  });
}

export const authRoutes = new Hono<Env>()
  .get("/info", async (c) => {
    const s = c.var.services;
    return c.json({
      name: "strata",
      serverName: s.settings.get().serverName,
      id: s.serverId,
      version: VERSION,
      apiVersion: API_VERSION,
      apis: API_VERSIONS,
      /** "home" or "cloud" (stateless; no local folders or home-network join). */
      mode: s.profile.mode,
      /** What this server does (local folders, home-network join, self-update…): ask this, not `mode`. */
      capabilities: publicCapabilities(s.profile),
      /** The public site in front of this server, when there is one (it has the privacy page). */
      siteUrl: process.env.STRATA_SITE_URL || null,
      /** Home servers make their admin first; the cloud has no setup (anyone signs up). */
      setupRequired: s.profile.firstRunSetup && !(await s.hasAccounts()),
      /** Setup asks for the code from the server's log (not from the server's own machine). */
      // Always: even from this machine, which a reverse proxy on it would make everyone.
      setupCodeRequired: true,
      /** True when this client may join without a password (see /join). */
      localJoin: await canJoinLocally(c),
      /** Ways in besides a password that this server is set up for (the sign-in page's buttons). */
      signIn: (({ google, passkeys }) => ({
        google: !!google,
        passkey: !!passkeys,
        /**
         * Where passkeys work: the domain they belong to (a page on it or a subdomain, over
         * HTTPS, or http://localhost) and the address to open. Elsewhere (a LAN IP, plain
         * HTTP) the dashboard explains instead of offering a button that fails.
         */
        passkeyDomain: passkeys?.rpID ?? null,
        passkeyAddress: passkeys?.origin[0] ?? null,
        passwordReset: emailConfigured(),
        signUp: s.profile.openSignUp,
        confirmEmail: s.profile.openSignUp && emailConfigured(),
      }))(signInMethods({ profile: s.profile, port: s.config.port })),
    });
  })

  // Strata.app proves the server answering is the one it started before opening the
  // dashboard: HMAC of the app's random challenge with a secret only the two share.
  // Only from this Mac (loopback), never proxied; the proof covers the port too.
  .get("/launcher/proof", (c) => {
    const secret = launchSecret();
    const challenge = c.req.header("x-strata-challenge") ?? "";
    if (!secret || !isLoopbackRequest(c) || !/^[0-9a-f]{32,128}$/.test(challenge)) throw new HTTPException(404, { message: "Not found" });
    const port = new URL(c.req.url).port || "80";
    const sign = (text: string) => createHmac("sha256", secret).update(text).digest("hex");
    // The version is signed too, so the app can show it without trusting another request.
    return c.json({ proof: sign(`${challenge}|${port}`), version: VERSION, versionProof: sign(`${challenge}|${port}|${VERSION}`) });
  })

  // Strata.app opens the dashboard for first-run setup with the code already in it: it
  // asks here, with the secret it gave the server it started, from this Mac.
  .post("/launcher/setup-code", async (c) => {
    const s = c.var.services;
    const secret = launchSecret();
    // The app proves it has the secret without sending it: an HMAC of its fresh challenge.
    const challenge = c.req.header("x-strata-challenge") ?? "";
    const port = new URL(c.req.url).port || "80";
    const expected = secret ? createHmac("sha256", secret).update(`setup-code|${challenge}|${port}`).digest("hex") : "";
    if (!secret || !isLoopbackRequest(c) || !/^[0-9a-f]{32,128}$/.test(challenge) || !sameSecret(c.req.header("x-strata-proof") ?? "", expected)) {
      throw new HTTPException(404, { message: "Not found" });
    }
    if (!s.profile.firstRunSetup || (await s.hasAccounts())) throw new HTTPException(409, { message: "Setup already completed" });
    return c.json({ code: await newSetupCode(s.db) });
  })

  // First run: the server admin's account and their household. Needs the code the
  // server prints in its log (or hands Strata.app), from anywhere: a reverse proxy on this
  // machine would make everyone's requests come from it.
  .post("/setup/admin", async (c) => {
    if (!c.var.services.profile.firstRunSetup) throw new HTTPException(404, { message: "Not found" });
    const s = c.var.services;
    const input = await body(
      c,
      z.object({
        username: usernameSchema,
        password: z.string().min(8).max(256),
        email: z.string().trim().pipe(z.email().max(254)).optional(),
        householdName: z.string().trim().min(1).max(64).optional(),
        setupCode: z.string().max(32).optional(),
      }),
    );
    if (await s.hasAccounts()) throw new HTTPException(409, { message: "Setup already completed" });
    {
      const key = `setup:${clientAddress(c)}`;
      const wait = await s.throttle.retryAfter(key);
      if (wait) throw new HTTPException(429, { message: retryMessage(wait) });
      if (!(await checkSetupCode(s.db, input.setupCode ?? ""))) {
        await s.throttle.fail(key, SETUP_PER_ADDRESS);
        throw new HTTPException(403, { message: "That setup code isn't right. It's in the server's log, shown when it starts." });
      }
    }
    const api = s.auth.api;
    const email = (input.email ?? `${input.username.toLowerCase()}@users.strata`).toLowerCase();
    await api.createUser({ body: { email, password: input.password, name: input.username, role: "admin", data: { username: input.username } } });
    await clearSetupCode(s.db);
    const signIn = await api.signInUsername({ body: { username: input.username, password: input.password }, asResponse: true });
    const token = signIn.headers.get("set-auth-token");
    if (!token) throw new HTTPException(500, { message: "Couldn't sign in after setup" });
    const headers = new Headers({ authorization: `Bearer ${token}` });
    const household = await api.createOrganization({
      headers,
      body: { name: input.householdName ?? `${input.username}'s home`, slug: `home-${randomBytes(4).toString("hex")}` },
    });
    await api.setActiveOrganization({ headers, body: { organizationId: household!.id } });
    return c.json({ token, householdId: household!.id });
  })

  // Home servers: devices on the home network sign in as a member they pick, without a
  // password, able to watch but not administer. Without `userId`: who can be picked.
  .post("/join", async (c) => {
    const input = await body(c, z.object({ userId: z.string().max(64).optional() }).prefault({}));
    if (!(await canJoinLocally(c))) throw new HTTPException(403, { message: "Sign in with your account to connect from outside your home network." });
    const db = c.var.services.db;
    const [home] = await db.select({ id: organization.id, name: organization.name }).from(organization).orderBy(asc(organization.createdAt)).limit(1);
    if (!home) throw new HTTPException(409, { message: "This server has no household yet." });
    const people = await db
      .select({ id: user.id, name: user.name, image: user.image, isKids: member.isKids })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(eq(member.organizationId, home.id))
      .orderBy(asc(member.createdAt));
    if (!input.userId) return c.json({ household: home, members: people });
    if (!people.some((p) => p.id === input.userId)) throw new HTTPException(404, { message: "No such member" });
    await countStart(c, "join");
    return c.json({ token: await sessionFor(c, input.userId, home.id, true) });
  })

  // Everything kept about the signed-in person (the dashboard's Your data).
  .get("/me/export", requireAuth, (c) => exportFor(c, c.var.session.user.id))

  // Everything kept about a member, for their household's owner or admins (someone below
  // them, the same rule as resetting a password or deleting the account).
  .get("/household/members/:memberId/export", requireAuth, requireHousehold, requireHouseholdAdmin, async (c) => {
    const [row] = await c.var.services.db
      .select({ userId: member.userId })
      .from(member)
      .where(and(eq(member.id, c.req.param("memberId")), eq(member.organizationId, c.var.household.organizationId)));
    if (!row) throw new HTTPException(404, { message: "No such member" });
    const auth = c.var.services.auth;
    await assertMayManage(c.var.services.db, c.var.services.profile, (headers) => auth.api.getSession({ headers }), c.req.raw.headers, row.userId).catch((err: unknown) => {
      throw new HTTPException(403, { message: err instanceof Error ? err.message : "Not allowed" });
    });
    return exportFor(c, row.userId);
  })

  // What the privacy page shows about this server: who runs it and what's switched on.
  // An invitation, as whoever holds its link sees it: who it's for and which household.
  // Public, like the link itself (its id is what lets someone sign up into it), so the
  // apps can show "You're invited" before there's an account. Also its links for the
  // dashboard's QR code, at an address a phone can reach.
  .get("/invitations/:id", async (c) => {
    const id = c.req.param("id");
    const [row] = await c.var.services.db
      .select({ email: invitation.email, role: invitation.role, status: invitation.status, expiresAt: invitation.expiresAt, household: organization.name })
      .from(invitation)
      .innerJoin(organization, eq(organization.id, invitation.organizationId))
      .where(eq(invitation.id, id));
    if (!row || row.status !== "pending" || row.expiresAt.getTime() <= Date.now()) {
      throw new HTTPException(404, { message: "This invitation has expired, was canceled or was already used. Ask for a new one." });
    }
    // Whether the email already has an account here (say, in another household): the apps
    // then ask only for its password. Not where anyone can sign up (the cloud): there anyone
    // can make an invitation, so this would tell them which emails have accounts. The apps
    // find out there when signing up meets an account that's already there.
    const [existing] = c.var.services.profile.openSignUp
      ? []
      : await c.var.services.db.select({ id: user.id }).from(user).where(eq(user.email, row.email.toLowerCase()));
    const server = addressForDevices(c);
    c.header("cache-control", "no-store");
    return c.json({
      email: row.email,
      ...(c.var.services.profile.openSignUp ? {} : { hasAccount: !!existing }),
      role: row.role ?? "member",
      household: row.household,
      serverName: c.var.services.settings.get().serverName,
      expiresAt: row.expiresAt.toISOString(),
      server,
      /** What the QR code holds: the Strata apps (and the iPhone's camera) open it. */
      link: `strata://invite?${new URLSearchParams({ server, id })}`,
      /** The same as a web page, for passing on as text: it hands over to the app. */
      page: `${server}/invite/${encodeURIComponent(id)}`,
    });
  })

  .get("/privacy", async (c) => {
    const s = c.var.services;
    const { google, passkeys } = signInMethods({ profile: s.profile, port: s.config.port });
    return c.json({
      serverName: s.settings.get().serverName,
      contact: process.env.STRATA_PRIVACY_CONTACT || null,
      operator: process.env.STRATA_OPERATOR || null,
      mode: s.profile.mode,
      email: emailConfigured(),
      google: !!google,
      passkeys: !!passkeys,
    });
  })

  .get("/me", requireAuth, async (c) => {
    const { user: me, organizationId, viewerOnly } = c.var.session;
    const db = c.var.services.db;
    const [household] = organizationId
      ? await db
          .select({ id: organization.id, name: organization.name, role: member.role, contentLimit: member.contentLimit, isKids: member.isKids })
          .from(member)
          .innerJoin(organization, eq(organization.id, member.organizationId))
          .where(and(eq(member.organizationId, organizationId), eq(member.userId, me.id)))
      : [];
    // Role of the household this device is in, for what it may do (`permissions`).
    if (household) c.var.session.role = household.role;
    const hasPin = !!(await profilePinOf(c, me.id));
    return c.json({ user: me, viewerOnly, mustChangePassword: c.var.session.mustChangePassword, hasPin, household: household ?? null, permissions: permissions(c) });
  })

  // The profile's PIN, which the apps ask for before switching to it on a shared device. A
  // lock on a profile, not a way to sign in: the device already holds the sign-in. Better
  // Auth has no such feature, so this is Strata's, kept in an additional user field and
  // hashed with Better Auth's password hasher. Changing or removing a PIN takes the current
  // one; a household's admins can remove a member's (PATCH below).
  .put("/me/pin", requireAuth, async (c) => {
    const input = await body(c, z.object({ pin: pinSchema.nullable(), currentPin: z.string().optional() }));
    if (c.var.session.viewerOnly) throw new HTTPException(403, { message: "This device can watch, not change the profile's PIN." });
    // A read-only deployment (the public demo) keeps its shared account as it is.
    if (!permissions(c).change) throw new HTTPException(403, { message: "The demo can't be changed." });
    const id = c.var.session.user.id;
    const current = await profilePinOf(c, id);
    if (current) {
      if (!input.currentPin) throw new HTTPException(403, { message: "Enter the current PIN first." });
      await checkPin(c, input.currentPin, current);
    }
    const profilePin = input.pin ? await (await c.var.services.auth.$context).password.hash(input.pin) : null;
    await c.var.services.db.update(user).set({ profilePin }).where(eq(user.id, id));
    return c.json({ hasPin: !!profilePin });
  })

  // Is this the profile's PIN? Asked with the profile's own sign-in, before the app switches
  // to it. Five wrong ones lock the device out for 15 minutes.
  .post("/me/pin/verify", requireAuth, async (c) => {
    const input = await body(c, z.object({ pin: z.string().max(16) }));
    const current = await profilePinOf(c, c.var.session.user.id);
    if (!current) return c.json({ ok: true });
    await checkPin(c, input.pin, current);
    return c.json({ ok: true });
  })

  // Which of the household's members have a profile PIN, for the dashboard's Members page.
  .get("/household/members/pins", requireAuth, requireHousehold, requireHouseholdAdmin, async (c) => {
    const rows = await c.var.services.db
      .select({ memberId: member.id, profilePin: user.profilePin })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(eq(member.organizationId, c.var.household.organizationId));
    return c.json({ memberIds: rows.filter((r) => !!r.profilePin).map((r) => r.memberId) });
  })

  // Whose accounts the signed-in person may manage here (reset a password, download their
  // data, delete the account): the same rule the server enforces, so the dashboard doesn't
  // work it out again.
  .get("/household/manageable", requireAuth, requireHousehold, async (c) => {
    const s = c.var.services;
    const rows = await s.db.select({ userId: member.userId }).from(member).where(eq(member.organizationId, c.var.household.organizationId));
    const allowed = await Promise.all(
      rows.map(({ userId }) =>
        assertMayManage(s.db, s.profile, (headers) => s.auth.api.getSession({ headers }), c.req.raw.headers, userId).then(
          () => userId,
          () => null,
        ),
      ),
    );
    return c.json({ userIds: allowed.filter((id): id is string => id !== null) });
  })

  // A member's sign-in QR code: a device that scans it signs in as them, in this household,
  // able to watch. Works once, for a minute; the dashboard asks for a new one every 30
  // seconds. For the household's admins, and for the member themself.
  .post("/household/members/:memberId/sign-in-code", requireAuth, requireHousehold, async (c) => {
    const s = c.var.services;
    const householdId = c.var.household.organizationId;
    const [row] = await s.db
      .select({ userId: member.userId, name: user.name, email: user.email, emailVerified: user.emailVerified })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(and(eq(member.id, c.req.param("memberId")), eq(member.organizationId, householdId)));
    if (!row) throw new HTTPException(404, { message: "No such member" });
    // Someone else's code signs a device in as them: the same rule as resetting their
    // password (someone above them in the household, or the server's admin).
    if (row.userId !== c.var.session.user.id) {
      await assertMayManage(s.db, s.profile, (headers) => s.auth.api.getSession({ headers }), c.req.raw.headers, row.userId).catch((err: unknown) => {
        throw new HTTPException(403, { message: err instanceof Error ? err.message : "Only the household's owner and admins can show someone else's code." });
      });
    }
    // Better Auth wipes the password of an account whose email isn't marked confirmed when
    // a magic link signs it in. A home server never sends mail (people join by invitation
    // link), so its accounts count as confirmed. Not the cloud's: there an unconfirmed
    // address is one nobody has proven they own.
    if (!row.emailVerified) {
      if (s.profile.openSignUp) throw new HTTPException(409, { message: `${row.name} hasn't confirmed their email yet, so they can't sign in with a code.` });
      await s.db.update(user).set({ emailVerified: true }).where(eq(user.id, row.userId));
    }
    const captureId = crypto.randomUUID();
    // As a request to this server (Better Auth takes its address from it), marked as ours.
    const origin = new URL(c.req.url).origin;
    await s.auth.handler(
      new Request(`${origin}/api/auth/sign-in/magic-link`, {
        method: "POST",
        headers: { "content-type": "application/json", origin, [SIGN_IN_CODE_HEADER]: signInCodeSecret() },
        body: JSON.stringify({ email: row.email, metadata: { captureId, organizationId: householdId } }),
      }),
    );
    const token = takeIssuedCode(captureId);
    if (!token) throw new HTTPException(500, { message: "Couldn't make a sign-in code" });
    const server = addressForDevices(c);
    return c.json({
      name: row.name,
      server,
      expiresAt: new Date(Date.now() + SIGN_IN_CODE_SECONDS * 1000).toISOString(),
      refreshInSeconds: 30,
      /** What the QR code holds: the Strata apps (and the iPhone's camera) open it. */
      link: `strata://sign-in?${new URLSearchParams({ server, code: token })}`,
    });
  })

  // A member's settings in this household (Better Auth keeps the member; these are Strata's).
  .patch("/household/members/:memberId", requireAuth, requireHousehold, requireHouseholdAdmin, async (c) => {
    const input = await body(
      c,
      z.object({
        name: z.string().trim().min(1).max(64).optional(),
        contentLimit: z.enum(CONTENT_LIMITS).optional(),
        isKids: z.boolean().optional(),
        // Only `true`: an admin can remove a member's PIN (they forgot it), never set one.
        removePin: z.literal(true).optional(),
      }),
    );
    const patch: { contentLimit?: string; isKids?: boolean } = {};
    if (input.isKids !== undefined) {
      patch.isKids = input.isKids;
      // Kids accounts start with the kids' limit unless one is given.
      if (input.isKids && input.contentLimit === undefined) patch.contentLimit = "kids";
    }
    if (input.contentLimit !== undefined) patch.contentLimit = input.contentLimit;
    const db = c.var.services.db;
    const s = c.var.services;
    const where = and(eq(member.id, c.req.param("memberId")), eq(member.organizationId, c.var.household.organizationId));
    // Someone else's settings: only from above them in the household (or as the server's
    // admin), so an admin can't put the owner on a kids' limit. Their name is their
    // account's, everywhere: the same rule as resetting their password.
    const [target] = await db.select({ userId: member.userId, role: member.role }).from(member).where(where);
    if (!target) throw new HTTPException(404, { message: "No such member" });
    const me = c.var.session;
    if (target.userId !== me.user.id) {
      if (!me.user.isServerAdmin && roleRank(target.role) >= roleRank(me.role ?? "")) {
        throw new HTTPException(403, { message: "Only someone above them in the household can change their settings." });
      }
      // Their name and PIN are their account's, in every household they're in: the same
      // rule as resetting their password.
      if (input.name !== undefined || input.removePin) {
        await assertMayManage(s.db, s.profile, (headers) => s.auth.api.getSession({ headers }), c.req.raw.headers, target.userId).catch((err: unknown) => {
          throw new HTTPException(403, { message: err instanceof Error ? err.message : input.name !== undefined ? "You can't rename them." : "You can't remove their PIN." });
        });
      }
    }
    const columns = { id: member.id, userId: member.userId, contentLimit: member.contentLimit, isKids: member.isKids };
    const [row] = Object.keys(patch).length ? await db.update(member).set(patch).where(where).returning(columns) : await db.select(columns).from(member).where(where);
    if (!row) throw new HTTPException(404, { message: "No such member" });
    if (input.removePin) await db.update(user).set({ profilePin: null }).where(eq(user.id, row.userId));
    // The name is the person's account's: it changes everywhere they're signed in.
    let name: string | undefined;
    if (input.name !== undefined) {
      const ctx = await c.var.services.auth.$context;
      name = (await ctx.internalAdapter.updateUser(row.userId, { name: input.name }))?.name ?? input.name;
    }
    return c.json({ id: row.id, contentLimit: row.contentLimit, isKids: row.isKids, ...(name !== undefined ? { name } : {}) });
  });
