# Strata Server — Design

Status: implemented; this describes the code as it is (2026-10-31).

Strata Server is a media service. It presents one **catalog** (TMDB) and, for any title,
resolves a playable stream from **local files** or **TorBox**. The Apple apps talk only to
this server. There is no Jellyfin anywhere in the stack.

## Decisions

| Topic | Decision |
|---|---|
| Modes | One codebase, two modes fixed at build time (`src/mode.ts`): **home** (self-hosted, one server per home) and **cloud** (hosted, many households). |
| Runtimes | Bun (home server, cloud container) and Cloudflare Workers (the cloud server). `#runtime` picks `src/runtime/bun.ts` or `src/runtime/workers.ts` per build. |
| Language / libs | TypeScript, Hono (HTTP), Drizzle on Postgres, Better Auth, Zod, ffmpeg/ffprobe as external tools. |
| Database | Postgres. Home: bundled PGlite in the data folder, or any Postgres via `DATABASE_URL`. Cloud: `DATABASE_URL` (Neon). |
| Distribution | Home: the Mac app (Strata.app) and `bun build --compile` binaries for macOS and Linux, with ffmpeg inside. Cloud: deployed to Workers or as a container. No home Docker image. |
| Server UI | Web dashboard (React + Vite) served at `/`. Home: embedded in the binary, first visit runs setup. Cloud: static assets. |
| Accounts | Better Auth. Households are organizations with owner/admin/member roles; a server admin runs the server. |
| Sources | Local folders (home only) + TorBox. TorBox discovery via each household's add-ons (any Stremio stream add-on: Torrentio, AIOStreams, Comet…, added by manifest URL) and TorBox's own search. |
| Player | The Apple apps keep AVPlayer. TorBox files go straight to the app; the server remuxes or transcodes local files when it has to. |
| Jellyfin | Removed, along with the old Jellyfin-based web and Android TV apps. |

## Modes and runtimes

`src/profile.ts` turns mode × runtime into a `DeploymentProfile`: a list of capabilities
(first-run setup, open sign-up, admins by email, local media, Bonjour, home-network join,
self-update, local state, behind a proxy, timers or cron). Code asks the profile for what it
needs, not for the mode. `/api/info` publishes the public part, so the dashboard and apps
don't work it out again.

| | Home | Cloud |
|---|---|---|
| Accounts | Setup makes the server admin; households grow by invitation | Open sign-up with email confirmation; each account gets a household in onboarding |
| Server admin | The account made at setup | Emails in `STRATA_ADMIN_EMAILS` (once confirmed) |
| Database | Bundled PGlite, or `DATABASE_URL` | `DATABASE_URL` (required) |
| Secret key | `secret.key` in the data folder | `STRATA_SECRET_KEY` |
| Local folders, ffmpeg | Yes | No |
| Bonjour, home-network join | Yes | No |
| Jobs | In-process timers | Cron Triggers on Workers |
| Updates | Self-update (binaries) | Deploy a new version |

A profile marked read-only lets nobody change anything.

## Architecture

```
Apple apps ──HTTP/JSON──► Strata Server
                           ├─ api/          Hono app, middleware, routes/
                           ├─ auth/         Better Auth setup + per-path policy, permissions
                           ├─ household.ts  one household's Library, catalog, playback, discovery, TorBox
                           ├─ catalog/      TMDB/OMDb + cache, anime ids, shelves, search, viewer, content ratings
                           ├─ sources/
                           │   ├─ local/    folder scan
                           │   ├─ torbox/   client, bringing in a played release, cleanup
                           │   ├─ discovery scrapers + TorBox search, cache check, add
                           │   └─ resolver  candidates and ranking
                           ├─ media/        filename parse (anitomy), ffprobe
                           ├─ playback/     decide, prepare, sessions, plays, ffmpeg args, subtitles
                           ├─ jobs.ts       named jobs; cloudSchedule.ts has the schedule
                           ├─ update/       SelfUpdate: signed manifest, verify, swap, rollback
                           ├─ db/           Drizzle schema + migrations (Postgres)
                           ├─ platform/     ffmpeg, Bonjour, keep-awake, service install, launcher
                           ├─ runtime/      Bun vs Workers
                           ├─ main.ts       Bun entry and CLI
                           └─ worker.ts     Workers entry (fetch + scheduled)
```

Everything the Apple apps see is keyed by TMDB id. Where a file lives is a server concern.

**Households.** `Household` (`src/household.ts`) is one household's Strata over its own
settings and TorBox key: `Library`, catalog, calendar, content filter, discovery, TorBox
housekeeping, playback and its plays, plus upkeep (`cleanTorbox`, `scanFolders`,
`setSecret`). Everything reaches the database through household-scoped
stores, so one household never sees another's data. `Viewer` (`src/catalog/viewer.ts`) is
one person's view of it, with their content limit applied: nothing above the limit leaves
it, so a route can't forget to check.

## Accounts and permissions

Accounts are Better Auth (`src/auth/betterAuth.ts`), built from its plugins and hooks, with
no custom auth endpoints.

- **Households** are organizations. Roles: owner, admin, member. Owners and admins run the
  household in the dashboard; members use the apps to watch.
- **Server admin** runs the server (settings, logs, households, updates). Home: the account
  made at setup (with the setup code from the server's log). Cloud: `STRATA_ADMIN_EMAILS`.
- **Watch-only sessions**: a device that joined on the home network without a password
  (`POST /api/join`), a QR sign-in code from the dashboard, or a TV approved with a device
  code. They can watch and pick a household, but only call an allowlist of Better Auth paths.
- Other ways in, when configured: Google, passkeys (on a public HTTPS address).
- Every Better Auth path's extra rules sit in one `policy` table in `betterAuth.ts`, run
  before and after the path. Who may do what is in `src/auth/permissions.ts`
  (`permissionsOf`), which the API middleware, the auth hooks and `/api/me` all use.

## Data directory

Home servers keep their state in a data folder. Cloud servers keep everything lasting in
Postgres and use the disk only for throwaway caches.

| Platform | Default location |
|---|---|
| macOS | `~/Library/Application Support/Strata` |
| Linux | `$XDG_DATA_HOME/strata` (`~/.local/share/strata`) |

Override it with `--data-dir` or `STRATA_DATA_DIR`.

```
db/                        bundled Postgres (PGlite), unless DATABASE_URL is set
secret.key                 encrypts the TorBox/TMDB/OMDb keys stored in the DB
backups/                   daily DB backups and one before every update (last 10 kept)
cache/transcode/           HLS segments (cleaned when sessions end)
images/                    the catalogue's pictures the server keeps (see below)
logs/
```

The database is created on first start and migrated on each start. The schema version is
in `strata_meta`; an advisory lock lets one of several servers migrate while the others
wait.

The binary and the data are separate. Updates replace only the binary. Uninstalling leaves
the data unless it is deleted explicitly. Media folders can be network shares.

## Data model

- Better Auth: `user`, `session`, `account`, `verification`, `organization` (households),
  `member` (role, content limit), `invitation`, `device_code`, `passkey`, `rate_limit`
- `settings` (server), `household_settings` (per household; keys encrypted)
- `files` (local and TorBox files: parsed name, the catalogue title it's matched to with
  its season and episode as the catalogue numbers them, probe)
- `torbox_added` (what Strata added to TorBox, for cleanup)
- `api_cache` (TMDB/OMDb answers shared by all households)
- `watch_progress`, `watchlist_titles`, `title_ratings`, `title_reminders`,
  `continue_hidden_titles`, `source_choices`: keyed by the catalogue's title (and, for
  progress and picked copies, its episode) since migration 15. The tables they replaced
  (`progress`, `watchlist`…, keyed by TMDB or AniList id) keep only rows waiting to be
  moved from the back office (Status); so do `files.legacy_*`.
