// Writes data/catalogue.json: everything the demo shows, as a Strata server tells it.
//
//   bun scripts/snapshot.ts [--server http://localhost:8420]
//
// Run it after changing data/library.json (the titles, and where each video is). It needs a
// Strata server that has its TMDB key, where you're signed in: it shows a code to approve
// there, as a TV does, and reads the titles' pages. Then it reads each video's length,
// codecs and tracks from the video itself (ffprobe).
import { join } from "node:path";
import { bucketFrom, videoLink } from "../src/links";
import type { Catalogue, PersonPage, Season, Title, TitlePage, Video } from "../src/types";

interface LibraryEntry {
  type: "movie" | "show";
  title: string;
  year: number;
  /** TMDB's id, for links that name it (strata://movie/992). Without one the title is found by name and year. */
  tmdb?: number;
  /** A film's video: a public https address, or a file's key in the bucket. */
  video?: string;
  /** A show's, by episode ("1x19"). */
  episodes?: Record<string, string>;
}

const at = process.argv.indexOf("--server");
const server = (at > 0 ? process.argv[at + 1]! : "http://localhost:8420").replace(/\/+$/, "");
const out = join(import.meta.dir, "../data/catalogue.json");
const library = (await Bun.file(join(import.meta.dir, "../data/library.json")).json()) as LibraryEntry[];
const previous = (await Bun.file(out).exists()) ? ((await Bun.file(out).json()) as Catalogue) : null;

const post = (path: string, body: unknown) => fetch(server + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

async function signIn(): Promise<string> {
  const client_id = "strata-apple-tv";
  const code = (await (await post("/api/auth/device/code", { client_id })).json()) as { device_code: string; user_code: string; interval: number };
  console.log(`Approve this in the next few minutes: ${server}/link?user_code=${code.user_code}`);
  for (;;) {
    await Bun.sleep(code.interval * 1000);
    const res = await post("/api/auth/device/token", { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: code.device_code, client_id });
    const answer = (await res.json()) as { access_token?: string; error?: string };
    if (answer.access_token) return answer.access_token;
    if (answer.error !== "authorization_pending" && answer.error !== "slow_down") throw new Error(`Not signed in: ${answer.error}`);
  }
}
const headers = { Authorization: `Bearer ${await signIn()}` };

async function get<T>(path: string): Promise<T> {
  const res = await fetch(server + path, { headers });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

/** `work` on every item, a few at a time, in order. */
async function each<T, R>(items: T[], work: (item: T) => Promise<R>, atOnce = 4): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: atOnce }, async () => {
      for (let i = next++; i < items.length; i = next++) results[i] = await work(items[i]!);
    }),
  );
  return results;
}

/**
 * A picture's public address at TMDB. The server gives its own address for it, which sends
 * to TMDB at each size until the server has its own copy of that size; with a copy of every
 * size, it's the address found last time.
 */
async function picture(url: string | null, size: string, known?: string | null): Promise<string | null> {
  if (!url) return null;
  if (!url.startsWith(`${server}/api/images/`)) return url;
  for (const asked of ["w342", "w780", "w1280", "original"]) {
    const res = await fetch(url.replace(/[^/]+$/, asked), { redirect: "manual" });
    const file = /^https:\/\/image\.tmdb\.org\/t\/p\/\w+(\/.+)$/.exec(res.headers.get("Location") ?? "")?.[1];
    if (file) return `https://image.tmdb.org/t/p/${size}${file}`;
  }
  if (known) return known;
  throw new Error(`${url} is the server's own copy: there's no public address to give for it. Use a server that hasn't shown this title yet.`);
}

async function find(entry: LibraryEntry): Promise<string> {
  if (entry.tmdb) return (await get<{ ref: string }>(`/api/v2/lookup?ref=tmdb:${entry.type}:${entry.tmdb}`)).ref;
  const { items } = await get<{ items: { ref: string; type: string; title: string; year: number | null }[] }>(`/api/v2/search?q=${encodeURIComponent(entry.title)}`);
  const found = items.find((i) => i.type === entry.type && i.title === entry.title && i.year === entry.year);
  if (!found) throw new Error(`No ${entry.type} called ${entry.title} (${entry.year})`);
  return found.ref;
}

const bucket = bucketFrom(process.env);
let files = 0;

