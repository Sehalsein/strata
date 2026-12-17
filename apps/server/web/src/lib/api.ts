import type { AdoptionLeft, AdoptionRun,
  StreamAddon,
  PageId,
  PageLayout,
  AnilistResult,
  AdminStatus,
  FsListing,
  LibraryFile,
  LibraryFilters,
  LogEntry,
  SecretKey,
  ServerInfo,
  Settings,
  SettingsResponse,
  TmdbResult,
  TorboxAccount,
  UpdateStatus,
  ContentLimit,
  HouseholdDevice,
  SignInCode,
  InvitationInfo,
  PlayReport,
  PlayLink,
  ArtworkSlot,
  CatalogueDetail,
  SeasonGrouping,
  SeasonGroupingMode,
  SeasonPart,
  CatalogueEpisode,
  CatalogueKind,
  CatalogueSource,
  CatalogueTitleRow,
  NewCatalogueTitle,
  TitlePatch,
} from "./types";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/**
 * How requests authenticate. Owned by lib/auth-client.ts (the only module that knows about
 * sessions): the dashboard's sessions are same-origin cookies, so it adds no headers and only
 * hears about 401s.
 */
export interface ApiAuth {
  /** Headers for an authenticated request (e.g. a bearer token); {} for cookie sessions. */
  headers(): Record<string, string>;
  /** Called once when an authenticated request comes back 401. */
  onUnauthorized(): void;
}
let auth: ApiAuth = { headers: () => ({}), onUnauthorized: () => {} };
export function configureApiAuth(next: ApiAuth) {
  auth = next;
}

/** The request got no answer (the server is down or restarting), as opposed to an error from it. */
export const isUnreachable = (err: unknown) => err instanceof ApiError && err.status === 0;

export async function request<T>(method: string, path: string, body?: unknown, opts: { auth?: boolean } = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (opts.auth !== false) Object.assign(headers, auth.headers());
  // A file goes as it is (an uploaded picture); anything else as JSON.
  const raw = body instanceof Blob;
  if (raw) headers["Content-Type"] = body.type || "application/octet-stream";
  else if (body !== undefined) headers["Content-Type"] = "application/json";

  let res: Response;
  try {
    res = await fetch(`/api${path}`, { method, headers, body: body === undefined ? undefined : raw ? body : JSON.stringify(body) });
  } catch {
    throw new ApiError("Can't reach the server", 0);
  }

  let data: unknown = null;
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (!res.ok) {
    const err = data as { error?: string; issues?: { path?: (string | number)[]; message?: string }[] } | null;
    let message = err?.error ?? `Request failed (${res.status})`;
    const issue = err?.issues?.[0];
    if (issue?.message) message = `${issue.path?.length ? `${issue.path.join(".")}: ` : ""}${issue.message}`;
    if (res.status === 401 && opts.auth !== false) auth.onUnauthorized();
    throw new ApiError(message, res.status);
  }
  return data as T;
}

const q = (params: Record<string, string | number | undefined>) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") s.set(k, String(v));
  const str = s.toString();
  return str ? `?${str}` : "";
};

