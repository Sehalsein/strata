import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { SLOTS } from "../../catalog/store/artwork";
import { LINK_PROVIDERS } from "../../catalog/store/editor";
import { LAYOUT_MODES } from "../../catalog/store/numbering";
import { EDITABLE_FIELDS, FETCHED_LINKS } from "../../catalog/store/sources";
import { CatalogueError } from "../../catalog/store/errors";
import { TmdbError } from "../../catalog/tmdb";
import { ImageError, SIZE_CLASSES } from "../../images/copies";
import { body, optionalInt, requireAuth, requireHousehold, requireServerAdmin, userOf, type Env } from "../context";

/** Uploaded pictures: larger than the API's usual limit on a request (api/app.ts lets this path through). */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").nullable();
const text = (max: number) => z.string().trim().max(max);
const optionalText = (max: number) => z.string().trim().max(max).nullable().transform((v) => v || null);

const titlePatch = z
  .object({
    kind: z.enum(["movie", "show"]),
    title: text(500).min(1),
    originalTitle: text(500).min(1),
    originalLanguage: optionalText(10),
    overview: optionalText(10_000),
    tagline: optionalText(500),
    releaseDate: date,
    lastAirDate: date,
    status: optionalText(60),
    runtimeMin: z.number().int().min(0).max(10_000).nullable(),
    isAnime: z.boolean(),
    adult: z.boolean(),
  })
  .partial()
  .strict();

const link = z.object({
  provider: z.enum(Object.keys(LINK_PROVIDERS) as [string, ...string[]]),
  externalId: text(40).min(1),
  seasonNumber: z.number().int().min(0).max(1000).nullable().optional(),
  episodeOffset: z.number().int().min(0).max(100_000).optional(),
});

/** A stretch of a TMDB season and the season it is here (see SeasonPart). */
const seasonPart = z
  .object({
    tmdbSeason: z.number().int().min(0).max(1000),
    from: z.number().int().min(1).max(100_000),
    season: z.number().int().min(0).max(1000),
    offset: z.number().int().min(0).max(100_000),
  })
  .strict();
const grouping = z.object({ mode: z.enum(LAYOUT_MODES), parts: z.array(seasonPart).max(2000).optional() }).strict();

/** The catalogue's errors, and TMDB's and the image store's, as the API's. */
async function answer<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof CatalogueError || err instanceof ImageError) throw new HTTPException(err.status, { message: err.message });
    if (err instanceof TmdbError) throw new HTTPException(err.status === 404 ? 404 : err.status === 503 ? 503 : 502, { message: err.message });
    throw err;
  }
}

const idParam = (c: Context<Env>, name = "id") => {
  const parsed = uuid.safeParse(c.req.param(name));
  if (!parsed.success) throw new HTTPException(404, { message: "Not found" });
  return parsed.data;
};

/** Pictures, for anyone (the apps load them by address, without signing in): the server's copy, or the source's. */
export const imageRoutes = new Hono<Env>().get("/images/:id/:size", async (c) => {
  const size = z.enum(SIZE_CLASSES).safeParse(c.req.param("size"));
  if (!size.success) throw new HTTPException(404, { message: "Not found" });
  return c.var.services.images.serve(idParam(c), size.data);
});

/**
 * The catalogue in the backoffice, for the server's admin: find titles, change them, bring
 * new ones in from TMDB or AniList (with the admin's household's TMDB key), make ones they
 * don't have, and choose their artwork.
 */
