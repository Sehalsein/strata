import { eq } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { isCatalogueId, type TitleRef, type TitleTarget } from "../../catalog/ref";
import type { Shelf } from "../../catalog/service";
import { episodes, seasons } from "../../db/schema";
import { mediaInfoSchema } from "../../media/probe";
import type { WatchItem } from "../../progress";
import { collapseDuplicates, withFilters } from "../../sources/sourceFilters";
import { body, cacheFor, DAY, HOUR, intParam, optionalInt, requireAuth, requireHousehold, userOf, type Env } from "../context";
import { describeDevice } from "../deviceInfo";
import { targetOf, titleOf } from "../legacyRefs";
import { languageNamer, needsProbe, prepareFields } from "./catalog";
import { serveRange } from "./stream";

/**
 * The v2 API (`/api/v2`), after REST: resources named by nouns, the method says what's
 * done to them, and every title, episode and film is named by its catalogue id.
 *
 * - Reads answer the resource; lists answer `{ items, next? }`.
 * - A write that makes something answers 201 with it; one that sets or takes away, 204.
 * - Errors answer `{ error, code? }` (context.ts).
 * - What's this person's own is under `/me`.
 *
 * The apps use this one from 0.8 on. v1 (`/api`, routes/catalog.ts) is deprecated: it stays
 * as it is for older apps. Accounts, sign-in, pictures and streams are shared by both.
 */

/** How long the apps keep each answer (see cacheFor). */
const TTL = { catalog: DAY, rails: 10 * 60, title: DAY, calendar: 6 * HOUR, search: HOUR } as const;

const viewer = (c: Context<Env>) => c.var.household.viewer(userOf(c), true, c.var.session.contentLimit);
const noContent = (c: Context<Env>) => c.body(null, 204);

/** A title by its catalogue id; 404 for one the catalogue hasn't got, 400 for what isn't an id. */
async function titleAt(c: Context<Env>, id: string): Promise<TitleRef> {
  if (!isCatalogueId(id)) throw new HTTPException(400, { message: "Not a title id" });
  const ref = await c.var.household.ids.ref(id);
  if (!ref) throw new HTTPException(404, { message: "No such title" });
  return ref;
}

/** A title's or season's page. One without details still on their way isn't kept for the day: the app asks again next time. */
function titlePage<T extends object>(c: Context<Env>, ref: TitleRef, page: T) {
  if (c.var.services.catalogue.importer.isUnsettled(ref.id)) c.header("Cache-Control", "private, no-cache");
  return c.json(page);
}

/**
 * What's watched, by its catalogue id: a film (its title's id) or an episode (the
 * episode's). A show isn't watched itself: its episodes are.
 */
async function watchedAt(c: Context<Env>, id: string): Promise<TitleTarget & { item: WatchItem }> {
  if (!isCatalogueId(id)) throw new HTTPException(400, { message: "Not a film or episode id" });
  const ref = await c.var.household.ids.ref(id);
  if (ref?.type === "movie") return { mediaType: "movie", titleId: ref.id, item: { titleId: ref.id, episodeId: null } };
  if (ref) throw new HTTPException(400, { message: "A show is watched by its episodes: give an episode's id" });
  const [episode] = await c.var.services.db
    .select({ titleId: seasons.titleId, season: seasons.seasonNumber, episode: episodes.episodeNumber })
    .from(episodes)
    .innerJoin(seasons, eq(seasons.id, episodes.seasonId))
    .where(eq(episodes.id, id));
  if (!episode) throw new HTTPException(404, { message: "No such film or episode" });
  return { mediaType: "episode", ...episode, item: { titleId: episode.titleId, episodeId: id } };
}

/** A rail as v2 answers it: its key (`GET /rails/{key}` opens it in full), title, kind and cards. */
const railOf = (s: Shelf) => ({ key: s.key ?? s.id, title: s.title, kind: s.kind, ...(s.style ? { style: s.style } : {}), items: s.items });
const railsOf = (shelves: Shelf[]) => ({ items: shelves.filter((s) => s.items.length > 0).map(railOf) });