- `play_sessions`, `play_reports` (by catalogue title), `auth_attempts`
- The catalogue (migrations 11, 12 and 14; what the apps and the backoffice read):
  `titles`, `seasons`, `episodes`, `collections`, `title_links` (every other site's id:
  `id, source, source_id` and what it links, a title, an episode, a person, a genre or a
  collection; an anime season AniList or Kitsu lists on its own points at that season,
  with when each was last fetched, and each stretch of a TMDB show's seasons at the
  season it is here. No other table has a column for another site's id: migration 21
  turned the `tmdb_id` columns into tmdb_episode, tmdb_person, tmdb_genre and
  tmdb_collection links, see `store/links.ts`), translations, genres, `certifications`,
  `title_releases` (a film's releases by country and type), `people`, `credits`, `videos`,
  `recommendations`, `lists`/`list_items` (rails), `searches`/`search_results`,
  `rails`/`rail_items`. Ids are UUID v7 made by the app (`db/uuid7.ts`).
  - `title_sources`, `season_sources`, `episode_sources`: what each site says about a
    title, season or episode (`tmdb`, `anilist`, `kitsu`), plus `manual` for what someone
    set in the backoffice. `titles`, `seasons` and `episodes` hold the merge of these
    (see "Catalogue sources" below); genres and videos are kept per site too.
  - `images`: every picture of a title, season, episode or person (all of TMDB's, in every
    language), with what the ranking needs: kind, size, the language of any words in it,
    votes, a focus point to crop around, hidden. `image_files`: the copies the server
    keeps, per size, and those waiting to be copied. `artwork_picks`: the picture chosen
    for a slot.
  - `skip_lookups`, `skip_segments`: each skip-time source's intro, recap, credits and
    preview times for a film or episode, per file length, or for any release (see "Skip
    segments").
  - `anime_entries`: what a title page shows of an AniList or Kitsu entry besides the
    merged details (its romaji and native names, studios, score, next episode and when it
    airs; Kitsu's age rating), one row per link. `anime_relations`: an AniList entry's
    sequels, prequels, side stories, spin-offs and alternatives, each pointing at the
    catalogue title once it's here. `episode_sources.airs_at`: AniList's air time, to the
    minute, for the calendar.
  - `title_scores`, `season_scores`: IMDb and Rotten Tomatoes scores of a title, IMDb's
    per episode of a season, asked of OMDb each time the importer fetches the title or
    season (below).
  - `catalogue_similar_queue`: stubs the `catalogueSimilar` job is to fill, with how many
    steps of "similar to" each is from a title someone opened (1 or 2), and when a failed
    fill is tried again.
- `fetch_leases`: who's fetching what, so a title or rail many ask for at once is fetched
  once across every server on the database. `FetchOnce` (`src/fetchOnce.ts`) does the
  asking, over any `LeaseStore` (`src/leases.ts`: Postgres, or memory for one process).

## Catalogue

The server keeps its own catalogue in its database (Neon on cloud, PGlite or whatever
`DATABASE_URL` names at home) and fills it from TMDB as people ask, with the asking
household's own key. A household's `Tmdb` is a `CatalogueTmdb`
(`src/catalog/store/reader.ts`), so the catalog code above it is unchanged:

- **Titles**: the first request for a film or show imports it (`CatalogueImporter`), its
  seasons listed but their episodes left for later, and its last and next episodes kept
  so what's airing needs no season. After that it's read from the tables. One past its
  `refresh_after` (a day for a show still airing, a week to a month for the rest) is sent
  as it is while one request fetches it again behind it.
- **Seasons**: a season's episodes come when someone first opens it, refreshed daily
  while it airs, a fortnight otherwise.
- **Lists and searches** (trending, popular, top rated, now playing, discover pages,
  searches): kept per request and language for as long as TMDB's answer was cached
  before (6 h to a day). Their titles are the catalogue's: stubs, with the list's few
  fields, until someone opens one. A list in another language keeps its names as the
  stubs' translations. `pruneCatalogCache` drops lists and searches two weeks unused.
- **Rails**: the lists the v2 API's pages are made of, kept in `rails` and `rail_items`
  (catalogue titles in order, each with its badge). Everyone's are keyed by type
  (`movie:popular`, `show:trending`, `anime:season`; regional ones end in the region,
  `movie:new:US`). A person's recommendations ("Top picks for you", "Because you
  watched…") are keyed `user:<id>:…` and owned by them. The `buildRails` job
  (`src/catalog/rails.ts`, every 6 hours) rebuilds everyone's per region, and a person's
  when they're 6 hours old or they've watched, listed or rated since (so "For you" catches
  up with what someone watched at the next run), asking TMDB with the households' keys in
  turn. A rail whose source failed keeps what it had. Each build queues its titles for the
  two-level crawl (`similar.queueFromRails`), so the catalogue keeps growing. A page reads
  its rails in one statement with each title's card, logo and backdrop: a rail built
  before is shown as it is, however old (the job brings it up to date), and nothing is
  fetched for it. A rail never built (a new region's, a new person's For you) is built for
  the page that asks, kept, and read with the rest, so a page is never missing one for
  want of the job: pages asking at once share the build, and one that fails (its source
  down) isn't tried again by pages for 10 minutes. A person's that comes out empty (they
  haven't watched or listed anything) isn't kept, so their first title shows up in For you
  at their next page rather than the next run. Continue Watching, Up Next and My List
  aren't kept: they're read as they are, a statement each.
- **What's read** is the catalogue's own: backoffice edits, the picture picked (or the
  best fit) for each place, translations in the household's language. Episode names and
  genre names in languages other than English still come from TMDB's cached answers.
- **Many at once**: `FetchOnce` makes one fetch of a title, season, list or search however
  many ask at the same moment, across every server sharing the database.
- **When it can't answer** (TMDB hasn't got the title, or an import failed), v1 tries the
  cached TMDB answer instead (`api_cache`); v2 doesn't (below). Genre lists (TMDB's film
  and show lists) are fetched into the `genres` table the first time a page asks for one in
  a language (`CatalogueReader.fillGenres`, two small calls), then only read: TMDB's lists
  hardly change, so there's no job for them.

### v2 and api_cache

The v2 API reads the catalogue alone: the catalogue, refreshed by each link's
`refresh_after`, is what replaces `api_cache`. Its TMDB client (`CatalogueTmdbV2`) is given
`NoApiCache`, which fails anything that asks it; its AniList and Kitsu clients are
`uncached()` views (in the same rate-limit lane as v1's); it has no OMDb client. What v1
asks of those sites at request time is kept by the importer and the jobs instead:

- **Anime details and related entries**: the importer keeps what AniList's entry says
  (`anime_entries`, `anime_relations`, AniList's air times) whenever it fetches it, and an
  entry's refresh is due an hour after its next episode airs. The crawl brings in related
  entries the catalogue hasn't got yet (`SimilarTitles.relate`, 10 a run, backing off on
  failure). A title page reads them in its one statement.
- **Scores**: asked of OMDb whenever the importer fetches a title (its IMDb and Rotten
  Tomatoes scores) or a season (IMDb's per episode), alongside TMDB, with the households'
  keys in turn: on first import, on refresh, in the crawl's fills. They're as fresh as the
  title's last refresh, never refreshed on their own. A key OMDb says is at its daily limit
  is left until the next UTC day; with none left, imports go on without scores and what
  was kept stays.
- **Content limits**: `ContentFilterV2` judges titles from the catalogue (certifications,
  Kitsu's age rating, genre slugs), many at once, never asking Kitsu or TMDB.
- **Calendar**: every show, anime included, from the catalogue's episodes (with AniList's
  air times where there are any), not AniList's schedule.

The importer and jobs ask AniList and Kitsu uncached for v1 too. With nothing cached, a
failed AniList request leaves AniList alone for a minute, so queued requests don't each
wait their turn only to fail; a 429 makes the lane wait as AniList says, then retry.

AniList takes 30 requests a minute, so the server's requests share one lane, a request
every 2.1 seconds. Two rules keep that from making anyone wait minutes:

- **Requests someone is waiting for go first.** A job's work is background work
  (`inBackground`, src/background.ts); the lane gives each turn to a request that isn't,
  if one is waiting, so a page or a back-office refresh isn't queued behind the
  similar-titles job. On Workers the lane isn't shared between requests (see inFlight.ts).
- **Entries are asked together.** A TMDB title's AniList entries are fetched by the
  `animeEntries` job (below), many titles' at once, in requests of up to 50
  (`Anilist.titles`): rather than one request, and one 2-second turn, each. A title that's
  only AniList's asks for all its entries in one request when it's refreshed, and the
  similar-titles job asks for the related anime it brings in together.

**The anime jobs** (`src/catalog/store/animeSeasons.ts`): a TMDB title is written with
TMDB's seasons as they are, and its anime entries (from the anime id list) linked to them
where they are on TMDB, so the Anime tab finds it by them without asking AniList. It's
queued (`catalogue_anime_queue`, migrations 24–25): to be grouped (`regroup`) when it's
brought in or TMDB adds a season its kept grouping hasn't, and to have its entries fetched
when a refresh finds its AniList or Kitsu entries due: a refresh of a TMDB title fetches
TMDB only, and the title is due when TMDB is. Two jobs work the queue, so grouping never
waits for AniList:
- `animeSeasons`, woken two seconds after a show's queued, groups up to 50 in their release
  seasons (below; one grouped by hand, or as TMDB has it, stays) and fetches TMDB's names
  for the seasons as they now are (`CatalogueImporter.groupAnime`). It asks AniList nothing.
  Until it's been, a show's seasons are TMDB's: Frieren is one season of 40 episodes for a
  few seconds, then three. On Workers it runs in a WokenJobs object of its own
  (`wokenObjectOf`), since an object runs its jobs one at a time and the others wait on
  AniList.
- `animeEntries`, woken five seconds after a title's queued and when grouping's done (so
  titles brought in together, a page's, are one run), takes up to 25 titles that aren't
  waiting to be grouped and fetches their due AniList entries in one request for them all,
  then their Kitsu entries (`fetchAnime`), into their seasons as they're grouped.

Each runs again two seconds on while more is queued for it. A step that fails waits an
hour, then two; a show never grouped has its entries fetched into TMDB's seasons anyway,
and a fetch that keeps failing is let go. Without the anime id list nothing is grouped (it
would be grouped as TMDB has it), and the shows wait.

Still in `api_cache`: everything v1 asks. The anime id list is a file of its own: in the data
folder at home, in the R2 bucket on the cloud (`bucketAnimeIdStore`, which reads the copy
`api_cache` kept until the bucket has one).

**The anime id list** (Fribb/anime-lists) is the only place AniList's, Kitsu's and MAL's
entries are joined to TMDB's shows, seasons and episode offsets: neither side knows the
other's ids. It's used when an anime has to be placed: an animated title (TMDB's Animation
genre) brought in for the first time, or one TMDB has a season of its kept layout hasn't;
and an AniList, Kitsu or MAL id not linked yet. A title already placed is refreshed as it's
kept, without reading the list; one that isn't animated never reads it. A newer copy is
fetched only when one of those lookups misses and the copy kept is a day old
(`AnimeIds.wantNewer`, which wakes `refreshAnimeIds`); the job then places again the
titles whose entries changed (`CatalogueImporter.placeAnimeAgain`), unless their seasons
were grouped by hand or as TMDB has them.

### Catalogue sources

A title can be linked to several sites at once: a show to TMDB, and each of its seasons to
the AniList, Kitsu and MAL entries for that season. Each site's details are kept apart
(`*_sources`) and merged into the row the apps read (`src/catalog/store/sources.ts`):

- **Which wins**: per field, the first site that has a value, in the order manual, TMDB,
  AniList, Kitsu. An anime's episode air dates go manual, AniList, TMDB, Kitsu (AniList
  keeps Japanese air dates; TMDB often has a dub's). A season's episode count is the most
  any site lists. Genres shown are the first site's that has any.
- **Hand edits** are the `manual` source. They win until cleared, which gives the field
  back to the sites; a title made by hand has only a `manual` source. This replaced
  `title_locks`.
- **Refreshing** goes link by link: TMDB, AniList and Kitsu links each keep `fetched_at`
  and `refresh_after`, and a title is due when its first link is (a TMDB title's TMDB
  link). A refresh fetches every due link, writes what each says, then merges once; a TMDB
  title's due AniList and Kitsu links are left to the animeEntries job, which it's queued for. A
  site that fails is tried again an hour later; the others still land.
- **Anime** (`CatalogueImporter.fromAnilist`, `fromKitsu`): an AniList or Kitsu entry is
  placed through the anime id list (TMDB show, season, episode offset), in the show's
  seasons as the catalogue numbers them (see "Release seasons"). An entry that
  numbers episodes across seasons links to the whole show. An AniList sequel the list
  doesn't place becomes the next season of the title its prequel is on. Only an entry with
  nowhere to go makes a title of its own. AniList and Kitsu add episodes only to seasons
  TMDB doesn't list; Kitsu adds episode names and synopses for entries of up to 100
  episodes.
- **Unlinking** a site takes away what it said; a title left with no site keeps its
  details as hand edits.

Pictures the catalogue serves go out as `/api/images/<id>`. `imageUrl` sizes them, and
`api/imageOrigin.ts` makes them absolute at the address each request came to, since the
apps read every picture's address as a full URL. The backoffice keeps them relative.

**Ids**: a title, season or episode has one id in Strata, the catalogue's (a UUID v7).
The server, the apps, tracking, the library, cards and pages all use it. TMDB, AniList,
Kitsu, MAL, IMDb and TVDB ids are the title's links (`title_links`, as are its episodes',
people's, genres' and collections' ids on TMDB), used only to fetch
details and to find releases, streams, skip times and ratings. `CatalogueIds`
(`src/catalog/store/ids.ts`) is the one place that follows them: in (an add-on's IMDb id,
an AniList rail, a Kitsu entry → the catalogue's title, brought in with the asking
household's key if it isn't there) and out (a title's IMDb, TMDB, Kitsu and MAL ids; an
episode's entry and number on an anime site that lists a season on its own).

Anime isn't special: AniList, Kitsu and MAL list a show season by season, and each of
those entries is a link to one season of the show (with where in it the entry starts).
An anime TMDB doesn't have is a title of its own, its seasons its entries.

**Release seasons** (`src/catalog/store/numbering.ts`): an anime's seasons are its release
seasons, under one title, where TMDB numbers them otherwise. TMDB often keeps later seasons
in its season 1: Frieren's seasons 1, 2 and 3 are TMDB's season 1, episodes 1–28, 29–38
and 39 on. The anime id list gives each entry's TVDB season and offset beside TMDB's;
`releaseLayout` turns those into stretches of TMDB's seasons, each one of ours (the
animeSeasons job's work, above: a show is TMDB's seasons until it's been). When the
list's seasons are TMDB's (Attack on Titan), number straight through (One Piece), or can't
be laid over TMDB's without two landing in one place, TMDB's seasons stand.
- The layout is kept in `title_links`, like every other outside id: a `tmdb_season` link
  per stretch, `show:season` or `show:season:first episode` ("209867:1:29"), pointing at
  the season it is here, with the offset its first episode lands at in it (a TMDB season
  joined onto ours partway). Every TMDB show has them, TMDB's own grouping included; a show
  stored before migration 17 has none until its next refresh (TMDB's numbers meanwhile).
  Refreshes follow them: whatever the grouping, the right TMDB season is fetched into the
  right season here. Migration 17 turned `season_numbering`'s rows into these.
- Opening a season fetches the TMDB seasons it's made of (`SeasonLayout.around`) and fills
  every season of ours they fill. A layout that changes (the id list moved an entry) makes
  the title's seasons due, renumbers library files matched to them, and moves links;
  episodes keep their ids, so watch progress follows them.
- **Grouping by hand**: the back office's Seasons tab shows TMDB's episodes as strips, one
  colour per season here. Click an episode to start a season there; tick a TMDB season to
  carry on the one before; or pick a preset (as released, as TMDB has them).
  `titles.season_layout` keeps the choice (null: the id list's, `tmdb`, `manual`; a manual
  grouping gives a later TMDB season a season of its own). Saving
  (`PUT /api/admin/catalogue/titles/:id/season-grouping`) moves episodes, library files
  and anime-site links at once, without TMDB, and checks nothing overlaps
  (`layoutProblem`); a refresh then brings TMDB's names and counts. A `tmdb_season` link
  can't be removed on its own.
- `CatalogueIds.onTmdb` / `fromTmdb` translate: TheIntroDB is asked in TMDB's numbers, and
  tracking rows from before catalogue ids (TMDB's numbers then) are placed in ours.
  Add-ons asked by IMDb id get ours, which is what IMDb mostly uses for anime too.

**Tracking**: watch progress, My List, hidden, ratings, reminders and the copy each person
picked point at the catalogue's title and episode (`src/progress.ts`,
`src/sourcePicks.ts`), as do library files and play reports. A play names an episode by
its show and place (S2E5); `Household.itemOf` finds the episode, bringing its season in
first. Rows from before catalogue ids are moved from the back office, not on a timer: the
Status page shows what's waiting and "Move them now" calls `POST /api/admin/adoption/run`
until none is left (`src/adoptTracking.ts`). Each request places five titles at most, in
about 15 seconds (a Worker's request has only so long, and so many fetches): TMDB's with
the asking household's key (else the first household's with one), an AniList entry's
episodes through `placeEpisode`; their rows are moved. A title TMDB or AniList no longer
has goes with its rows, and its files go back to the matcher. Stopping halfway is safe:
each title's rows move together.

**Apps from before catalogue ids** (`src/api/legacyRefs.ts`): apps say how they read
titles with `X-Strata-Refs`. `2` gets catalogue ids. `1` (apps that read refs) gets
"tmdb:show:1399", or for an anime only AniList has, "anilist:show:<its first season's
entry>", with `tmdbId`; no header (the oldest apps) gets `tmdbId` alone, and only titles
TMDB has. A list leaves out titles the app can't name, and a row left empty goes too.
Requests may name a title by catalogue id, ref, or `{mediaType, tmdbId}`; an old app's
season of an AniList show is placed through the anime id list.

## Catalogue artwork

The apps show a title's artwork in five slots, each with its own shape
(`src/catalog/store/artwork.ts`): the poster (2:3, words wanted), the portrait and landscape
covers under the logo (words unwanted), the landscape card (16:9, the name wanted) and the
logo (in a language the viewer reads). Without a pick, the best fit fills a slot: the right
kind, then words or none as the slot wants, then shape, size, and TMDB's votes.

Pictures are served at `/api/images/:id/:size` (`src/images/copies.ts`): the server's copy,
or a redirect to TMDB or AniList while one is made in the background. What a title shows
(each slot's best fit, at the sizes the apps use) is copied as the title is fetched from
TMDB or AniList, the first time and on every refresh: started then, and finished in the
background so the answer isn't held up. A backoffice pick is copied as it's made. Any other
picture is copied the first time something asks for it (a big title has hundreds of
pictures on TMDB). A copy that failed is tried again, with backoff, the next time the picture
is asked for or its title refreshed: nothing runs on a schedule for pictures nobody asks for
(the backoffice's `copyImages` job copies everything waiting at once). Where copies go
(`src/images/store.ts`):

- **Home**: the data folder's `images/`.
- **Cloud**: the R2 bucket `strata`, bound as `IMAGES`. A deploy without it keeps no
  copies, and its pictures load from TMDB and AniList.

Either way a copy's key follows the tables it belongs to (`storageKey` in
`src/images/copies.ts`): `titles/<title>/images/<image>/w780.jpg` for a title's picture,
`titles/<title>/seasons/<season>/images/<image>/…` for a season's,
`titles/<title>/seasons/<season>/episodes/<episode>/images/<image>/…` for an episode's
still, and `people/<person>/images/<image>/…` for a person's. Each copy's key is kept in
`image_files.storage_key`, so copies made under an older layout are still found.

Profile pictures (`src/avatars`) are in the same bucket, put there by hand:
`avatars/original/<id>.png` as drawn (kept, never served) and `avatars/512/<id>.webp`, what
`/api/avatars/<id>.webp` serves. A home server fetches each from the cloud the first time
it's shown and keeps it in `images/`. They aren't in this repository. To add one, put both
files in the bucket (`wrangler r2 object put strata/avatars/… --remote`), then list it in
`catalog.ts`; a new look gets a new id, as clients keep a picture for good.

Uploads (PNG, JPEG, WebP, up to 25 MB) are only ever kept on the server, so they need one
of these.

## Source resolution

`find(title, season?, episode?) → Candidate[]` (the catalogue's title, numbered as it
numbers it), then `prepare()` turns a candidate into a playback plan.

1. **Local**: matched local files. Instant, free, preferred by default.
2. **TorBox library**: releases Strata added for a title when it was played (or that were
   already in the account then), brought in and matched to that title as they turn ready.
   Instant. The account itself isn't mirrored: what's added in TorBox by hand plays when a
   search offers it, and a release removed in TorBox is found when its link fails, marked
   gone, and added back by its hash the next time it plays.
3. **TorBox cached**: scraper results whose info-hash is cached on TorBox. Playing adds the
   torrent and requests a download link.
4. **TorBox uncached**: playing adds the torrent too; the app shows it getting ready.

A title page offers Play when any of these turns up a source; with none, it says
"Unavailable".

Ranking comes from household settings: source priority, max resolution, max release size,
whether to show uncached releases. The next episode is pre-warmed during playback.

Scrapers are asked by the title's IMDb link (for titles TMDB has, numbered as TMDB numbers
them) and, for anime, by the Kitsu entry and episode `CatalogueIds.episodeOn` gives.

## Catalog sources

A title's identity is the catalogue's id: file matching, progress, My List, the calendar,
content ratings and discovery all key off it. Other catalogs plug in around it:

- **Catalog add-ons** (AIO Metadata, Cinemeta, MDBList… any Stremio add-on with the
  `catalog` resource) sit in the household's add-on list. Their catalogs that need nothing
  filled in are offered as Home rows; the household ticks which ones show
  (`homeCatalogs`), and the first few start on.
- `CatalogueIds.external` places an add-on's ids: IMDb and TVDB (looked up on TMDB),
  TMDB's own, and Kitsu, MAL and AniList. Every add-on title becomes a catalogue title,
  so it opens, plays and keeps progress like any other; one nobody can place is left out.
- `AddonRows` (`src/catalog/addonRows.ts`) is a `ShelfSource`: Home asks every source for
  its rows after TMDB's own. A row waits at most 6 s and keeps the add-on's artwork.

The apps don't know where a row or title came from: they draw the rows the server sends
and pass a title's id back as they got it.

## Playback

`POST /api/play { tmdbId, season?, episode?, candidateId?, startMs?, caps }` →
`{ sessionId, mode, url, remux, startOffsetMs, seekToMs, audioTracks, subtitleTracks, … }`

The client sends its capabilities (`caps`): containers, codecs, max height, HDR and Dolby
Vision profiles, and whether it can repackage files itself. `src/playback/decide.ts` picks
a mode:

- **direct**: the container and codecs play natively. TorBox links go to the app as they
  are; local files are served with HTTP range support (`/api/stream/:sid/file`).
- **device**: the app fetches the file and repackages it itself (the plan says how); nothing
  runs on the server. This is how TorBox files play everywhere, and the only way on cloud.
- **remux**: ffmpeg copies the video into fMP4 HLS; audio is copied or converted (e.g.
  DTS/TrueHD to EAC3). Home only.
- **transcode**: last resort. Uses VideoToolbox on macOS, and falls back to software if the
  hardware encoder stalls.

TorBox bytes never pass through the server: the hand-off is the TorBox link itself. An
expired link is refreshed with `POST /api/play/:sessionId/link`. Dolby Vision profile 7 is
played as its HDR10 base layer. When the server can't read a file (Workers have no ffprobe)
it answers 428 and the app probes the file and sends the details.

`PlaybackService` (`src/playback/service.ts`) prepares plays; `SessionManager` keeps every
play on the server; `HouseholdPlays` lets a household see and stop only its own.

Subtitles: text subtitles (SRT/ASS) are converted to WebVTT. Image subtitles (PGS/VobSub)
can't be converted; in device mode the app reads them from the file and draws them itself
(sent as `embedded: false` with their `streamIndex`).

Subtitle add-ons (any Stremio add-on with the `subtitles` resource, like OpenSubtitles v3)
sit in the same add-on list as stream add-ons. OpenSubtitles is built in (`openSubtitlesAddon`:
Stremio's public add-on, no key), so it can be switched off but not removed. As a title starts, `AddonSubtitleFinder`
asks them by IMDb or Kitsu id, with the chosen file's name and size so they can match the
release (OpenSubtitles ignores them, so it isn't sent them; `bestForFile` puts the subtitles
it names for the file's release first), alongside getting the file ready. It keeps the best few in the device's subtitle
language and each of the household's (`subtitleLanguages`, else its language); slow
ones are left out after 4 s. They come after the file's own tracks as `a<n>`, each with a
link to `GET /api/subtitles/<token>.vtt`. The token is signed for the household and names
the add-on and its file, so the route fetches only that (the add-on must still be on) and
converts it to WebVTT in TypeScript (`webvtt.ts`), which works on the cloud server too.

The apps hold no subtitle logic: every track comes with a `label` to show as it is, and the
response says which track to turn on (`selectedSubtitleId`), from `autoSubtitles` (forced
only, when the audio is foreign, or always) and the audio's language
(`src/playback/subtitleChoice.ts`). A Subtitle Language set on the device comes with the play
(`subtitleLanguage`) and is turned on whenever the title has it, before any of those.

Skip segments: `segments` in the play and download responses lists the title's intro,
recap, credits and preview in media time. `SkipTimes` (`src/playback/skipTimes.ts`) is
the one place they come from. It asks every `SkipSource` it's given, keeps each answer,
and merges them; nothing uses `api_cache` for them (migration 19 cleared its `skip:`
keys). A source is a name and one `lookup(subject, durationMs)`:
`src/playback/skipSources/` has AniSkip (anime, by MyAnimeList entry and its own episode
number) and TheIntroDB (`GET https://api.theintrodb.org/v4/media` with `duration_ms` and
`details`, plain `fetch`: a film by its TMDB id, else TVDB's, else IMDb's; an episode by
its show's TMDB id in TMDB's numbering, from the tmdb_season links, so a regrouped anime
still asks for the right episode). Neither needs a key. Another source is one more class
listed in services.ts. Sources are listed best first: for each kind, the first that has
it wins (AniSkip's are timed on a release of the file's length, so it leads).

Answers are kept with the catalogue (migrations 18 and 19): `skip_lookups` holds what one
source said of a film or an episode, by our episode's id, for files of one length to the
minute (sources time each release on their own; `cut_ms` is the release it answered for,
when it says); `skip_segments` holds its segments as given, an open start or end left
null, with the length each was timed on where the source says so per segment (AniSkip):
one timed on a release more than 10 s from the file's is left out when reading.

Sources are asked when a title is brought in or refreshed, not only at play:
`CatalogueImporter.whenFilled` tells services.ts, which starts `SkipTimes.warm` in the
background. It asks each source about the film, or the show's episodes that have aired
(not specials; the season's alone when one season was filled), for any release: kept
under `length_min` 0, with each segment's release (AniSkip's per result, asked with
`episodeLength=0`; TheIntroDB's `group_duration_ms`, asked without `duration_ms`). At
most 40 episodes a source a time, the ones never asked first; a source that fails twice
in a row is left until the next. A play uses those times when they were timed on a
release as long as its file (or don't say which); otherwise it asks for the file's
length, as before. Found times are kept until the title is refreshed
(`CatalogueImporter.refresh` clears `refresh_after`: the warm asks again then, and a
play for its file), a month at most; "none yet" a day; a failure keeps what was there and
waits ten minutes (and logs why); a 429 pauses that source until its reset. TheIntroDB's
limit (30 requests an address every 10 seconds) is waited out and it's asked again; the
cloud server asks it through the relay, as Workers' shared addresses are often at it. A source with no id it knows
for the title keeps nothing. An episode whose season isn't filled yet is asked about but
not kept. A source with
a segment well past the file's end was timed on another cut, so none of its times are
used. A start waits at most 1.5 s for segments it hasn't cached, and the next episode's
are fetched during pre-warm. The apps add segments from chapter names ("Opening", "ED",
"Credits") and decide what to do with them (`SkipPlan` in StrataKit): skip buttons, and Up
Next from the start of the closing credits. Anything after the credits that isn't a
preview is a post-credits scene: the apps skip to it, never past it.

Seeking: an HLS stream starts at the resume point (`startOffsetMs`). A seek outside it
starts a new session at that offset, which replaces the old one.

Progress is reported to `POST /api/progress` during playback and on pause/stop.

## Ratings, history and PINs

- **Ratings** (`ratings` table): thumbs down, up or love per person and title. "For you"
  (`catalog/forYou.ts`) adds 2 for up and 4 for love to a title's weight and leaves out a
  title rated down, however much of it was watched; rated titles aren't recommended back.
  Rating drops that person's cached For you.
- **History and stats** come from `progress`, which keeps one row per movie or episode as
  of its last play: a rewatch counts once, in the month it was last played
  (`catalog/watchStats.ts`). Genres are TMDB's, weighted by minutes, for the 30 most-watched titles.
- **Profile PIN**: four digits, hashed with Better Auth's password hasher into the
  `profilePin` additional user field (never returned). Better Auth has no such feature, so
  this is Strata policy: the apps ask for the PIN before switching to that profile and open
  at "Who's watching?" when the last profile used has one. Five wrong PINs lock that device
  (session) out for 15 minutes. Changing or removing a PIN takes the current one; a
  household's admins can remove a member's (`PATCH /api/household/members/:id { removePin }`).

## API

The routes are in `src/api/routes`; `src/api/app.ts` mounts them.

```
/api/auth/*                            Better Auth: sign-in/up, sessions, households, members,
                                       invitations, TV device codes, passkeys
GET  /api/info                         version, apiVersion, apis, capabilities (no auth)
POST /api/setup/admin  POST /api/join  first-run admin (home); home-network join
GET  /api/me  /api/me/export  /api/privacy
PUT  /api/me/pin  POST /api/me/pin/verify    profile PIN: set/remove, check before switching
GET  /api/household/members/pins
GET  /api/household/manageable         PATCH /api/household/members/:id
POST /api/household/members/:id/sign-in-code
GET  /api/avatars
GET  /api/home  /api/shows  /api/anime  /api/calendar  /api/search?q=
GET  /api/genres/:type  /api/browse/:type/:list  /api/browse/:type/genre/:id  /api/person/:id
GET  /api/titles/:ref  /api/titles/:ref/seasons/:n    by catalogue id (or an old ref)
GET  /api/titles/movie/:id  /api/titles/show/:id  /api/titles/show/:id/seasons/:n  (TMDB ids, oldest apps)
GET  /api/sources                      candidates for a title or episode
POST /api/play  POST /api/play/:sid/link  DELETE /api/play/:sid
POST /api/downloads                    a file to keep on the device
POST /api/files/:id/link  GET /api/files/:id/content  POST /api/files/:id/probe
GET  /api/stream/:sid/...              file bytes, HLS playlist/segments, WebVTT subtitles
GET  /api/subtitles/:token.vtt         a subtitle add-on's subtitle, as WebVTT
POST /api/progress  POST /api/watched  DELETE /api/continue/:ref
GET/PUT /api/watchlist
PUT  /api/ratings                      thumbs down / up / love; title pages carry `myRating`
GET  /api/history?before=&limit=       what was watched, newest first, a page at a time
GET  /api/stats                        time, films and episodes, by month, top shows, genres
/api/admin/...                         household admins: status, settings, secrets, devices,
                                       files and matching, sessions, jobs, TorBox account
                                       server admin: logs, folder browser, update
```

The v2 API (`src/api/routes/v2.ts`, under `/api/v2`) is the same catalog after REST:
resources named by nouns, the method says what's done, and everything by catalogue id:
titles, episodes, people (a credit's `id`), genres and collections. No other site's id is
taken or sent as one; the catalogue's links are used only to fetch from those sites. Each
read is one statement of joins over the catalogue (a title page, a person, a genre's rails,
the calendar), two for stats. Reads answer the resource and lists `{ items, next? }`; a write that
makes something answers 201, one that sets or takes away 204. `{itemId}` is what's
watched: a film's title id or an episode's id.

The Apple apps use v2 alone from 0.8 on, for everything but what the two share: accounts,
sign-in, profiles and PINs (`/api/auth`, `/api/me`, `/api/info`, `/api/join`,
`/api/invitations`, `/api/setup`), pictures (`/api/avatars`, `/api/images`) and streams
(`/api/stream`). They need a server that lists 2 in `/api/info`'s `apis` (0.2.0 on) and say
so when it doesn't. v1's catalog routes (above, `src/api/routes/catalog.ts`) are
**deprecated**: they stay as they are for apps from before 0.8, take no new features, and
answer with a `Deprecation` header. `apiVersion` stays 1 while they're served, as those apps
refuse any other number. What an older app kept (a download, progress to send, a link) names
titles its own way ("tmdb:show:1399"): `/lookup` gives their catalogue ids.

```
GET  /rails?type=movie|show|anime      a tab's rails; no type: Home's (every type, and yours)
GET  /rails/{key}                      one rail in full ("See all"): movie:popular, me:watchlist,
                                       me:continueWatching, me:upNext, me:forYou, me:because:{titleId}
GET  /genres?type=movie|show|anime     GET /genres/{id}?type=   a genre's rails: Popular, Top Rated,
                                       New, from the catalogue's titles (anime: genres anime have)
GET  /titles/{id}  /titles/{id}/seasons/{n}  /titles/{id}/sources?episode=&discover=&refresh=
GET  /people/{id}  /search?q=  /calendar
GET  /lookup?ref=&season=&episode=     an old ref ("tmdb:movie:603") as catalogue ids: {ref, type, itemId}
GET  /me/rails                         this person's own rails of Home, as they are now
GET  /me/watchlist  /me/history?before=&limit=  /me/stats
PUT|DELETE /me/watchlist/{titleId}  /me/ratings/{titleId} {rating}  /me/reminders/{titleId}
PUT  /me/progress/{itemId} {positionMs, durationMs, sessionId?}
PUT|DELETE /me/watched/{itemId}  /me/picks/{itemId} {candidateId}
DELETE /me/continue-watching/{titleId}
POST /playback-sessions {itemId, …}    POST /playback-sessions/{id}/links  DELETE /playback-sessions/{id}
POST /playback-reports  POST /downloads {itemId, …}
GET  /files/{id}/content  POST /files/{id}/links  PUT /files/{id}/media-info
GET  /subtitles/{token}.vtt
```

There is no generated spec. The contract with the Apple apps is checked by
`test/contract.test.ts`: every field in StrataKit's JSON fixtures must still be in the live
response.

## Running the server

Like Jellyfin, a home server is a headless process configured from a browser.

- Run `strata-server`. It prints `Strata is running at http://192.168.1.20:8420`, and you
  open that address in any browser. Or install the Mac app, which runs it for you.
- Works on a Mac, a Linux box or a NAS.
- `strata-server service install` registers it with launchd or systemd, so it starts at boot
  and restarts after crashes.
- On macOS the server keeps the machine awake while a stream is active (`caffeinate`).

## Web dashboard

- **Location**: `apps/server/web`, built with React + Vite. Home: embedded in the binary
  and served at `/`. Cloud: served as static assets. The API lives at `/api`.
- **For admins only.** Household owners and admins run accounts and data there; members
  watch in the apps.
- **Setup** (home, first visit): create the server admin with the setup code from the log.
  Cloud: sign up, confirm the email, and set up a household in onboarding.
- **Household**: overview, library (folders, unmatched files, manual TMDB fix-up), members
  and invitations, devices, settings and keys.
- **Server** (server admin): status, households, logs, updates.
- **Catalogue** (server admin, `/backoffice/catalogue`): find titles by name or id, bring
  them in from TMDB or AniList, or make ones neither has. On a title: details (a change
  wins over every site until cleared), what each site says side by side, artwork (choose
  each slot's picture, set focus points, hide, upload), seasons and episodes (rows a site
  lists can be renamed but not removed or renumbered), links (an AniList or Kitsu entry as
  a season of a show, with when each was fetched; refresh fetches them all), cast and the
  rest read-only. API: `/api/admin/catalogue`.
- Secrets are stored server-side, encrypted at rest.
- Watching in the browser is out of scope.

A home server advertises itself over Bonjour (`_strata._tcp`), so the Apple apps find it on
the LAN.

## Jobs

`src/jobs.ts` runs named jobs on demand or on a schedule, never overlapping. The schedule
is one table, `JOB_SCHEDULE` in `src/cloudSchedule.ts`: what each job needs, its interval
on timers (Bun), and its Cron Trigger (Workers). `test/cloudSchedule.test.ts` checks the
crons against `deploy/cloudflare/wrangler.jsonc`. On cloud each job's last run is kept in
the database, since any instance may run it.

| Job | Runs on |
|---|---|
| `scanLocal` | home, every `scanIntervalMinutes` |
| `checkUpdates` | self-updating servers, every 6 h |
| `backupDatabase` | home, daily |
| `pruneCatalogCache` | daily, with the 00:41 rails run (the database is awake for it anyway). Goes next release, with `api_cache`; its pruning of v2's lists and searches needs another home first |
| `refreshAnimeIds` | woken, never scheduled: when an anime lookup misses and the anime id list kept is a day old (see "The anime id list") |
| `cleanTorbox` | after a household adds something to TorBox (once a day at most), and when asked (backoffice) |
| `copyImages` | when asked (backoffice): copies every picture waiting (a picture is copied as its title is fetched, and tried again when next asked for) |
| `catalogueSimilar` | woken, never scheduled: fills 15 queued similar titles, then up to 10 related anime, and again a minute on while more is due (see below) |
| `animeSeasons` | woken, never scheduled: two seconds after an anime show is queued, groups up to 50 in release seasons (no AniList), and again two seconds on while more is queued (see "The anime jobs") |
| `animeEntries` | woken, never scheduled: five seconds after an anime title is queued (or grouped), fetches up to 25 titles' AniList and Kitsu entries, AniList's in one request, and again two seconds on while more is queued |
| `buildRails` | every 6 hours (see "Rails") |

The catalogue grows from what people open. Each time a title is brought in or refreshed
(`CatalogueImporter.whenFilled`, not for one season of it), `SimilarTitles.queueFrom`
queues its similar titles (TMDB's recommendations, which the importer keeps as stubs):
those not filled yet at level 1, and, for those filled already, theirs at level 2. The
job (`src/catalog/store/similar.ts`) fills the queue with the first household's TMDB key,
level 1 first, then oldest, 15 a run and none started after 90 s; each title filled at
level 1 has its own stubs queued at level 2, and level 2 goes no further.

`catalogueSimilar` has no schedule: it's woken (`WOKEN_JOBS`) when a fetch or refresh queues
something, or something queued is due (a retry, a related anime), and when `buildRails`
queues the rails' titles. A run that got somewhere asks for another a minute on while more
is due; one that got nowhere (TMDB down) waits to be woken again. So nothing runs while
nobody opens anything, and Neon can sleep. On Bun the job runs in process (`Jobs.wake`).
On Workers it runs in one Durable Object, `WokenJobs` (`src/worker.ts`): wakes from every
request set its alarm, so they fold into one run at a time, and the run has an alarm's 15
minutes rather than the 30 seconds a request has once it has answered.

Some upkeep has no job at all, done as part of what makes it needed: sign-ins past their
expiry (with the device details they hold) and old failed-attempt counts are deleted when
someone signs in or a sign-in is brought up to date (once a day each, Better Auth's
`databaseHooks.session`); Better Auth itself deletes expired one-time links whenever one is
checked. TorBox plays long over go as a new one starts.

A fill is all a title page shows: TMDB's details, credits, pictures, videos, ratings,
translations and outside ids; a show's every season and episode; an anime's AniList and
Kitsu entries (a quiet `refresh`, which fetches only links that are due); and the own
pages of the top 20 billed and the makers (`CREW_JOBS`) not filled yet. Fills are quiet:
no skip times (free crowd-sourced sites, not asked about titles nobody watches), nothing
queued by the importer's listeners.

Nothing is fetched twice. Only stubs are queued, once each (the title is the key). A run
takes its rows with `FOR UPDATE SKIP LOCKED`, marking them for ten minutes, so a run on
another server takes others; rows it didn't reach are freed when it ends. A title filled
since it was queued isn't fetched, only its similar titles queued. Each fill holds the
same `fetch_leases` keys as a request for that title (`title:<id>`, `title:<source>:<tmdb
id>`) or person (`person:<tmdb id>`): one being fetched for someone right now is left to
that fetch, and their request waits for the job's instead of fetching it too. A title TMDB
hasn't any more, or one not linked to TMDB, is let go; any other failure is tried again
in an hour, then two, then let go; three failures in a row end the run. Adult titles
aren't queued, and nothing is queued while 20,000 wait.

## Builds and updates

- **Binary**: `bun build --compile` for `darwin-arm64`, `linux-x64` and `linux-arm64`
  (`scripts/build.ts`). Each embeds the web dashboard and a pinned ffmpeg/ffprobe. Darwin
  builds are re-signed ad hoc with `codesign --sign -` and must be built on macOS.
- **Mac app** (`apps/macos`): Strata.app runs the server with its own ffmpeg. It is updated
  by installing a new version, not by self-update.
- **Cloud**: `deploy/cloudflare` (the server Worker, Neon), `deploy/cloud` (the same server
  as a container), `apps/demo` (the public demo: its own small Worker, which
  answers `/api/v2` from static data), `deploy/landing` (the landing page).
- **Portability rules**:
  - OS- and runtime-specific behaviour sits behind small adapters: `#runtime`, service
    install (launchd / systemd), keep-awake (`caffeinate` / no-op), hardware transcoding.
  - All paths come from config. Nothing assumes macOS.
- **Moving machines**: the whole state of a home server is one data folder. Copy it to the
  new machine and update the media folder paths in the dashboard.
- **ffmpeg**: release binaries carry their own. Otherwise ffmpeg from `PATH`, or a pinned
  static build set up in the data folder and checked against its hash.
- **Headless CLI**:
  - `strata-server` / `strata-server serve`: run in the foreground.
  - `strata-server service install|uninstall|status|restart`.
  - `strata-server update [--check]`, `strata-server version`, `--data-dir <path>`.
- **Release CI** (`.github/workflows/server-release.yml`): every server change merged to
  main ships a nightly (`<next-patch>-nightly.<run>`); a version with no `server-v<version>`
  tag ships a stable release. Binaries and signed manifests are published as GitHub releases
  (`server-nightly`, `server-stable`).
- **Updates** (`src/update`): `SelfUpdate` has two adapters. The compiled binary's checks
  the signed feed, downloads, swaps itself and restarts; a deployed server's (cloud, the Mac
  app) just reports why it can't. The feed base URL is baked in at build time; the channel
  (`stable`/`nightly`) picks the manifest, and an `updateManifestUrl` setting can override it.
  1. Verify the Ed25519 signature (key compiled in), the channel, and the SHA-256.
  2. Run the new binary with `--version`; on macOS re-sign it ad hoc first.
  3. Wait until no stream is active.
  4. Back up the DB and write a `pending-update.json` marker.
  5. Swap the binary, keeping `.old`.
  6. Restart.
  If the new version fails to boot twice (the marker is cleared after 30 s of uptime), the
  next start restores `.old` and the DB backup. Downgrades are refused, except nightly →
  stable on the stable channel. The dashboard shows "Update available" with an **Update now**
  button, or applies updates automatically if configured to.
- **Client integration**: `/api/info` exposes the server version, API compatibility and
  capabilities. The Apple apps block incompatible servers with a clear message.

## Phases

1. **Foundation**: done.
2. **Discovery and polish**: done (scrapers, ranking, pre-warm, subtitle extraction,
   Bonjour, service install, release CI, self-update).
3. **Apple apps**: done (Strata client, source picker, server version gate).
4. **Cloud**: done (Postgres, Better Auth households, Workers + Neon, demo).
5. **Later**
   - Watchlist auto-acquire.
   - Trakt sync.
   - Image subtitles (PGS/VobSub) outside device mode.

## Open risks

- Public scrapers change or disappear, so they sit behind the discovery interface, and one
  that fails is skipped for a while.
- TorBox links expire. Sessions refresh them (`/api/play/:sid/link`) when one fails
  mid-playback.
- Workers: a request's work ends when it answers, so background work keeps the request
  open, and each request opens its own database connection.