export const catalogueRoutes = new Hono<Env>()
  .use("*", requireAuth, requireServerAdmin)

  .get("/titles", async (c) => {
    const source = z.enum(["tmdb", "anilist", "kitsu", "manual"]).optional().safeParse(c.req.query("source") || undefined);
    const kind = z.enum(["movie", "show"]).optional().safeParse(c.req.query("kind") || undefined);
    return c.json(
      await c.var.services.catalogue.editor.search({
        q: c.req.query("q")?.slice(0, 200),
        source: source.success ? source.data : undefined,
        kind: kind.success ? kind.data : undefined,
        page: Math.max(0, optionalInt(c.req.query("page")) ?? 0),
        perPage: 40,
      }),
    );
  })

  .post("/titles", async (c) => {
    const input = await body(
      c,
      z.object({
        kind: z.enum(["movie", "show"]),
        title: text(500).min(1),
        originalTitle: text(500).optional(),
        overview: optionalText(10_000).optional(),
        releaseDate: date.optional(),
        isAnime: z.boolean().optional(),
        originalLanguage: optionalText(10).optional(),
        links: z.array(link.pick({ provider: true, externalId: true })).max(10).optional(),
      }),
    );
    const id = await answer(() => c.var.services.catalogue.editor.create(input));
    return c.json({ id }, 201);
  })

  .post("/import", requireHousehold, async (c) => {
    const input = await body(c, z.discriminatedUnion("source", [z.object({ source: z.literal("tmdb"), kind: z.enum(["movie", "show"]), id: z.number().int().positive() }), z.object({ source: z.literal("anilist"), id: z.number().int().positive() })]));
    const { importer } = c.var.services.catalogue;
    const h = c.var.household;
    const id = await answer(() => (input.source === "tmdb" ? importer.fromTmdb(h.tmdb, input.kind, input.id) : importer.fromAnilist(input.id, h.tmdb)));
    return c.json({ id });
  })

  .get("/titles/:id", async (c) => c.json(await answer(() => c.var.services.catalogue.editor.get(idParam(c)))))

  .patch("/titles/:id", async (c) => {
    const patch = await body(c, titlePatch);
    await answer(() => c.var.services.catalogue.editor.update(idParam(c), patch));
    return c.json(await c.var.services.catalogue.editor.get(idParam(c)));
  })

  .delete("/titles/:id", async (c) => {
    await answer(() => c.var.services.catalogue.editor.remove(idParam(c)));
    return c.body(null, 204);
  })

  // Brings the title's details in again from every site it's linked to (what the backoffice set stays).
  .post("/titles/:id/refresh", requireHousehold, async (c) => {
    const { editor, importer } = c.var.services.catalogue;
    const id = idParam(c);
    const { links } = await answer(() => editor.get(id));
    if (!links.some((l) => FETCHED_LINKS[l.provider])) throw new HTTPException(409, { message: "This title is kept by hand: there's nothing to refresh it from." });
    const { fetched, failed } = await answer(() => importer.refresh(id, c.var.household.tmdb, { force: true, seasons: "all" }));
    if (failed.length && !fetched.length) throw new HTTPException(502, { message: failed.map((f) => `${f.link}: ${f.message}`).join(" ") });
    return c.json({ ...(await editor.get(id)), failed });
  })

  // How a TMDB show's seasons are grouped: TMDB's seasons, where each stretch of them is here, where the anime id list would put them.
  .get("/titles/:id/season-grouping", async (c) => c.json({ grouping: await answer(() => c.var.services.catalogue.importer.seasonGrouping(idParam(c))) }))

  // Groups them anew: episodes and files move at once; TMDB's names and counts for the seasons as they now are come with a refresh.
  .put("/titles/:id/season-grouping", requireHousehold, async (c) => {
    const input = await body(c, grouping);
    const { editor, importer } = c.var.services.catalogue;
    const id = idParam(c);
    await answer(() => importer.setSeasonGrouping(id, input.mode, input.parts));
    const { failed } = await importer.refresh(id, c.var.household.tmdb, { force: true }).catch((err: unknown) => ({ failed: [{ link: "tmdb_show", message: err instanceof Error ? err.message : String(err) }] }));
    return c.json({ grouping: await importer.seasonGrouping(id), title: await editor.get(id), failed });
  })

  .delete("/titles/:id/locks/:field", async (c) => {
    const field = z.enum(EDITABLE_FIELDS).safeParse(c.req.param("field"));
    if (!field.success) throw new HTTPException(404, { message: "Not found" });
    await c.var.services.catalogue.editor.unlock(idParam(c), field.data);
    return c.body(null, 204);
  })

  .post("/titles/:id/links", async (c) => {
    const input = await body(c, link);
    await answer(() => c.var.services.catalogue.editor.addLink(idParam(c), input));
    return c.body(null, 204);
  })

  .delete("/titles/:id/links/:provider/:externalId", async (c) => {
    await answer(() => c.var.services.catalogue.editor.removeLink(idParam(c), c.req.param("provider"), c.req.param("externalId")));
    return c.body(null, 204);
  })

  .post("/titles/:id/seasons", async (c) => {
    const input = await body(c, z.object({ seasonNumber: z.number().int().min(0).max(1000).optional(), name: optionalText(200).optional(), airDate: date.optional(), episodes: z.number().int().min(0).max(2000).optional() }));
    const id = await answer(() => c.var.services.catalogue.editor.addSeason(idParam(c), input));
    return c.json({ id }, 201);
  })

  .patch("/seasons/:id", async (c) => {
    const patch = await body(c, z.object({ name: optionalText(200), overview: optionalText(10_000), airDate: date }).partial().strict());
    await answer(() => c.var.services.catalogue.editor.updateSeason(idParam(c), patch));
    return c.body(null, 204);
  })

  .delete("/seasons/:id", async (c) => {
    await answer(() => c.var.services.catalogue.editor.removeSeason(idParam(c)));
    return c.body(null, 204);
  })

  .get("/seasons/:id/episodes", async (c) => c.json({ items: await c.var.services.catalogue.editor.episodes(idParam(c)) }))

  .post("/seasons/:id/episodes", async (c) => {
    const { count } = await body(c, z.object({ count: z.number().int().min(1).max(2000) }));
    await answer(() => c.var.services.catalogue.editor.addEpisodes(idParam(c), count));
    return c.body(null, 204);
  })

  .patch("/episodes/:id", async (c) => {
    const patch = await body(c, z.object({ episodeNumber: z.number().int().min(0).max(100_000), name: optionalText(500), overview: optionalText(10_000), airDate: date, runtimeMin: z.number().int().min(0).max(10_000).nullable() }).partial().strict());
    await answer(() => c.var.services.catalogue.editor.updateEpisode(idParam(c), patch));
    return c.body(null, 204);
  })

  .delete("/episodes/:id", async (c) => {
    await answer(() => c.var.services.catalogue.editor.removeEpisode(idParam(c)));
    return c.body(null, 204);
  })

  .put("/titles/:id/artwork/:slot", async (c) => {
    const slot = z.enum(SLOTS).safeParse(c.req.param("slot"));
    if (!slot.success) throw new HTTPException(404, { message: "Not found" });
    const { imageId } = await body(c, z.object({ imageId: uuid.nullable() }));
    await answer(() => c.var.services.catalogue.editor.pick(idParam(c), slot.data, imageId, userOf(c)));
    return c.body(null, 204);
  })

  // A picture uploaded for the title: the file as the request's body, its kind in the query.
  .post("/titles/:id/images", async (c) => {
    const kind = z.enum(["poster", "backdrop", "logo", "banner"]).safeParse(c.req.query("kind"));
    if (!kind.success) throw new HTTPException(400, { message: "Say what kind of picture it is: poster, backdrop, logo or banner" });
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (!bytes.byteLength) throw new HTTPException(400, { message: "The picture is empty" });
    const made = await answer(() => c.var.services.catalogue.editor.upload(idParam(c), kind.data, bytes));
    return c.json(made, 201);
  })

  .patch("/images/:id", async (c) => {
    const patch = await body(c, z.object({ focusX: z.number().min(0).max(1).nullable(), focusY: z.number().min(0).max(1).nullable(), hidden: z.boolean(), language: z.string().regex(/^[a-z]{2}$/).nullable() }).partial().strict());
    await answer(() => c.var.services.catalogue.editor.updateImage(idParam(c), patch));
    return c.body(null, 204);
  })

  .delete("/images/:id", async (c) => {
    await answer(() => c.var.services.catalogue.editor.removeImage(idParam(c)));
    return c.body(null, 204);
  });
