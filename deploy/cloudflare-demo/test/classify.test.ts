import { describe, expect, test } from "bun:test";
import { classify } from "../src/classify";

const ID = "01a28b7b-863e-7863-bc52-d6a11b9d3ec2";
const kind = (method: string, path: string) => classify(method, new URL(`https://demo.test${path}`));

describe("the demo answers what the apps need", () => {
  test.each([
    ["GET", "/api/home/catalog", "api"],
    ["GET", "/api/home/profile", "api"],
    ["GET", "/api/movies", "api"],
    ["GET", "/api/shows", "api"],
    ["GET", "/api/watchlist", "api"],
    ["GET", "/api/titles/tmdb:movie:16093", "api"],
    ["GET", "/api/titles/tmdb:show:1018/seasons/1", "api"],
    ["GET", "/api/rows/home/because%3Amovie%3A27205", "api"],
    ["GET", "/api/rows/movies/movies-spotlight", "api"],
    ["GET", "/api/subtitles/abc_DEF-123.vtt", "api"],
    ["POST", "/api/play", "play"],
    ["POST", "/api/play/pick", "api"],
    ["POST", "/api/play/report", "api"],
    ["PUT", "/api/reminders", "api"],
    ["DELETE", "/api/continue/tmdb:movie:16093", "api"],
    ["GET", "/api/stream/f84bd438eabfa1f2755fd3343be81387/file", "stream"],
    ["GET", "/api/files/9/content", "stream"],
  ])("%s %s", (method, path, expected) => {
    expect(kind(method, path)).toBe(expected as ReturnType<typeof classify>);
  });
});

describe("the same through v2 (apps from 0.8)", () => {
  test.each([
    ["GET", "/api/v2/rails", "api"],
    ["GET", "/api/v2/rails?type=anime", "api"],
    ["GET", "/api/v2/rails/movie:popular", "api"],
    ["GET", `/api/v2/rails/anime%3Agenre%3A${ID}%3AtopRated`, "api"],
    ["GET", "/api/v2/me/rails", "api"],
    ["GET", "/api/v2/me/watchlist", "api"],
    ["GET", "/api/v2/genres?type=show", "api"],
    ["GET", `/api/v2/genres/${ID}?type=show`, "api"],
    ["GET", "/api/v2/search?q=bunny", "api"],
    ["GET", "/api/v2/calendar", "api"],
    ["GET", "/api/v2/lookup?ref=tmdb:movie:16093", "api"],
    ["GET", `/api/v2/people/${ID}`, "api"],
    ["GET", `/api/v2/titles/${ID}`, "api"],
    ["GET", `/api/v2/titles/${ID}/seasons/1`, "api"],
    ["GET", `/api/v2/titles/${ID}/sources?episode=${ID}`, "api"],
    ["GET", "/api/v2/subtitles/abc_DEF-123.vtt", "api"],
    ["GET", "/api/v2/files/9/content", "stream"],
    ["POST", "/api/v2/playback-sessions", "play"],
    ["POST", "/api/v2/downloads", "play"],
    ["POST", `/api/v2/playback-sessions/${ID}/links`, "api"],
    ["POST", "/api/v2/playback-reports", "api"],
    ["POST", "/api/v2/files/9/links", "api"],
    ["PUT", "/api/v2/files/9/media-info", "api"],
    ["PUT", `/api/v2/me/progress/${ID}`, "api"],
    ["PUT", `/api/v2/me/watched/${ID}`, "api"],
    ["DELETE", `/api/v2/me/watched/${ID}`, "api"],
    ["PUT", `/api/v2/me/watchlist/${ID}`, "api"],
    ["DELETE", `/api/v2/me/watchlist/${ID}`, "api"],
    ["PUT", `/api/v2/me/reminders/${ID}`, "api"],
    ["PUT", `/api/v2/me/picks/${ID}`, "api"],
    ["DELETE", `/api/v2/me/continue-watching/${ID}`, "api"],
    ["DELETE", `/api/v2/playback-sessions/${ID}`, "api"],
  ])("%s %s", (method, path, expected) => {
    expect(kind(method, path)).toBe(expected as ReturnType<typeof classify>);
  });
});

describe("and refuses the rest", () => {
  test.each([
    ["GET", "/api/admin/settings"],
    ["POST", "/api/setup/admin"],
    ["POST", "/api/join"],
    ["POST", "/api/auth/update-user"],
    ["POST", "/api/auth/change-password"],
    ["GET", "/api/me/export"],
    ["GET", "/api/files/9/content/../../etc"],
    ["GET", "/api/rows/home/a/b"],
    ["POST", "/api/rows/home/x"],
    ["GET", "/api/v2/admin/settings"],
    ["GET", "/api/v2/rails/a/b"],
    ["GET", `/api/v2/titles/${ID}/else`],
    ["GET", "/api/v2/files/9/content/../../etc"],
    ["POST", `/api/v2/titles/${ID}`],
    ["DELETE", "/api/v2/files/9"],
  ])("%s %s", (method, path) => {
    expect(kind(method, path)).toBeNull();
  });

  test("release search", () => {
    expect(kind("GET", "/api/sources?discover=1")).toBeNull();
    expect(kind("GET", `/api/v2/titles/${ID}/sources?discover=true`)).toBeNull();
  });
});
