import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { newSetupCode } from "../src/setupCode";
import { followLink, MessageVideoError, setResolverForTests } from "../src/sources/addons";
import { fakeTmdb, startTestServer, type TestServer } from "./helpers";

const GB = 1_000_000_000;

/**
 * An add-on like ElfHosted's: each search gives new links, tied to who asked, and a link
 * from before leads to a short clip saying so, answered as if it were the file.
 */
describe("an add-on whose links stop working", () => {
  let server: TestServer;
  let token: string;
  /** Links from searches before this one lead to the message. */
  let oldest = 0;
  let search = 0;
  /** Copies whose links never work, however new. */
  const broken = new Set<string>();
  const caps = { containers: ["mp4"], videoCodecs: ["h264", "hevc"], audioCodecs: ["aac"], maxHeight: 2160, hdr: [], dvProfiles: [], deviceRemux: true };
  const info = (durationMs: number) => ({ container: "mkv", durationMs, video: { index: 0, codec: "h264", width: 1920, height: 1080, fps: 24, bitDepth: 8, hdr: null }, audio: [{ index: 1, codec: "aac", channels: 2, language: "eng", isDefault: true }], subtitles: [], chapters: [] });
  const play = (more: object = {}) => server.request("/api/play", { method: "POST", token, json: { mediaType: "movie", tmdbId: 10378, caps, ...more } });
  const files: Record<string, number> = {};

  beforeAll(async () => {
    setResolverForTests(async () => ["93.184.215.14"]);
    const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } });
    const stream = (copy: string, name: string, size: number) => ({ name: `Elf ⚡ ${copy}`, title: name, url: `https://elf.example/playback/${copy}/${search}`, behaviorHints: { filename: name, videoSize: size } });
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.hostname === "api.themoviedb.org") return fakeTmdb(input, init);
      if (url.hostname === "elf.example") {
        if (url.pathname.endsWith("/manifest.json")) return json({ id: "elf", name: "Elf", resources: ["stream"], types: ["movie"], idPrefixes: ["tt"] });
        if (url.pathname.startsWith("/cfg/stream/movie/")) {
          search++;
          return json({ streams: [stream("1080p", "Big.Buck.Bunny.2008.1080p.WEB.mkv", 2 * GB), stream("720p", "Big.Buck.Bunny.2008.720p.WEB.mkv", GB)] });
        }
        const [, copy, n] = /^\/playback\/(\w+)\/(\d+)$/.exec(url.pathname)!;
        const ok = Number(n) >= oldest && !broken.has(copy!);
        return new Response(null, { status: 302, headers: { Location: ok ? `https://cdn.example/${copy}/${n}.mkv` : "https://slate.elfhosted.com/ip.mp4" } });
      }
      if (url.hostname === "cdn.example" || url.hostname === "slate.elfhosted.com") return new Response("x", { status: 206 });
      return new Response("unexpected " + url, { status: 500 });
    }) as typeof fetch;
    server = await startTestServer(fakeFetch, { ffmpeg: null, keys: { tmdbApiKey: "test-key" } });
    token = ((await (await server.request("/api/setup/admin", { method: "POST", ip: "127.0.0.1", json: { setupCode: await newSetupCode(server.services.db), username: "aa", password: "password1" } })).json()) as { token: string }).token;
    expect((await server.request("/api/admin/addons", { method: "POST", token, json: { url: "https://elf.example/cfg/manifest.json" } })).status).toBe(201);
    // Both copies played once, so they're in the library and read.
    const { items } = (await (await server.request("/api/sources?mediaType=movie&tmdbId=10378&discover=1", { token })).json()) as { items: { id: string; name: string }[] };
    for (const copy of ["1080p", "720p"]) {
      const res = await play({ candidateId: items.find((i) => i.name.includes(copy))!.id });
      expect(res.status).toBe(428);
      files[copy] = ((await res.json()) as { needsProbe: { fileId: number } }).needsProbe.fileId;
      expect((await server.request(`/api/files/${files[copy]}/probe`, { method: "POST", token, json: info(596_000) })).status).toBe(200);
    }
  }, 60_000);

  afterAll(() => server.services.shutdown());

  /** What the server remembers of links and failures, gone (a new Worker). */
  const forget = async () => {
    const playback = (await server.household()).playback as unknown as { links: Map<number, unknown>; linkFailures: Map<number, unknown> };
    playback.links.clear();
    playback.linkFailures.clear();
  };

  test("coming back to a copy plays it from a new link", async () => {
    await forget();
    oldest = search + 1; // every link given so far is dead
    const res = await play();
    expect(res.status).toBe(200);
    expect(((await res.json()) as { url: string }).url).toBe(`https://cdn.example/1080p/${search}.mkv`);
  });

  test("a new link that leads to the message too is asked for once more", async () => {
    await forget();
    const before = search;
    oldest = before + 2; // the first search's links don't work, the second's do
    const res = await play({ candidateId: `file:${files["1080p"]}` });
    expect(((await res.json()) as { url: string }).url).toBe(`https://cdn.example/1080p/${before + 2}.mkv`);
    expect(search).toBe(before + 2);
  });

  test("a copy that still won't play gives way to the next, unless it was picked", async () => {
    await forget();
    broken.add("1080p");
    const res = await play();
    expect(res.status).toBe(200);
    expect((await res.json()) as object).toMatchObject({ url: `https://cdn.example/720p/${search}.mkv`, candidate: { fileId: files["720p"] } });
    const picked = await play({ candidateId: `file:${files["1080p"]}` });
    expect(picked.status).toBe(502);
    expect(await picked.text()).toContain("Elf couldn't play this copy just now");
    // Nothing left: the reason, not "nothing turned up"; and the same while it's passed over.
    broken.add("720p");
    await forget();
    for (let i = 0; i < 2; i++) {
      const none = await play();
      expect(none.status).toBe(502);
      expect(await none.text()).toContain("Elf couldn't play this copy just now");
    }
    broken.clear();
  });

  test("a film's length comes from the catalogue; an episode it doesn't have, none", async () => {
    const { library } = await server.household();
    const film = (await library.get(files["1080p"]!))!;
    expect(await library.runtimeMs(film)).toBe(10 * 60_000);
    expect(await library.runtimeMs({ ...film, mediaType: "episode", season: 1, episode: 1 })).toBeNull();
  });

  test("a message's details are never kept as the film's, and ones kept before are read again", async () => {
    const { library } = await server.household();
    const id = files["1080p"]!;
    const kept = async () => JSON.parse((await library.get(id))!.probeJson!).durationMs;
    library.runtimeMs = async () => 98 * 60_000;
    await library.saveProbe(id, info(120_000) as never);
    await forget();
    expect((await play({ candidateId: `file:${id}` })).status).toBe(428);
    await server.request(`/api/files/${id}/probe`, { method: "POST", token, json: info(5_000) });
    expect(await kept()).toBe(120_000);
    await server.request(`/api/files/${id}/probe`, { method: "POST", token, json: info(5_880_000) });
    expect(await kept()).toBe(5_880_000);
    expect((await play({ candidateId: `file:${id}` })).status).toBe(200);
  });
});

test("a link that answers with a fraction of the file is a message", async () => {
  setResolverForTests(async () => ["93.184.215.14"]);
  const addon = { url: "https://a.example/manifest.json", allowPrivate: false };
  const answers = (range: string) => (async () => new Response("x", { status: 206, headers: { "content-range": range } })) as unknown as typeof fetch;
  await expect(followLink("https://a.example/f", addon, answers("bytes 0-0/6405925"), GB)).rejects.toBeInstanceOf(MessageVideoError);
  expect(await followLink("https://a.example/f", addon, answers("bytes 0-0/998000000"), GB)).toBe("https://a.example/f");
  // Nothing to compare with.
  expect(await followLink("https://a.example/f", addon, answers("bytes 0-0/6405925"))).toBe("https://a.example/f");
});