/** What a video is, read from the video. */
async function probe(source: string, of: { titleId: string; itemId: string; season?: number; episode?: number }): Promise<Video> {
  const fileId = ++files;
  const url = await videoLink({ source, durationMs: 0 }, bucket);
  const run = Bun.spawn(["ffprobe", "-v", "error", "-show_format", "-show_streams", "-of", "json", url], { stdout: "pipe", stderr: "pipe" });
  const [json, problem, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
  if (code !== 0) throw new Error(`${source}: ${problem}`);
  const { format, streams } = JSON.parse(json) as {
    format: { duration: string; size: string };
    streams: { index: number; codec_type: string; codec_name: string; width?: number; height?: number; channels?: number; tags?: { language?: string } }[];
  };
  const picture = streams.find((s) => s.codec_type === "video");
  if (!picture) throw new Error(`${source} has no video`);
  return {
    ...of,
    fileId,
    source,
    size: Number(format.size),
    durationMs: Math.round(Number(format.duration) * 1000),
    video: { index: picture.index, codec: picture.codec_name, width: picture.width!, height: picture.height! },
    audio: streams
      .filter((s) => s.codec_type === "audio")
      .map((s) => ({ index: s.index, codec: s.codec_name, channels: s.channels!, ...(s.tags?.language && s.tags.language !== "und" ? { language: s.tags.language } : {}) })),
  };
}

const videos: (() => Promise<Video>)[] = [];
const titles: Title[] = [];
for (const entry of library) {
  const id = await find(entry);
  console.log(`${entry.title} (${entry.year})`);
  // What's this person's or this server's own is left out: the demo fills it in (catalogue.ts).
  const { available, sources, progress, upNext, inWatchlist, myRating, remind, recommendations, related, ...page } = await get<TitlePage & Record<string, unknown>>(`/api/v2/titles/${id}`);
  const title: Title = { id, page, ...(entry.tmdb ? { tmdb: entry.tmdb } : {}) };

  if (entry.type === "movie") {
    videos.push(() => probe(entry.video!, { titleId: id, itemId: id }));
  } else {
    const episodes = Object.entries(entry.episodes!).map(([at, source]) => {
      const [season, episode] = at.split("x").map(Number) as [number, number];
      return { season, episode, source };
    });
    // Only what there is to play: the app offers every episode it lists.
    const numbers = [...new Set(episodes.map((e) => e.season))];
    page.seasons = page.seasons!.filter((s) => numbers.includes(s.season));
    title.seasons = await each(numbers, async (n) => {
      const season = await get<Season>(`/api/v2/titles/${id}/seasons/${n}`);
      return { ...season, episodes: season.episodes.filter((e) => `${n}x${e.episode}` in entry.episodes!).map(({ available, progress, ...e }: Season["episodes"][number] & Record<string, unknown>) => e) } as Season;
    });
    for (const { season, episode, source } of episodes) {
      const itemId = title.seasons.find((s) => s.season === season)?.episodes.find((e) => e.episode === episode)?.id;
      if (!itemId) throw new Error(`${entry.title} has no episode ${season}x${episode}`);
      videos.push(() => probe(source, { titleId: id, itemId, season, episode }));
    }
  }
  titles.push(title);
}

// Everyone in them, with only the demo's titles to their name.
const ids = new Set(titles.map((t) => t.id));
const names = [...new Set(titles.flatMap((t) => [...t.page.cast, ...t.page.crew].flatMap((p) => p.id ?? [])))];
console.log(`Reading ${names.length} people…`);
const people = await each(names, async (id): Promise<PersonPage> => {
  const person = await get<PersonPage & { movies: { ref: string; role?: string }[]; shows: { ref: string; role?: string }[] }>(`/api/v2/people/${id}`);
  const { movies, shows, ...about } = person;
  const credits = [...movies, ...shows].filter((c) => ids.has(c.ref)).map(({ ref, role }) => ({ ref, ...(role ? { role } : {}) }));
  return { ...about, credits };
});

console.log(`Reading ${videos.length} videos…`);
const probed = await each(videos, (read) => read());

// Last: asking for a picture has the server make its own copy, after which it no longer says where it's from.
for (const { page } of titles) {
  const known = previous?.titles.find((t) => t.page.title === page.title && t.page.year === page.year)?.page;
  page.posterUrl = await picture(page.posterUrl, "w780", known?.posterUrl);
  page.backdropUrl = await picture(page.backdropUrl, "w1280", known?.backdropUrl);
  page.logoUrl = await picture(page.logoUrl, "w500", known?.logoUrl);
}

const json = JSON.stringify({ titles, videos: probed, people } satisfies Catalogue, null, 1);
if (json.includes(server) || json.includes("/api/images/")) throw new Error("Something still points at the server it was read from");
await Bun.write(out, `${json}\n`);
console.log(`Wrote ${out}: ${titles.length} titles, ${probed.length} videos, ${people.length} people, ${Math.round(json.length / 1024)} KB`);
process.exit(0);
