# Demo server

A server for trying the Strata apps and for App Review. It answers the apps like a real Strata server, but from a fixed library of public-domain films and TV episodes. It has no database and streams no video: a play answers with a link to the video, as a real server does for TorBox.

The hosted one is `https://strata-demo.seinsehal.workers.dev`. Sign in as **demo** / **strata-demo**. It needs app version 0.8 or later.

## Quick start

From the repo root, then `apps/demo`:

```sh
bun install
bun run dev              # http://localhost:8460
```

`bun src/serve.ts --home` runs it as a server on your home network, which shows "Who's watching?" (Alex, Sam and Kids) instead of signing in. Use it for App Store screenshots.

## Deploy

It's an ordinary Cloudflare Worker. As with the cloud server, GitHub checks every pull request (`server-ci.yml`, "Demo server") and Cloudflare's Workers Builds deploys every merge to `main` that touches it, by running [`deploy.sh`](deploy.sh): typecheck, test, deploy, and check that it answers.

To deploy by hand (`bunx wrangler login` once):

```sh
bash deploy.sh
```

Try the Worker on your computer with `bun run dev:worker`.

### Workers Builds settings

Under Worker `strata-demo` › Settings › Builds:

| Setting | Value |
|---|---|
| Repository, branch | `Sehalsein/strata`, `main`; builds for other branches off |
| Root directory | `/` |
| Build command | (none) |
| Deploy command | `bash apps/demo/deploy.sh` |
| Build watch paths | `apps/demo/**` |
| Variables | `BUN_VERSION` = `1.2.20` |

## Add or change a title

1. Edit `data/library.json`: the title, its year, and where its video is.
2. Run `bun run snapshot`. It reads the title's details from a Strata server (`http://localhost:8420`, or `--server`) and the video's length and codecs from the video. It shows a link to approve on that server first, and needs `ffprobe`.
3. Run `bun test`, then open a pull request. Merging it deploys.

Use MP4 files with H.264 video and AAC audio, with the index at the front (`ffmpeg -movflags +faststart`).

## Hosting a video

A video is either a public `https://` address, used as it is, or a file in a private Cloudflare R2 bucket. Today every video is a public address at the Internet Archive, so no bucket is needed. To host one:

1. Upload it to an R2 bucket. In `data/library.json`, give its path in the bucket as the video: `"video": "films/metropolis.mp4"`.
2. Make an R2 API token that can only read that bucket.
3. Put the bucket's address in `wrangler.jsonc` as `BUCKET_URL`, and the token in two secrets:

   ```sh
   bunx wrangler secret put BUCKET_KEY_ID
   bunx wrangler secret put BUCKET_SECRET
   ```

4. Run the snapshot with the same three settings in the environment, then open a pull request.

The app then gets a signed link to the file. It runs out 5 minutes after the video would have ended (`SPARE_SECONDS` in `src/links.ts`): the player asks for the file again when someone skips ahead, and gives up after three expired links, so a link has to last one sitting.

## How it works

| File | What it does |
|---|---|
| `src/app.ts` | The routes the apps call: sign-in, `/api/v2`, playback |
| `src/catalogue.ts` | The library, with each visitor's progress and lists laid over it |
| `src/links.ts` | Where a video plays from |
| `src/store.ts` | What each visitor did, for 30 days: in memory, or in a Durable Object on Cloudflare |
| `src/serve.ts`, `src/worker.ts` | It as a Bun process, and as a Worker |
| `data/catalogue.json` | Everything the demo shows (written by `scripts/snapshot.ts`) |

- Each sign-in starts fresh, with a few things to continue and a short My List. Nobody sees what another visitor does.
- Accounts and settings can't be changed.
- Each network gets 300 requests and 10 sign-ins a minute (`wrangler.jsonc`).