export const api = {
  info: () => request<ServerInfo>("GET", "/info", undefined, { auth: false }),

  /** A member's name, kids flag and content limit in the active household (its admins). */
  updateMember: (memberId: string, patch: { name?: string; contentLimit?: ContentLimit; isKids?: boolean; removePin?: true }) =>
    request<{ id: string; name?: string; contentLimit: ContentLimit; isKids: boolean }>("PATCH", `/household/members/${encodeURIComponent(memberId)}`, patch),

  /** Which members of the active household have a profile PIN. */
  memberPins: () => request<{ memberIds: string[] }>("GET", "/household/members/pins"),

  /** Whose accounts the signed-in person may manage in the active household (reset, data, delete). */
  manageable: () => request<{ userIds: string[] }>("GET", "/household/manageable"),

  /** A member's sign-in QR code (works once, for a minute; ask again every 30 seconds). */
  signInCode: (memberId: string) =>
    request<SignInCode>("POST", `/household/members/${encodeURIComponent(memberId)}/sign-in-code`),

  /** An invitation's details and its link at an address phones can reach (for its QR code). */
  invitation: (invitationId: string) => request<InvitationInfo>("GET", `/invitations/${encodeURIComponent(invitationId)}`),

  status: () => request<AdminStatus>("GET", "/admin/status"),
  adoption: () => request<AdoptionLeft>("GET", "/admin/adoption"),
  runAdoption: () => request<AdoptionRun>("POST", "/admin/adoption/run"),
  settings: () => request<SettingsResponse>("GET", "/admin/settings"),
  updateSettings: (patch: Partial<Settings>) => request<{ settings: Settings }>("PATCH", "/admin/settings", patch),
  setSecret: (key: SecretKey, value: string | null) => request<{ ok: true }>("PUT", `/admin/secrets/${key}`, { value }),
  torboxAccount: () => request<TorboxAccount>("GET", "/admin/torbox/account"),
  pages: () => request<{ pages: PageLayout[]; maxAddonRows: number }>("GET", "/admin/pages"),
  /** The whole list, in order; an empty list puts the page back to its defaults. */
  setPage: (page: PageId, rows: { id: string; on: boolean; name?: string; count?: number }[]) => request<{ pages: PageLayout[] }>("PUT", `/admin/pages/${page}`, { rows }),
  addons: () => request<{ items: StreamAddon[] }>("GET", "/admin/addons"),
  addAddon: (url: string) => request<StreamAddon>("POST", "/admin/addons", { url }),
  updateAddon: (id: string, patch: { enabled?: boolean; index?: number; url?: string; homeCatalogs?: string[] }) => request<{ items: StreamAddon[] }>("PATCH", `/admin/addons/${encodeURIComponent(id)}`, patch),
  removeAddon: (id: string) => request<{ ok: true }>("DELETE", `/admin/addons/${encodeURIComponent(id)}`),
  removeAllAddons: () => request<{ ok: true }>("DELETE", "/admin/addons"),
  refreshAddons: () => request<{ items: StreamAddon[]; failed: string[] }>("POST", "/admin/addons/refresh"),
  /** Where the add-on's own configure page opens (a redirect, so its URL never reaches the page). */
  addonConfigureUrl: (id: string) => `/api/admin/addons/${encodeURIComponent(id)}/configure`,
  fs: (path?: string) => request<FsListing>("GET", `/admin/fs${q({ path })}`),
  runJob: (name: string) => request<{ ok: true }>("POST", `/admin/jobs/${encodeURIComponent(name)}/run`),

  files: (params: LibraryFilters) =>
    request<{ items: LibraryFile[]; total: number }>("GET", `/admin/files${q({ ...params })}`),
  /** By the title's catalogue id, an AniList entry's ref (its episode as AniList numbers it), or TMDB's id and type. */
  matchFile: (fileId: number, input: { ref: string; season?: number; episode?: number } | { type: "movie" | "show"; tmdbId: number; season?: number; episode?: number }) =>
    request<{ ok: true }>("POST", `/admin/files/${fileId}/match`, input),
  /** A fresh link to play a file in the dashboard (a new TorBox link each time). */
  playLink: (fileId: number) => request<PlayLink>("POST", `/admin/files/${fileId}/play-link`),
  ignoreFile: (fileId: number) => request<{ ok: true }>("POST", `/admin/files/${fileId}/ignore`),
  unignoreFile: (fileId: number) => request<{ ok: true }>("POST", `/admin/files/${fileId}/unignore`),
  tmdbSearch: (query: string, type: "movie" | "show") => request<{ items: TmdbResult[] }>("GET", `/admin/tmdb/search${q({ q: query, type })}`),
  anilistSearch: (query: string) => request<{ items: AnilistResult[] }>("GET", `/admin/anilist/search${q({ q: query })}`),

  updateStatus: () => request<UpdateStatus>("GET", "/admin/update"),
  checkUpdate: () => request<UpdateStatus>("POST", "/admin/update/check"),
  applyUpdate: () => request<UpdateStatus>("POST", "/admin/update/apply"),

  /** Every device signed in to the household, with whose it is (its admins). */
  devices: () => request<{ items: HouseholdDevice[] }>("GET", "/admin/devices"),
  signOutDevice: (id: string) => request<{ ok: true }>("DELETE", `/admin/devices/${encodeURIComponent(id)}`),
  stopSession: (id: string) => request<{ ok: true }>("DELETE", `/admin/sessions/${encodeURIComponent(id)}`),
  playReports: (limit = 50) => request<{ items: PlayReport[] }>("GET", `/admin/play-reports${q({ limit })}`),
  clearPlayReports: () => request<{ ok: true }>("DELETE", "/admin/play-reports"),
  logs: (limit = 500) => request<{ items: LogEntry[] }>("GET", `/admin/logs${q({ limit })}`),

  /** The server's own catalogue (its admin): titles, their details, seasons, links and artwork. */
  catalogue: {
    search: (params: { q?: string; source?: CatalogueSource; kind?: CatalogueKind; page?: number }) =>
      request<{ items: CatalogueTitleRow[]; total: number }>("GET", `/admin/catalogue/titles${q({ ...params })}`),
    get: (id: string) => request<CatalogueDetail>("GET", `/admin/catalogue/titles/${encodeURIComponent(id)}`),
    create: (input: NewCatalogueTitle) => request<{ id: string }>("POST", "/admin/catalogue/titles", input),
    /** Brings a title in from TMDB or AniList (or finds it, if it's here already). */
    import: (input: { source: "tmdb"; kind: CatalogueKind; id: number } | { source: "anilist"; id: number }) => request<{ id: string }>("POST", "/admin/catalogue/import", input),
    update: (id: string, patch: TitlePatch) => request<CatalogueDetail>("PATCH", `/admin/catalogue/titles/${encodeURIComponent(id)}`, patch),
    /** Fetches it again from every site it's linked to; those that failed are listed. */
    refresh: (id: string) => request<CatalogueDetail & { failed: { link: string; message: string }[] }>("POST", `/admin/catalogue/titles/${encodeURIComponent(id)}/refresh`),
    remove: (id: string) => request<null>("DELETE", `/admin/catalogue/titles/${encodeURIComponent(id)}`),
    unlock: (id: string, field: string) => request<null>("DELETE", `/admin/catalogue/titles/${encodeURIComponent(id)}/locks/${encodeURIComponent(field)}`),
    addLink: (id: string, link: { provider: string; externalId: string; seasonNumber?: number | null; episodeOffset?: number }) =>
      request<null>("POST", `/admin/catalogue/titles/${encodeURIComponent(id)}/links`, link),
    removeLink: (id: string, provider: string, externalId: string) =>
      request<null>("DELETE", `/admin/catalogue/titles/${encodeURIComponent(id)}/links/${encodeURIComponent(provider)}/${encodeURIComponent(externalId)}`),
    seasonGrouping: (id: string) => request<{ grouping: SeasonGrouping | null }>("GET", `/admin/catalogue/titles/${encodeURIComponent(id)}/season-grouping`),
    /** Groups a TMDB show's seasons anew; its episodes, files and links move at once. */
    setSeasonGrouping: (id: string, input: { mode: SeasonGroupingMode; parts?: SeasonPart[] }) =>
      request<{ grouping: SeasonGrouping | null; title: CatalogueDetail; failed: { link: string; message: string }[] }>("PUT", `/admin/catalogue/titles/${encodeURIComponent(id)}/season-grouping`, input),
    addSeason: (id: string, input: { seasonNumber?: number; name?: string | null; airDate?: string | null; episodes?: number }) =>
      request<{ id: string }>("POST", `/admin/catalogue/titles/${encodeURIComponent(id)}/seasons`, input),
    updateSeason: (seasonId: string, patch: { name?: string | null; overview?: string | null; airDate?: string | null }) =>
      request<null>("PATCH", `/admin/catalogue/seasons/${encodeURIComponent(seasonId)}`, patch),
    removeSeason: (seasonId: string) => request<null>("DELETE", `/admin/catalogue/seasons/${encodeURIComponent(seasonId)}`),
    episodes: (seasonId: string) => request<{ items: CatalogueEpisode[] }>("GET", `/admin/catalogue/seasons/${encodeURIComponent(seasonId)}/episodes`),
    addEpisodes: (seasonId: string, count: number) => request<null>("POST", `/admin/catalogue/seasons/${encodeURIComponent(seasonId)}/episodes`, { count }),
    updateEpisode: (episodeId: string, patch: { episodeNumber?: number; name?: string | null; overview?: string | null; airDate?: string | null; runtimeMin?: number | null }) =>
      request<null>("PATCH", `/admin/catalogue/episodes/${encodeURIComponent(episodeId)}`, patch),
    removeEpisode: (episodeId: string) => request<null>("DELETE", `/admin/catalogue/episodes/${encodeURIComponent(episodeId)}`),
    /** Chooses the picture for a slot; null goes back to the best fit. */
    pick: (id: string, slot: ArtworkSlot, imageId: string | null) => request<null>("PUT", `/admin/catalogue/titles/${encodeURIComponent(id)}/artwork/${slot}`, { imageId }),
    upload: (id: string, kind: "poster" | "backdrop" | "logo" | "banner", file: Blob) =>
      request<{ id: string; width: number; height: number }>("POST", `/admin/catalogue/titles/${encodeURIComponent(id)}/images${q({ kind })}`, file),
    updateImage: (imageId: string, patch: { focusX?: number | null; focusY?: number | null; hidden?: boolean; language?: string | null }) =>
      request<null>("PATCH", `/admin/catalogue/images/${encodeURIComponent(imageId)}`, patch),
    removeImage: (imageId: string) => request<null>("DELETE", `/admin/catalogue/images/${encodeURIComponent(imageId)}`),
  },
};

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** Where the privacy page is: the public site in front of the server when there is one, else this one. */
export function privacyUrl(info: { siteUrl?: string | null } | undefined): string {
  return info?.siteUrl ? `${info.siteUrl.replace(/\/+$/, "")}/privacy` : "/privacy";
}