/** A play's or download's answer, with the links it names on this server being v2's (playback names v1's). */
async function playLinks<T extends { url: string; subtitleTracks: { url: string | null }[] }>(work: Promise<T>): Promise<T> {
  const v2 = (url: string) => url.replace(/^\/api\/(files|subtitles)\//, "/api/v2/$1/");
  const answer = await work;
  return { ...answer, url: v2(answer.url), subtitleTracks: answer.subtitleTracks.map((t) => (t.url ? { ...t, url: v2(t.url) } : t)) };
}

const TYPES = ["movie", "show", "anime"] as const;
const watchItem = { itemId: z.string().max(100) };

export const v2Routes = new Hono<Env>()
  .use(requireAuth, requireHousehold)

  // MARK: - Rails

  // Home's rails (no type: every type, and this person's own) or a tab's.
  .get("/rails", async (c) => {
    const type = c.req.query("type") ? z.enum(TYPES).parse(c.req.query("type")) : undefined;
    const rails = railsOf(await viewer(c).rails(type));
    // Home carries Continue Watching and Up Next: an app may show the one it kept while it
    // asks again, and it always asks. An empty one isn't kept: whatever made it empty may be over.
    c.header("Cache-Control", !rails.items.length ? "no-store" : type ? `private, max-age=${TTL.rails}` : "private, no-cache");
    return c.json(rails);
  })
  // One rail in full ("See all").
  .get("/rails/:key", async (c) => {
    const key = c.req.param("key").slice(0, 300);
    const rail = await viewer(c).rail(key);
    if (!rail) throw new HTTPException(404, { message: "No such rail" });
    c.header("Cache-Control", key.startsWith("me:") ? "no-store" : `private, max-age=${TTL.rails}`);
    return c.json(railOf(rail));
  })

  // MARK: - Genres (the catalogue's: an anime genre is one anime titles have)

  .get("/genres", cacheFor(TTL.catalog), async (c) => {
    const type = z.enum(TYPES).parse(c.req.query("type"));
    return c.json({ items: await viewer(c).genreList(type) });
  })
  .get("/genres/:id", cacheFor(TTL.catalog), async (c) => {
    const type = z.enum(TYPES).parse(c.req.query("type"));
    const id = c.req.param("id");
    if (!isCatalogueId(id)) throw new HTTPException(400, { message: "Not a genre id" });
    const rails = await viewer(c).genreRails(type, id);
    if (!rails) throw new HTTPException(404, { message: "No such genre" });
    return c.json(railsOf(rails));
  })

  // MARK: - Titles, people, search, calendar

  .get("/titles/:id", cacheFor(TTL.title), async (c) => {
    const ref = await titleAt(c, c.req.param("id"));
    return titlePage(c, ref, await viewer(c).title(ref));
  })
  .get("/titles/:id/seasons/:n", cacheFor(TTL.title), async (c) => {
    const ref = await titleAt(c, c.req.param("id"));
    return titlePage(c, ref, await viewer(c).titleSeason(ref, intParam(c, "n")));
  })
  // The copies to play: the library's (instant); `discover=true` adds releases from the
  // scrapers (a few seconds), `refresh=true` with it searches again. A show's: its episode's.
  .get("/titles/:id/sources", async (c) => {
    const title = await titleAt(c, c.req.param("id"));
    const episode = c.req.query("episode");
    let target: TitleTarget;
    if (title.type === "movie") target = { mediaType: "movie", titleId: title.id };
    else {
      if (!episode) throw new HTTPException(400, { message: "A show's sources are an episode's: give `episode`" });
      const { item: _, ...at } = await watchedAt(c, episode);
      if (at.titleId !== title.id) throw new HTTPException(404, { message: "That episode isn't this show's" });
      target = at;
    }
    let items = await viewer(c).sources(target);
    if (c.req.query("discover") === "true") {
      items.push(...(await viewer(c).discover(target, { refresh: c.req.query("refresh") === "true" })));
      items = collapseDuplicates(items);
    }
    return c.json(withFilters(items, languageNamer(c.var.household.settings().language)));
  })
  .get("/people/:id", cacheFor(TTL.catalog), async (c) => {
    const id = c.req.param("id");
    if (!isCatalogueId(id)) throw new HTTPException(400, { message: "Not a person id" });
    const person = await viewer(c).personPage(id);
    if (!person) throw new HTTPException(404, { message: "No such person" });
    return c.json(person);
  })
  .get("/search", cacheFor(TTL.search), async (c) => {
    const q = c.req.query("q")?.trim();
    return c.json({ items: q ? await viewer(c).search(q) : [] });
  })
  // What's out and coming on this person's list: the last week and the next month.
  .get("/calendar", cacheFor(TTL.calendar), async (c) => c.json({ items: (await viewer(c).calendar()).entries }))

  // A title or episode by what an older app or an old link called it, as its catalogue ids:
  // `ref` is "tmdb:movie:603", "anilist:show:154587" or a catalogue id, with `season` and
  // `episode` for an episode. Answers `{ ref, type, itemId }`; `itemId` is null for a show.
  .get("/lookup", cacheFor(TTL.title), async (c) => {
    const h = c.var.household;
    const title = await titleOf(h, (c.req.query("ref") ?? "").slice(0, 100), h.tmdbV2);
    const season = optionalInt(c.req.query("season"));
    const episode = optionalInt(c.req.query("episode"));
    if (title.ref.type === "show" && season === undefined && episode === undefined) return c.json({ ref: title.ref.id, type: "show", itemId: null });
    const target = await targetOf(h, title, season, episode, h.tmdbV2);
    const item = await h.itemOf(target, h.tmdbV2);
    if (!item) throw new HTTPException(404, { message: "That episode isn't in the catalogue." });
    return c.json({ ref: target.titleId, type: title.ref.type, itemId: item.episodeId ?? item.titleId });
  })

  // MARK: - Yours

  // Home's rails that are this person's (Continue Watching, Up Next, My List, their picks),
  // as they are now: to bring them up to date without the rest of Home.
  .get("/me/rails", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(railsOf(await viewer(c).homeProfile()));
  })

  .get("/me/watchlist", async (c) => c.json({ items: await viewer(c).watchlist() }))
  .put("/me/watchlist/:titleId", async (c) => {
    const ref = await titleAt(c, c.req.param("titleId"));
    // Nothing above the profile's content limit goes on its list (taking it off is fine).
    await viewer(c).assertMayList(ref, true);
    await c.var.services.progress.setWatchlist(userOf(c), ref, true);
    return noContent(c);
  })
  .delete("/me/watchlist/:titleId", async (c) => {
    await c.var.services.progress.setWatchlist(userOf(c), await titleAt(c, c.req.param("titleId")), false);
    return noContent(c);
  })

  .put("/me/ratings/:titleId", async (c) => {
    const { rating } = await body(c, z.object({ rating: z.enum(["down", "up", "love"]) }));
    await viewer(c).rate(await titleAt(c, c.req.param("titleId")), rating);
    return noContent(c);
  })
  .delete("/me/ratings/:titleId", async (c) => {
    await viewer(c).rate(await titleAt(c, c.req.param("titleId")), null);
    return noContent(c);
  })

  // "Remind me" when a title comes out.
  .put("/me/reminders/:titleId", async (c) => {
    const ref = await titleAt(c, c.req.param("titleId"));
    await viewer(c).assertMayList(ref, true);
    await c.var.services.progress.setReminder(userOf(c), ref, true);
    return noContent(c);
  })
  .delete("/me/reminders/:titleId", async (c) => {
    await c.var.services.progress.setReminder(userOf(c), await titleAt(c, c.req.param("titleId")), false);
    return noContent(c);
  })

  // Where they are in a film or episode (sent as they watch).
  .put("/me/progress/:itemId", async (c) => {
    const input = await body(c, z.object({ positionMs: z.number().min(0), durationMs: z.number().min(0), sessionId: z.string().max(200).optional() }));
    const { item } = await watchedAt(c, c.req.param("itemId"));
    if (input.sessionId) await viewer(c).touchPlay(input.sessionId);
    const row = await c.var.services.progress.record(userOf(c), item, input.positionMs, input.durationMs);
    return c.json({ positionMs: row.positionMs, durationMs: row.durationMs, completed: row.completed });
  })
  .put("/me/watched/:itemId", async (c) => {
    await c.var.services.progress.setWatched(userOf(c), (await watchedAt(c, c.req.param("itemId"))).item, true);
    return noContent(c);
  })
  .delete("/me/watched/:itemId", async (c) => {
    await c.var.services.progress.setWatched(userOf(c), (await watchedAt(c, c.req.param("itemId"))).item, false);
    return noContent(c);
  })
  // Off Continue Watching and Up Next until it's watched again; progress is kept.
  .delete("/me/continue-watching/:titleId", async (c) => {
    await c.var.services.progress.hideFromContinue(userOf(c), await titleAt(c, c.req.param("titleId")));
    return noContent(c);
  })

  // The copy they play of a film or episode, so Play goes back to it on every device.
  .put("/me/picks/:itemId", async (c) => {
    const { candidateId } = await body(c, z.object({ candidateId: z.string().max(200) }));
    const { item: _, ...target } = await watchedAt(c, c.req.param("itemId"));
    await viewer(c).setPick(target, candidateId);
    return noContent(c);
  })
  .delete("/me/picks/:itemId", async (c) => {
    const { item: _, ...target } = await watchedAt(c, c.req.param("itemId"));
    await viewer(c).setPick(target, null);
    return noContent(c);
  })

  // What they watched, newest first: `before` is the `next` of the page before.
  .get("/me/history", async (c) => {
    const page = await viewer(c).history({ before: optionalInt(c.req.query("before")), limit: optionalInt(c.req.query("limit")) });
    return c.json({ items: page.items, next: page.next });
  })
  .get("/me/stats", async (c) => c.json(await viewer(c).stats()))

  // MARK: - Playback

  .post("/playback-sessions", async (c) => {
    const input = await body(c, z.object({ ...watchItem, ...prepareFields, startMs: z.number().min(0).optional() }));
    const { itemId, ...rest } = input;
    const { item: _, ...target } = await watchedAt(c, itemId);
    return needsProbe(c, () => playLinks(viewer(c).play({ ...rest, ...target })), 201);
  })
  // A fresh link for a play whose TorBox link expired.
  .post("/playback-sessions/:id/links", async (c) => {
    const url = await viewer(c).refreshPlayLink(c.req.param("id"));
    if (!url) throw new HTTPException(404, { message: "No such playback session" });
    return c.json({ url }, 201);
  })
  .delete("/playback-sessions/:id", async (c) => {
    await viewer(c).stopPlay(c.req.param("id"));
    return noContent(c);
  })
  // What went wrong with a play (it failed, or played only after switching copies or file
  // servers), for the household's admins. A play can fail before it has a session: its own resource.
  .post("/playback-reports", async (c) => {
    const text = (max: number) => z.string().max(4000).transform((s) => s.slice(0, max));
    // A host name only (never a URL, which could carry a TorBox key).
    const server = z.object({ host: z.string().max(255).regex(/^[A-Za-z0-9.-]+(?::\d{1,5})?$/, "Not a host name"), error: text(500) });
    const attempt = z.object({ fileId: z.number().int().optional(), copy: text(200).optional(), stage: text(40).optional(), error: text(1000).optional(), servers: z.array(server).max(10).optional() });
    const input = await body(c, z.object({ ...watchItem, outcome: z.enum(["failed", "recovered"]), message: text(1000), attempts: z.array(attempt).max(10).default([]), appVersion: text(40).optional() }));
    const { itemId, ...report } = input;
    const { item: _, ...target } = await watchedAt(c, itemId);
    const device = describeDevice(c);
    await viewer(c).reportPlay({ ...report, target }, { deviceName: device.deviceName, deviceModel: device.deviceModel, location: device.location });
    return c.body(null, 201);
  })

  // A file to download and watch offline (iPhone and iPad): its link and how to play it.
  .post("/downloads", async (c) => {
    const { itemId, ...rest } = await body(c, z.object({ ...watchItem, ...prepareFields }));
    const { item: _, ...target } = await watchedAt(c, itemId);
    return needsProbe(c, () => playLinks(viewer(c).prepareDownload({ ...rest, ...target })), 201);
  })

  // A file on this server's disk, for downloading (TorBox files download from TorBox).
  .get("/files/:id/content", async (c) => {
    const path = await viewer(c).localPath(intParam(c, "id"));
    if (!path) throw new HTTPException(404, { message: "No such file" });
    return serveRange(path, c.req.header("range"));
  })
  // A fresh link for a download whose link expired.
  .post("/files/:id/links", async (c) => {
    const id = intParam(c, "id");
    const url = await viewer(c).fileLink(id);
    return c.json({ url: url ?? `/api/v2/files/${id}/content` }, 201);
  })
  // Media info the app read from a file (a play answered 428): codecs, tracks, length.
  .put("/files/:id/media-info", async (c) => {
    const info = await body(c, mediaInfoSchema);
    if (!(await viewer(c).acceptProbe(intParam(c, "id"), info))) throw new HTTPException(404, { message: "No such file" });
    return noContent(c);
  })

  // A subtitle from one of the household's subtitle add-ons, as WebVTT (the token is from a play).
  .get("/subtitles/:file{[A-Za-z0-9_-]{1,4096}\\.vtt}", async (c) => {
    const token = c.req.param("file").replace(/\.vtt$/, "");
    let vtt: string | null;
    try {
      vtt = await c.var.household.addonSubtitleVtt(token);
    } catch {
      throw new HTTPException(502, { message: "Couldn't download that subtitle. Try another one." });
    }
    if (vtt === null) throw new HTTPException(404, { message: "That subtitle isn't available any more." });
    return c.body(vtt, 200, { "Content-Type": "text/vtt; charset=utf-8", "Cache-Control": "private, max-age=21600" });
  });
